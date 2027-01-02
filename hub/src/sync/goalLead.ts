import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { leadMayRunCommand } from './goalLeadCommands'
import {
    GOAL_EVENT_MARKER,
    GOAL_KICKOFF_MARKER,
    TASK_GOAL_DAILY_WAKES,
    TASK_GOAL_MAX_RUNNING,
    TaskIsolationSchema,
    TaskSpawnConfigSchema,
    computeGoalMaxRunningCards,
    deriveTaskTitle,
    extractAssistantPlainText,
    formatTaskErrorText,
    isGoalLeadFlavor,
    isOwnedByWorkspaceUser,
    stripNotifySummaryFooter,
    unwrapRoleWrappedRecordEnvelope,
    type AgentStateRequest,
    type DeployPull,
    type DeployRun,
    type PermissionMode,
    type TaskGoalBrief,
    type TaskGoalGrantLevel,
    type TaskIsolation,
    type TaskPullRequest,
    type TaskSpawnConfig
} from '@hapi/protocol'
import { z } from 'zod'
import type { CreateTaskGoalRequestSchema } from '@hapi/protocol'
import { isGitHostOwner } from '../gitHost'
import type { Store, StoredTask, StoredTaskGoal, StoredWorkspaceUser } from '../store'
import { computeAutoReviewSummary } from '../handoff/taskSummaries'
import { RpcTargetMissingError } from './rpcGateway'
import { readStoredPull } from './taskReview'
import type { CancelTaskResult, ContinueTaskResult, StartTaskResult } from './taskOrchestrator'

/**
 * Goals with a lead conversation (`docs/dugong-2.0/goals-design.md`).
 *
 * The lead is a card of its own: a Claude session in the goal's repository
 * whose tools (`/cli/goal-lead/*`) open and drive the goal's other cards.
 * The hub wakes it, never a timer: changes on its cards become events, held
 * a minute so a burst arrives as one message, and capped per day so a loop
 * cannot burn quota. What it may do without asking is the goal's grant
 * level; anything above becomes an ask for the owner.
 */

export { computeGoalMaxRunningCards }

export const DEFAULT_GOAL_WAKE_DEBOUNCE_MS = 60_000

export function readGoalWakeDebounceMs(env: NodeJS.ProcessEnv = process.env): number {
    const parsed = Number(env.DUGONG_GOAL_WAKE_DEBOUNCE_MS)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_GOAL_WAKE_DEBOUNCE_MS
}

/** Tools that may be answered for the owner when they stay inside the card's worktree. */
const WORKTREE_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const QUESTION_TOOLS = new Set(['AskUserQuestion'])

export type GoalLeadSession = {
    active: boolean
    /** A turn is in progress (waiting on a prompt counts). */
    thinking: boolean
    requests: Record<string, AgentStateRequest>
}

export type GoalDeployer = {
    matchesPullUrl: (url: string) => boolean
    startCheckForPull: (pull: DeployPull) => Promise<
        | { ok: true; queued?: false; run: { id: string } }
        | { ok: true; queued: true; message: string }
        | { ok: false; error: string }
    >
    confirm: (runId: string) => Promise<{ ok: true } | { ok: false; error: string }>
    listRuns: () => DeployRun[]
    /** First-parent commits in `base..head` on the deploy repo, newest first; null when git cannot tell. */
    commitsBetween: (base: string, head: string) => string[] | null
}

export const GOAL_ATTENTION_KINDS = [
    'brief_draft',
    'brief_pending',
    'ask',
    'merge_ask',
    'deploy_ask',
    'paused',
    'review',
    'lead_disconnected',
    'lead_permission',
    'lead_reply'
] as const

export type GoalAttentionKind = typeof GOAL_ATTENTION_KINDS[number]

const GOAL_ATTENTION_KIND_SET = new Set<string>(GOAL_ATTENTION_KINDS)

export function isGoalAttentionKind(value: string): value is GoalAttentionKind {
    return GOAL_ATTENTION_KIND_SET.has(value)
}

export type GoalAttentionNotice = {
    goal: StoredTaskGoal
    kind: GoalAttentionKind
    /** Stable discriminator within `(goal.id, kind)` used for deduplication and stale-alert checks. */
    key: string
    title: string
    body: string
    urgent: boolean
}

export type GoalLeadDeps = {
    store: Store
    isPilotUser: (namespace: string, workspaceUserId: string) => boolean
    /** Probes whether a goal's workdir on a machine is inside a Git repo; null when unknown. */
    isGitRepo?: (machineId: string, workdir: string) => Promise<boolean | null>
    startTask: (taskId: string, namespace: string, prompt?: string) => Promise<StartTaskResult>
    continueTask: (taskId: string, namespace: string, prompt: string) => Promise<ContinueTaskResult>
    cancelTask: (taskId: string, namespace: string) => Promise<CancelTaskResult>
    getSession: (sessionId: string) => GoalLeadSession | null
    sendMessage: (sessionId: string, text: string) => Promise<void>
    answerRequest: (sessionId: string, requestId: string, decision: 'approve' | 'deny', answers?: Record<string, string[]>) => Promise<void>
    mergePull: (taskId: string, namespace: string) => Promise<{ ok: true; pull: TaskPullRequest } | { ok: false; error: string }>
    getDeployer: () => GoalDeployer | null
    notify: (goal: StoredTaskGoal, title: string, body: string) => void
    onGoalAttention?: (notice: GoalAttentionNotice) => void
    publishGoal: (goal: StoredTaskGoal) => void
    publishTask: (task: StoredTask) => void
    /** Optional dynamic concurrency resolver backed by online machine slot capacity; defaults to `TASK_GOAL_MAX_RUNNING` (3). */
    resolveMaxRunningCards?: (namespace: string, goal: StoredTaskGoal, runningCards: number) => number
    /** Optional check whether a goal's child card is currently waiting in the concurrency queue. */
    isTaskQueued?: (taskId: string) => boolean
    wakeDebounceMs?: number
    now?: () => number
}

export type GoalResult<T> = { ok: true; value: T } | { ok: false; status: 400 | 403 | 404 | 409 | 503; error: string }

const ok = <T>(value: T): GoalResult<T> => ({ ok: true, value })
const fail = (status: 400 | 403 | 404 | 409 | 503, error: string): GoalResult<never> => ({ ok: false, status, error })

export const GoalTaskCreateSchema = z.object({
    title: z.string().trim().min(1).max(200),
    prompt: z.string().trim().min(1).max(20_000),
    isolation: TaskIsolationSchema.optional()
})

export const GoalTaskAnswerSchema = z.object({
    taskId: z.string().min(1),
    requestId: z.string().min(1),
    decision: z.enum(['approve', 'deny']),
    answers: z.record(z.string(), z.array(z.string())).optional()
})

function pullFacts(task: StoredTask): TaskPullRequest | null {
    return readStoredPull(task)
}

function grantName(level: TaskGoalGrantLevel): string {
    return level === 1 ? '① 只开卡' : level === 2 ? '② 能合并' : '③ 能合并能部署'
}

const TERMINAL_DEPLOY_RUN_STATUSES = new Set<string>([
    'done',
    'failed',
    'rolled_back',
    'cancelled',
    'superseded'
])

/** True when a deploy run has reached a terminal state. */
export function isTerminalDeployRunStatus(status: string): boolean {
    return TERMINAL_DEPLOY_RUN_STATUSES.has(status)
}

/** True when a deploy run has left `ready` (e.g. deploying/watching or terminal), so its clickable deploy ask must be closed. */
export function shouldCloseDeployAsk(status: string): boolean {
    return status !== 'ready'
}

/** Human-readable Chinese explanation when a deploy run is not in the `ready` state. */
export function formatNonReadyDeployRunMessage(status: string): string {
    switch (status) {
        case 'checking':
            return '该部署单正在「检查中」，请等待检查完成后再部署'
        case 'deploying':
            return '该部署单正在「部署中」，暂不能重复触发部署'
        case 'watching':
            return '该部署单正在「上线观测中」，暂不能重复触发部署'
        case 'done':
            return '该部署单当前处于「已完成部署」状态，无需重复部署'
        case 'failed':
            return '该部署单当前处于「检查或部署已失败」状态，无法直接部署'
        case 'rolled_back':
            return '该部署单当前处于「已回滚」状态，无法直接部署'
        case 'superseded':
            return '该部署单当前处于「已被更新版本替代」状态，无需重复部署'
        case 'cancelled':
            return '该部署单当前处于「已取消」状态，无需重复部署'
        default:
            return `该部署单当前处于「${status}」状态，暂不能触发部署`
    }
}

function inside(path: unknown, root: string | null): boolean {
    if (typeof path !== 'string' || !root) return false
    const resolved = posix.resolve(root, path)
    const trimmedRoot = root.endsWith('/') ? root.slice(0, -1) : root
    return resolved === trimmedRoot || resolved.startsWith(`${trimmedRoot}/`)
}

/**
 * Effective permission mode for a goal lead session.
 * `agy` rejects Claude-specific modes like `default`/`auto`/`acceptEdits` at startup
 * or stalls on every tool call, so map agy goal leads to `always-proceed` unless
 * `request-review` was explicitly chosen.
 */
export function resolveGoalLeadPermissionMode(spawn: Pick<TaskSpawnConfig, 'flavor' | 'permissionMode'>): PermissionMode {
    if (spawn.flavor === 'agy') {
        return spawn.permissionMode === 'request-review' ? 'request-review' : 'always-proceed'
    }
    return spawn.permissionMode ?? 'default'
}

/**
 * Effective permission mode for a goal's child cards.
 * Claude cards run with `acceptEdits`; agy cards run with `always-proceed`.
 */
export function resolveGoalCardPermissionMode(flavor: TaskSpawnConfig['flavor']): PermissionMode {
    return flavor === 'agy' ? 'always-proceed' : 'acceptEdits'
}

/**
 * The root directory a goal card is allowed to work inside.
 * Worktree cards must have an attached `worktreePath` (fail closed before attach);
 * `simple` cards work directly in `task.workdir` (their `worktreePath` stays null).
 */
export function cardWorkingDir(task: Pick<StoredTask, 'isolation' | 'workdir' | 'worktreePath'>): string | null {
    if (task.worktreePath) return task.worktreePath
    return task.isolation === 'simple' ? task.workdir : null
}

/**
 * Detects whether `workdir` on a machine is inside a Git repository by walking
 * upward within `workspaceRoots` using `listMachineDirectory(..., includeHidden=true)`,
 * with a fallback to checking `<workdir>/.git` via `checkPathsExist`.
 * Returns `null` if the machine could not answer.
 */
export async function detectMachineGitRepo(
    listDirectory: (path: string, includeHidden?: boolean) => Promise<{ success: boolean; entries?: Array<{ name: string; type: string }> }>,
    checkPathsExist: (paths: string[]) => Promise<Record<string, boolean>>,
    workdir: string,
    workspaceRoots: readonly string[] = []
): Promise<boolean | null> {
    const normalized = posix.normalize(workdir).replace(/\/+$/, '') || '/'
    const roots = workspaceRoots.map((root) => posix.normalize(root).replace(/\/+$/, '') || '/')
    const inRoots = (candidate: string) =>
        roots.length === 0 || roots.some((root) => candidate === root || candidate.startsWith(root === '/' ? '/' : `${root}/`))

    let current = normalized
    let sawValidListing = false
    for (let depth = 0; depth < 16; depth += 1) {
        const res = await listDirectory(current, true).catch(() => null)
        if (!res?.success || !Array.isArray(res.entries)) {
            break
        }
        sawValidListing = true
        if (res.entries.some((entry) => entry.name === '.git' && (entry.type === 'directory' || entry.type === 'file'))) {
            return true
        }
        const parent = posix.dirname(current)
        if (parent === current || !inRoots(parent)) {
            break
        }
        current = parent
    }
    if (sawValidListing) {
        return false
    }
    const gitPath = posix.join(normalized, '.git')
    const exists = await checkPathsExist([gitPath]).catch(() => null)
    if (exists && typeof exists[gitPath] === 'boolean') {
        return exists[gitPath]
    }
    return null
}

function requestPath(request: AgentStateRequest): unknown {
    const args = request.arguments as Record<string, unknown> | null
    if (!args || typeof args !== 'object') return undefined
    return args.file_path ?? args.filePath ?? args.notebook_path ?? args.path
}

/**
 * May the lead answer this for the owner? Denying always is; approving only
 * questions, file tools inside the card's worktree, and the plain test / read
 * / commit commands of `leadMayRunCommand`.
 */
export function leadMayAnswer(request: AgentStateRequest, decision: 'approve' | 'deny', worktree: string | null): boolean {
    if (decision === 'deny') return true
    if (QUESTION_TOOLS.has(request.tool)) return true
    if (request.tool === 'Bash') {
        const args = request.arguments as Record<string, unknown> | null
        return typeof args?.command === 'string' && leadMayRunCommand(args.command, worktree)
    }
    if (!WORKTREE_TOOLS.has(request.tool) || !worktree) return false
    const args = (request.arguments ?? {}) as Record<string, unknown>
    const searches = request.tool === 'Grep' || request.tool === 'Glob' || request.tool === 'LS'
    // Grep / Glob without a path search the session's own directory, the worktree.
    const path = requestPath(request) ?? (searches ? worktree : undefined)
    if (!inside(path, worktree)) return false
    if (searches) {
        // A glob is a path too: `/home/u/.ssh/*` or `../../**` reach outside.
        const glob = request.tool === 'Glob' ? args.pattern : args.glob
        if (glob !== undefined && !globStaysInside(glob, path as string, worktree)) return false
        return true
    }
    if (request.tool === 'Read') return true
    // Writing the agent's own settings or git internals would hand the card
    // new permissions or hooks: the owner's call.
    return !touchesControlFiles(path as string, worktree)
}

function globStaysInside(glob: unknown, base: string, worktree: string): boolean {
    if (typeof glob !== 'string') return false
    if (glob.startsWith('~') || glob.split('/').includes('..')) return false
    return inside(posix.resolve(base, glob), worktree)
}

function touchesControlFiles(path: string, worktree: string): boolean {
    const relative = posix.relative(worktree, posix.resolve(worktree, path))
    return relative.split('/').some((segment) => segment === '.git' || segment === '.claude' || segment === '.dugong')
}

function summariseRequest(request: AgentStateRequest): string {
    const path = requestPath(request)
    if (typeof path === 'string') return `${request.tool} ${path}`
    const args = request.arguments as Record<string, unknown> | null
    const command = args && typeof args === 'object' && typeof args.command === 'string' ? args.command : null
    if (command) return `${request.tool}: ${command.slice(0, 160)}`
    return request.tool
}

function briefKey(brief: TaskGoalBrief): string {
    return createHash('sha256')
        .update(`${brief.goal}\0${brief.accept}\0${brief.dont}`)
        .digest('hex')
        .slice(0, 12)
}

export class GoalLead {
    private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
    private readonly flushing = new Set<string>()
    private readonly flushAgain = new Set<string>()
    private readonly failures = new Map<string, number>()
    private readonly seenLeadRequests = new Map<string, Set<string>>()
    private readonly lastNotifiedLeadReplySeq = new Map<string, number>()
    private readonly debounceMs: number

    constructor(private readonly deps: GoalLeadDeps) {
        this.debounceMs = deps.wakeDebounceMs ?? DEFAULT_GOAL_WAKE_DEBOUNCE_MS
    }

    private now(): number {
        return this.deps.now?.() ?? Date.now()
    }

    /** After a restart: settle stale deploy asks and deliver whatever was waiting. */
    start(): void {
        this.reconcileDeployAsks()
        for (const goalId of this.deps.store.taskGoals.goalIdsWithEvents()) this.schedule(goalId)
    }

    stop(): void {
        for (const timer of this.timers.values()) clearTimeout(timer)
        this.timers.clear()
        this.seenLeadRequests.clear()
        this.lastNotifiedLeadReplySeq.clear()
    }

    private changed(goalId: string): StoredTaskGoal | null {
        const goal = this.deps.store.taskGoals.get(goalId)
        if (goal) this.deps.publishGoal(goal)
        return goal
    }

    private emitAttention(notice: GoalAttentionNotice): void {
        this.deps.notify(notice.goal, notice.title, notice.body)
        this.deps.onGoalAttention?.(notice)
    }

    // ---- creation -------------------------------------------------------

    async create(
        namespace: string,
        user: StoredWorkspaceUser,
        body: Omit<z.output<typeof CreateTaskGoalRequestSchema>, 'machineId'> & { machineId: string }
    ): Promise<GoalResult<StoredTaskGoal>> {
        const { store } = this.deps
        if (!isOwnedByWorkspaceUser([body.workdir], user.paths)) {
            return fail(400, 'workdir is outside this person\'s directories')
        }
        if (!isGoalLeadFlavor(body.spawn.flavor)) return fail(400, 'Only Claude or agy can lead a goal for now')
        let isolation: TaskIsolation = body.isolation ?? 'worktree'
        if (!body.isolation && this.deps.isGitRepo) {
            const gitRepo = await this.deps.isGitRepo(body.machineId, body.workdir).catch(() => null)
            if (gitRepo === false) isolation = 'simple'
        }
        const leadSpawn: TaskSpawnConfig = {
            ...body.spawn,
            permissionMode: resolveGoalLeadPermissionMode(body.spawn)
        }
        const title = body.title ?? deriveTaskTitle(body.text)
        const lead = store.tasks.create({
            namespace,
            title,
            prompt: body.text,
            workdir: body.workdir,
            machineId: body.machineId,
            isolation: 'simple',
            column: 'ready',
            spawn: leadSpawn
        })
        const goal = store.taskGoals.create({
            namespace,
            workspaceUserId: user.id,
            title,
            machineId: body.machineId,
            workdir: body.workdir,
            isolation,
            spawn: leadSpawn,
            leadTaskId: lead.id
        })
        this.deps.publishTask(lead)
        const started = await this.deps.startTask(lead.id, namespace, this.kickoff(goal, body.text))
        this.changed(goal.id)
        if (started.outcome !== 'started' && started.outcome !== 'queued') {
            const detail = 'message' in started && typeof started.message === 'string' ? started.message : started.outcome
            return fail(503, `目标建好了，但主对话没能启动：${detail}`)
        }
        return ok(store.taskGoals.get(goal.id) ?? goal)
    }

    private kickoff(goal: StoredTaskGoal, text: string): string {
        return [
            GOAL_KICKOFF_MARKER,
            this.context(goal),
            '',
            text
        ].join('\n')
    }

    /**
     * Only live, non-archived, unfinished cards with an active run occupy
     * the goal's concurrency slots. Finished (`done`) or archived cards may
     * keep an idle interactive CLI session connected after their PR merges.
     */
    private isCardActivelyRunning(taskId: string, existingTask?: StoredTask | null): boolean {
        const task = existingTask === undefined ? this.deps.store.tasks.get(taskId) : existingTask
        if (!task || task.archivedAt !== null || task.column === 'done') return false
        return this.deps.store.tasks.getActiveRun(task.id) !== null
    }

    private isCardQueued(taskId: string, existingTask?: StoredTask | null): boolean {
        if (!this.deps.isTaskQueued) return false
        const task = existingTask === undefined ? this.deps.store.tasks.get(taskId) : existingTask
        if (!task || task.archivedAt !== null || task.column !== 'ready') return false
        return this.deps.isTaskQueued(task.id) === true
    }

    private maxRunningCards(goal: StoredTaskGoal, runningCards: number): number {
        if (!this.deps.resolveMaxRunningCards) {
            return TASK_GOAL_MAX_RUNNING
        }
        const resolved = this.deps.resolveMaxRunningCards(goal.namespace, goal, runningCards)
        if (!Number.isFinite(resolved) || resolved < 1) {
            return TASK_GOAL_MAX_RUNNING
        }
        const floored = Math.floor(resolved)
        return goal.cardBudget > 0 ? Math.min(floored, goal.cardBudget) : floored
    }

    /** What the lead must not lose: sent with every message the hub writes to it. */
    context(goal: StoredTaskGoal): string {
        const fresh = this.deps.store.taskGoals.get(goal.id) ?? goal
        const brief = fresh.brief
        const running = fresh.taskIds.filter((id) => this.isCardActivelyRunning(id)).length
        const queued = this.deps.isTaskQueued
            ? fresh.taskIds.filter((id) => !this.isCardActivelyRunning(id) && this.isCardQueued(id)).length
            : 0
        const maxRunning = this.maxRunningCards(fresh, running)
        const lines = [
            '<goal-context>',
            `goal id: ${fresh.id} · status: ${fresh.status} · grant: ${grantName(fresh.grantLevel)}`,
            fresh.isolation === 'simple'
                ? `workdir: ${fresh.workdir} · isolation: simple`
                : `repo: ${fresh.workdir} · isolation: worktree`,
            fresh.isolation === 'simple'
                ? 'mode note: simple directory (non-Git or shared workdir; no worktree/PR). When opening parallel cards, assign each card an exclusive, non-overlapping subdirectory or file boundary in its prompt.'
                : null,
            brief
                ? [
                    `brief (${fresh.briefConfirmedAt ? 'confirmed by the owner' : 'NOT confirmed yet'}):`,
                    `- 要达成什么: ${brief.goal}`,
                    `- 怎么验收: ${brief.accept}`,
                    `- 不能动什么: ${brief.dont}`
                ].join('\n')
                : 'brief: none yet — agree it with the owner, then save it with goal_brief_write',
            fresh.pendingBrief ? 'a rewrite of the brief waits for the owner; until then the confirmed one holds' : null,
            `cards: ${fresh.taskIds.length} of ${fresh.cardBudget} opened, ${running} running${queued > 0 ? `, ${queued} queued` : ''} (at most ${maxRunning})`,
            fresh.asks.length > 0 ? `open asks to the owner: ${fresh.asks.map((ask) => ask.title).join('; ')}` : null,
            '</goal-context>'
        ]
        return lines.filter((line): line is string => line !== null).join('\n')
    }

    // ---- events ---------------------------------------------------------

    /** Lead session state changed: alert the owner immediately on new lead permission/question requests, and publish when cleared. */
    onLeadSessionUpdated(sessionId: string): void {
        const { store } = this.deps
        const task = store.tasks.getBySession(sessionId)
        if (!task || task.currentSessionId !== sessionId) {
            this.seenLeadRequests.delete(sessionId)
            return
        }
        const goal = store.taskGoals.getByLeadTask(task.id)
        if (!goal || goal.status === 'done') {
            this.seenLeadRequests.delete(sessionId)
            return
        }
        if (!this.deps.isPilotUser(goal.namespace, goal.workspaceUserId)) return
        const session = this.deps.getSession(sessionId)
        const prevIds = this.seenLeadRequests.get(sessionId) ?? new Set<string>()
        if (!session || !session.active) {
            this.seenLeadRequests.delete(sessionId)
            if (prevIds.size > 0) this.changed(goal.id)
            return
        }
        const entries = Object.entries(session.requests)
        const currentIds = new Set(entries.map(([requestId]) => requestId))
        this.seenLeadRequests.set(sessionId, currentIds)
        for (const [requestId, request] of entries) {
            if (prevIds.has(requestId)) continue
            this.emitAttention({
                goal,
                kind: 'lead_permission',
                key: requestId,
                title: '目标主对话待审批',
                body: `「${goal.title}」：${summariseRequest(request)}`.slice(0, 300),
                urgent: false
            })
        }
        const resolvedAny = [...prevIds].some((id) => !currentIds.has(id))
        if (resolvedAny) {
            this.changed(goal.id)
        }
    }

    /** Lead finished a turn: during alignment (before a brief or ask is written), alert the owner to reply. */
    onLeadSessionReady(sessionId: string): void {
        const { store } = this.deps
        const task = store.tasks.getBySession(sessionId)
        if (!task || task.currentSessionId !== sessionId) return
        const goal = store.taskGoals.getByLeadTask(task.id)
        if (!goal || goal.status !== 'aligning') return
        if (goal.brief !== null || goal.asks.length > 0) return
        if (!this.deps.isPilotUser(goal.namespace, goal.workspaceUserId)) return
        const session = this.deps.getSession(sessionId)
        if (session?.active && Object.keys(session.requests).length > 0) return

        const recent = store.messages.getMessages(sessionId, 12)
        const latestSeq = recent[recent.length - 1]?.seq ?? 0
        if (latestSeq > 0 && this.lastNotifiedLeadReplySeq.get(sessionId) === latestSeq) {
            return
        }

        let replySnippet = ''
        for (let i = recent.length - 1; i >= 0; i -= 1) {
            const record = unwrapRoleWrappedRecordEnvelope(recent[i].content)
            if (!record) continue
            if (record.role === 'user') break
            if (record.role !== 'agent') continue
            const text = extractAssistantPlainText(record.content)
            if (!text) continue
            const cleaned = stripNotifySummaryFooter(text).replace(/\s+/g, ' ').trim()
            if (cleaned) {
                replySnippet = cleaned.slice(0, 140)
                break
            }
        }

        if (latestSeq > 0) {
            this.lastNotifiedLeadReplySeq.set(sessionId, latestSeq)
        }
        const body = replySnippet
            ? `「${goal.title}」：${replySnippet}`.slice(0, 220)
            : `「${goal.title}」的主对话已回复，等你确认。`
        this.emitAttention({
            goal,
            kind: 'lead_reply',
            key: latestSeq > 0 ? String(latestSeq) : 'aligning-reply',
            title: '目标对齐等你回复',
            body,
            urgent: false
        })
    }

    /** A card changed: if it is a goal's card and something worth telling happened, queue it. */
    onTaskChanged(task: StoredTask): void {
        const { store } = this.deps
        const goalId = store.taskGoals.goalIdForTask(task.id)
        if (!goalId) return
        const facts = this.cardFacts(task)
        const previous = store.taskGoals.getSeen(task.id)
        if (!store.taskGoals.swapSeen(task.id, facts.fingerprint)) return
        let before: { state: string; outside: string } | null = null
        try {
            before = previous ? JSON.parse(previous) as { state: string; outside: string } : null
        } catch {
            before = null
        }
        const outsideChanged = !before || before.outside !== facts.outside
        const stateChanged = !before || before.state !== facts.state
        // A card going back to work is not news; its PR, deploy, a stop or a
        // prompt the lead may answer is.
        const settled = !facts.working && (task.column !== 'running' || facts.answerable)
        if (!outsideChanged && !(stateChanged && settled)) return
        if (!before && !facts.hasOutside && !settled) return
        store.taskGoals.enqueueEvent(goalId, facts.line)
        this.changed(goalId)
        this.schedule(goalId)
    }

    private deployerFor(namespace: string): GoalDeployer | null {
        return isGitHostOwner(namespace) ? this.deps.getDeployer() : null
    }

    /** Close open deploy asks whose deploy runs are no longer `ready` (e.g. deploying/watching/terminal) or no longer exist. */
    private reconcileDeployAsks(): void {
        const { store } = this.deps
        const deployer = this.deps.getDeployer()
        if (!deployer) return
        const runsById = new Map(deployer.listRuns().map((run) => [run.id, run]))
        for (const goal of store.taskGoals.listByStatus(['active', 'review', 'paused'])) {
            if (!isGitHostOwner(goal.namespace)) continue
            const staleRunIds: string[] = []
            let resolvedOrphaned = false
            for (const ask of goal.asks) {
                if (ask.kind !== 'deploy') continue
                if (!ask.runId) {
                    if (store.taskGoals.resolveAsk(goal.id, ask.id)) resolvedOrphaned = true
                    continue
                }
                const run = runsById.get(ask.runId) ?? store.deployRuns.get(ask.runId)
                if (!run || shouldCloseDeployAsk(run.status)) {
                    staleRunIds.push(ask.runId)
                }
            }
            const resolvedCount = staleRunIds.length > 0
                ? store.taskGoals.resolveDeployAsks(goal.id, staleRunIds)
                : 0
            if (resolvedCount > 0 || resolvedOrphaned) {
                this.changed(goal.id)
            }
        }
    }

    private findDeployRun(deployer: GoalDeployer, runId: string): DeployRun | null {
        return deployer.listRuns().find((entry) => entry.id === runId)
            ?? this.deps.store.deployRuns.get(runId)
    }

    /** Deploy runs moved: close finished deploy asks and re-look at every card of a live goal with a merged PR. */
    onDeploysChanged(): void {
        const { store } = this.deps
        this.reconcileDeployAsks()
        for (const goal of store.taskGoals.listByStatus(['active', 'review', 'paused'])) {
            if (!isGitHostOwner(goal.namespace)) continue
            for (const taskId of goal.taskIds) {
                const task = store.tasks.get(taskId)
                if (task && pullFacts(task)?.state === 'merged') this.onTaskChanged(task)
            }
        }
    }

    private deployRunFor(namespace: string, pull: TaskPullRequest | null): DeployRun | null {
        if (!pull || pull.state !== 'merged') return null
        const runs = this.deployerFor(namespace)?.listRuns() ?? []
        return runs.find((run) => run.pulls.some((entry) => entry.url === pull.url)) ?? null
    }

    private cardFacts(task: StoredTask) {
        const pull = pullFacts(task)
        const run = this.deployRunFor(task.namespace, pull)
        const session = task.currentSessionId ? this.deps.getSession(task.currentSessionId) : null
        // Only prompts the lead may approve wake it. Commands and the like are
        // the owner's: the card's own notification already reaches them, and
        // waking the lead for them only spends a wake.
        const cardRoot = cardWorkingDir(task)
        const requests = session?.active
            ? Object.entries(session.requests).filter(([, request]) => leadMayAnswer(request, 'approve', cardRoot))
            : []
        const ownerPrompts = session?.active ? Object.keys(session.requests).length - requests.length : 0
        const working = Boolean(session?.active && session.thinking) && requests.length === 0
        const review = computeAutoReviewSummary(this.deps.store.taskAutoReviews.latestByTaskIds([task.id]).get(task.id) ?? null, false)
        const state = JSON.stringify({
            column: task.column,
            run: task.lastRunStatus,
            working,
            requests: requests.map(([id]) => id).sort()
        })
        const outside = JSON.stringify({
            pr: pull ? [pull.number, pull.state, pull.checks, pull.mergeState ?? null, pull.headSha ?? null] : null,
            review: review ? [review.outcome ?? null, review.majors ?? null] : null,
            deploy: run ? [run.id, run.status] : null
        })
        const formattedError = formatTaskErrorText(task.lastError, 'zh-CN')
        const parts = [
            `卡「${task.title}」(${task.id})：${task.column}`,
            working ? '还在跑' : ownerPrompts > 0 ? `等负责人批 ${ownerPrompts} 个请求` : '这一轮停了',
            task.lastRunStatus ? `上一轮 ${task.lastRunStatus}` : null,
            formattedError ? `错误 ${formattedError.slice(0, 200)}` : null,
            pull ? `PR #${pull.number} ${pull.state}，CI ${pull.checks ?? 'none'}${pull.mergeState ? `，${pull.mergeState}` : ''}` : null,
            review ? `自审 ${review.outcome ?? '进行中'}${typeof review.majors === 'number' ? `（${review.majors} 个大问题）` : ''}` : null,
            run ? `部署 ${run.status}（${run.id}）` : null,
            requests.length > 0 ? `等待回答：${requests.map(([id, request]) => `${summariseRequest(request)} [${id}]`).join('；')}` : null
        ]
        return {
            fingerprint: JSON.stringify({ state, outside }),
            state,
            outside,
            hasOutside: Boolean(pull || run),
            working,
            answerable: requests.length > 0,
            line: parts.filter(Boolean).join('，')
        }
    }

    /** Something the owner did that the lead should hear about. */
    tell(goalId: string, line: string): void {
        this.deps.store.taskGoals.enqueueEvent(goalId, line)
        this.schedule(goalId, 0)
    }

    private schedule(goalId: string, delay = this.debounceMs): void {
        if (this.timers.has(goalId)) {
            if (delay > 0) return
            clearTimeout(this.timers.get(goalId))
        }
        const timer = setTimeout(() => {
            this.timers.delete(goalId)
            void this.flush(goalId).catch((error) => {
                if (error instanceof RpcTargetMissingError) {
                    console.warn(`[goals] flush ${goalId} skipped (target offline: ${error.code}, ${error.method})`)
                    return
                }
                console.error(`[goals] flush ${goalId} failed:`, error)
            })
        }, delay)
        this.timers.set(goalId, timer)
    }

    /** Deliver queued events to the lead as one message. */
    async flush(goalId: string): Promise<'sent' | 'nothing' | 'held' | 'failed'> {
        if (this.flushing.has(goalId)) {
            // Whatever arrived meanwhile goes out right after this delivery.
            this.flushAgain.add(goalId)
            return 'held'
        }
        this.flushing.add(goalId)
        let outcome: 'sent' | 'nothing' | 'held' | 'failed' = 'nothing'
        try {
            outcome = await this.flushOnce(goalId)
            return outcome
        } finally {
            this.flushing.delete(goalId)
            if (outcome === 'failed') {
                const failures = (this.failures.get(goalId) ?? 0) + 1
                this.failures.set(goalId, failures)
                // Back off: debounce, 2×, 4× … up to half an hour, then wait for the next change.
                if (failures <= 6) this.schedule(goalId, Math.min(this.debounceMs * 2 ** failures, 30 * 60_000))
            } else if (outcome === 'sent') {
                this.failures.delete(goalId)
            }
            if (this.flushAgain.delete(goalId) && outcome !== 'failed') this.schedule(goalId)
        }
    }

    private async flushOnce(goalId: string): Promise<'sent' | 'nothing' | 'held' | 'failed'> {
        const { store } = this.deps
        const goal = store.taskGoals.get(goalId)
        if (!goal) return 'nothing'
        const events = store.taskGoals.listEvents(goalId)
        if (events.length === 0) return 'nothing'
        // Paused and done goals keep their events; resume delivers them.
        if (goal.status !== 'active' && goal.status !== 'review') return 'held'
        if (!this.deps.isPilotUser(goal.namespace, goal.workspaceUserId)) return 'held'
        if (!store.taskGoals.takeWake(goal.id, TASK_GOAL_DAILY_WAKES, this.now())) {
            const reason = `今天叫醒主对话 ${TASK_GOAL_DAILY_WAKES} 次了`
            if (store.taskGoals.transition(goal.id, ['active', 'review'], 'paused', reason)) {
                const updated = this.changed(goal.id) ?? store.taskGoals.get(goal.id) ?? goal
                this.emitAttention({
                    goal: updated,
                    kind: 'paused',
                    key: `wake-limit-${updated.updatedAt}`,
                    title: '目标暂停了',
                    body: `「${goal.title}」${reason}，点继续才会再叫醒。`,
                    urgent: true
                })
            }
            return 'held'
        }
        const text = [
            GOAL_EVENT_MARKER,
            this.context(goal),
            '',
            ...events.map((event) => `- ${event.text}`)
        ].join('\n')
        const delivered = await this.deliverToLead(goal, text)
        if (!delivered) {
            store.taskGoals.giveBackWake(goal.id)
            // Told once per outage; the retries are quiet.
            if (!this.failures.has(goal.id)) {
                this.emitAttention({
                    goal,
                    kind: 'lead_disconnected',
                    key: 'disconnected',
                    title: '主对话断开了',
                    body: `「${goal.title}」的主对话没接上，打开目标页看看。`,
                    urgent: true
                })
            }
            return 'failed'
        }
        store.taskGoals.dropEvents(goal.id, events[events.length - 1].id)
        this.changed(goal.id)
        return 'sent'
    }

    private async deliverToLead(goal: StoredTaskGoal, text: string): Promise<boolean> {
        const lead = this.deps.store.tasks.get(goal.leadTaskId)
        if (!lead) return false
        return await this.deliverToCard(lead, goal.namespace, text)
    }

    private async deliverToCard(task: StoredTask, namespace: string, text: string): Promise<boolean> {
        const session = task.currentSessionId ? this.deps.getSession(task.currentSessionId) : null
        if (task.currentSessionId && session?.active) {
            try {
                await this.deps.sendMessage(task.currentSessionId, text)
                return true
            } catch (error) {
                if (error instanceof RpcTargetMissingError) {
                    console.warn(`[goals] sendMessage to ${task.currentSessionId} skipped (target offline: ${error.code}, ${error.method})`)
                }
                // Fall through to bringing it back.
            }
        }
        const continued = await this.deps.continueTask(task.id, namespace, text).catch(() => null)
        if (continued?.outcome === 'started') return true
        if (continued?.outcome === 'already-running' && task.currentSessionId) {
            await this.deps.sendMessage(task.currentSessionId, text).catch(() => {})
            return true
        }
        const started = await this.deps.startTask(task.id, namespace, text).catch(() => null)
        return started?.outcome === 'started'
    }

    // ---- the lead's tools -------------------------------------------------

    /** The goal whose lead is this session, or why not. */
    resolveLead(sessionId: string, namespace: string, marker: string): GoalResult<StoredTaskGoal> {
        const { store } = this.deps
        const task = store.tasks.getBySession(sessionId)
        if (!task || task.namespace !== namespace || task.currentSessionId !== sessionId) return fail(403, 'Not a goal lead session')
        const goal = store.taskGoals.getByLeadTask(task.id)
        if (!goal || !store.taskGoals.leadMarkerMatches(goal.id, marker)) return fail(403, 'Not a goal lead session')
        if (!this.deps.isPilotUser(goal.namespace, goal.workspaceUserId)) return fail(403, 'Workspace user is disabled')
        return ok(goal)
    }

    describe(goal: StoredTaskGoal) {
        const { store } = this.deps
        const deployer = this.deployerFor(goal.namespace)
        return {
            id: goal.id,
            title: goal.title,
            status: goal.status,
            pauseReason: goal.pauseReason,
            brief: goal.brief,
            briefConfirmed: goal.briefConfirmedAt !== null,
            pendingBrief: goal.pendingBrief,
            grant: grantName(goal.grantLevel),
            grantLevel: goal.grantLevel,
            repo: goal.workdir,
            workdir: goal.workdir,
            isolation: goal.isolation,
            cardBudget: goal.cardBudget,
            wakesToday: goal.wakesToday,
            deployPipeline: deployer ? 'configured' : 'none on this hub',
            asks: goal.asks,
            cards: goal.taskIds.map((taskId) => {
                const task = store.tasks.get(taskId)
                if (!task) return { taskId, gone: true }
                const pull = pullFacts(task)
                const session = task.currentSessionId ? this.deps.getSession(task.currentSessionId) : null
                const run = this.deployRunFor(task.namespace, pull)
                return {
                    taskId,
                    title: task.title,
                    column: task.column,
                    running: this.isCardActivelyRunning(task.id, task),
                    lastRunStatus: task.lastRunStatus,
                    lastError: formatTaskErrorText(task.lastError, 'zh-CN'),
                    sessionId: task.currentSessionId,
                    isolation: task.isolation,
                    workdir: cardWorkingDir(task) ?? task.workdir,
                    branch: task.branch,
                    worktree: task.worktreePath,
                    pullRequest: pull ? {
                        number: pull.number,
                        url: pull.url,
                        state: pull.state,
                        checks: pull.checks,
                        mergeState: pull.mergeState ?? null,
                        failingChecks: pull.failingChecks ?? []
                    } : null,
                    deploy: run ? { runId: run.id, status: run.status, error: run.error } : null,
                    waitingOn: session?.active
                        ? Object.entries(session.requests).map(([requestId, request]) => ({ requestId, tool: request.tool, summary: summariseRequest(request) }))
                        : []
                }
            })
        }
    }

    writeBrief(goal: StoredTaskGoal, brief: TaskGoalBrief): GoalResult<{ state: 'draft' | 'pending' }> {
        const { store } = this.deps
        if (goal.status === 'done') return fail(409, 'The goal is done')
        if (goal.briefConfirmedAt === null) {
            store.taskGoals.setBrief(goal.id, brief)
            const updated = this.changed(goal.id)
            if (updated) {
                this.emitAttention({
                    goal: updated,
                    kind: 'brief_draft',
                    key: briefKey(brief),
                    title: '目标说明写好了',
                    body: `「${goal.title}」的说明等你确认，确认前不会开卡。`,
                    urgent: false
                })
            }
            return ok({ state: 'draft' })
        }
        store.taskGoals.setPendingBrief(goal.id, brief)
        const updated = this.changed(goal.id)
        if (updated) {
            this.emitAttention({
                goal: updated,
                kind: 'brief_pending',
                key: briefKey(brief),
                title: '目标说明要改',
                body: `「${goal.title}」的主对话改了说明，等你确认；之前按旧的办。`,
                urgent: false
            })
        }
        return ok({ state: 'pending' })
    }

    async createCard(
        goal: StoredTaskGoal,
        input: z.output<typeof GoalTaskCreateSchema>
    ): Promise<GoalResult<{ taskId: string; sessionId: string | null; queued?: boolean; queuePosition?: number }>> {
        const { store } = this.deps
        if (goal.status === 'aligning') return fail(409, 'The owner has not confirmed the brief yet. Write it with goal_brief_write and wait.')
        if (goal.status !== 'active') return fail(409, `The goal is ${goal.status}; no new cards`)
        if (goal.taskIds.length >= goal.cardBudget) {
            return fail(409, `All ${goal.cardBudget} cards of this goal are used. Ask the owner (goal_ask_owner) whether to allow more.`)
        }
        const running = goal.taskIds.filter((id) => this.isCardActivelyRunning(id) || this.isCardQueued(id)).length
        const maxRunning = this.maxRunningCards(goal, running)
        if (running >= maxRunning) {
            return fail(409, `${running} cards are running, the most at once (${maxRunning}). Wait for one to stop.`)
        }
        const spawn = TaskSpawnConfigSchema.safeParse(goal.spawn)
        const base = spawn.success ? spawn.data : { flavor: 'claude' as const }
        const isolation: TaskIsolation = input.isolation ?? goal.isolation
        const task = store.tasks.create({
            namespace: goal.namespace,
            title: input.title,
            prompt: input.prompt,
            workdir: goal.workdir,
            machineId: goal.machineId,
            isolation,
            column: 'ready',
            spawn: {
                flavor: base.flavor,
                ...(base.model ? { model: base.model } : {}),
                ...(base.effort ? { effort: base.effort } : {}),
                permissionMode: resolveGoalCardPermissionMode(base.flavor)
            }
        })
        store.taskGoals.addCard(goal.id, task.id)
        this.deps.publishTask(task)
        const started = await this.deps.startTask(task.id, goal.namespace)
        // The card's first look: nothing to tell until it changes.
        const fresh = store.tasks.get(task.id)
        if (fresh) store.taskGoals.swapSeen(task.id, this.cardFacts(fresh).fingerprint)
        this.changed(goal.id)
        if (started.outcome === 'queued') {
            return ok({ taskId: task.id, sessionId: null, queued: true, queuePosition: started.position })
        }
        if (started.outcome !== 'started') {
            const detail = 'message' in started && typeof started.message === 'string' ? started.message : started.outcome
            return fail(503, `Card ${task.id} was made but did not start: ${detail}`)
        }
        return ok({ taskId: task.id, sessionId: started.sessionId })
    }

    private card(goal: StoredTaskGoal, taskId: string): StoredTask | null {
        if (!goal.taskIds.includes(taskId)) return null
        return this.deps.store.tasks.get(taskId)
    }

    async messageCard(goal: StoredTaskGoal, taskId: string, text: string): Promise<GoalResult<{ delivered: true }>> {
        if (goal.status === 'done' || goal.status === 'paused') return fail(409, `The goal is ${goal.status}`)
        const task = this.card(goal, taskId)
        if (!task) return fail(404, 'Not a card of this goal')
        return await this.deliverToCard(task, goal.namespace, text)
            ? ok({ delivered: true })
            : fail(503, 'Could not reach that card\'s session')
    }

    async answerCard(goal: StoredTaskGoal, input: z.output<typeof GoalTaskAnswerSchema>): Promise<GoalResult<{ tool: string }>> {
        if (goal.status === 'done' || goal.status === 'paused') return fail(409, `The goal is ${goal.status}`)
        const task = this.card(goal, input.taskId)
        if (!task?.currentSessionId) return fail(404, 'Not a running card of this goal')
        const session = this.deps.getSession(task.currentSessionId)
        const request = session?.active ? session.requests[input.requestId] : undefined
        if (!request) return fail(404, 'No such pending request on that card')
        if (!leadMayAnswer(request, input.decision, cardWorkingDir(task))) {
            return fail(403, `Approving ${summariseRequest(request)} is the owner's call. Ask them with goal_ask_owner, or deny it and tell the card another way.`)
        }
        try {
            await this.deps.answerRequest(task.currentSessionId, input.requestId, input.decision, input.answers)
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                console.warn(`[goals] answerRequest on ${task.currentSessionId} skipped (target offline: ${error.code}, ${error.method})`)
                return fail(503, '该卡片会话已断开，无法回复请求')
            }
            throw error
        }
        return ok({ tool: request.tool })
    }

    /** Merge a card's PR (grant ≥ 2), or ask the owner to. */
    async mergeCard(goal: StoredTaskGoal, taskId: string, by: 'lead' | 'owner'): Promise<GoalResult<{ outcome: 'merged' | 'asked'; deploy?: string }>> {
        const { store } = this.deps
        if (goal.status === 'done' || goal.status === 'paused') return fail(409, `The goal is ${goal.status}`)
        const task = this.card(goal, taskId)
        if (!task) return fail(404, 'Not a card of this goal')
        const pull = pullFacts(task)
        if (!pull) return fail(409, 'That card has no pull request')
        if (pull.state === 'merged') return ok({ outcome: 'merged' })
        if (pull.state !== 'open') return fail(409, `PR #${pull.number} is ${pull.state}`)
        if (by === 'lead') {
            if (pull.checks === 'failing' || pull.checks === 'pending') return fail(409, `CI on PR #${pull.number} is ${pull.checks}; merge only on green`)
            if (pull.mergeState === 'dirty') return fail(409, `PR #${pull.number} has conflicts`)
            // No CI result at all (none yet, or a repo without CI) is not green:
            // the owner decides.
            if (goal.grantLevel < 2 || pull.checks !== 'passing') {
                const existed = goal.asks.some((existing) => existing.kind === 'merge' && existing.taskId === task.id)
                const ask = store.taskGoals.addAsk(goal.id, {
                    kind: 'merge',
                    title: `合并 PR #${pull.number}`,
                    detail: `${task.title} · CI ${pull.checks ?? 'none'}`,
                    taskId: task.id
                })
                const updated = this.changed(goal.id)
                if (updated && !existed) {
                    this.emitAttention({
                        goal: updated,
                        kind: 'merge_ask',
                        key: ask.id,
                        title: ask.title,
                        body: `「${goal.title}」：${ask.detail}`,
                        urgent: false
                    })
                }
                return ok({ outcome: 'asked' })
            }
        }
        const merged = await this.deps.mergePull(task.id, goal.namespace)
        if (!merged.ok) return fail(409, merged.error)
        let deploy: string | undefined
        const deployer = this.deployerFor(goal.namespace)
        if (deployer && merged.pull.mergeCommitSha && deployer.matchesPullUrl(merged.pull.url)) {
            const check = await deployer.startCheckForPull({
                url: merged.pull.url,
                number: merged.pull.number,
                mergeCommit: merged.pull.mergeCommitSha,
                title: merged.pull.title ?? null,
                taskTitle: task.title,
                sessionId: task.currentSessionId
            })
            deploy = check.ok
                ? check.queued
                    ? `deploy check queued: ${check.message}`
                    : `deploy check ${check.run.id} started`
                : `no deploy check: ${check.error}`
        } else {
            deploy = 'no deploy pipeline for this repo on this hub: merged is as far as the goal can go'
        }
        const updated = store.tasks.get(task.id)
        if (updated) this.deps.publishTask(updated)
        this.changed(goal.id)
        return ok({ outcome: 'merged', deploy })
    }

    /** Deploy a ready run of this goal's PRs (grant 3), or ask the owner to. */
    async deploy(goal: StoredTaskGoal, runId: string, by: 'lead' | 'owner'): Promise<GoalResult<{ outcome: 'deploying' | 'asked' }>> {
        const { store } = this.deps
        if (goal.status === 'done' || goal.status === 'paused') return fail(409, `The goal is ${goal.status}`)
        const deployer = this.deployerFor(goal.namespace)
        if (!deployer) return fail(409, 'This hub has no deploy pipeline. Tell the owner how to ship it (goal_ask_owner).')
        const run = this.findDeployRun(deployer, runId)
        if (!run) {
            if (store.taskGoals.resolveDeployAsks(goal.id, [runId]) > 0) this.changed(goal.id)
            return fail(404, '该部署单不存在或已过期，无法部署')
        }
        const goalPulls = new Set(goal.taskIds.map((id) => {
            const task = store.tasks.get(id)
            return task ? pullFacts(task)?.url ?? null : null
        }).filter((url): url is string => url !== null))
        if (run.pulls.length === 0 || run.pulls.some((pull) => !goalPulls.has(pull.url))) {
            return fail(403, 'That run carries changes from outside this goal; only the owner deploys it')
        }
        if (run.status !== 'ready') {
            if (shouldCloseDeployAsk(run.status) && store.taskGoals.resolveDeployAsks(goal.id, [run.id]) > 0) {
                this.changed(goal.id)
            }
            return fail(409, formatNonReadyDeployRunMessage(run.status))
        }
        if (by === 'lead' && (goal.grantLevel < 3 || !this.shipsOnlyGoal(goal, run, deployer))) {
            const existed = goal.asks.some((existing) => existing.kind === 'deploy' && existing.runId === run.id)
            const ask = store.taskGoals.addAsk(goal.id, {
                kind: 'deploy',
                title: `部署 ${run.pulls.map((pull) => `#${pull.number}`).join(' ')}`,
                detail: run.scope ? `改到 ${run.scope}` : '检查都过了',
                runId: run.id
            })
            const updated = this.changed(goal.id)
            if (updated && !existed) {
                this.emitAttention({
                    goal: updated,
                    kind: 'deploy_ask',
                    key: ask.id,
                    title: ask.title,
                    body: `「${goal.title}」等你点部署`,
                    urgent: false
                })
            }
            return ok({ outcome: 'asked' })
        }
        const confirmed = await deployer.confirm(run.id)
        if (!confirmed.ok) return fail(409, confirmed.error)
        store.taskGoals.resolveDeployAsks(goal.id, [run.id])
        this.changed(goal.id)
        return ok({ outcome: 'deploying' })
    }

    /**
     * A run builds the whole of main, not just the PRs it lists: anything
     * merged by hand since the live version ships with it. The lead deploys
     * only when every commit from live to the build is one of its goal's
     * merges; otherwise the owner presses the button.
     */
    private shipsOnlyGoal(goal: StoredTaskGoal, run: DeployRun, deployer: GoalDeployer): boolean {
        if (!run.baseCommit || !run.commit) return false
        const commits = deployer.commitsBetween(run.baseCommit, run.commit)
        if (!commits || commits.length === 0) return false
        const merges = new Set(goal.taskIds.map((id) => {
            const task = this.deps.store.tasks.get(id)
            return task ? pullFacts(task)?.mergeCommitSha ?? null : null
        }).filter((sha): sha is string => Boolean(sha)))
        return commits.every((sha) => merges.has(sha))
    }

    askOwner(goal: StoredTaskGoal, title: string, detail: string): GoalResult<{ askId: string }> {
        if (goal.status === 'done') return fail(409, 'The goal is done')
        const ask = this.deps.store.taskGoals.addAsk(goal.id, { kind: 'ask', title, detail })
        const updated = this.changed(goal.id)
        if (updated) {
            this.emitAttention({
                goal: updated,
                kind: 'ask',
                key: ask.id,
                title,
                body: `「${goal.title}」：${detail}`.slice(0, 300),
                urgent: false
            })
        }
        return ok({ askId: ask.id })
    }

    markReady(goal: StoredTaskGoal, summary: string): GoalResult<{ status: 'review' }> {
        if (!this.deps.store.taskGoals.transition(goal.id, ['active'], 'review')) return fail(409, `The goal is ${goal.status}`)
        // Handing over settles the lead's own open questions; merge and deploy
        // buttons stay, they are still the owner's to press.
        this.deps.store.taskGoals.resolveQuestionAsks(goal.id)
        const updated = this.changed(goal.id)
        if (updated) {
            this.emitAttention({
                goal: updated,
                kind: 'review',
                key: `review-${updated.updatedAt}`,
                title: '目标待你验收',
                body: `「${goal.title}」：${summary}`.slice(0, 300),
                urgent: false
            })
        }
        return ok({ status: 'review' })
    }

    // ---- the owner's actions ------------------------------------------------

    confirmBrief(goal: StoredTaskGoal, grantLevel: TaskGoalGrantLevel | undefined): GoalResult<StoredTaskGoal> {
        const { store } = this.deps
        if (goal.status === 'aligning') {
            if (!goal.brief) return fail(409, 'There is no brief to confirm yet')
            store.taskGoals.confirmBrief(goal.id, grantLevel ?? null)
            store.taskGoals.transition(goal.id, ['aligning'], 'active')
            const confirmed = store.taskGoals.get(goal.id)!
            this.tell(goal.id, `负责人确认了目标说明，授权 ${grantName(confirmed.grantLevel)}。可以开卡了。`)
        } else {
            if (!goal.pendingBrief) return fail(409, 'No change to the brief is waiting')
            store.taskGoals.confirmBrief(goal.id, grantLevel ?? null)
            const resumed = goal.status === 'review' && store.taskGoals.transition(goal.id, ['review'], 'active')
            this.tell(
                goal.id,
                resumed
                    ? '负责人确认了改过的目标说明，已回到进行中，可以按新说明继续开新卡。'
                    : '负责人确认了改过的目标说明，按新说明办。'
            )
        }
        return ok(this.changed(goal.id) ?? goal)
    }

    rejectBrief(goal: StoredTaskGoal): GoalResult<StoredTaskGoal> {
        if (!goal.pendingBrief) return fail(409, 'No change to the brief is waiting')
        this.deps.store.taskGoals.setPendingBrief(goal.id, null)
        this.tell(goal.id, '负责人没有接受说明的修改，继续按原来的说明办。')
        return ok(this.changed(goal.id) ?? goal)
    }

    setGrant(goal: StoredTaskGoal, grantLevel: TaskGoalGrantLevel): GoalResult<StoredTaskGoal> {
        if (goal.status === 'done') return fail(409, 'The goal is done')
        this.deps.store.taskGoals.setGrant(goal.id, grantLevel)
        if (goal.briefConfirmedAt !== null) this.tell(goal.id, `负责人把授权改成了 ${grantName(grantLevel)}，立刻生效。`)
        return ok(this.changed(goal.id) ?? goal)
    }

    addBudget(goal: StoredTaskGoal, cards: number): GoalResult<StoredTaskGoal> {
        if (goal.status === 'done') return fail(409, 'The goal is done')
        this.deps.store.taskGoals.addBudget(goal.id, cards)
        const resumed = goal.status === 'review' && this.deps.store.taskGoals.transition(goal.id, ['review'], 'active')
        this.tell(
            goal.id,
            resumed
                ? `负责人多给了 ${cards} 张卡，已回到进行中，可以继续开卡。`
                : `负责人多给了 ${cards} 张卡。`
        )
        return ok(this.changed(goal.id) ?? goal)
    }

    pause(goal: StoredTaskGoal): GoalResult<StoredTaskGoal> {
        if (!this.deps.store.taskGoals.transition(goal.id, ['aligning', 'active', 'review'], 'paused')) return fail(409, `The goal is ${goal.status}`)
        return ok(this.changed(goal.id) ?? goal)
    }

    resume(goal: StoredTaskGoal): GoalResult<StoredTaskGoal> {
        const to = goal.briefConfirmedAt === null ? 'aligning' : 'active'
        if (!this.deps.store.taskGoals.transition(goal.id, ['paused', 'review'], to)) return fail(409, `The goal is ${goal.status}`)
        // Continuing after the daily cap would pause again at once otherwise.
        this.deps.store.taskGoals.resetWakes(goal.id)
        this.failures.delete(goal.id)
        if (goal.status === 'review' && to === 'active') {
            this.tell(goal.id, '负责人要求继续推进目标，已回到进行中，可以继续开卡。')
        } else {
            this.schedule(goal.id, 0)
        }
        return ok(this.changed(goal.id) ?? goal)
    }

    /** The owner talked to the lead: their questions to the owner are answered. */
    ownerSpoke(sessionId: string): void {
        const task = this.deps.store.tasks.getBySession(sessionId)
        const goal = task ? this.deps.store.taskGoals.getByLeadTask(task.id) : null
        if (!goal) return
        const resolved = this.deps.store.taskGoals.resolveQuestionAsks(goal.id)
        if (resolved > 0 || goal.status === 'aligning') this.changed(goal.id)
    }

    async answerAsk(goal: StoredTaskGoal, askId: string, action: 'approve' | 'dismiss'): Promise<GoalResult<StoredTaskGoal>> {
        const { store } = this.deps
        const ask = store.taskGoals.getAsk(goal.id, askId)
        if (!ask) return fail(404, 'No such open ask')
        if (action === 'approve' && ask.kind === 'merge' && ask.taskId) {
            const merged = await this.mergeCard(goal, ask.taskId, 'owner')
            if (!merged.ok) return merged
            store.taskGoals.resolveAsk(goal.id, ask.id)
            this.tell(goal.id, `负责人合并了：${ask.title}（${merged.value.deploy ?? ''}）`)
        } else if (action === 'approve' && ask.kind === 'deploy' && ask.runId) {
            const deployer = this.deployerFor(goal.namespace)
            if (deployer) {
                const run = this.findDeployRun(deployer, ask.runId)
                if (!run || shouldCloseDeployAsk(run.status)) {
                    const closed = store.taskGoals.resolveAsk(goal.id, ask.id)
                    const closedByRun = store.taskGoals.resolveDeployAsks(goal.id, [ask.runId])
                    if (closed || closedByRun > 0) this.changed(goal.id)
                    return run
                        ? fail(409, formatNonReadyDeployRunMessage(run.status))
                        : fail(404, '该部署单不存在或已过期，无法部署')
                }
            }
            const deployed = await this.deploy(goal, ask.runId, 'owner')
            if (!deployed.ok) return deployed
            store.taskGoals.resolveAsk(goal.id, ask.id)
            this.tell(goal.id, `负责人点了部署：${ask.title}`)
        } else {
            store.taskGoals.resolveAsk(goal.id, ask.id)
            if (ask.kind !== 'ask' || action === 'dismiss') {
                this.tell(goal.id, `负责人${action === 'dismiss' ? '没有同意' : '处理了'}：${ask.title}`)
            }
        }
        return ok(this.changed(goal.id) ?? goal)
    }

    /** The owner says the goal is reached. Open cards are stopped or let go. */
    async finish(goal: StoredTaskGoal, stopOpen: boolean): Promise<GoalResult<StoredTaskGoal>> {
        const { store } = this.deps
        if (goal.status === 'done') return fail(409, 'The goal is already done')
        for (const taskId of goal.taskIds) {
            const task = store.tasks.get(taskId)
            if (!task) continue
            // Same test as the page's "still open" list: working now, or a PR
            // not merged. A card handed over for review keeps its idle session
            // and is left alone.
            const running = task.column === 'running' && this.isCardActivelyRunning(task.id, task)
            const openPull = pullFacts(task)?.state === 'open'
            if (!running && !openPull) continue
            if (stopOpen) {
                if (running) await this.deps.cancelTask(task.id, goal.namespace).catch(() => null)
            } else {
                store.taskGoals.removeCard(goal.id, task.id)
            }
        }
        if (!store.taskGoals.transition(goal.id, ['aligning', 'active', 'paused', 'review'], 'done')) return fail(409, `The goal is ${goal.status}`)
        store.taskGoals.resolveAllAsks(goal.id)
        const lead = store.tasks.get(goal.leadTaskId)
        if (lead && store.tasks.getActiveRun(lead.id)) await this.deps.cancelTask(lead.id, goal.namespace).catch(() => null)
        const moved = store.tasks.move(goal.leadTaskId, goal.namespace, 'done')
        if (moved) this.deps.publishTask(moved)
        return ok(this.changed(goal.id) ?? goal)
    }

    /** Back to work after done: the lead goes on in the same conversation, with the lowest grant. */
    async reopen(goal: StoredTaskGoal): Promise<GoalResult<StoredTaskGoal>> {
        const { store } = this.deps
        const to = goal.briefConfirmedAt === null ? 'aligning' : 'active'
        if (!store.taskGoals.transition(goal.id, ['done'], to)) return fail(409, `The goal is ${goal.status}`)
        store.taskGoals.setGrant(goal.id, 1)
        const existingLead = store.tasks.getByNamespace(goal.leadTaskId, goal.namespace)
        if (existingLead && existingLead.archivedAt !== null) {
            store.tasks.unarchive(goal.leadTaskId, goal.namespace)
        }
        const moved = store.tasks.move(goal.leadTaskId, goal.namespace, 'ready')
        if (moved) this.deps.publishTask(moved)
        this.tell(goal.id, '负责人重新打开了目标，授权回到 ① 只开卡。问负责人接下来要做什么。')
        return ok(this.changed(goal.id) ?? goal)
    }
}
