import type { BugfixProgressRequest, BugReportSeverity, BugReportStatus } from '@hapi/protocol'
import { GIT_HOST_OWNER_NAMESPACE } from '../gitHost'
import type { Store, StoredBugReport } from '../store'
import type { StoredBugFix } from '../store/bugReportStore'
import { readStoredPull } from '../sync/taskReview'
import { buildFixPrompt, buildFixPullBody, buildReplyMessage } from './fixPrompt'
import type { BugReportUpdate } from './notify'

/**
 * Fix cards (design §3): a queued dugong bug gets a task card in the dugong
 * repository, run by Claude inside the bugfix sandbox. The card reports back
 * through `bug_report_progress`; on `fixed` the hub pushes its branch and
 * opens the pull request. One card at a time, a few a day.
 */

export const FIX_ACTOR = '自动修复'

const TICK_MS = 5 * 60_000
const ACTIVE: readonly BugReportStatus[] = ['reproducing', 'fixing']

export type BugfixProfile = { model?: string; effort?: string }

export type BugfixConfig = {
    /** The dugong checkout fix cards branch from (on the fixing machine). */
    repo: string
    /** Runner to fix on; null: the hub host's own. */
    machineId: string | null
    baseRef: string
    dailyLimit: number
    perReporterDaily: number
    timeoutMs: number
    profiles: Record<BugReportSeverity, BugfixProfile>
}

const DEFAULT_PROFILES: Record<BugReportSeverity, BugfixProfile> = {
    S1: { model: 'opus', effort: 'high' },
    S2: { model: 'opus' },
    S3: { model: 'sonnet' }
}

function positive(value: string | undefined, fallback: number): number {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

/** Null when `DUGONG_BUGFIX_REPO` is not set: reports stop at `queued`. */
export function readBugfixConfig(env: NodeJS.ProcessEnv = process.env): BugfixConfig | null {
    const repo = env.DUGONG_BUGFIX_REPO?.trim()
    if (!repo) return null
    let profiles = DEFAULT_PROFILES
    if (env.DUGONG_BUGFIX_PROFILES?.trim()) {
        try {
            profiles = { ...DEFAULT_PROFILES, ...(JSON.parse(env.DUGONG_BUGFIX_PROFILES) as Partial<Record<BugReportSeverity, BugfixProfile>>) }
        } catch {
            console.warn('[bugReports] DUGONG_BUGFIX_PROFILES is not valid JSON; using the defaults')
        }
    }
    return {
        repo,
        machineId: env.DUGONG_BUGFIX_MACHINE?.trim() || null,
        baseRef: env.DUGONG_BUGFIX_BASE_REF?.trim() || 'origin/main',
        dailyLimit: positive(env.DUGONG_BUGFIX_DAILY_LIMIT, 3),
        perReporterDaily: positive(env.DUGONG_BUGFIX_PER_REPORTER_DAILY, 2),
        timeoutMs: positive(env.DUGONG_BUGFIX_TIMEOUT_MINUTES, 90) * 60_000,
        profiles
    }
}

export type StartResult = { ok: true } | { ok: false; message: string }
export type PullRequestResult = { ok: true; url: string } | { ok: false; message: string }

export type BugFixServiceDeps = {
    store: Store
    config: BugfixConfig
    /** The runner to fix on when the config names none; null when none is online. */
    pickMachine: () => string | null
    startTask: (taskId: string) => Promise<StartResult>
    stopTask: (taskId: string) => Promise<void>
    /** Into the card's live session, or by continuing the card. */
    sendToTask: (taskId: string, text: string) => Promise<void>
    openPullRequest: (taskId: string, options: { title: string; body: string }) => Promise<PullRequestResult>
    onUpdated: (report: StoredBugReport, update: BugReportUpdate) => void
    now?: () => number
}

export type ProgressOutcome =
    | { ok: true; message: string }
    | { ok: false; status: 404 | 409; error: string }

const SEVERITY_ORDER: Record<BugReportSeverity, number> = { S1: 0, S2: 1, S3: 2 }

function startOfDay(now: number): number {
    const day = new Date(now)
    day.setHours(0, 0, 0, 0)
    return day.getTime()
}

export class BugFixService {
    private timer: ReturnType<typeof setInterval> | null = null
    private ticking: Promise<void> | null = null
    private again = false

    constructor(private readonly deps: BugFixServiceDeps) {}

    start(): void {
        if (this.timer) return
        this.kick()
        this.timer = setInterval(() => this.kick(), TICK_MS)
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer)
        this.timer = null
    }

    /** Look for timed-out cards and the next report to fix. Coalesces. */
    kick(): Promise<void> {
        if (this.ticking) {
            this.again = true
            return this.ticking
        }
        // Cleared inside the body, in the same tick the loop ends: a kick
        // between the last check and a `.finally` would be lost.
        this.ticking = (async () => {
            try {
                do {
                    this.again = false
                    try {
                        await this.tick()
                    } catch (error) {
                        console.error('[bugReports] Fix scheduling failed:', error)
                    }
                } while (this.again)
            } finally {
                this.ticking = null
            }
        })()
        return this.ticking
    }

    private now(): number {
        return this.deps.now?.() ?? Date.now()
    }

    private move(report: StoredBugReport, status: BugReportStatus, note: string | null): StoredBugReport {
        const updated = this.deps.store.bugReports.addEvent(report.id, { status, note: note ?? undefined, actorName: FIX_ACTOR }, this.now())
        if (!updated) return report
        this.deps.onUpdated(updated, { status: updated.status !== report.status ? updated.status : undefined, note })
        return updated
    }

    private async tick(): Promise<void> {
        const { store, config } = this.deps
        const now = this.now()
        for (const report of store.bugReports.listFixing()) {
            if (report.fix && now - report.fix.startedAt > config.timeoutMs) {
                console.warn(`[bugReports] Fix card ${report.fix.taskId} for ${report.id} timed out`)
                await this.deps.stopTask(report.fix.taskId).catch(() => {})
                this.move(report, 'needs_human', '修复超时，交给管理员')
            }
        }
        // The hub could not open the PR, so an admin opened it from the card:
        // carry on as if the hub had, so the merge still gets deployed.
        for (const report of store.bugReports.listNeedsHumanWithoutPull()) {
            const task = report.fix ? store.tasks.get(report.fix.taskId) : null
            const pull = task ? readStoredPull(task) : null
            if (!report.fix || !pull) continue
            store.bugReports.setFix(report.id, { ...report.fix, pullRequestUrl: pull.url })
            this.move(report, 'awaiting_deploy', '管理员开了 PR，合并后部署')
        }
        // One card at a time: two cards on the same code would conflict at merge.
        if (store.bugReports.listFixing().length > 0) return

        const started = store.bugReports.listFixesSince(startOfDay(now))
        const candidates = store.bugReports.listAwaitingFix().sort((a, b) =>
            SEVERITY_ORDER[a.triage?.severity ?? 'S2'] - SEVERITY_ORDER[b.triage?.severity ?? 'S2'] || a.createdAt - b.createdAt)
        for (const report of candidates) {
            const severity = report.triage?.severity ?? 'S2'
            // S1 may use one slot past the daily limit.
            if (started.length >= config.dailyLimit + (severity === 'S1' ? 1 : 0)) continue
            const byReporter = started.filter((other) => other.reporterId === report.reporterId).length
            if (report.reporterId !== null && byReporter >= config.perReporterDaily) continue
            await this.startFix(report, severity)
            return
        }
    }

    private async startFix(report: StoredBugReport, severity: BugReportSeverity): Promise<void> {
        const { store, config } = this.deps
        const machineId = config.machineId ?? this.deps.pickMachine()
        if (!machineId) return
        const replies = store.bugReports.listEvents(report.id)
            .filter((event) => event.kind === 'reply' && event.note)
            .map((event) => event.note as string)
        const short = report.id.slice(0, 8)
        const profile = config.profiles[severity] ?? {}
        const task = store.tasks.create({
            namespace: GIT_HOST_OWNER_NAMESPACE,
            title: `bug ${short}：${report.triage?.summary ?? report.text.slice(0, 60)}`,
            prompt: buildFixPrompt(report, replies),
            workdir: config.repo,
            spawn: {
                flavor: 'claude',
                ...(profile.model ? { model: profile.model } : {}),
                ...(profile.effort ? { effort: profile.effort } : {}),
                // No one is there to approve: the sandbox is the boundary.
                permissionMode: 'bypassPermissions',
                sandbox: 'bugfix'
            },
            machineId,
            isolation: 'worktree',
            worktreeName: `bugfix-${short}`,
            baseRef: config.baseRef
        })
        store.bugReports.setFix(report.id, { taskId: task.id, startedAt: this.now(), cannotReproduce: 0, pullRequestUrl: null })
        const reproducing = this.move(report, 'reproducing', null)
        console.log(`[bugReports] Fix card ${task.id} started for ${report.id} (${severity})`)
        const result = await this.deps.startTask(task.id)
        if (!result.ok) {
            console.warn(`[bugReports] Fix card ${task.id} did not start: ${result.message}`)
            this.move(reproducing, 'needs_human', `修复卡没能启动：${result.message}`)
        }
    }

    /** `bug_report_progress`, from the card's session. */
    async progress(sessionId: string, request: Omit<BugfixProgressRequest, 'sessionId'>): Promise<ProgressOutcome> {
        const { store } = this.deps
        const task = store.tasks.getBySession(sessionId)
        const report = task && task.namespace === GIT_HOST_OWNER_NAMESPACE ? store.bugReports.getByFixTask(task.id) : null
        if (!task || !report?.fix) return { ok: false, status: 404, error: 'This session is not fixing a bug report' }
        if (!ACTIVE.includes(report.status)) {
            return { ok: false, status: 409, error: `The report is no longer being fixed (status: ${report.status}). Stop here.` }
        }
        console.log(`[bugReports] Fix card ${task.id} reports ${request.stage} on ${report.id}`)
        switch (request.stage) {
            case 'reproduced':
                this.move(report, 'fixing', null)
                return { ok: true, message: 'Recorded. Now fix the root cause, keep the test, run the checks, commit, and report `fixed`.' }
            case 'cannot_reproduce': {
                const fix: StoredBugFix = { ...report.fix, cannotReproduce: report.fix.cannotReproduce + 1 }
                store.bugReports.setFix(report.id, fix)
                if (fix.cannotReproduce >= 2 || !request.question) {
                    this.move(report, 'needs_human', null)
                    void this.kick()
                    return { ok: true, message: 'Recorded. An admin takes it from here. Stop now.' }
                }
                this.move(report, 'cannot_reproduce', request.question)
                return { ok: true, message: 'Recorded and your question was sent to the reporter. Stop now; if they answer, the answer arrives here as a new message.' }
            }
            case 'needs_human':
                this.move(report, 'needs_human', null)
                void this.kick()
                return { ok: true, message: 'Recorded. An admin takes it from here. Stop now.' }
            case 'fixed': {
                const title = request.prTitle?.trim() || `fix: problem report ${report.id.slice(0, 8)}`
                const pr = await this.deps.openPullRequest(task.id, { title, body: buildFixPullBody(report) })
                if (!pr.ok) {
                    console.warn(`[bugReports] Pull request for ${report.id} failed: ${pr.message}`)
                    this.move(report, 'needs_human', '已修好，但没能自动开 PR，交给管理员')
                    void this.kick()
                    return { ok: true, message: `Recorded, but the pull request could not be opened (${pr.message}). An admin takes it from here. Stop now.` }
                }
                store.bugReports.setFix(report.id, { ...report.fix, pullRequestUrl: pr.url })
                this.move(report, 'awaiting_deploy', null)
                void this.kick()
                return { ok: true, message: `Pull request opened: ${pr.url}. Your work is done; stop now.` }
            }
        }
    }

    /** The reporter answered the card's question: pass it on and try again. */
    async relayReply(report: StoredBugReport, text: string): Promise<void> {
        if (report.status !== 'cannot_reproduce' || !report.fix) return
        const moved = this.move(report, 'reproducing', null)
        try {
            await this.deps.sendToTask(report.fix.taskId, buildReplyMessage(text))
        } catch (error) {
            console.warn(`[bugReports] Passing a reply to fix card ${report.fix.taskId} failed:`, error)
            this.move(moved, 'needs_human', null)
        }
    }

    /** The card's session ended. If it never said how it went, an admin looks. */
    onSessionEnded(sessionId: string): void {
        const task = this.deps.store.tasks.getBySession(sessionId)
        const report = task ? this.deps.store.bugReports.getByFixTask(task.id) : null
        if (!report || !ACTIVE.includes(report.status)) return
        this.move(report, 'needs_human', '修复卡意外结束，交给管理员')
        void this.kick()
    }
}
