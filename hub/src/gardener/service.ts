import type {
    GardenerConfig,
    GardenerFinding,
    GardenerReport,
    GardenerRunResponse,
    GardenerSpawnCardResponse
} from '@hapi/protocol'
import type { Pilot } from '../pilot'
import type { Store, StoredTask } from '../store'
import { toTask } from '../web/routes/tasks'
import { scanRepositoryHygiene, type AstGrepRunner, type RawGardenerFinding } from './scanner'

/**
 * dugong 2.0 F11 Weekly Gardener service.
 *
 * Orchestrates scheduled and on-demand repository hygiene scans, computes
 * week-over-week new/resolved finding deltas against each repo's previous
 * report, and opens focused worktree cleanup cards in `backlog`.
 */

const DAY_MS = 86_400_000
const DEFAULT_TICK_MS = 60_000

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
    lines.push(
        '',
        'Workflow:',
        '1. Keep the change focused and small — one clean PR for these hygiene items only.',
        '2. If fixing recurring anti-patterns or hardening memories, add or tighten a lint/ast-grep rule or repo guide alongside the cleanup.',
        '3. Run the relevant checks/tests locally and attach concrete evidence using `attach_evidence`.',
        '4. Open a pull request and finish with `submit_handoff`.'
    )
    return lines.join('\n')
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
    runAstGrep?: AstGrepRunner
    astGrepBin?: string
    tickMs?: number
    now?: () => number
    log?: (message: string) => void
}

export class GardenerService {
    private readonly deps: GardenerServiceDeps
    private timer: ReturnType<typeof setInterval> | null = null
    private ticking = false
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

    async tick(): Promise<void> {
        const now = (this.deps.now ?? Date.now)()
        if (!this.deps.pilot.enabled || this.ticking) return
        this.ticking = true
        try {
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
            try {
                const scanned = await scanRepositoryHygiene({
                    store: this.deps.store,
                    namespace,
                    workspaceUserId: config.workspaceUserId,
                    workdir: config.workdir,
                    astGrepBin: this.deps.astGrepBin,
                    runAstGrep: this.deps.runAstGrep,
                    now
                })
                const diffed = diffGardenerFindings(scanned.findings, previous)
                report = this.deps.store.gardener.insertReport({
                    configId: config.id,
                    namespace,
                    workdir: config.workdir,
                    status: 'ok',
                    summary: summarizeReport(diffed.findings.length, diffed.newFindings, diffed.resolvedFindings),
                    totalFindings: diffed.findings.length,
                    newFindings: diffed.newFindings,
                    resolvedFindings: diffed.resolvedFindings,
                    checks: scanned.checks,
                    findings: diffed.findings,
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
            if (
                runError === null
                && config.autoCreateCards
                && report.newFindings > 0
                && (options?.scheduled === true || report.newFindings > 0)
            ) {
                const newOnly = report.findings.filter((item) => item.trend === 'new')
                if (newOnly.length > 0) {
                    const spawned = this.createCardForFindings(updatedConfig, report, newOnly)
                    if (spawned) {
                        autoSpawnedTaskId = spawned.task.id
                        report = spawned.report
                    }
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

    private createCardForFindings(
        config: GardenerConfig,
        report: GardenerReport,
        targets: readonly GardenerFinding[]
    ): GardenerSpawnCardResponse | null {
        const title = targets.length === 1
            ? `[Gardener] ${config.name}: ${targets[0].title}`.slice(0, 120)
            : `[Gardener] ${config.name}: ${targets.length} hygiene item(s)`.slice(0, 120)
        const prompt = buildGardenerCleanupPrompt(config, targets)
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

        const targetKeys = new Set(targets.map((item) => item.key))
        const updatedFindings = report.findings.map((item) =>
            targetKeys.has(item.key)
                ? { ...item, spawnedTaskId: created.id, spawnedSessionId: created.currentSessionId }
                : item
        )
        const updatedReport = this.deps.store.gardener.updateReportFindings(report.id, config.namespace, updatedFindings)
            ?? { ...report, findings: updatedFindings }

        this.deps.onTaskChanged(created)
        return {
            task,
            report: hydrateGardenerReport(this.deps.store, config.namespace, updatedReport)
        }
    }
}
