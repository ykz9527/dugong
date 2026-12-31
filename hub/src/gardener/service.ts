import {
    CREATABLE_AGENT_FLAVORS,
    GARDENER_DEFAULT_CADENCE_DAYS,
    assistantRepoKey,
    defaultGardenerName,
    isOwnedByWorkspaceUser,
    normalizeWorkspacePath,
    type GardenerConfig,
    type GardenerFinding,
    type GardenerReport,
    type GardenerRunResponse,
    type GardenerSpawnCardResponse
} from '@hapi/protocol'
import type { Pilot } from '../pilot'
import { GardenerConfigExistsError, type Store, type StoredTask } from '../store'
import type { SyncEngine } from '../sync/syncEngine'
import { discoverWorkspaceRepos } from '../sync/workspaceRepoDiscovery'
import { toTask } from '../web/routes/tasks'
import type { GuiRegressionCheckMeta, GuiRegressionCheckRunner } from './guiRegression'
import { scanRepositoryHygiene, type AstGrepRunner, type RawGardenerFinding } from './scanner'

/**
 * dugong 2.0 F11 Weekly Gardener service.
 *
 * Orchestrates opt-out auto-watching of active bound repositories, scheduled
 * and on-demand repository hygiene scans, week-over-week new/resolved finding
 * deltas against each repo's previous report, focused GUI regression repair
 * cards on new regressions, and on-demand worktree cleanup cards in `backlog`.
 */

const DAY_MS = 86_400_000
const DEFAULT_TICK_MS = 60_000
export const GARDENER_AUTO_WATCH_MAX_PER_USER = 10
export const GARDENER_AUTO_WATCH_RECENT_WINDOW_MS = 30 * DAY_MS
export const DEFAULT_AUTO_WATCH_INTERVAL_MS = 10 * 60_000
const GUI_REGRESSION_CARD_PREFIX = '[GUI 回归]'

export function isGardenerAutoWatchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    const raw = env.DUGONG_GARDENER_AUTO_WATCH?.trim().toLowerCase()
    if (!raw) return true
    return raw !== '0' && raw !== 'false' && raw !== 'off'
}

export type GuiRegressionFailureNotice = {
    config: GardenerConfig
    report: GardenerReport
    newFindings: GardenerFinding[]
    taskId: string | null
    reusedExistingTask: boolean
    target: string | null
    maintainer: string | null
}

export function hydrateGardenerReport(store: Store, namespace: string, report: GardenerReport): GardenerReport {
    return {
        ...report,
        findings: report.findings.map((finding) => {
            if (!finding.spawnedTaskId) return finding
            const task = store.tasks.getByNamespace(finding.spawnedTaskId, namespace)
            return {
                ...finding,
                spawnedSessionId: task?.currentSessionId ?? null
            }
        })
    }
}

export function diffGardenerFindings(
    rawFindings: readonly RawGardenerFinding[],
    previousReport: GardenerReport | null
): {
    findings: GardenerFinding[]
    newFindings: number
    resolvedFindings: number
} {
    const prevKeys = new Set((previousReport?.findings ?? []).map((item) => item.key))
    const nextKeys = new Set(rawFindings.map((item) => item.key))

    let newFindings = 0
    const findings: GardenerFinding[] = rawFindings.map((item) => {
        const isNew = !prevKeys.has(item.key)
        if (isNew) newFindings += 1
        return {
            ...item,
            screenshots: item.screenshots ?? [],
            trend: isNew ? 'new' : 'persisting',
            spawnedTaskId: null,
            spawnedSessionId: null
        }
    })

    let resolvedFindings = 0
    for (const prevKey of prevKeys) {
        if (!nextKeys.has(prevKey)) resolvedFindings += 1
    }

    return { findings, newFindings, resolvedFindings }
}

export function buildGardenerCleanupPrompt(
    config: GardenerConfig,
    findings: readonly GardenerFinding[]
): string {
    const lines = [
        `Weekly Gardener hygiene cleanup for ${config.name} (${config.workdir}).`,
        '',
        'Findings to address:'
    ]
    for (const finding of findings) {
        lines.push(`- [${finding.severity}] ${finding.title}: ${finding.detail}`)
        for (const sample of finding.samples.slice(0, 6)) {
            lines.push(`  - ${sample}`)
        }
    }
    const hasTestHygiene = findings.some((finding) => finding.check === 'test_hygiene')
    lines.push(
        '',
        'Workflow:',
        '1. Keep the change focused and small — one clean PR for these hygiene items only.',
        ...(hasTestHygiene ? [
            '2. Regression-guard safety for test hygiene: check git history (`fix:` / issue refs) before removing any test; never blindly delete concurrency, security, state-machine, or wire-contract regression guards.',
            '3. For `dead-exports`, verify no dynamic/external caller exists, then delete dead production code and tests together; for `bloated-files` / `fragmented-suites`, preserve all real behavioral invariants while hoisting shared fixtures/DSL and collapsing duplicate branches with `it.each`.',
            '4. Run typecheck and the affected test suites locally, open a pull request, and finish with `submit_handoff`.'
        ] : [
            '2. If fixing recurring anti-patterns or hardening memories, add or tighten a lint/ast-grep rule or repo guide alongside the cleanup.',
            '3. Run the relevant checks/tests locally and attach concrete evidence using `submit_handoff`.',
            '4. Open a pull request and finish with `submit_handoff`.'
        ])
    )
    return lines.join('\n')
}

export function buildGuiRegressionFixPrompt(
    config: GardenerConfig,
    findings: readonly GardenerFinding[],
    meta?: GuiRegressionCheckMeta | null
): string {
    const lines = [
        `GUI 回归修复任务：${config.name}（${config.workdir}）。`
    ]
    if (meta) {
        const parts = [`被测对象：${meta.targetName} (${meta.targetId})`]
        if (meta.repoSlug) parts.push(`仓库：${meta.repoSlug}`)
        if (meta.maintainer) parts.push(`维护人：${meta.maintainer}`)
        lines.push(parts.join(' · '))
    }

    lines.push('', '失败用例与报错摘要：')
    const screenshotPaths: string[] = []
    const seenShots = new Set<string>()
    let reproCommand = meta?.reproCommand ?? null

    for (const finding of findings) {
        lines.push(`- ${finding.title}`)
        lines.push(`  - Key: ${finding.key}`)
        lines.push(`  - 报错摘要：${finding.detail}`)
        for (const sample of finding.samples.slice(0, 6)) {
            if (!reproCommand && sample.startsWith('repro: ')) {
                reproCommand = sample.slice('repro: '.length).trim()
            }
            lines.push(`  - ${sample}`)
        }
        for (const shot of finding.screenshots ?? []) {
            if (!seenShots.has(shot.path)) {
                seenShots.add(shot.path)
                screenshotPaths.push(`${shot.label}: ${shot.path}`)
            }
        }
    }

    if (screenshotPaths.length > 0) {
        lines.push('', '失败截图路径：')
        for (const shotLine of screenshotPaths) {
            lines.push(`- ${shotLine}`)
        }
    }

    if (reproCommand) {
        lines.push(
            '',
            '隔离复现命令（严禁触碰 3006/3008 线上 hub 或覆盖外部回归套件默认 tests/report/）：',
            '```bash',
            reproCommand,
            '```'
        )
    }

    lines.push(
        '',
        '修复流程：',
        '1. 查看上方失败用例、报错摘要与失败截图，定位根因（确认是产品回归还是交互契约变化）。',
        '2. 保持改动聚焦，在独立 worktree 中完成修复并补充必要测试。',
        '3. 使用隔离的 QA_REPORT_ROOT 复跑回归验证通过，并提交 PR 与 `submit_handoff`。'
    )
    return lines.join('\n')
}

function buildGuiRegressionCardTitle(config: GardenerConfig, findings: readonly GardenerFinding[]): string {
    if (findings.length === 1) {
        return `${GUI_REGRESSION_CARD_PREFIX} ${config.name}: ${findings[0].title}`.slice(0, 120)
    }
    return `${GUI_REGRESSION_CARD_PREFIX} ${config.name}: ${findings.length} 个失败用例 (${findings[0]?.title ?? 'regression'})`.slice(0, 120)
}

function isOpenTask(task: StoredTask | null | undefined): task is StoredTask {
    return Boolean(task && task.archivedAt === null && task.column !== 'done')
}

function findOpenGuiRegressionTask(
    store: Store,
    namespace: string,
    config: GardenerConfig,
    previousReport: GardenerReport | null,
    newGuiFindings: readonly GardenerFinding[]
): StoredTask | null {
    const repoKey = assistantRepoKey(config.workdir) || config.workdir
    const openRepoTasks = store.tasks
        .list(namespace, { includeArchived: false })
        .filter((task) => isOpenTask(task) && (assistantRepoKey(task.workdir) || task.workdir) === repoKey)
    if (openRepoTasks.length === 0) return null

    const openById = new Map(openRepoTasks.map((task) => [task.id, task]))
    const newKeys = new Set(newGuiFindings.map((f) => f.key))

    // 1. Prefer an open task already linked from the previous report for the same finding or GUI regression check.
    if (previousReport) {
        for (const prev of previousReport.findings) {
            if (!prev.spawnedTaskId || !newKeys.has(prev.key)) continue
            const candidate = openById.get(prev.spawnedTaskId)
            if (candidate) return candidate
        }
        for (const prev of previousReport.findings) {
            if (prev.check !== 'gui_regression' || !prev.spawnedTaskId) continue
            const candidate = openById.get(prev.spawnedTaskId)
            if (candidate) return candidate
        }
    }

    // 2. Match an open task whose prompt explicitly references one of the failing finding keys.
    for (const task of openRepoTasks) {
        for (const key of newKeys) {
            if (task.prompt.includes(key)) return task
        }
    }

    // 3. Reuse any open `[GUI 回归]` task for the same repository so repeated scans do not spam cards.
    const existingGuiCard = openRepoTasks.find((task) => task.title.startsWith(GUI_REGRESSION_CARD_PREFIX))
    return existingGuiCard ?? null
}

function carryForwardOpenTaskLinks(
    store: Store,
    namespace: string,
    findings: GardenerFinding[],
    previousReport: GardenerReport | null
): GardenerFinding[] {
    if (!previousReport || findings.length === 0) return findings
    const prevTaskByKey = new Map<string, string>()
    for (const prev of previousReport.findings) {
        if (prev.spawnedTaskId) {
            prevTaskByKey.set(prev.key, prev.spawnedTaskId)
        }
    }
    if (prevTaskByKey.size === 0) return findings

    return findings.map((finding) => {
        if (finding.trend !== 'persisting' || finding.spawnedTaskId) return finding
        const prevTaskId = prevTaskByKey.get(finding.key)
        if (!prevTaskId) return finding
        const task = store.tasks.getByNamespace(prevTaskId, namespace)
        if (!isOpenTask(task)) return finding
        return {
            ...finding,
            spawnedTaskId: task.id,
            spawnedSessionId: task.currentSessionId
        }
    })
}

function summarizeReport(total: number, added: number, resolved: number): string {
    if (total === 0) {
        return resolved > 0 ? `Clean (-${resolved} resolved)` : 'Clean'
    }
    return `${total} finding(s) (+${added} new, -${resolved} resolved)`
}

export type GardenerServiceDeps = {
    store: Store
    pilot: Pilot
    pickDefaultMachineId: (namespace: string) => string | null
    onTaskChanged: (task: StoredTask) => void
    getSyncEngine?: () => Pick<SyncEngine, 'getOnlineMachinesByNamespace' | 'listMachineDirectory'> | null
    dataDir?: string
    dryRunMode?: boolean
    /** Enable opt-out auto-watching of active bound repositories (defaults to `DUGONG_GARDENER_AUTO_WATCH !== '0'`). */
    autoWatch?: boolean
    /** Minimum interval between auto-watch repo discovery passes inside `tick()` (ms). */
    autoWatchIntervalMs?: number
    /** Maximum new auto-watched repositories added per workspace user per discovery pass. */
    maxAutoWatchPerUser?: number
    /** Skip local filesystem probing in auto-watch discovery (primarily for tests). */
    disableLocalAutoWatchFs?: boolean
    runAstGrep?: AstGrepRunner
    astGrepBin?: string
    runGuiRegression?: GuiRegressionCheckRunner
    guiQaDir?: string | null
    guiQaEnv?: NodeJS.ProcessEnv
    notifyGuiRegressionFailure?: (notice: GuiRegressionFailureNotice) => Promise<void> | void
    /** Optional hook when a scan completes with newly discovered findings (all checks). */
    onReportCreated?: (notice: {
        config: GardenerConfig
        report: GardenerReport
        newGuiRegressionCount: number
    }) => void
    tickMs?: number
    now?: () => number
    log?: (message: string) => void
}

export class GardenerService {
    private readonly deps: GardenerServiceDeps
    private timer: ReturnType<typeof setInterval> | null = null
    private ticking = false
    private lastAutoWatchAt: number | null = null
    private readonly runningConfigIds = new Set<string>()

    constructor(deps: GardenerServiceDeps) {
        this.deps = deps
    }

    start(): void {
        if (!this.deps.pilot.enabled || this.timer) return
        this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? DEFAULT_TICK_MS)
        this.timer.unref?.()
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer)
        this.timer = null
    }

    private isAutoWatchEnabled(): boolean {
        if (this.deps.dryRunMode) return false
        return this.deps.autoWatch ?? isGardenerAutoWatchEnabled()
    }

    /**
     * Opt-out background discovery: auto-register active or directly bound Git
     * repositories for every active workspace member with read-only weekly defaults.
     * Any existing record (including `enabled: false`) is strictly preserved so
     * pausing a repository acts as a durable opt-out.
     */
    async syncAutoWatchConfigs(now = (this.deps.now ?? Date.now)()): Promise<GardenerConfig[]> {
        if (!this.deps.pilot.enabled || !this.isAutoWatchEnabled()) return []

        const maxPerUser = Math.max(1, this.deps.maxAutoWatchPerUser ?? GARDENER_AUTO_WATCH_MAX_PER_USER)
        const recentCutoff = now - GARDENER_AUTO_WATCH_RECENT_WINDOW_MS
        const users = this.deps.store.workspaceUsers.listAll()
        const tasksByNamespace = new Map<string, StoredTask[]>()
        const created: GardenerConfig[] = []

        for (const user of users) {
            if (!this.deps.pilot.includesUser(user)) continue
            if (user.paths.length === 0) continue

            try {
                let namespaceTasks = tasksByNamespace.get(user.namespace)
                if (!namespaceTasks) {
                    namespaceTasks = this.deps.store.tasks.list(user.namespace, { includeArchived: true })
                    tasksByNamespace.set(user.namespace, namespaceTasks)
                }

                const boundRoots = new Set(
                    user.paths.map((p) => normalizeWorkspacePath(p)).filter(Boolean)
                )
                const userTasks = namespaceTasks.filter((task) =>
                    isOwnedByWorkspaceUser([task.workdir, task.worktreePath], user.paths)
                )
                const activeTaskWorkdirs = new Set<string>()
                for (const task of userTasks) {
                    const normalizedWorkdir = normalizeWorkspacePath(task.workdir)
                    if (!normalizedWorkdir) continue
                    const isOpen = task.archivedAt === null && task.column !== 'done'
                    if (isOpen || task.updatedAt >= recentCutoff) {
                        activeTaskWorkdirs.add(normalizedWorkdir)
                    }
                }

                const discovered = await discoverWorkspaceRepos({
                    userPaths: user.paths,
                    tasks: userTasks,
                    namespace: user.namespace,
                    syncEngine: this.deps.getSyncEngine?.() ?? null,
                    sshConfigText: null,
                    disableLocalFs: this.deps.disableLocalAutoWatchFs
                })

                const existingConfigs = this.deps.store.gardener.listForUser(user.namespace, user.id)
                const existingWorkdirs = new Set(
                    existingConfigs.map((cfg) => normalizeWorkspacePath(cfg.workdir))
                )

                let addedForUser = 0
                for (const repo of discovered) {
                    if (addedForUser >= maxPerUser) break
                    const normalizedWorkdir = normalizeWorkspacePath(repo.workdir)
                    if (!normalizedWorkdir) continue
                    // Only auto-watch repos with recent/open task activity or bound directly as a workspace path.
                    if (!boundRoots.has(normalizedWorkdir) && !activeTaskWorkdirs.has(normalizedWorkdir)) {
                        continue
                    }
                    // Strictly respect any existing row, especially `enabled === false` opt-outs.
                    if (existingWorkdirs.has(normalizedWorkdir)) {
                        continue
                    }

                    try {
                        const cfg = this.deps.store.gardener.create({
                            namespace: user.namespace,
                            workspaceUserId: user.id,
                            name: repo.name || defaultGardenerName(repo.workdir),
                            workdir: repo.workdir,
                            machineId: repo.machineId ?? null,
                            spawn: { flavor: CREATABLE_AGENT_FLAVORS[0] },
                            enabled: true,
                            cadenceDays: GARDENER_DEFAULT_CADENCE_DAYS,
                            autoCreateCards: false,
                            createdAt: now
                        })
                        existingWorkdirs.add(normalizedWorkdir)
                        addedForUser += 1
                        created.push(cfg)
                    } catch (error) {
                        if (error instanceof GardenerConfigExistsError) {
                            existingWorkdirs.add(normalizedWorkdir)
                            continue
                        }
                        throw error
                    }
                }
            } catch (error) {
                this.deps.log?.(
                    `[gardener] auto-watch discovery failed for ${user.namespace}/${user.id}: ${
                        error instanceof Error ? error.message : String(error)
                    }`
                )
            }
        }

        return created
    }

    async tick(): Promise<void> {
        const now = (this.deps.now ?? Date.now)()
        if (!this.deps.pilot.enabled || this.ticking) return
        this.ticking = true
        try {
            if (this.isAutoWatchEnabled()) {
                const intervalMs = this.deps.autoWatchIntervalMs ?? DEFAULT_AUTO_WATCH_INTERVAL_MS
                if (this.lastAutoWatchAt === null || now - this.lastAutoWatchAt >= intervalMs) {
                    this.lastAutoWatchAt = now
                    await this.syncAutoWatchConfigs(now)
                }
            }
            const enabled = this.deps.store.gardener.listAllEnabled()
            for (const config of enabled) {
                const cadenceMs = config.cadenceDays * DAY_MS
                if (config.lastRunAt !== null && now - config.lastRunAt < cadenceMs) continue
                const user = this.deps.store.workspaceUsers.get(config.workspaceUserId, config.namespace)
                if (!user || !this.deps.pilot.includesUser(user)) continue
                await this.runScan(config.id, config.namespace, { scheduled: true })
            }
        } finally {
            this.ticking = false
        }
    }

    async runScan(
        configId: string,
        namespace: string,
        options?: { scheduled?: boolean }
    ): Promise<GardenerRunResponse | null> {
        const initial = this.deps.store.gardener.get(configId, namespace)
        if (!initial) return null

        if (this.runningConfigIds.has(configId)) {
            const latest = this.deps.store.gardener.getLatestReport(configId)
            if (latest) {
                return {
                    config: initial,
                    report: hydrateGardenerReport(this.deps.store, namespace, latest),
                    autoSpawnedTaskId: null
                }
            }
            return null
        }

        this.runningConfigIds.add(configId)
        try {
            const now = (this.deps.now ?? Date.now)()
            const config = this.deps.store.gardener.get(configId, namespace)
            if (!config) return null
            const previous = this.deps.store.gardener.getLatestReport(config.id)

            let report: GardenerReport
            let runError: string | null = null
            let guiMeta: GuiRegressionCheckMeta | null = null
            try {
                const scanned = await scanRepositoryHygiene({
                    store: this.deps.store,
                    namespace,
                    workspaceUserId: config.workspaceUserId,
                    workdir: config.workdir,
                    configId: config.id,
                    dataDir: this.deps.dataDir,
                    dryRunMode: this.deps.dryRunMode,
                    astGrepBin: this.deps.astGrepBin,
                    runAstGrep: this.deps.runAstGrep,
                    runGuiRegression: this.deps.runGuiRegression,
                    guiQaDir: this.deps.guiQaDir,
                    guiQaEnv: this.deps.guiQaEnv,
                    now
                })
                guiMeta = scanned.guiRegressionMeta
                const diffed = diffGardenerFindings(scanned.findings, previous)
                const linkedFindings = carryForwardOpenTaskLinks(
                    this.deps.store,
                    namespace,
                    diffed.findings,
                    previous
                )
                report = this.deps.store.gardener.insertReport({
                    configId: config.id,
                    namespace,
                    workdir: config.workdir,
                    status: 'ok',
                    summary: summarizeReport(linkedFindings.length, diffed.newFindings, diffed.resolvedFindings),
                    totalFindings: linkedFindings.length,
                    newFindings: diffed.newFindings,
                    resolvedFindings: diffed.resolvedFindings,
                    checks: scanned.checks,
                    findings: linkedFindings,
                    createdAt: now
                })
            } catch (error) {
                runError = error instanceof Error ? error.message : String(error)
                report = this.deps.store.gardener.insertReport({
                    configId: config.id,
                    namespace,
                    workdir: config.workdir,
                    status: 'error',
                    summary: runError,
                    totalFindings: 0,
                    newFindings: 0,
                    resolvedFindings: 0,
                    checks: [],
                    findings: [],
                    createdAt: now
                })
            }

            const updatedConfig = this.deps.store.gardener.recordRunResult(config.id, namespace, {
                runAt: now,
                error: runError
            }) ?? config

            let autoSpawnedTaskId: string | null = null

            // Quiet by default: only brand-new `gui_regression` failures auto-link/create a repair card and notify.
            if (runError === null) {
                const newGuiFindings = report.findings.filter(
                    (item) => item.check === 'gui_regression' && item.trend === 'new'
                )
                if (newGuiFindings.length > 0) {
                    const existingTask = findOpenGuiRegressionTask(
                        this.deps.store,
                        namespace,
                        updatedConfig,
                        previous,
                        newGuiFindings
                    )
                    let linkedTaskId: string | null = null
                    let reusedExistingTask = false

                    if (existingTask) {
                        reusedExistingTask = true
                        linkedTaskId = existingTask.id
                        report = this.linkFindingsToTask(updatedConfig, report, newGuiFindings, existingTask)
                    } else {
                        const spawned = this.createCardForFindings(updatedConfig, report, newGuiFindings, guiMeta)
                        if (spawned) {
                            autoSpawnedTaskId = spawned.task.id
                            linkedTaskId = spawned.task.id
                            report = spawned.report
                        }
                    }

                    if (!this.deps.dryRunMode && this.deps.notifyGuiRegressionFailure) {
                        const hydratedForNotice = hydrateGardenerReport(this.deps.store, namespace, report)
                        const notifiedFindings = hydratedForNotice.findings.filter(
                            (item) => item.check === 'gui_regression' && item.trend === 'new'
                        )
                        try {
                            await this.deps.notifyGuiRegressionFailure({
                                config: updatedConfig,
                                report: hydratedForNotice,
                                newFindings: notifiedFindings,
                                taskId: linkedTaskId,
                                reusedExistingTask,
                                target: guiMeta?.targetId ?? null,
                                maintainer: guiMeta?.maintainer ?? null
                            })
                        } catch (error) {
                            this.deps.log?.(
                                `[gardener] GUI regression notification failed: ${error instanceof Error ? error.message : String(error)}`
                            )
                        }
                    }
                }
            }

            if (
                runError === null
                && config.autoCreateCards
                && report.newFindings > 0
                && (options?.scheduled === true || report.newFindings > 0)
            ) {
                const newOnly = report.findings.filter((item) => item.trend === 'new' && !item.spawnedTaskId)
                if (newOnly.length > 0) {
                    const spawned = this.createCardForFindings(updatedConfig, report, newOnly, guiMeta)
                    if (spawned) {
                        autoSpawnedTaskId ??= spawned.task.id
                        report = spawned.report
                    }
                }
            }

            if (runError === null && report.newFindings > 0 && this.deps.onReportCreated) {
                const newGuiRegressionCount = report.findings.filter(
                    (item) => item.check === 'gui_regression' && item.trend === 'new'
                ).length
                try {
                    this.deps.onReportCreated({
                        config: updatedConfig,
                        report: hydrateGardenerReport(this.deps.store, namespace, report),
                        newGuiRegressionCount
                    })
                } catch (error) {
                    this.deps.log?.(
                        `[gardener] onReportCreated hook failed: ${error instanceof Error ? error.message : String(error)}`
                    )
                }
            }

            return {
                config: updatedConfig,
                report: hydrateGardenerReport(this.deps.store, namespace, report),
                autoSpawnedTaskId
            }
        } finally {
            this.runningConfigIds.delete(configId)
        }
    }

    spawnCleanupCard(
        reportId: string,
        namespace: string,
        findingKey?: string | null
    ): { outcome: 'ok'; value: GardenerSpawnCardResponse } | { outcome: 'not-found' } | { outcome: 'empty'; message: string } {
        const report = this.deps.store.gardener.getReport(reportId, namespace)
        if (!report) return { outcome: 'not-found' }
        const config = this.deps.store.gardener.get(report.configId, namespace)
        if (!config) return { outcome: 'not-found' }

        const targets = findingKey
            ? report.findings.filter((item) => item.key === findingKey)
            : report.findings.filter((item) => !item.spawnedTaskId)
        if (targets.length === 0) {
            return {
                outcome: 'empty',
                message: findingKey
                    ? 'Finding was not found in this report'
                    : 'All findings in this report already have cleanup cards'
            }
        }

        const spawned = this.createCardForFindings(config, report, targets)
        if (!spawned) {
            return { outcome: 'empty', message: 'Could not serialize created cleanup task' }
        }
        return { outcome: 'ok', value: spawned }
    }

    private linkFindingsToTask(
        config: GardenerConfig,
        report: GardenerReport,
        targets: readonly GardenerFinding[],
        task: StoredTask
    ): GardenerReport {
        const targetKeys = new Set(targets.map((item) => item.key))
        const updatedFindings = report.findings.map((item) =>
            targetKeys.has(item.key)
                ? { ...item, spawnedTaskId: task.id, spawnedSessionId: task.currentSessionId }
                : item
        )
        return this.deps.store.gardener.updateReportFindings(report.id, config.namespace, updatedFindings)
            ?? { ...report, findings: updatedFindings }
    }

    private createCardForFindings(
        config: GardenerConfig,
        report: GardenerReport,
        targets: readonly GardenerFinding[],
        guiMeta?: GuiRegressionCheckMeta | null
    ): GardenerSpawnCardResponse | null {
        const isGuiOnly = targets.length > 0 && targets.every((item) => item.check === 'gui_regression')
        const title = isGuiOnly
            ? buildGuiRegressionCardTitle(config, targets)
            : targets.length === 1
                ? `[Gardener] ${config.name}: ${targets[0].title}`.slice(0, 120)
                : `[Gardener] ${config.name}: ${targets.length} hygiene item(s)`.slice(0, 120)
        const prompt = isGuiOnly
            ? buildGuiRegressionFixPrompt(config, targets, guiMeta)
            : buildGardenerCleanupPrompt(config, targets)
        const machineId = config.machineId ?? this.deps.pickDefaultMachineId(config.namespace)

        const created = this.deps.store.tasks.create({
            namespace: config.namespace,
            title,
            prompt,
            workdir: config.workdir,
            machineId,
            column: 'backlog',
            isolation: 'worktree',
            spawn: config.spawn
        })
        const task = toTask(created)
        if (!task) return null

        const updatedReport = this.linkFindingsToTask(config, report, targets, created)

        this.deps.onTaskChanged(created)
        return {
            task,
            report: hydrateGardenerReport(this.deps.store, config.namespace, updatedReport)
        }
    }
}
