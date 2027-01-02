import { z } from 'zod'
import { AssistantMemoryTypeSchema } from './assistant'
import { DiffBreakdownSchema } from './diffBreakdown'
import { AgentFlavorSchema } from './modes'
import {
    CodexCollaborationModeSchema,
    CopilotAgentModeSchema,
    PermissionModeSchema
} from './schemas'

/**
 * Tasks: the orchestration layer over sessions.
 *
 * A Task is the durable *intent* — a prompt plus where and how to run it.
 * A Session is one *execution* of that intent. The two are deliberately
 * separate: a task exists before any session is spawned (backlog), survives
 * the session it spawned (review / done), and can spawn several over its
 * lifetime (retry, follow-up). `Task.currentSessionId` points at the live
 * one; `TaskRun` records the history.
 *
 * Column (the task's state) is stored on the task, not derived from session
 * state. The orchestrator writes it from session signals; the operator can
 * also move a task by hand. Keeping it stored means the task list renders from
 * one indexed query instead of recomputing over every session's agentState.
 */

export const TASK_COLUMNS = ['backlog', 'ready', 'running', 'blocked', 'review', 'done'] as const
export type TaskColumn = typeof TASK_COLUMNS[number]
export const TaskColumnSchema = z.enum(TASK_COLUMNS)

/** Columns whose tasks are waiting on a human, not on an agent. Drives the
 *  attention badge and the "needs you" push/Telegram notification. */
export const TASK_ATTENTION_COLUMNS: readonly TaskColumn[] = ['blocked', 'review']

/**
 * Isolation mode for a task's sessions. Mirrors `SpawnSessionRequest.sessionType`
 * — same two values, same meaning — because starting a task is ultimately a
 * spawn call. Kept as its own schema so tasks can evolve (e.g. a future
 * 'container') without widening the spawn wire type.
 */
export const TaskIsolationSchema = z.enum(['simple', 'worktree'])
export type TaskIsolation = z.infer<typeof TaskIsolationSchema>

/**
 * Lifecycle kind of a task card:
 *  - 'task'         — self-contained unit of work; accepting or merging its PR finishes the card (`done`).
 *  - 'conversation' — long-running workbench / dialogue; follows the exact same working / review
 *                     lifecycle as a task, except accepting or merging its PR returns it to `review`
 *                     instead of `done` so collaboration can continue.
 */
export const TASK_KINDS = ['task', 'conversation'] as const
export type TaskKind = typeof TASK_KINDS[number]
export const TaskKindSchema = z.enum(TASK_KINDS)

export function getTaskKind(task: { spawn?: { kind?: TaskKind } | null } | null | undefined): TaskKind {
    return task?.spawn?.kind === 'conversation' ? 'conversation' : 'task'
}

/**
 * Agent launch parameters, frozen at task-create time and replayed verbatim
 * on every run. This is what makes a re-run reproducible: same flavor, same
 * model, same permission mode. Field names and shapes track
 * `SpawnSessionRequestSchema` (apiTypes.ts) minus `directory` / `sessionType` /
 * `worktreeName`, which live on the task itself.
 *
 * Deliberately NOT a re-use of `SpawnSessionRequestSchema`: that one is a wire
 * request type that may gain transport-only fields (`startingMode`), and a
 * stored config should not silently absorb them.
 */
export const TaskSpawnConfigSchema = z.object({
    flavor: AgentFlavorSchema,
    model: z.string().optional(),
    effort: z.string().optional(),
    modelReasoningEffort: z.string().optional(),
    permissionMode: PermissionModeSchema.optional(),
    yolo: z.boolean().optional(),
    serviceTier: z.enum(['fast', 'standard']).optional(),
    collaborationMode: CodexCollaborationModeSchema.optional(),
    copilotAgentMode: CopilotAgentModeSchema.optional(),
    /**
     * Set when the task was adopted from a session no task spawned —
     * typically a Claude Code or Codex session someone started from a bare
     * terminal and then imported. Holds the HAPI session id that import
     * produced, which is where the transcript lives and what the task first
     * points at.
     */
    adoptedSessionId: z.string().min(1).optional(),
    /**
     * The agent's own session id for an adopted task — what gets handed to
     * `claude --resume` or `codex resume`.
     *
     * A start reopens the HAPI session holding the history
     * (`adoptedSessionId`, which follows merges), so the chat shows the whole
     * conversation. Only when that session cannot come back does a start
     * open a new HAPI session resuming this native id.
     */
    adoptedNativeSessionId: z.string().min(1).optional(),
    /** Bug fix card: the agent runs in the bugfix sandbox (Claude or agy). */
    sandbox: z.literal('bugfix').optional(),
    /** Lifecycle mode (`task` auto-completes on PR merge; `conversation` stays open across PRs). */
    kind: TaskKindSchema.optional()
})

export type TaskSpawnConfig = z.infer<typeof TaskSpawnConfigSchema>

export const TASK_RUN_STATUSES = ['running', 'succeeded', 'failed', 'canceled', 'orphaned', 'timed_out'] as const
export type TaskRunStatus = typeof TASK_RUN_STATUSES[number]
export const TaskRunStatusSchema = z.enum(TASK_RUN_STATUSES)

/**
 * Run outcomes that leave a transcript worth reopening. A cancelled or failed
 * run is not on the list: there is nothing in it to go back and read, so such
 * a task gets Start rather than an invitation to open a conversation that
 * never happened.
 *
 * Asked of `lastRunStatus` only, not of the whole run history: a task that
 * succeeded once and was cancelled since offers Start. The last run is the one
 * the operator just watched, so it is the better guide to what they mean to do
 * next.
 */
export const OPENABLE_RUN_STATUSES: readonly TaskRunStatus[] = ['succeeded', 'running', 'orphaned']

/** Whether a task's last run left a conversation worth going back into. */
export function hasOpenableRun(status: TaskRunStatus | null): boolean {
    return status !== null && OPENABLE_RUN_STATUSES.includes(status)
}

/**
 * Why a run was started:
 *  - 'user'      — the operator hit Start / Retry.
 *  - 'followup'  — a message sent to an already-finished task resumed it.
 *  - 'reconcile' — the hub restarted a run it found orphaned at boot.
 *  - 'scheduled' — the task's schedule fired (`taskSchedule.ts`).
 * Recorded so the UI can distinguish an operator retry from an automatic
 * one when showing run history.
 */
export const TASK_RUN_ORIGINS = ['user', 'followup', 'reconcile', 'scheduled'] as const
export type TaskRunOrigin = typeof TASK_RUN_ORIGINS[number]
export const TaskRunOriginSchema = z.enum(TASK_RUN_ORIGINS)

export const TaskRunSchema = z.object({
    id: z.string(),
    taskId: z.string(),
    /** The session this run drove. Null while the spawn is still in flight,
     *  and stays null if the spawn failed outright. */
    sessionId: z.string().nullable(),
    status: TaskRunStatusSchema,
    origin: TaskRunOriginSchema,
    /** Ref the run was asked to branch from (`main`, a tag, a sha). Copied
     *  from `Task.baseRef` at start so editing the task later doesn't
     *  rewrite history. */
    baseRef: z.string().nullable(),
    /** The commit `baseRef` actually resolved to. This is the reproducibility
     *  anchor — re-running from `baseCommit` gives the same starting tree even
     *  after `main` has moved. */
    baseCommit: z.string().nullable(),
    branch: z.string().nullable(),
    worktreePath: z.string().nullable(),
    startedAt: z.number(),
    endedAt: z.number().nullable(),
    /** User-facing failure reason. Null on success and while running. */
    error: z.string().nullable()
})

export type TaskRun = z.infer<typeof TaskRunSchema>

/**
 * Review-column state: the pull request a finished task produced.
 *
 * A snapshot, not a live view — refreshed on demand from the forge and cached
 * on the task so the UI can render a task without an API call per task.
 * `checkedAt` is what tells the UI how stale it is.
 */
export const TASK_PR_STATES = ['open', 'merged', 'closed'] as const
export type TaskPullRequestState = typeof TASK_PR_STATES[number]
export const TaskPullRequestStateSchema = z.enum(TASK_PR_STATES)

/**
 * Rolled-up CI verdict:
 *  - 'none'    — the forge reports no checks for the head commit.
 *  - 'pending' — at least one check is queued or running.
 *  - 'failing' — at least one concluded check failed.
 *  - 'passing' — every check concluded successfully.
 * Null means the state was never fetched (older row, or a forge that does not
 * expose checks).
 */
export const TASK_PR_CHECK_STATES = ['none', 'pending', 'passing', 'failing'] as const
export type TaskPullRequestChecks = typeof TASK_PR_CHECK_STATES[number]
export const TaskPullRequestChecksSchema = z.enum(TASK_PR_CHECK_STATES)

export const TASK_PR_REVIEW_DECISIONS = ['approved', 'changes_requested', 'none'] as const
export type TaskPullRequestReviewDecision = typeof TASK_PR_REVIEW_DECISIONS[number]
export const TaskPullRequestReviewDecisionSchema = z.enum(TASK_PR_REVIEW_DECISIONS)

export const TaskPullRequestFailingCheckSchema = z.object({
    name: z.string(),
    /** Where the failure can be read: the check run or the status's target. */
    url: z.string().nullable()
})
export type TaskPullRequestFailingCheck = z.infer<typeof TaskPullRequestFailingCheckSchema>

export const TaskPullRequestSchema = z.object({
    url: z.string(),
    number: z.number(),
    state: TaskPullRequestStateSchema,
    title: z.string(),
    /** Source branch, as the forge sees it. Mirrors `Task.branch` at open time. */
    headBranch: z.string(),
    baseBranch: z.string(),
    isDraft: z.boolean(),
    /** Forge's mergeability verdict. Null while it is still computing one —
     *  GitHub answers `null` for a few seconds after every push. */
    mergeable: z.boolean().nullable(),
    checks: TaskPullRequestChecksSchema.nullable(),
    /** The commit a merge left on the base branch; null until merged. */
    mergeCommitSha: z.string().nullable().optional(),
    /** Epoch ms of the last successful refresh. */
    checkedAt: z.number(),
    /*
     * The fields below came with dugong 2.0's PR polling (B1). Optional
     * because snapshots stored before it lack them; the next refresh fills
     * them in.
     */
    /** Head commit the checks and reviews below are about. */
    headSha: z.string().optional(),
    /** GitHub's `mergeable_state`: clean, dirty (conflicts), blocked, behind, unstable, unknown, draft. */
    mergeState: z.string().optional(),
    /** Latest verdict per reviewer, rolled up: any change request wins over approvals. */
    reviewDecision: TaskPullRequestReviewDecisionSchema.optional(),
    /** Checks and commit statuses that failed on `headSha` — what CI feedback needs to name. */
    failingChecks: z.array(TaskPullRequestFailingCheckSchema).optional(),
    /** Epoch ms the PR was opened. */
    openedAt: z.number().optional(),
    /** Pure path-based line breakdown across source, tests, and generated files. */
    diffBreakdown: DiffBreakdownSchema.optional()
})

export type TaskPullRequest = z.infer<typeof TaskPullRequestSchema>

/**
 * dugong 2.0 F3: semantic task-level progress self-reported by the agent
 * via `report_progress`. Stored on the task row so the sidebar `Working`
 * lane and task detail drawer show what phase the agent is in.
 */
export const TaskProgressSchema = z.object({
    text: z.string().trim().min(1).max(120),
    percent: z.number().int().min(0).max(100).nullable().optional(),
    updatedAt: z.number()
})
export type TaskProgress = z.infer<typeof TaskProgressSchema>

export const ReportTaskProgressRequestSchema = z.object({
    sessionId: z.string().min(1),
    text: z.string().trim().min(1).max(120),
    percent: z.number().int().min(0).max(100).nullable().optional()
})
export type ReportTaskProgressRequest = z.infer<typeof ReportTaskProgressRequestSchema>

/**
 * dugong 2.0 step C1: a second model reads a pilot card's PR once per head
 * commit. Major findings go back to the card's agent; the rest stay on the card.
 */
export const TASK_AUTO_REVIEW_SEVERITIES = ['major', 'minor'] as const
export const TaskAutoReviewSeveritySchema = z.enum(TASK_AUTO_REVIEW_SEVERITIES)
export type TaskAutoReviewSeverity = z.infer<typeof TaskAutoReviewSeveritySchema>

export const TaskAutoReviewFindingSchema = z.object({
    severity: TaskAutoReviewSeveritySchema,
    file: z.string(),
    /** First line in the new file, when the model could point at one. */
    line: z.number().int().positive().nullable(),
    title: z.string(),
    detail: z.string()
})
export type TaskAutoReviewFinding = z.infer<typeof TaskAutoReviewFindingSchema>

export const TaskAutoReviewSchema = z.object({
    taskId: z.string(),
    headSha: z.string(),
    prNumber: z.number(),
    /** Model that wrote the review; never the one that wrote the code. */
    model: z.string(),
    /** `failed`: the model's answer was unusable twice; this commit is not retried. */
    outcome: z.enum(['ok', 'failed']),
    summary: z.string().nullable(),
    findings: z.array(TaskAutoReviewFindingSchema),
    error: z.string().nullable(),
    createdAt: z.number()
})
export type TaskAutoReview = z.infer<typeof TaskAutoReviewSchema>

/** Compact auto-review status attached to task lists so the sidebar can show
 *  "reviewing with another model" or finding counts without fetching full reviews. */
export const TaskAutoReviewSummarySchema = z.object({
    headSha: z.string().nullable(),
    outcome: z.enum(['ok', 'failed']).nullable(),
    majors: z.number().int().nonnegative(),
    minors: z.number().int().nonnegative(),
    pending: z.boolean()
})
export type TaskAutoReviewSummary = z.infer<typeof TaskAutoReviewSummarySchema>

/**
 * dugong 2.0 handoff card: submitted by the agent (or via `dugong handoff submit`)
 * with changes, acceptance checks, and verification evidence (e.g. from `dugong-verify`).
 */
export const TASK_HANDOFF_CHECK_STATUSES = ['pass', 'question', 'fail'] as const
export type TaskHandoffCheckStatus = typeof TASK_HANDOFF_CHECK_STATUSES[number]
export const TaskHandoffCheckStatusSchema = z.enum(TASK_HANDOFF_CHECK_STATUSES)

export const TaskHandoffCheckSchema = z.object({
    text: z.string().trim().min(1).max(300),
    status: TaskHandoffCheckStatusSchema,
    detail: z.string().trim().max(500).nullable().optional()
})
export type TaskHandoffCheck = z.infer<typeof TaskHandoffCheckSchema>

export const TASK_HANDOFF_EVIDENCE_KINDS = ['screenshot', 'test', 'log', 'link'] as const
export type TaskHandoffEvidenceKind = typeof TASK_HANDOFF_EVIDENCE_KINDS[number]
export const TaskHandoffEvidenceKindSchema = z.enum(TASK_HANDOFF_EVIDENCE_KINDS)

export const TaskHandoffEvidenceSchema = z.object({
    kind: TaskHandoffEvidenceKindSchema,
    label: z.string().trim().min(1).max(200),
    summary: z.string().trim().max(600).nullable().optional(),
    /** Server-assigned asset id for stored screenshots, served via task handoff asset route. */
    assetId: z.string().trim().min(1).max(64).nullable().optional(),
    mimeType: z.string().trim().max(64).nullable().optional(),
    url: z.string().trim().max(500).nullable().optional(),
    passed: z.boolean().nullable().optional()
})
export type TaskHandoffEvidence = z.infer<typeof TaskHandoffEvidenceSchema>

export const TASK_HANDOFF_DECISIONS = ['accepted', 'rejected', 'merged', 'superseded'] as const
export type TaskHandoffDecision = typeof TASK_HANDOFF_DECISIONS[number]
export const TaskHandoffDecisionSchema = z.enum(TASK_HANDOFF_DECISIONS)

export const TaskHandoffSchema = z.object({
    id: z.string(),
    taskId: z.string(),
    version: z.number().int().positive(),
    headSha: z.string().nullable(),
    changes: z.array(z.string()),
    checks: z.array(TaskHandoffCheckSchema),
    evidence: z.array(TaskHandoffEvidenceSchema),
    decision: TaskHandoffDecisionSchema.nullable(),
    decisionNote: z.string().nullable(),
    decidedAt: z.number().nullable(),
    createdAt: z.number()
})
export type TaskHandoff = z.infer<typeof TaskHandoffSchema>

export const TaskHandoffSummarySchema = z.object({
    version: z.number().int().positive(),
    evidenceCount: z.number().int().nonnegative(),
    questionCount: z.number().int().nonnegative(),
    decision: TaskHandoffDecisionSchema.nullable(),
    /** Concise single-line change summary derived from the latest handoff's changes. */
    summary: z.string().nullable().optional()
})
export type TaskHandoffSummary = z.infer<typeof TaskHandoffSummarySchema>

const TASK_QUEUE_REASONS = ['capacity_full', 'machine_offline'] as const
export type TaskQueueReason = typeof TASK_QUEUE_REASONS[number]
export const TaskQueueReasonSchema = z.enum(TASK_QUEUE_REASONS)

const TaskQueueSummarySchema = z.object({
    position: z.number().int().positive(),
    queuedAt: z.number(),
    reason: TaskQueueReasonSchema
})
export type TaskQueueSummary = z.infer<typeof TaskQueueSummarySchema>

export const TaskSchema = z.object({
    id: z.string(),
    namespace: z.string(),
    /** Short label. Derived from `prompt` at create time when the
     *  operator doesn't supply one; editable afterwards. */
    title: z.string(),
    prompt: z.string(),
    column: TaskColumnSchema,
    /** Machine the task runs on. Nullable so a task can be drafted in the
     *  backlog before picking one. Not an FK — machines can be forgotten
     *  while their tasks stay (same rule as `sessions.machineId`). */
    machineId: z.string().nullable(),
    /** Repo / directory the agent starts in. For `isolation: 'worktree'` this
     *  is the *source* repo; the session runs in `worktreePath`. */
    workdir: z.string(),
    isolation: TaskIsolationSchema,
    /** Operator-supplied worktree name hint, passed through to spawn. Null
     *  lets the runner auto-name it. */
    worktreeName: z.string().nullable(),
    /** Pinned at create time so every run starts from the same place even
     *  after the default branch moves. Null means "whatever HEAD is". */
    baseRef: z.string().nullable(),
    /** Resolved on the most recent run; mirrors `TaskRun.branch` for cheap
     *  rendering without a join. */
    branch: z.string().nullable(),
    worktreePath: z.string().nullable(),
    spawn: TaskSpawnConfigSchema,
    /** The live session, when the task has one. Cleared when the session is
     *  deleted (`ON DELETE SET NULL`) so a stale id never leaks to the UI. */
    currentSessionId: z.string().nullable(),
    lastRunId: z.string().nullable(),
    lastRunStatus: TaskRunStatusSchema.nullable(),
    /** Failure reason from the last run, kept on the task so a `blocked` /
     *  `ready`-after-failure task can explain itself without a runs query. */
    lastError: z.string().nullable(),
    /** Set once a PR has been opened for this task. Survives the run that
     *  produced it — the task stays reviewable after the agent is gone. */
    pullRequest: TaskPullRequestSchema.nullable(),
    /** Self-reported semantic progress for dugong 2.0 pilot cards (`report_progress`). */
    progress: TaskProgressSchema.nullable().optional(),
    /** Derived summaries for dugong 2.0 pilot cards (computed on read, not stored on `tasks`). */
    autoReviewSummary: TaskAutoReviewSummarySchema.nullable().optional(),
    handoffSummary: TaskHandoffSummarySchema.nullable().optional(),
    /** Derived queue position/reason when the task is waiting in the concurrency queue (computed on read). */
    queueSummary: TaskQueueSummarySchema.nullable().optional(),
    /** Derived flag set when this task is the lead conversation of a goal (computed on read). */
    isGoalLead: z.boolean().optional(),
    archivedAt: z.number().nullable(),
    createdAt: z.number(),
    updatedAt: z.number(),
    /** Monotonic per-write counter, same role as `Session.seq`: lets SSE
     *  consumers drop out-of-order patches. */
    seq: z.number()
})

export type Task = z.infer<typeof TaskSchema>

/**
 * A task as lists carry it. The prompt is most of a task's bytes (often
 * several KB) and only the detail view shows it, which fetches the task
 * itself; a list of every card through the relay should not pay for them.
 */
export const TaskSummarySchema = TaskSchema.omit({ prompt: true })

export type TaskSummary = z.infer<typeof TaskSummarySchema>

export function toTaskSummary(task: Task): TaskSummary {
    const { prompt: _prompt, ...summary } = task
    return summary
}

/**
 * Derive a task label from a prompt.
 *
 * Task lists are scanned, not read: the title is the only part of a task most
 * glances take in. First line, collapsed whitespace, truncated on a word
 * boundary. Exported so the web composer can preview the same title the hub
 * will store when the operator leaves the field blank.
 */
export const TASK_TITLE_MAX_LENGTH = 80

export function deriveTaskTitle(prompt: string): string {
    const firstLine = prompt.split('\n').find((line) => line.trim().length > 0) ?? ''
    const collapsed = firstLine.trim().replace(/\s+/g, ' ')
    if (collapsed.length <= TASK_TITLE_MAX_LENGTH) {
        return collapsed
    }

    const clipped = collapsed.slice(0, TASK_TITLE_MAX_LENGTH)
    const lastSpace = clipped.lastIndexOf(' ')
    // Only break on a word boundary if one sits reasonably near the end -
    // otherwise a long unbroken token would collapse the title to nothing.
    const body = lastSpace > TASK_TITLE_MAX_LENGTH * 0.6 ? clipped.slice(0, lastSpace) : clipped
    return `${body.trimEnd()}...`
}

/**
 * Machine-readable prefix for failures the hub itself authored.
 *
 * `Task.lastError` is a mixed field: it carries both these, and raw output from
 * the agent or git ("protected branch hook declined"). The latter must reach
 * the operator verbatim — translating it would destroy the evidence — so the
 * hub's own messages are tagged instead, and only tagged ones get localised.
 *
 * Wire shape: `dugong:<code>` or `dugong:<code>|<detail>`.
 * Legacy rows stored with the `'hapi:'` prefix are still decoded seamlessly.
 */
export const TASK_ERROR_PREFIX = 'dugong:'
export const LEGACY_TASK_ERROR_PREFIX = 'hapi:'

const TASK_ERROR_PREFIXES = [TASK_ERROR_PREFIX, LEGACY_TASK_ERROR_PREFIX] as const

export const TASK_ERROR_CODES = [
    /** The hub restarted while the run was in flight. */
    'run.interrupted',
    /** The session backing the run was deleted out from under it. */
    'run.sessionDeleted',
    /** The agent started but never received the task prompt. */
    'run.promptUndelivered',
    /** The session ended reporting an error. */
    'run.sessionError',
    /** A scheduled run went past its schedule's time limit and was stopped. */
    'run.timedOut',
    /** The session process/scope was killed by the OS OOM killer or systemd-oomd. */
    'run.oomKilled',
    /** The session process died from an unexpected SIGKILL (possibly OOM or external kill). */
    'run.killed'
] as const

export type TaskErrorCode = typeof TASK_ERROR_CODES[number]
export type TaskErrorLocale = 'zh-CN' | 'en'

const TASK_ERROR_MESSAGES: Record<TaskErrorLocale, Record<TaskErrorCode, string>> = {
    'zh-CN': {
        'run.interrupted': '运行被中断：运行期间 hub 重启',
        'run.sessionDeleted': '运行会话已被删除',
        'run.promptUndelivered': '智能体已启动，但未收到任务',
        'run.sessionError': '会话以错误结束',
        'run.timedOut': '定时运行超过时间上限，已自动停止',
        'run.oomKilled': '会话因内存超限被系统终止（OOM）',
        'run.killed': '会话进程被系统强制终止（SIGKILL，可能为内存不足 OOM 或外部强杀）'
    },
    en: {
        'run.interrupted': 'Run interrupted: the hub restarted during the run',
        'run.sessionDeleted': 'The session this run was using was deleted',
        'run.promptUndelivered': 'The agent started but never received the task',
        'run.sessionError': 'The session ended with an error',
        'run.timedOut': 'Scheduled run exceeded its time limit and was stopped',
        'run.oomKilled': 'Session was terminated by the system due to out-of-memory (OOM)',
        'run.killed': 'Session process was forcibly killed (SIGKILL; possibly OOM or external kill)'
    }
}

export function encodeTaskError(code: TaskErrorCode, detail?: string): string {
    return detail ? `${TASK_ERROR_PREFIX}${code}|${detail}` : `${TASK_ERROR_PREFIX}${code}`
}

/** Null for anything the hub did not author — display those unchanged. */
export function decodeTaskError(raw: string | null | undefined): { code: TaskErrorCode; detail?: string } | null {
    if (!raw) return null
    const prefix = TASK_ERROR_PREFIXES.find((candidate) => raw.startsWith(candidate))
    if (!prefix) return null
    const body = raw.slice(prefix.length)
    const separator = body.indexOf('|')
    const code = (separator === -1 ? body : body.slice(0, separator)) as TaskErrorCode
    if (!(TASK_ERROR_CODES as readonly string[]).includes(code)) return null
    const detail = separator === -1 ? undefined : body.slice(separator + 1)
    return detail ? { code, detail } : { code }
}

/**
 * Format a `Task.lastError` / `TaskRun.error` string into human-readable text.
 *
 * Built-in hub error codes (`dugong:` and legacy `'hapi:'`) are localised in
 * the requested locale, preserving any attached detail. Non-coded raw output
 * (e.g. git or agent errors) is returned verbatim so debugging evidence is not lost.
 */
export function formatTaskErrorText(
    raw: string | null | undefined,
    locale: TaskErrorLocale = 'zh-CN'
): string | null {
    if (!raw) return null
    const trimmed = raw.trim()
    if (!trimmed) return null
    const decoded = decodeTaskError(trimmed)
    if (!decoded) return raw
    const messages = TASK_ERROR_MESSAGES[locale] ?? TASK_ERROR_MESSAGES['zh-CN']
    const message = messages[decoded.code]
    if (!decoded.detail) return message
    return locale === 'en' ? `${message} (${decoded.detail})` : `${message}（${decoded.detail}）`
}

export function isTaskColumn(value: string | null | undefined): value is TaskColumn {
    return typeof value === 'string' && (TASK_COLUMNS as readonly string[]).includes(value)
}

export function isTaskRunStatus(value: string | null | undefined): value is TaskRunStatus {
    return typeof value === 'string' && (TASK_RUN_STATUSES as readonly string[]).includes(value)
}

export function isTaskIsolation(value: string | null | undefined): value is TaskIsolation {
    return value === 'simple' || value === 'worktree'
}

export function taskNeedsAttention(task: Pick<Task, 'column' | 'archivedAt'>): boolean {
    return task.archivedAt === null && TASK_ATTENTION_COLUMNS.includes(task.column)
}

/**
 * A task is "live" when it owns a session that should still be running.
 * Used by the boot reconciler to find rows to flip to `orphaned`, and by the
 * UI to decide whether Start or Cancel is the primary action.
 */
export function isTaskRunning(task: Pick<Task, 'column' | 'lastRunStatus'>): boolean {
    return task.column === 'running' && task.lastRunStatus === 'running'
}

/**
 * dugong 2.0 F8: repository- and task-scoped memories delivered to a pilot
 * task's agent session (index in system prompt, full body on demand via
 * read-only `memory_read`).
 */
export const TaskDeliveredMemorySchema = z.object({
    id: z.string(),
    scope: z.enum(['repo', 'task']),
    name: z.string(),
    description: z.string(),
    type: AssistantMemoryTypeSchema,
    updatedAt: z.number()
})
export type TaskDeliveredMemory = z.infer<typeof TaskDeliveredMemorySchema>

export const TaskDeliveredMemoriesResponseSchema = z.object({
    memories: z.array(TaskDeliveredMemorySchema)
})
export type TaskDeliveredMemoriesResponse = z.infer<typeof TaskDeliveredMemoriesResponseSchema>
