import type { BugfixProgressRequest, BugReportSeverity, BugReportStatus, PermissionMode } from '@hapi/protocol'
import { GIT_HOST_OWNER_NAMESPACE } from '../gitHost'
import type { Store, StoredBugReport, StoredTask } from '../store'
import type { StoredBugFix } from '../store/bugReportStore'
import { readStoredPull } from '../sync/taskReview'
import { buildFeaturePrompt, buildFixPrompt, buildFixPullBody, buildReplyMessage, CONTINUE_MESSAGE } from './fixPrompt'
import { FIX_ACTOR, type BugReportUpdate } from './notify'
import type { IdleTurn } from './turnState'

export { FIX_ACTOR }

/**
 * Fix cards (design §3): a queued dugong bug gets a task card in the dugong
 * repository, run by a configured agent (`claude` or `agy`) inside the bugfix
 * sandbox. The card reports back through `bug_report_progress`; on `fixed` the
 * hub pushes its branch and opens the pull request. One card at a time, a few
 * a day.
 *
 * A turn can also end without a report, usually because the model API failed.
 * The session stays alive, so nothing else notices: the card is told to go on
 * once, then replaced by one on Claude, then handed to an admin.
 */

const TICK_MS = 5 * 60_000
/** How long a card may sit idle before its turn counts as over: some agents wake themselves up. */
export const IDLE_TURN_MS = 60_000
const ACTIVE: readonly BugReportStatus[] = ['reproducing', 'fixing']
const SEVERITIES: readonly BugReportSeverity[] = ['S1', 'S2', 'S3']

export const BUGFIX_FLAVORS = ['claude', 'agy'] as const
export type BugfixFlavor = typeof BUGFIX_FLAVORS[number]

export type BugfixProfile = { flavor?: BugfixFlavor; model?: string; effort?: string }

export type BugfixConfig = {
    /** The dugong checkout fix cards branch from (on the fixing machine). */
    repo: string
    /** Runner to fix on; null: the hub host's own. */
    machineId: string | null
    baseRef: string
    dailyLimit: number
    perReporterDaily: number
    timeoutMs: number
    /** Default agent flavor when a severity profile does not override it. */
    flavor: BugfixFlavor
    profiles: Record<BugReportSeverity, BugfixProfile>
}

export const DEFAULT_PROFILES_BY_FLAVOR: Record<BugfixFlavor, Record<BugReportSeverity, BugfixProfile>> = {
    claude: {
        S1: { model: 'opus', effort: 'high' },
        S2: { model: 'opus' },
        S3: { model: 'sonnet' }
    },
    agy: {
        S1: { model: 'gemini-4-neon-xhigh' },
        S2: { model: 'gemini-4-neon-high' },
        S3: { model: 'gemini-4-carbon-high' }
    }
}

export function isBugfixFlavor(value: string | undefined | null): value is BugfixFlavor {
    return typeof value === 'string' && (BUGFIX_FLAVORS as readonly string[]).includes(value)
}

/** Auto-approve permission mode for an unattended sandboxed bugfix card. */
export function bugfixPermissionModeForFlavor(flavor: BugfixFlavor): PermissionMode {
    switch (flavor) {
        case 'agy':
            return 'always-proceed'
        case 'claude':
            return 'bypassPermissions'
    }
}

/** Reject Claude model names on agy so agy stays strictly on Gemini models. */
export function isClaudeModelName(model: string): boolean {
    const trimmed = model.trim()
    return /^(?:claude\b|(?:opus|sonnet|haiku|fable)(?:\[1m\])?$)/i.test(trimmed)
}

function positive(value: string | undefined, fallback: number): number {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

function parseBugfixFlavor(raw: string | undefined): BugfixFlavor {
    const trimmed = raw?.trim()
    if (!trimmed) return 'claude'
    if (isBugfixFlavor(trimmed)) return trimmed
    console.warn(`[bugReports] Unsupported DUGONG_BUGFIX_FLAVOR "${trimmed}"; falling back to claude`)
    return 'claude'
}

function resolveSeverityProfile(
    severity: BugReportSeverity,
    defaultFlavor: BugfixFlavor,
    override: unknown
): BugfixProfile {
    if (!override || typeof override !== 'object' || Array.isArray(override)) {
        return { ...DEFAULT_PROFILES_BY_FLAVOR[defaultFlavor][severity] }
    }
    const raw = override as { flavor?: unknown; model?: unknown; effort?: unknown }
    let overrideFlavor: BugfixFlavor | undefined
    if (typeof raw.flavor === 'string' && raw.flavor.trim()) {
        const candidate = raw.flavor.trim()
        if (isBugfixFlavor(candidate)) {
            overrideFlavor = candidate
        } else {
            console.warn(`[bugReports] Unsupported flavor "${candidate}" in DUGONG_BUGFIX_PROFILES.${severity}; ignoring`)
        }
    }
    const effectiveFlavor = overrideFlavor ?? defaultFlavor
    const rawModel = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined
    const rawEffort = typeof raw.effort === 'string' && raw.effort.trim() ? raw.effort.trim() : undefined

    let model = rawModel
    let effort = rawEffort
    if (effectiveFlavor === 'agy' && model && isClaudeModelName(model)) {
        console.warn(`[bugReports] Refusing Claude model "${model}" for agy in DUGONG_BUGFIX_PROFILES.${severity}; using Gemini default`)
        model = DEFAULT_PROFILES_BY_FLAVOR.agy[severity].model
        effort = undefined
    } else if (!model && overrideFlavor) {
        model = DEFAULT_PROFILES_BY_FLAVOR[effectiveFlavor][severity].model
    }

    return {
        ...(overrideFlavor ? { flavor: overrideFlavor } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {})
    }
}

/** Null when `DUGONG_BUGFIX_REPO` is not set: reports stop at `queued`. */
export function readBugfixConfig(env: NodeJS.ProcessEnv = process.env): BugfixConfig | null {
    const repo = env.DUGONG_BUGFIX_REPO?.trim()
    if (!repo) return null
    const flavor = parseBugfixFlavor(env.DUGONG_BUGFIX_FLAVOR)
    const defaults = DEFAULT_PROFILES_BY_FLAVOR[flavor]
    let profiles: Record<BugReportSeverity, BugfixProfile> = {
        S1: { ...defaults.S1 },
        S2: { ...defaults.S2 },
        S3: { ...defaults.S3 }
    }
    if (env.DUGONG_BUGFIX_PROFILES?.trim()) {
        try {
            const parsed = JSON.parse(env.DUGONG_BUGFIX_PROFILES) as Record<string, unknown>
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                for (const severity of SEVERITIES) {
                    if (Object.prototype.hasOwnProperty.call(parsed, severity)) {
                        profiles[severity] = resolveSeverityProfile(severity, flavor, parsed[severity])
                    }
                }
            }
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
        flavor,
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
    /** The card's turn that ended, or null while the agent still has something to do. */
    idleTurn: (taskId: string) => IdleTurn | null
    /** Stop a card that another one replaces, and put it away. */
    retireTask: (taskId: string) => Promise<void>
    openPullRequest: (taskId: string, options: { title: string; body: string }) => Promise<PullRequestResult>
    onUpdated: (report: StoredBugReport, update: BugReportUpdate) => void
    now?: () => number
}

export type ProgressOutcome =
    | { ok: true; message: string }
    | { ok: false; status: 404 | 409; error: string }

export type StartApprovedResult =
    | { ok: true; report: StoredBugReport }
    | { ok: false; status: 404 | 409 | 500 | 503; error: string }

const SETTLED_START_STATUSES: readonly BugReportStatus[] = ['deployed', 'closed', 'not_ours', 'duplicate']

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
    private readonly idleChecks = new Map<string, ReturnType<typeof setTimeout>>()

    constructor(private readonly deps: BugFixServiceDeps) {}

    start(): void {
        if (this.timer) return
        this.kick()
        this.timer = setInterval(() => this.kick(), TICK_MS)
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer)
        this.timer = null
        for (const check of this.idleChecks.values()) clearTimeout(check)
        this.idleChecks.clear()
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

    private move(
        report: StoredBugReport,
        status: BugReportStatus,
        note: string | null,
        adminReason?: string | null,
        actor?: { name?: string | null; userId?: string | null; source?: 'system' | 'admin' }
    ): StoredBugReport {
        const updated = this.deps.store.bugReports.addEvent(
            report.id,
            { status, note: note ?? undefined, actorName: actor?.name ?? FIX_ACTOR },
            this.now()
        )
        if (!updated) return report
        this.deps.onUpdated(updated, {
            status: updated.status !== report.status ? updated.status : undefined,
            note,
            source: actor?.source ?? 'system',
            ...(actor?.userId !== undefined ? { actorUserId: actor.userId } : {}),
            ...(adminReason ? { adminReason } : {})
        })
        return updated
    }

    /** Create the task card and link it to the report; the caller starts it. */
    private createCard(
        report: StoredBugReport,
        machineId: string,
        profile: BugfixProfile,
        options?: { interrupted?: number; worktreeSuffix?: string }
    ): { task: StoredTask; agent: string } {
        const { store, config } = this.deps
        const replies = store.bugReports.listEvents(report.id)
            .filter((event) => event.kind === 'reply' && event.note)
            .map((event) => event.note as string)
        const short = report.id.slice(0, 8)
        const isFeature = report.triage?.classification === 'feature_request'
        const flavor = profile.flavor ?? config.flavor
        const summary = report.triage?.summary ?? report.text.slice(0, 60)
        const task = store.tasks.create({
            namespace: GIT_HOST_OWNER_NAMESPACE,
            title: isFeature ? `需求 ${short}：${summary}` : `bug ${short}：${summary}`,
            prompt: isFeature ? buildFeaturePrompt(report, replies) : buildFixPrompt(report, replies),
            workdir: config.repo,
            spawn: {
                flavor,
                ...(profile.model ? { model: profile.model } : {}),
                ...(profile.effort ? { effort: profile.effort } : {}),
                // No one is there to approve: the sandbox is the boundary.
                permissionMode: bugfixPermissionModeForFlavor(flavor),
                sandbox: 'bugfix'
            },
            machineId,
            isolation: 'worktree',
            worktreeName: `${isFeature ? 'feat' : 'bugfix'}-${short}${options?.worktreeSuffix ?? ''}`,
            baseRef: config.baseRef
        })
        store.bugReports.setFix(report.id, {
            taskId: task.id,
            startedAt: this.now(),
            cannotReproduce: 0,
            interrupted: options?.interrupted ?? 0,
            pullRequestUrl: null
        })
        return { task, agent: `${flavor}${profile.model ? `/${profile.model}` : ''}` }
    }

    /**
     * Admin one-click start: immediately create and launch a worktree task card
     * for a report (feature request or bug), without waiting for the scheduler
     * tick or requiring reclassification to `dugong_bug`.
     */
    async startApproved(
        reportId: string,
        actorName: string | null,
        actorUserId: string | null = null
    ): Promise<StartApprovedResult> {
        const { store, config } = this.deps
        const report = store.bugReports.get(reportId)
        if (!report) return { ok: false, status: 404, error: 'Bug report not found' }
        if (report.forwarding !== null) return { ok: false, status: 409, error: 'This report is handled on the center hub' }
        if (report.fix) return { ok: false, status: 409, error: '该报告已有关联的开发任务卡' }
        if (SETTLED_START_STATUSES.includes(report.status)) {
            return { ok: false, status: 409, error: '已结单的报告无法直接启动开发任务' }
        }
        const machineId = config.machineId ?? this.deps.pickMachine()
        if (!machineId) return { ok: false, status: 503, error: '没有在线的可用执行机器' }

        const isFeature = report.triage?.classification === 'feature_request'
        const severity: BugReportSeverity = report.triage?.severity ?? 'S2'
        const { task, agent } = this.createCard(report, machineId, config.profiles[severity] ?? {})
        const targetStatus: BugReportStatus = isFeature ? 'fixing' : 'reproducing'
        const startNote = isFeature ? '管理员已采纳，开始开发' : '管理员已启动修复任务'
        const moved = this.move(report, targetStatus, startNote, null, {
            name: actorName ?? FIX_ACTOR,
            userId: actorUserId,
            source: 'admin'
        })
        console.log(`[bugReports] Admin-approved ${isFeature ? 'feature' : 'fix'} card ${task.id} started for ${report.id} (${agent})`)
        const result = await this.deps.startTask(task.id)
        if (!result.ok) {
            console.warn(`[bugReports] Approved card ${task.id} did not start: ${result.message}`)
            store.bugReports.clearFix(report.id)
            store.tasks.delete(task.id, GIT_HOST_OWNER_NAMESPACE)
            this.move(moved, 'needs_human', `任务卡没能启动：${result.message}`)
            return { ok: false, status: 500, error: `任务卡没能启动：${result.message}` }
        }
        const latest = store.bugReports.get(report.id) ?? moved
        return { ok: true, report: latest }
    }

    /**
     * Detach a non-PR fix card before re-triaging or re-queueing a report so
     * the old card does not deadlock the scheduler or collide on progress calls.
     */
    async detachFixForReset(reportId: string): Promise<void> {
        const report = this.deps.store.bugReports.get(reportId)
        if (!report?.fix || report.fix.pullRequestUrl) return
        await this.deps.stopTask(report.fix.taskId).catch(() => {})
        this.deps.store.bugReports.clearFix(report.id)
    }

    /** Reconcile a report whose linked fix task was archived, deleted, or died without a PR. */
    private reconcileStaleFix(report: StoredBugReport): boolean {
        const { store } = this.deps
        if (!report.fix || report.fix.pullRequestUrl) return false
        const task = store.tasks.get(report.fix.taskId)
        if (!task) {
            store.bugReports.clearFix(report.id)
            this.move(report, 'needs_human', '关联修复任务已删除，交给管理员')
            return true
        }
        const pull = readStoredPull(task)
        if (pull) {
            store.bugReports.setFix(report.id, { ...report.fix, pullRequestUrl: pull.url })
            this.move(report, 'awaiting_deploy', '修复卡已开 PR，合并后部署')
            return true
        }
        if (task.archivedAt !== null) {
            store.bugReports.clearFix(report.id)
            this.move(report, 'closed', '关联任务已归档，自动关闭')
            return true
        }
        const activeRun = store.tasks.getActiveRun(task.id)
        const session = task.currentSessionId ? store.sessions.getSession(task.currentSessionId) : null
        const sessionLifecycle = session?.metadata && typeof session.metadata === 'object'
            ? (session.metadata as { lifecycleState?: unknown }).lifecycleState
            : null
        const sessionDead = session !== null
            && sessionLifecycle !== 'hibernated'
            && (!session.active || sessionLifecycle === 'archived')
        const runDead = !activeRun && (
            task.lastRunStatus === 'orphaned'
            || task.lastRunStatus === 'failed'
            || task.lastRunStatus === 'canceled'
            || sessionDead
        )
        if (runDead) {
            store.bugReports.clearFix(report.id)
            this.move(report, 'needs_human', '修复会话已归档或中断，未生成 PR，可重新开始或忽略')
            return true
        }
        if (report.status === 'queued' && !activeRun) {
            store.bugReports.clearFix(report.id)
            return true
        }
        return false
    }

    private async tick(): Promise<void> {
        const { store, config } = this.deps
        const now = this.now()
        for (const report of store.bugReports.listQueuedWithFix()) {
            this.reconcileStaleFix(report)
        }
        for (const report of store.bugReports.listFixing()) {
            if (this.reconcileStaleFix(report)) continue
            if (report.fix && now - report.fix.startedAt > config.timeoutMs) {
                console.warn(`[bugReports] Fix card ${report.fix.taskId} for ${report.id} timed out`)
                await this.deps.stopTask(report.fix.taskId).catch(() => {})
                this.move(report, 'needs_human', '修复超时，交给管理员')
                continue
            }
            await this.recoverIdleTurn(report)
        }
        // The hub could not open the PR, so an admin opened it from the card:
        // carry on as if the hub had, so the merge still gets deployed.
        for (const report of store.bugReports.listNeedsHumanWithoutPull()) {
            const task = report.fix ? store.tasks.get(report.fix.taskId) : null
            const pull = task ? readStoredPull(task) : null
            if (!report.fix) continue
            if (pull) {
                store.bugReports.setFix(report.id, { ...report.fix, pullRequestUrl: pull.url })
                this.move(report, 'awaiting_deploy', '管理员开了 PR，合并后部署')
                continue
            }
            if (!task) {
                store.bugReports.clearFix(report.id)
                const latest = store.bugReports.get(report.id) ?? report
                this.deps.onUpdated(latest, { source: 'system' })
                continue
            }
            if (task.archivedAt !== null) {
                store.bugReports.clearFix(report.id)
                this.move(report, 'closed', '关联任务已归档，自动关闭')
            }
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

    /** The card's turn ended without a report: go on, then switch to Claude, then ask an admin. */
    private async recoverIdleTurn(report: StoredBugReport): Promise<void> {
        const { store, config } = this.deps
        if (!report.fix) return
        const idle = this.deps.idleTurn(report.fix.taskId)
        if (!idle || this.now() - idle.since < IDLE_TURN_MS) return
        const taskId = report.fix.taskId
        const reason = idle.lastText?.slice(0, 300) ?? null
        const interrupted = (report.fix.interrupted ?? 0) + 1
        console.warn(`[bugReports] Fix card ${taskId} for ${report.id} stopped without a report (${interrupted}): ${reason ?? 'no message'}`)

        if (interrupted === 1) {
            store.bugReports.setFix(report.id, { ...report.fix, interrupted })
            try {
                await this.deps.sendToTask(taskId, CONTINUE_MESSAGE)
                this.move(report, report.status, '修复中途停下，已让它继续')
                return
            } catch (error) {
                console.warn(`[bugReports] Fix card ${taskId} could not be continued:`, error)
            }
        }

        const machineId = config.machineId ?? this.deps.pickMachine()
        if ((store.tasks.get(taskId)?.spawn as BugfixProfile | null | undefined)?.flavor === 'claude' || !machineId) {
            await this.deps.stopTask(taskId).catch(() => {})
            this.move(report, 'needs_human', '修复多次中途停下，交给管理员', reason)
            return
        }
        const { task, agent } = this.createCard(
            report,
            machineId,
            { flavor: 'claude', ...DEFAULT_PROFILES_BY_FLAVOR.claude[report.triage?.severity ?? 'S2'] },
            { interrupted, worktreeSuffix: '-claude' }
        )
        await this.deps.retireTask(taskId).catch((error) => {
            console.warn(`[bugReports] Replaced fix card ${taskId} could not be put away:`, error)
        })
        const isFeature = report.triage?.classification === 'feature_request'
        const moved = this.move(report, isFeature ? 'fixing' : 'reproducing', '修复又停下了，改用 Claude 重新修')
        console.log(`[bugReports] Fix card ${task.id} (${agent}) replaces ${taskId} for ${report.id}`)
        const result = await this.deps.startTask(task.id)
        if (!result.ok) {
            store.bugReports.clearFix(report.id)
            store.tasks.delete(task.id, GIT_HOST_OWNER_NAMESPACE)
            this.move(moved, 'needs_human', `改用 Claude 没能启动：${result.message}`, reason)
        }
    }

    private async startFix(report: StoredBugReport, severity: BugReportSeverity): Promise<void> {
        const { store, config } = this.deps
        const machineId = config.machineId ?? this.deps.pickMachine()
        if (!machineId) return
        const { task, agent } = this.createCard(report, machineId, config.profiles[severity] ?? {})
        const reproducing = this.move(report, 'reproducing', null)
        console.log(`[bugReports] Fix card ${task.id} started for ${report.id} (${severity}, ${agent})`)
        const result = await this.deps.startTask(task.id)
        if (!result.ok) {
            console.warn(`[bugReports] Fix card ${task.id} did not start: ${result.message}`)
            store.bugReports.clearFix(report.id)
            store.tasks.delete(task.id, GIT_HOST_OWNER_NAMESPACE)
            this.move(reproducing, 'needs_human', `修复卡没能启动：${result.message}`)
            return
        }
        const latest = store.bugReports.get(report.id) ?? reproducing
        this.deps.onUpdated(latest, { source: 'system' })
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
                    this.move(
                        report,
                        'needs_human',
                        fix.cannotReproduce >= 2 ? '多次无法复现，交给管理员' : '无法复现，交给管理员'
                    )
                    void this.kick()
                    return { ok: true, message: 'Recorded. An admin takes it from here. Stop now.' }
                }
                this.move(report, 'cannot_reproduce', request.question)
                return { ok: true, message: 'Recorded and your question was sent to the reporter. Stop now; if they answer, the answer arrives here as a new message.' }
            }
            case 'needs_human':
                this.move(report, 'needs_human', '自动修复请求人工接管', request.evidence)
                void this.kick()
                return { ok: true, message: 'Recorded. An admin takes it from here. Stop now.' }
            case 'fixed': {
                const isFeature = report.triage?.classification === 'feature_request'
                const title = request.prTitle?.trim()
                    || (isFeature ? `feat: request ${report.id.slice(0, 8)}` : `fix: problem report ${report.id.slice(0, 8)}`)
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
            this.move(moved, 'needs_human', '转发回复到修复卡失败，交给管理员')
        }
    }

    /** A turn ended. Look again shortly: if the card is still idle then, the tick deals with it. */
    onTurnEnded(sessionId: string): void {
        const task = this.deps.store.tasks.getBySession(sessionId)
        const report = task ? this.deps.store.bugReports.getByFixTask(task.id) : null
        if (!report || !ACTIVE.includes(report.status)) return
        clearTimeout(this.idleChecks.get(sessionId))
        this.idleChecks.set(sessionId, setTimeout(() => {
            this.idleChecks.delete(sessionId)
            void this.kick()
        }, IDLE_TURN_MS + 5_000))
    }

    /** The card's session ended. If it never said how it went, an admin looks. */
    onSessionEnded(sessionId: string): void {
        const task = this.deps.store.tasks.getBySession(sessionId)
        const report = task ? this.deps.store.bugReports.getByFixTask(task.id) : null
        if (!report || !ACTIVE.includes(report.status)) return
        this.move(report, 'needs_human', '修复卡意外结束，交给管理员')
        void this.kick()
    }

    /** A fix task card was explicitly archived without opening a PR: detach and close the report. */
    onTaskArchived(taskId: string): void {
        const report = this.deps.store.bugReports.getByFixTask(taskId)
        if (!report?.fix || report.fix.pullRequestUrl || SETTLED_START_STATUSES.includes(report.status)) return
        this.deps.store.bugReports.clearFix(report.id)
        this.move(report, 'closed', '关联任务已归档，自动关闭')
        void this.kick()
    }

    /** A fix task card was deleted without opening a PR: detach so an admin can restart or ignore. */
    onTaskDeleted(taskId: string): void {
        const report = this.deps.store.bugReports.getByFixTask(taskId)
        if (!report?.fix || report.fix.pullRequestUrl || SETTLED_START_STATUSES.includes(report.status)) return
        this.deps.store.bugReports.clearFix(report.id)
        if (
            report.status === 'queued'
            || report.status === 'reproducing'
            || report.status === 'fixing'
            || report.status === 'cannot_reproduce'
        ) {
            this.move(report, 'needs_human', '关联修复任务已删除，交给管理员')
        } else {
            const latest = this.deps.store.bugReports.get(report.id) ?? report
            this.deps.onUpdated(latest, { source: 'system' })
        }
        void this.kick()
    }
}
