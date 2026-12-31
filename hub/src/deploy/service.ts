import { DEPLOY_RUN_ACTIVE, type DeployPull, type DeployRunListResponse, type DeployScope, type TaskPullRequest } from '@hapi/protocol'
import { DEPLOY_ACTOR, type BugReportUpdate } from '../bugReports/notify'

export { DEPLOY_ACTOR }
import { GIT_HOST_OWNER_NAMESPACE, parseGitRemote } from '../gitHost'
import type { PushPayload } from '../push/pushService'
import type { Store, StoredBugReport, StoredTask } from '../store'
import { toDeployRun, type StoredDeployRun } from '../store/deployRunStore'
import { readStoredPull } from '../sync/taskReview'

/**
 * One-tap deploys (design §4, level 3), the hub's half. Every few minutes it
 * looks for fix pull requests an admin merged and starts a check run; the
 * runs themselves happen in a separate process (`deploy-run`). This side
 * follows the runs in the database and acts on what they reach: asks admins
 * to deploy, tells reporters it is live, sends a rolled-back fix back to its
 * card.
 */

/** Resolve `<host>/<owner>/<repo>` from `repoDir`'s `origin` remote, or null if unreadable. */
export function resolveDeployRepoSlug(repoDir: string): string | null {
    try {
        const result = Bun.spawnSync(['git', '-C', repoDir, 'remote', 'get-url', 'origin'], {
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'ignore'
        })
        if (result.exitCode !== 0) return null
        const url = new TextDecoder().decode(result.stdout).trim()
        const parsed = parseGitRemote(url)
        return parsed ? `${parsed.host.toLowerCase()}/${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}` : null
    } catch {
        return null
    }
}

const DISCOVER_MS = 5 * 60_000
const SYNC_MS = 15_000
/** A run that has not written anything for this long, with its unit gone, died. */
const STALE_MS = 2 * 60_000

export type DeployPhase = 'check' | 'deploy'
export type LaunchOptions = { autoDeploy?: boolean; force?: boolean }
export type LaunchResult = { ok: true } | { ok: false; message: string }
export type MergePullResult = { ok: true; pull: DeployPull } | { ok: false; error: string }

export type DeployServiceDeps = {
    store: Store
    /** Normalized `<host>/<owner>/<repo>` deployed by this hub, e.g. `github.com/ykz9527/dugong`. */
    repoSlug?: string | null
    /** Re-read a fix card's pull request from the forge. */
    refreshPull: (taskId: string) => Promise<TaskPullRequest | null>
    /** Optional one-click squash-merge for an admin deploying an open report PR. */
    mergePull?: (taskId: string) => Promise<MergePullResult>
    /** Optional check for whether a merged PR commit is already included in the live hub build. */
    isCommitLive?: (commitSha: string) => Promise<boolean>
    /** Optional ancestry check (`ancestor` reachable from `descendant`) for superseding older failed runs. */
    isAncestor?: (descendantCommit: string, ancestorCommit: string) => Promise<boolean>
    /** Optional handler to create & start an agent task investigating a failed or rolled-back deploy run. */
    investigateFailure?: (input: {
        run: StoredDeployRun
        title: string
        prompt: string
    }) => Promise<{ ok: true; taskId: string; sessionId: string | null } | { ok: false; status?: 409 | 500 | 503; error: string }>
    launch: (runId: string, phase: DeployPhase, options?: LaunchOptions) => Promise<LaunchResult>
    isRunning: (runId: string, phase: DeployPhase) => Promise<boolean>
    /** Remove the build a run left behind. */
    cleanup: (run: StoredDeployRun) => Promise<void>
    onReportUpdated: (report: StoredBugReport, update: BugReportUpdate) => void
    /** Optional hook when any deploy run is created or changes state (drives SSE refresh). */
    onChanged?: () => void
    /** Optional hook when a deploy run enters ready / done / failed / rolled_back. */
    onStateChanged?: (run: StoredDeployRun) => void
    /** Optional hook to stop any lingering agent session when a deployed fix card is archived. */
    retireTaskSession?: (task: StoredTask) => Promise<void> | void
    /** Optional hook when a deployed fix card is settled so SSE clients refresh immediately. */
    onTaskChanged?: (task: StoredTask) => void
    notifyAdmins: (payload: PushPayload) => Promise<void>
    sendToTask: (taskId: string, text: string) => Promise<void>
    now?: () => number
}

export type DeployActionResult = { ok: true; run: StoredDeployRun } | { ok: false; status: 404 | 409 | 500; error: string }

export type StartCheckForPullResult =
    | { ok: true; queued?: false; run: StoredDeployRun }
    | { ok: true; queued: true; blockingRun: StoredDeployRun; pendingCount: number; message: string }
    | { ok: false; status: 404 | 409 | 500; error: string }

export type DeployInvestigateResult =
    | { ok: true; run: StoredDeployRun; taskId: string; sessionId: string | null }
    | { ok: false; status: 404 | 409 | 500 | 503; error: string }

export type DeployReportResult =
    | { ok: true; report: StoredBugReport; run: StoredDeployRun | null; alreadyLive?: boolean }
    | { ok: false; status: 404 | 409 | 500; error: string }

const DEPLOYED_NOTES: Record<DeployScope, string> = {
    web: '刷新页面后生效',
    hub: '刷新页面后生效',
    cli: '新开的会话生效，正在跑的会话重启后生效'
}

const BUSY_STATUS_LABELS: Partial<Record<StoredDeployRun['status'], string>> = {
    ready: '待确认部署',
    checking: '检查中',
    deploying: '部署中',
    watching: '上线观测中'
}

function pullsLabel(run: StoredDeployRun): string {
    return run.pulls.map((pull) => `#${pull.number}`).join('、') || '（无 PR）'
}

function busyDeployError(busy: StoredDeployRun): string {
    const state = BUSY_STATUS_LABELS[busy.status] ?? busy.status
    return busy.pulls.length > 0
        ? `已有一次部署待处理（${pullsLabel(busy)}，${state}）`
        : `已有一次部署待处理（${state}）`
}

function queuedDeployMessage(busy: StoredDeployRun, pendingCount: number): string {
    const state = BUSY_STATUS_LABELS[busy.status] ?? busy.status
    const current = busy.pulls.length > 0 ? `${pullsLabel(busy)}，${state}` : state
    const queueNote = pendingCount > 1 ? `（当前队列共 ${pendingCount} 个 PR）` : ''
    return `当前部署正在进行（${current}），已加入待部署队列${queueNote}，结束后将自动合并补查`
}

function pausedQueuedDeployMessage(rolledBack: StoredDeployRun, pendingCount: number): string {
    const current = rolledBack.pulls.length > 0 ? `${pullsLabel(rolledBack)} 已回滚` : '上次部署已回滚'
    const queueNote = pendingCount > 1 ? `（当前队列共 ${pendingCount} 个 PR）` : ''
    return `自动部署因回滚已暂停（${current}），已加入待部署队列${queueNote}，待人工恢复检查后将一并打包`
}

function firstLine(text: string | null): string {
    return (text ?? '').split('\n')[0].slice(0, 120)
}

/** Move a deployed bug report's fix card to `done`, settle any lingering run, and archive it. */
export function settleDeployedFixTask(
    store: Store,
    taskId: string | null | undefined,
    options?: {
        retireSession?: (task: StoredTask) => Promise<void> | void
        onTaskChanged?: (task: StoredTask) => void
    }
): boolean {
    if (!taskId) return false
    let task = store.tasks.get(taskId)
    if (!task) return false
    let changed = false
    const activeRun = store.tasks.getActiveRun(task.id)
    if (activeRun) {
        const finished = store.tasks.finishRun(activeRun.id, { status: 'succeeded' })
        if (finished.outcome === 'finished' && finished.task) {
            task = finished.task
        }
        changed = true
    }
    if (task.column !== 'done') {
        task = store.tasks.move(task.id, task.namespace, 'done') ?? task
        changed = true
    }
    if (task.archivedAt === null) {
        if (store.taskSchedules.get(task.id, task.namespace)?.enabled) {
            store.taskSchedules.pause(task.id, 'archived')
        }
        task = store.tasks.archive(task.id, task.namespace) ?? task
        changed = true
    }
    if (changed) {
        const latest = store.tasks.get(task.id) ?? task
        void Promise.resolve(options?.retireSession?.(latest)).catch((error) => {
            console.warn(`[deploy] Failed to retire session for fix card ${latest.id}:`, error)
        })
        options?.onTaskChanged?.(latest)
    }
    return changed
}

export function buildRollbackMessage(reason: string): string {
    return [
        'Your fix was merged and deployed, then rolled back: the programs misbehaved after the swap.',
        '',
        'What the deploy watch saw:',
        reason,
        '',
        'The old programs are live again. Find out whether your change caused this. If it did: merge the current main into your branch, fix it, run the checks, commit, and report `fixed` again (a new pull request is opened from the same branch). If it is unrelated to your change, report `needs_human` and say why.'
    ].join('\n')
}

export class DeployService {
    private discoverTimer: ReturnType<typeof setInterval> | null = null
    private syncTimer: ReturnType<typeof setInterval> | null = null
    private syncing: Promise<void> | null = null
    private syncAgain = false
    private discovering: Promise<unknown> | null = null
    private pendingLock: Promise<unknown> | null = null

    constructor(private readonly deps: DeployServiceDeps) {}

    start(): void {
        if (this.discoverTimer) return
        void this.reconcileDeployed()
            .catch((error) => console.warn('[deploy] Reconcile failed:', error))
            .finally(() => void this.sync())
        this.discoverTimer = setInterval(() => void this.discover(false), DISCOVER_MS)
        this.syncTimer = setInterval(() => void this.sync(), SYNC_MS)
    }

    stop(): void {
        if (this.discoverTimer) clearInterval(this.discoverTimer)
        if (this.syncTimer) clearInterval(this.syncTimer)
        this.discoverTimer = null
        this.syncTimer = null
    }

    private now(): number {
        return this.deps.now?.() ?? Date.now()
    }

    private pausedRun(): StoredDeployRun | null {
        const latest = this.deps.store.deployRuns.listRecent(1)[0]
        return latest?.status === 'rolled_back' ? latest : null
    }

    /** A rollback pauses automatic checks until an admin starts one by hand. */
    paused(): boolean {
        return this.pausedRun() !== null
    }

    list(): DeployRunListResponse {
        const runs = this.deps.store.deployRuns.listRecent(10).map(toDeployRun)
        const pendingPulls = this.deps.store.deployRuns.listPendingPulls()
        const needsHydration = runs.some((run) =>
            run.pulls.some((pull) => !pull.taskTitle && !pull.title && !pull.sessionId)
        ) || pendingPulls.some((pull) => !pull.taskTitle && !pull.title && !pull.sessionId)
        if (!needsHydration) {
            return {
                configured: true,
                paused: this.paused(),
                runs,
                ...(pendingPulls.length > 0 ? { pendingPulls } : {})
            }
        }
        const taskByPrUrl = new Map<string, { task: StoredTask; prTitle: string | null }>()
        for (const task of this.deps.store.tasks.list(GIT_HOST_OWNER_NAMESPACE, { includeArchived: true })) {
            const pr = readStoredPull(task)
            if (pr?.url) taskByPrUrl.set(pr.url, { task, prTitle: pr.title ?? null })
        }
        const hydratePull = (pull: DeployPull, fallbackTaskTitle: string | null = null): DeployPull => {
            const matched = taskByPrUrl.get(pull.url)
            return {
                ...pull,
                title: pull.title ?? matched?.prTitle ?? null,
                taskTitle: pull.taskTitle ?? matched?.task.title ?? fallbackTaskTitle,
                sessionId: pull.sessionId ?? matched?.task.currentSessionId ?? null
            }
        }
        const hydrated = runs.map((run) => {
            const fallbackReportText = run.reportIds.length > 0
                ? this.deps.store.bugReports.get(run.reportIds[0])?.text?.slice(0, 80) ?? null
                : null
            return {
                ...run,
                pulls: run.pulls.map((pull) => hydratePull(pull, fallbackReportText))
            }
        })
        const hydratedPending = pendingPulls.map((pull) => hydratePull(pull))
        return {
            configured: true,
            paused: this.paused(),
            runs: hydrated,
            ...(hydratedPending.length > 0 ? { pendingPulls: hydratedPending } : {})
        }
    }

    /** True when `pullUrl` points at the exact repository this deploy config builds and swaps. */
    matchesPullUrl(pullUrl: string | null | undefined): boolean {
        const expected = this.deps.repoSlug?.trim().toLowerCase()
        if (!expected || !pullUrl) return false
        try {
            const parsed = new URL(pullUrl)
            const segments = parsed.pathname.split('/').filter(Boolean)
            const pullIndex = segments.indexOf('pull')
            if (pullIndex < 2) return false
            const owner = segments.slice(0, pullIndex - 1).join('/')
            const repo = segments[pullIndex - 1]
            return `${parsed.hostname.toLowerCase()}/${owner.toLowerCase()}/${repo.toLowerCase()}` === expected
        } catch {
            return false
        }
    }

    private async withPendingLock<T>(fn: () => Promise<T>): Promise<T> {
        while (this.pendingLock) {
            await this.pendingLock.catch(() => {})
        }
        const work = fn()
        this.pendingLock = work
        try {
            return await work
        } finally {
            if (this.pendingLock === work) this.pendingLock = null
        }
    }

    private async filterPendingPulls(pending: readonly DeployPull[]): Promise<{ toDeploy: DeployPull[]; alreadyLive: DeployPull[] }> {
        if (!this.deps.isCommitLive || pending.length === 0) {
            return { toDeploy: [...pending], alreadyLive: [] }
        }
        const toDeploy: DeployPull[] = []
        const alreadyLive: DeployPull[] = []
        for (const pull of pending) {
            const live = await this.deps.isCommitLive(pull.mergeCommit).catch(() => false)
            if (live) alreadyLive.push(pull)
            else toDeploy.push(pull)
        }
        return { toDeploy, alreadyLive }
    }

    /**
     * Drain durably queued merged PRs into a single batched deploy check run once
     * the deploy channel is idle and not paused by a rollback.
     */
    private async drainPendingPulls(options?: { allowWhenPaused?: boolean; fromSync?: boolean }): Promise<StoredDeployRun | null> {
        const { store } = this.deps
        const reserved = await this.withPendingLock(async (): Promise<{ run: StoredDeployRun | null; clearedLive: boolean }> => {
            if (this.busy()) return { run: null, clearedLive: false }
            if (!options?.allowWhenPaused && this.paused()) return { run: null, clearedLive: false }
            const pending = store.deployRuns.listPendingPulls()
            if (pending.length === 0) return { run: null, clearedLive: false }

            const { toDeploy, alreadyLive } = await this.filterPendingPulls(pending)
            if (alreadyLive.length > 0) {
                store.deployRuns.removePendingPullsMatching(alreadyLive)
                console.log(`[deploy] Skipped ${alreadyLive.length} queued PR(s) already live: ${alreadyLive.map((p) => `#${p.number}`).join('、')}`)
            }
            if (toDeploy.length === 0) {
                return { run: null, clearedLive: alreadyLive.length > 0 }
            }
            // Re-check synchronously right before creating the run: another run could have started while checking isCommitLive.
            if (this.busy() || (!options?.allowWhenPaused && this.paused())) {
                return { run: null, clearedLive: alreadyLive.length > 0 }
            }
            const run = store.deployRuns.create({ reportIds: [], pulls: toDeploy }, this.now())
            store.deployRuns.removePendingPullsMatching(toDeploy)
            console.log(`[deploy] Drained ${toDeploy.length} queued PR(s) into run ${run.id} (${pullsLabel(run)})`)
            return { run, clearedLive: alreadyLive.length > 0 }
        })

        if (!reserved.run) {
            if (reserved.clearedLive) this.deps.onChanged?.()
            return null
        }

        const run = reserved.run
        const launched = await this.deps.launch(run.id, 'check')
        if (!launched.ok) {
            const error = `没能启动部署进程：${launched.message}`
            store.deployRuns.transition(run.id, ['checking'], 'failed', error, this.now())
            this.deps.onChanged?.()
            if (options?.fromSync) this.syncAgain = true
            else void this.sync()
            return store.deployRuns.get(run.id) ?? run
        }
        this.deps.onChanged?.()
        if (!options?.fromSync) void this.sync()
        return store.deployRuns.get(run.id) ?? run
    }

    /** Start a deploy check run for a merged PR, or durably queue it when another deploy is busy. */
    async startCheckForPull(pull: DeployPull): Promise<StartCheckForPullResult> {
        const notifySkipped = async (error: string) => {
            await this.deps.notifyAdmins({
                title: `#${pull.number} 已合并，未启动部署`,
                body: `${error}。点开去部署页处理。`,
                tag: `deploy-skipped-${pull.number}`,
                data: { type: 'deploy', url: '/console/reports' }
            }).catch((err) => console.warn('[deploy] Admin push failed:', err))
        }

        if (!this.matchesPullUrl(pull.url)) {
            const error = '该 PR 不属于当前部署配置对应的仓库'
            await notifySkipped(error)
            return { ok: false, status: 409, error }
        }
        const { store } = this.deps
        const reserved = await this.withPendingLock(async (): Promise<
            | { kind: 'existing'; run: StoredDeployRun }
            | { kind: 'queued'; blockingRun: StoredDeployRun; pendingCount: number; message: string }
            | { kind: 'created'; run: StoredDeployRun }
        > => {
            const enqueueBehind = (busy: StoredDeployRun) => {
                if (busy.pulls.some((entry) => entry.url === pull.url && entry.mergeCommit === pull.mergeCommit)) {
                    return { kind: 'existing' as const, run: busy }
                }
                store.deployRuns.enqueuePendingPull(pull, this.now())
                const pendingCount = store.deployRuns.countPendingPulls()
                const message = queuedDeployMessage(busy, pendingCount)
                console.log(`[deploy] Queued PR #${pull.number} behind busy run ${busy.id} (${busy.status}); pending=${pendingCount}`)
                return { kind: 'queued' as const, blockingRun: busy, pendingCount, message }
            }

            const enqueueWhilePaused = (rolledBack: StoredDeployRun) => {
                store.deployRuns.enqueuePendingPull(pull, this.now())
                const pendingCount = store.deployRuns.countPendingPulls()
                const message = pausedQueuedDeployMessage(rolledBack, pendingCount)
                console.log(`[deploy] Queued PR #${pull.number} while auto-deploy paused by rollback ${rolledBack.id}; pending=${pendingCount}`)
                return { kind: 'queued' as const, blockingRun: rolledBack, pendingCount, message }
            }

            const busy = this.busy()
            if (busy) return enqueueBehind(busy)
            const rolledBack = this.pausedRun()
            if (rolledBack) return enqueueWhilePaused(rolledBack)

            const existingPending = store.deployRuns.listPendingPulls()
            let combined: DeployPull[] = [pull]
            let consumedPending: DeployPull[] = []
            if (existingPending.length > 0) {
                const { toDeploy, alreadyLive } = await this.filterPendingPulls(existingPending)
                if (alreadyLive.length > 0) {
                    store.deployRuns.removePendingPullsMatching(alreadyLive)
                }
                const busyAfterFilter = this.busy()
                if (busyAfterFilter) return enqueueBehind(busyAfterFilter)
                const rolledBackAfterFilter = this.pausedRun()
                if (rolledBackAfterFilter) return enqueueWhilePaused(rolledBackAfterFilter)
                const byUrl = new Map<string, DeployPull>()
                for (const entry of toDeploy) byUrl.set(entry.url, entry)
                const prev = byUrl.get(pull.url)
                byUrl.set(pull.url, {
                    ...pull,
                    title: pull.title ?? prev?.title ?? null,
                    taskTitle: pull.taskTitle ?? prev?.taskTitle ?? null,
                    sessionId: pull.sessionId ?? prev?.sessionId ?? null
                })
                combined = [...byUrl.values()]
                consumedPending = toDeploy
            }

            const run = store.deployRuns.create({ reportIds: [], pulls: combined }, this.now())
            if (consumedPending.length > 0) {
                store.deployRuns.removePendingPullsMatching(consumedPending)
            }
            console.log(`[deploy] Run ${run.id} checks ${pullsLabel(run)} (handoff merge)`)
            return { kind: 'created', run }
        })

        if (reserved.kind === 'existing') {
            return { ok: true, run: reserved.run }
        }
        if (reserved.kind === 'queued') {
            this.deps.onChanged?.()
            return {
                ok: true,
                queued: true,
                blockingRun: reserved.blockingRun,
                pendingCount: reserved.pendingCount,
                message: reserved.message
            }
        }

        const run = reserved.run
        const launched = await this.deps.launch(run.id, 'check')
        if (!launched.ok) {
            const error = `没能启动部署进程：${launched.message}`
            store.deployRuns.transition(run.id, ['checking'], 'failed', error, this.now())
            this.deps.onChanged?.()
            void this.sync()
            return { ok: false, status: 500, error }
        }
        this.deps.onChanged?.()
        void this.sync()
        return { ok: true, run: store.deployRuns.get(run.id) ?? run }
    }

    private busy(): StoredDeployRun | null {
        return this.deps.store.deployRuns.listRecent(10).find((run) => run.status === 'ready' || DEPLOY_RUN_ACTIVE.includes(run.status)) ?? null
    }

    /**
     * Start a check run over merged fixes that are waiting. Automatic runs
     * skip reports an earlier run already covered (a person said no, or a
     * gate sent it to them); an admin's request takes every one.
     */
    async discover(manual: boolean): Promise<DeployActionResult> {
        if (this.discovering) await this.discovering.catch(() => {})
        const work = this.discoverNow(manual)
        this.discovering = work
        try {
            return await work
        } finally {
            this.discovering = null
        }
    }

    private async isRunAlreadyLive(run: StoredDeployRun): Promise<boolean> {
        if (!this.deps.isCommitLive) return false
        if (run.commit) {
            return await this.deps.isCommitLive(run.commit).catch(() => false)
        }
        if (run.pulls.length === 0) return false
        for (const pull of run.pulls) {
            const live = await this.deps.isCommitLive(pull.mergeCommit).catch(() => false)
            if (!live) return false
        }
        return true
    }

    /**
     * Mark `awaiting_deploy` reports as `deployed`, archive any lingering fix
     * task cards for deployed reports, and settle stale `ready` / `failed` /
     * `rolled_back` deploy runs whose commits are already included in the live
     * running hub build.
     */
    async reconcileDeployed(): Promise<number> {
        const { store } = this.deps
        let count = 0
        if (this.deps.isCommitLive) {
            const recentRuns = store.deployRuns.listRecent(20)
            const mergeCommitByPrUrl = new Map<string, string>()
            for (const run of recentRuns) {
                for (const pull of run.pulls) {
                    if (pull.url && pull.mergeCommit && !mergeCommitByPrUrl.has(pull.url)) {
                        mergeCommitByPrUrl.set(pull.url, pull.mergeCommit)
                    }
                }
            }
            for (const report of store.bugReports.listAwaitingDeploy()) {
                if (!report.fix) continue
                const task = store.tasks.get(report.fix.taskId)
                let pull = task ? readStoredPull(task) : null
                if (!pull || pull.state !== 'merged' || !pull.mergeCommitSha) {
                    pull = await this.deps.refreshPull(report.fix.taskId).catch(() => null)
                }
                const mergeCommit = (pull?.state === 'merged' ? pull.mergeCommitSha : null)
                    ?? (report.fix.pullRequestUrl ? mergeCommitByPrUrl.get(report.fix.pullRequestUrl) ?? null : null)
                if (!mergeCommit) continue
                const live = await this.deps.isCommitLive(mergeCommit).catch(() => false)
                if (!live) continue
                console.log(`[deploy] Report ${report.id} (${mergeCommit.slice(0, 8)}) is already included in the live build`)
                this.move(report, 'deployed', '当前在线版本已包含此修复')
                count += 1
            }
            for (const run of recentRuns) {
                if (run.status !== 'ready' && run.status !== 'failed' && run.status !== 'rolled_back') continue
                if (!(await this.isRunAlreadyLive(run))) continue
                if (store.deployRuns.transition(run.id, ['ready', 'failed', 'rolled_back'], 'done', null, this.now())) {
                    store.deployRuns.markNotified(run.id, 'done')
                    const reconciled = store.deployRuns.get(run.id)
                    if (reconciled) this.emitStateChanged(reconciled)
                    if (run.artifact) {
                        await this.deps.cleanup(run).catch((error) => console.warn('[deploy] Cleanup failed:', error))
                    }
                    console.log(`[deploy] Historical run ${run.id} (${pullsLabel(run)}) reconciled as live`)
                    count += 1
                }
            }
        }
        for (const report of store.bugReports.listDeployedWithFix()) {
            if (settleDeployedFixTask(store, report.fix?.taskId, {
                retireSession: this.deps.retireTaskSession,
                onTaskChanged: this.deps.onTaskChanged
            })) {
                console.log(`[deploy] Settled deployed fix card ${report.fix?.taskId} for report ${report.id}`)
                count += 1
            }
        }
        count += await this.supersedeOlderFailures(store.deployRuns.listRecent(20))
        if (count > 0) this.deps.onChanged?.()
        return count
    }

    /**
     * Admin one-click ship for a single `awaiting_deploy` report:
     * merges its PR if still open, marks it deployed immediately if already live,
     * confirms an existing ready build, or launches `check --auto-deploy`.
     */
    async deployReport(reportId: string, options: { force?: boolean } = {}): Promise<DeployReportResult> {
        const { store } = this.deps
        const report = store.bugReports.get(reportId)
        if (!report) return { ok: false, status: 404, error: 'Bug report not found' }
        if (report.forwarding !== null) return { ok: false, status: 409, error: 'This report is handled on the center hub' }
        if (report.status !== 'awaiting_deploy' || !report.fix) {
            return { ok: false, status: 409, error: '该报告当前不在待部署状态' }
        }

        const recentRuns = store.deployRuns.listRecent(10)
        const matchesReport = (run: StoredDeployRun) =>
            run.reportIds.includes(report.id)
            || Boolean(report.fix?.pullRequestUrl && run.pulls.some((pull) => pull.url === report.fix?.pullRequestUrl))

        const readyMatch = recentRuns.find((run) => run.status === 'ready' && matchesReport(run))
        if (readyMatch) {
            const confirmed = await this.confirm(readyMatch.id, { force: options.force })
            if (!confirmed.ok) return confirmed
            return { ok: true, report: store.bugReports.get(report.id) ?? report, run: confirmed.run }
        }
        const activeMatch = recentRuns.find((run) => DEPLOY_RUN_ACTIVE.includes(run.status) && matchesReport(run))
        if (activeMatch) {
            return { ok: true, report, run: activeMatch }
        }

        const pull = await this.deps.refreshPull(report.fix.taskId).catch(() => null)
        if (!pull) return { ok: false, status: 409, error: '未找到关联的 PR' }
        if (pull.state === 'closed') return { ok: false, status: 409, error: '关联的 PR 已关闭，无法部署' }

        let mergedPull: DeployPull
        const fixTask = store.tasks.get(report.fix.taskId)
        if (pull.state === 'open') {
            if (!this.deps.mergePull) {
                return { ok: false, status: 409, error: '请先在 GitHub 合并 PR 后再部署' }
            }
            const merged = await this.deps.mergePull(report.fix.taskId)
            if (!merged.ok) return { ok: false, status: 409, error: merged.error }
            mergedPull = {
                ...merged.pull,
                title: merged.pull.title ?? pull.title ?? null,
                taskTitle: merged.pull.taskTitle ?? fixTask?.title ?? null,
                sessionId: merged.pull.sessionId ?? fixTask?.currentSessionId ?? null
            }
        } else {
            if (!pull.mergeCommitSha) return { ok: false, status: 409, error: '关联 PR 缺少合并提交号' }
            mergedPull = {
                url: pull.url,
                number: pull.number,
                mergeCommit: pull.mergeCommitSha,
                title: pull.title ?? null,
                taskTitle: fixTask?.title ?? null,
                sessionId: fixTask?.currentSessionId ?? null
            }
        }

        if (this.deps.isCommitLive && await this.deps.isCommitLive(mergedPull.mergeCommit).catch(() => false)) {
            const moved = this.move(report, 'deployed', '当前在线版本已包含此修复')
            this.deps.onChanged?.()
            return { ok: true, report: moved, run: null, alreadyLive: true }
        }

        const busy = this.busy()
        if (busy) return { ok: false, status: 409, error: busyDeployError(busy) }

        const run = store.deployRuns.create({ reportIds: [report.id], pulls: [mergedPull] }, this.now())
        console.log(`[deploy] One-click ${options.force ? 'forced ' : ''}auto-deploy run ${run.id} for report ${report.id} (${pullsLabel(run)})`)
        const launched = await this.deps.launch(run.id, 'check', { autoDeploy: true, force: options.force })
        if (!launched.ok) {
            const error = `没能启动部署进程：${launched.message}`
            store.deployRuns.transition(run.id, ['checking'], 'failed', error, this.now())
            this.deps.onChanged?.()
            void this.sync()
            return { ok: false, status: 500, error }
        }
        this.deps.onChanged?.()
        void this.sync()
        return { ok: true, report: store.bugReports.get(report.id) ?? report, run: store.deployRuns.get(run.id) ?? run }
    }

    private async discoverNow(manual: boolean): Promise<DeployActionResult> {
        const { store } = this.deps
        await this.reconcileDeployed().catch((error) => console.warn('[deploy] Reconcile failed:', error))
        const busy = this.busy()
        if (busy) return { ok: false, status: 409, error: busyDeployError(busy) }
        if (!manual && this.paused()) return { ok: false, status: 409, error: '上次部署回滚了，自动检查已暂停' }

        const covered = manual ? new Set<string>() : store.deployRuns.reportIdsInRuns()
        const reports: StoredBugReport[] = []
        const pulls: DeployPull[] = []
        for (const report of store.bugReports.listAwaitingDeploy()) {
            if (!report.fix || covered.has(report.id)) continue
            const pull = await this.deps.refreshPull(report.fix.taskId).catch(() => null)
            if (pull?.state !== 'merged' || !pull.mergeCommitSha) continue
            reports.push(report)
            if (!pulls.some((other) => other.mergeCommit === pull.mergeCommitSha)) {
                const task = store.tasks.get(report.fix.taskId)
                pulls.push({
                    url: pull.url,
                    number: pull.number,
                    mergeCommit: pull.mergeCommitSha,
                    title: pull.title ?? null,
                    taskTitle: task?.title ?? null,
                    sessionId: task?.currentSessionId ?? null
                })
            }
        }
        if (reports.length === 0) {
            const drained = await this.drainPendingPulls({ allowWhenPaused: manual })
            if (drained) return { ok: true, run: drained }
            return { ok: false, status: 409, error: '没有已合并、等待部署的修复' }
        }

        const created = await this.withPendingLock(async () => {
            const busyBeforeCreate = this.busy()
            if (busyBeforeCreate) return { ok: false as const, busy: busyBeforeCreate }
            const run = store.deployRuns.create({ reportIds: reports.map((report) => report.id), pulls }, this.now())
            store.deployRuns.removePendingPullsMatching(pulls)
            return { ok: true as const, run }
        })
        if (!created.ok) return { ok: false, status: 409, error: busyDeployError(created.busy) }
        const run = created.run
        console.log(`[deploy] Run ${run.id} checks ${pullsLabel(run)}`)
        const launched = await this.deps.launch(run.id, 'check')
        if (!launched.ok) {
            store.deployRuns.transition(run.id, ['checking'], 'failed', `没能启动部署进程：${launched.message}`, this.now())
        }
        this.deps.onChanged?.()
        void this.sync()
        return { ok: true, run: store.deployRuns.get(run.id) ?? run }
    }

    /** The admin's tap. */
    async confirm(runId: string, options: { force?: boolean } = {}): Promise<DeployActionResult> {
        const { store } = this.deps
        const existing = store.deployRuns.get(runId)
        if (!existing) return { ok: false, status: 404, error: 'Deploy run not found' }
        if (existing.status === 'ready' && await this.isRunAlreadyLive(existing)) {
            if (store.deployRuns.transition(runId, ['ready'], 'done', null, this.now())) {
                store.deployRuns.markNotified(runId, 'done')
                const settled = store.deployRuns.get(runId)
                if (settled) this.emitStateChanged(settled)
                for (const report of this.reportsOf(existing)) {
                    if (report.status === 'awaiting_deploy') this.move(report, 'deployed', '当前在线版本已包含此修复')
                }
                if (existing.artifact) {
                    await this.deps.cleanup(existing).catch((error) => console.warn('[deploy] Cleanup failed:', error))
                }
                this.deps.onChanged?.()
                console.log(`[deploy] Run ${runId} (${pullsLabel(existing)}) already live on confirm; skipped swap`)
                await this.drainPendingPulls()
                return { ok: true, run: store.deployRuns.get(runId) as StoredDeployRun }
            }
        }
        if (!store.deployRuns.transition(runId, ['ready'], 'deploying', null, this.now())) {
            return { ok: false, status: 409, error: '这次部署不在等待确认' }
        }
        // So a failure before the swap (it goes back to ready) is announced again.
        store.deployRuns.markNotified(runId, 'deploying')
        const launched = await this.deps.launch(runId, 'deploy', options.force ? { force: true } : undefined)
        if (!launched.ok) {
            store.deployRuns.transition(runId, ['deploying'], 'ready', `没能启动部署进程：${launched.message}`, this.now())
        }
        this.deps.onChanged?.()
        return { ok: true, run: store.deployRuns.get(runId) as StoredDeployRun }
    }

    /** 「不部署」. The reports stay waiting; an admin can start another check. */
    async cancel(runId: string): Promise<DeployActionResult> {
        const { store } = this.deps
        const run = store.deployRuns.get(runId)
        if (!run) return { ok: false, status: 404, error: 'Deploy run not found' }
        if (!store.deployRuns.transition(runId, ['ready'], 'cancelled', null, this.now())) {
            return { ok: false, status: 409, error: '只能取消等待确认的部署' }
        }
        await this.deps.cleanup(run).catch((error) => console.warn('[deploy] Cleanup failed:', error))
        store.deployRuns.markNotified(runId, 'cancelled')
        this.deps.onChanged?.()
        await this.drainPendingPulls()
        return { ok: true, run: store.deployRuns.get(runId) as StoredDeployRun }
    }

    /** Dismiss a historical `failed` / `rolled_back` run so it stops demanding attention. */
    async dismiss(runId: string): Promise<DeployActionResult> {
        const { store } = this.deps
        const run = store.deployRuns.get(runId)
        if (!run) return { ok: false, status: 404, error: 'Deploy run not found' }
        if (!store.deployRuns.transition(runId, ['failed', 'rolled_back'], 'cancelled', run.error, this.now())) {
            return { ok: false, status: 409, error: '只能关闭失败或已回滚的部署记录' }
        }
        store.deployRuns.markNotified(runId, 'cancelled')
        this.deps.onChanged?.()
        await this.drainPendingPulls()
        return { ok: true, run: store.deployRuns.get(runId) as StoredDeployRun }
    }

    /** Retry check on a `failed` / `rolled_back` deploy run by starting a fresh check against latest main. */
    async retry(runId: string): Promise<DeployActionResult> {
        const { store } = this.deps
        const existing = store.deployRuns.get(runId)
        if (!existing) return { ok: false, status: 404, error: 'Deploy run not found' }
        if (existing.status !== 'failed' && existing.status !== 'rolled_back') {
            return { ok: false, status: 409, error: '只能重试失败或已回滚的部署记录' }
        }
        const busy = this.busy()
        if (busy) {
            return { ok: false, status: 409, error: busyDeployError(busy) }
        }
        const now = this.now()
        const next = store.deployRuns.create({ reportIds: existing.reportIds, pulls: existing.pulls }, now)
        console.log(`[deploy] Retry run ${next.id} replacing ${existing.id} (${pullsLabel(next)})`)
        const launched = await this.deps.launch(next.id, 'check')
        if (!launched.ok) {
            const error = `没能启动部署进程：${launched.message}`
            store.deployRuns.transition(next.id, ['checking'], 'failed', error, this.now())
            this.deps.onChanged?.()
            void this.sync()
            return { ok: false, status: 500, error }
        }
        store.deployRuns.transition(existing.id, ['failed', 'rolled_back'], 'cancelled', '已由新一次检查接管', now)
        store.deployRuns.markNotified(existing.id, 'cancelled')
        this.deps.onChanged?.()
        void this.sync()
        return { ok: true, run: store.deployRuns.get(next.id) ?? next }
    }

    /** Create & launch an agent troubleshooting task for a `failed` / `rolled_back` deploy run. */
    async investigate(runId: string): Promise<DeployInvestigateResult> {
        const { store } = this.deps
        const existing = store.deployRuns.get(runId)
        if (!existing) return { ok: false, status: 404, error: 'Deploy run not found' }
        if (existing.status !== 'failed' && existing.status !== 'rolled_back') {
            return { ok: false, status: 409, error: '只能排查失败或已回滚的部署记录' }
        }
        if (!this.deps.investigateFailure) {
            return { ok: false, status: 503, error: '当前 hub 未配置自动排查' }
        }
        const label = pullsLabel(existing)
        const failedStep = [...existing.steps].reverse().find((step) => step.status === 'failed')
        const title = `排查部署失败：${label}`
        const promptLines = [
            `部署检查失败（run ${existing.id.slice(0, 8)}），请定位根因并修复，通过验证后提 PR：`,
            '',
            existing.pulls.length > 0
                ? `涉及 PR：${existing.pulls.map((p) => `#${p.number}${p.title ? ` ${p.title}` : ''} (${p.url})`).join('；')}`
                : '涉及 PR：（无）',
            existing.commit ? `目标提交：${existing.commit}` : null,
            failedStep ? `失败步骤：${failedStep.label}` : null,
            existing.error ? `\n错误信息：\n${existing.error}` : null,
            failedStep?.detail && failedStep.detail !== existing.error ? `\n步骤日志：\n${failedStep.detail}` : null,
            '',
            '请先复现或核对失败原因（如果是偶发测试时序抖动请加固对应测试，如果是代码回归请修复根因），本地跑完 typecheck 和相关测试后再提 PR。'
        ].filter((line): line is string => line !== null)
        const result = await this.deps.investigateFailure({
            run: existing,
            title,
            prompt: promptLines.join('\n')
        })
        if (!result.ok) {
            return { ok: false, status: result.status ?? 500, error: result.error }
        }
        return { ok: true, run: existing, taskId: result.taskId, sessionId: result.sessionId }
    }

    private async isRunCoveredByCommit(run: StoredDeployRun, targetCommit: string): Promise<boolean> {
        const checkCommit = async (candidate: string): Promise<boolean> => {
            if (candidate === targetCommit) return true
            if (!this.deps.isAncestor) return false
            return await this.deps.isAncestor(targetCommit, candidate).catch(() => false)
        }
        if (run.commit) {
            return await checkCommit(run.commit)
        }
        if (run.pulls.length === 0) return false
        for (const pull of run.pulls) {
            if (!(await checkCommit(pull.mergeCommit))) return false
        }
        return true
    }

    /** Retire earlier `failed` / `rolled_back` runs whose commits are already covered by a newer `ready` or `done` run. */
    private async supersedeOlderFailures(recentRuns: readonly StoredDeployRun[]): Promise<number> {
        const { store } = this.deps
        const covering = recentRuns.find((run) => (run.status === 'ready' || run.status === 'done') && Boolean(run.commit))
        if (!covering?.commit) return 0
        let count = 0
        const now = this.now()
        const note = covering.status === 'done' ? null : `已由 ${pullsLabel(covering)} 覆盖`
        const nextStatus = covering.status === 'done' ? 'done' : 'cancelled'
        for (const run of recentRuns) {
            if (run.id === covering.id || run.createdAt > covering.createdAt) continue
            if (run.status !== 'failed' && run.status !== 'rolled_back') continue
            if (!(await this.isRunCoveredByCommit(run, covering.commit))) continue
            if (store.deployRuns.transition(run.id, ['failed', 'rolled_back'], nextStatus, note, now)) {
                store.deployRuns.markNotified(run.id, nextStatus)
                console.log(`[deploy] Superseded older ${run.status} run ${run.id} (${pullsLabel(run)}) by ${covering.id} (${pullsLabel(covering)})`)
                count += 1
            }
        }
        return count
    }

    /** Follow the runs. Coalesces; a call during a pass gets one more pass. */
    sync(): Promise<void> {
        if (this.syncing) {
            this.syncAgain = true
            return this.syncing
        }
        // Cleared inside the body, in the same tick the loop ends: a call
        // between the last check and a `.finally` would be lost.
        this.syncing = (async () => {
            try {
                do {
                    this.syncAgain = false
                    try {
                        await this.syncNow()
                    } catch (error) {
                        console.error('[deploy] Sync failed:', error)
                    }
                } while (this.syncAgain)
            } finally {
                this.syncing = null
            }
        })()
        return this.syncing
    }

    private async syncNow(): Promise<void> {
        const { store } = this.deps
        const now = this.now()
        let changed = false
        for (const run of store.deployRuns.listRecent(10)) {
            if (!DEPLOY_RUN_ACTIVE.includes(run.status) || now - run.updatedAt < STALE_MS) continue
            const phase: DeployPhase = run.status === 'checking' ? 'check' : 'deploy'
            // Auto-deploy runs both phases inside the `check` systemd unit.
            const active = phase === 'check'
                ? await this.deps.isRunning(run.id, 'check')
                : (await this.deps.isRunning(run.id, 'deploy')) || (await this.deps.isRunning(run.id, 'check'))
            if (active) continue
            console.warn(`[deploy] Run ${run.id} stopped without finishing`)
            store.deployRuns.transition(run.id, [run.status], 'failed',
                phase === 'check' ? '检查进程意外结束' : '部署进程意外结束，程序可能已经换了一半，需要人工检查', now)
            changed = true
        }
        for (const run of store.deployRuns.listUnnotified()) {
            await this.act(run)
            store.deployRuns.markNotified(run.id, run.status)
            changed = true
        }
        if ((await this.supersedeOlderFailures(store.deployRuns.listRecent(20))) > 0) {
            changed = true
        }
        if (changed) this.deps.onChanged?.()
        await this.drainPendingPulls({ fromSync: true })
    }

    private reportsOf(run: StoredDeployRun): StoredBugReport[] {
        return run.reportIds
            .map((id) => this.deps.store.bugReports.get(id))
            .filter((report): report is StoredBugReport => report !== null)
    }

    private move(report: StoredBugReport, status: StoredBugReport['status'], note: string | null): StoredBugReport {
        const updated = this.deps.store.bugReports.addEvent(report.id, { status, note: note ?? undefined, actorName: DEPLOY_ACTOR }, this.now())
        if (!updated) return report
        if (status === 'deployed') {
            settleDeployedFixTask(this.deps.store, updated.fix?.taskId, {
                retireSession: this.deps.retireTaskSession,
                onTaskChanged: this.deps.onTaskChanged
            })
        }
        this.deps.onReportUpdated(updated, {
            status: updated.status !== report.status ? updated.status : undefined,
            note,
            source: 'system'
        })
        return updated
    }

    private emitStateChanged(run: StoredDeployRun): void {
        try {
            this.deps.onStateChanged?.(run)
        } catch (error) {
            console.warn('[deploy] onStateChanged hook failed:', error)
        }
    }

    private async act(run: StoredDeployRun): Promise<void> {
        const label = pullsLabel(run)
        const push = (title: string, body: string) => this.deps.notifyAdmins({
            title,
            body,
            tag: `deploy-${run.id}`,
            data: { type: 'deploy', url: '/console/reports' }
        }).catch((error) => console.warn('[deploy] Admin push failed:', error))

        switch (run.status) {
            case 'ready':
                this.emitStateChanged(run)
                console.log(`[deploy] Run ${run.id} passed every check${run.error ? ` (warning: ${firstLine(run.error)})` : ''}`)
                if (run.notifiedStatus === 'deploying') {
                    await push(`没部署 ${label}`, `${firstLine(run.error)}。可以再点部署。`)
                } else if (run.error) {
                    await push(`部署 ${label}？（有告警）`, `${firstLine(run.error)}。编译与试运行已通过，可点强制上线。`)
                } else {
                    await push(`部署 ${label}？`, '检查全部通过，点开后确认部署')
                }
                return
            case 'failed':
                this.emitStateChanged(run)
                console.warn(`[deploy] Run ${run.id} failed: ${firstLine(run.error)}`)
                await push(`${label} 需要人工部署`, firstLine(run.error))
                return
            case 'done': {
                this.emitStateChanged(run)
                console.log(`[deploy] Run ${run.id} is live`)
                const note = DEPLOYED_NOTES[run.scope ?? 'web']
                for (const report of this.reportsOf(run)) {
                    if (report.status === 'awaiting_deploy') this.move(report, 'deployed', note)
                }
                await push(`${label} 已部署`, note)
                return
            }
            case 'rolled_back': {
                this.emitStateChanged(run)
                console.warn(`[deploy] Run ${run.id} rolled back: ${firstLine(run.error)}`)
                for (const report of this.reportsOf(run)) {
                    if (report.status !== 'awaiting_deploy' || !report.fix) continue
                    this.deps.store.bugReports.setFix(report.id, { ...report.fix, startedAt: this.now() })
                    this.move(report, 'fixing', '上线后发现新问题，已经撤回，继续修')
                    await this.deps.sendToTask(report.fix.taskId, buildRollbackMessage(run.error ?? '（没有记录）'))
                        .catch((error) => console.warn(`[deploy] Telling fix card ${report.fix?.taskId} failed:`, error))
                }
                await push(`${label} 已回滚`, `${firstLine(run.error)}。自动检查已暂停。`)
                return
            }
            default:
                return
        }
    }
}
