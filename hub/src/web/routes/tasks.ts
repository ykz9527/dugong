import {
    AcceptTaskHandoffRequestSchema,
    AdoptTaskRequestSchema,
    ArchiveTaskRequestSchema,
    BatchMergeTasksRequestSchema,
    CreateTaskRequestSchema,
    DequeueTaskRequestSchema,
    FinishTaskWorktreeRequestSchema,
    MergeTaskPullRequestSchema,
    MoveTaskRequestSchema,
    RejectTaskHandoffRequestSchema,
    TaskProgressSchema,
    TaskPullRequestSchema,
    TaskSpawnConfigSchema,
    TASK_RUN_ORIGINS,
    UpdateTaskRequestSchema,
    countRunningTasksByMachine,
    getMachineDisplayName,
    getTaskKind,
    isMachineDiskLow,
    isOwnedByWorkspaceUser,
    isPermissionModeAllowedForFlavor,
    isTaskColumn,
    isTaskIsolation,
    isTaskRunStatus,
    resolveMachineConcurrencyLimit,
    toTaskSummary,
    type AutoSavedMemorySummary,
    type Task,
    type TaskAutoArchiveSkipped,
    type TaskDetailResponse,
    type TaskHandoff,
    type TaskHandoffListResponse,
    type TaskListResponse,
    type TaskQueuePulseResponse,
    type TaskRun,
    type TaskRunOrigin
} from '@hapi/protocol'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import type { BugFixService } from '../../bugReports/fixer'
import { saveSilentRepoFeedbackMemory } from '../../corrections/autoMemory'
import type { DeployService } from '../../deploy/service'
import { GIT_HOST_OWNER_NAMESPACE, isGitHostOwner } from '../../gitHost'
import { readHandoffAsset } from '../../handoff/evidenceAssets'
import { buildHydratedTaskUpdatedEvent, hydrateSingleTask, hydrateTasksWithSummaries } from '../../handoff/taskSummaries'
import { createPilot, type Pilot } from '../../pilot'
import { createAndStartTask } from '../../tasks/createAndStartTask'
import { listTaskDeliveredMemories, toPublicTaskDeliveredMemory } from '../../tasks/taskMemories'
import type { Store, StoredTask, StoredTaskRun } from '../../store'
import { BatchMergeService } from '../../sync/batchMerge'
import { resolveMachineConcurrencyConfig } from '../../sync/machineSelection'
import type { QuotaHealthTracker } from '../../sync/quotaHealthTracker'
import type { SyncEngine, SyncEvent } from '../../sync/syncEngine'
import type { AdoptSessionResult, StartTaskResult, TaskOrchestrator } from '../../sync/taskOrchestrator'
import type { TaskQueueService } from '../../sync/taskQueue'
import { readStoredPull, type TaskReviewFailure, type TaskReviewService } from '../../sync/taskReview'
import type { TaskWorktreeService, WorktreeTeardownResult } from '../../sync/taskWorktree'
import { normalizeWorktreePath } from '../../sync/taskWorktreeReaper'
import type { WebAppEnv } from '../middleware/auth'
import { assertSessionAccess, assertTaskAccess, assertWorkdirAccess, getAuthUser, isTaskVisibleToUser } from '../middleware/authz'
import { requireMachine, requireSyncEngine } from './guards'
import { resolveWorkspaceScope, taskInScope, type WorkspaceScope } from './workspaceScope'

/**
 * Task REST surface.
 *
 * Reads go straight to the store; anything that starts, stops, or otherwise
 * moves an agent goes through the orchestrator, which owns that policy. The
 * split matters: two code paths deciding when a task is `running` is how the
 * task list starts lying.
 */

const MAX_LIST_LIMIT = 500
const DEFAULT_RUN_LIMIT = 50

/** Body of `POST /tasks/:id/pr`. Every field is optional: the base defaults to
 *  the task's base ref (or the forge's default branch), the title to the task's. */
const OpenPullRequestBodySchema = z.object({
    baseBranch: z.string().trim().min(1).max(255).optional(),
    title: z.string().trim().min(1).max(256).optional(),
    draft: z.boolean().optional()
})

/**
 * Widen a stored row into its wire type.
 *
 * Returns null for a row whose enum-typed columns no longer parse. Those
 * values are validated on write, so a failure here means the row was edited
 * out of band or written by a newer hub - either way, guessing a substitute
 * would show a task that misrepresents itself.
 */
export function toTask(row: StoredTask): Task | null {
    const spawn = TaskSpawnConfigSchema.safeParse(row.spawn)
    if (!spawn.success) return null
    if (!isTaskColumn(row.column)) return null
    if (!isTaskIsolation(row.isolation)) return null
    if (row.lastRunStatus !== null && !isTaskRunStatus(row.lastRunStatus)) return null

    // A stale or unparseable PR snapshot is dropped rather than failing the
    // task: the task itself is still valid, and the next refresh rewrites it.
    const pullRequest = row.pullRequest === null
        ? null
        : TaskPullRequestSchema.safeParse(row.pullRequest)
    const progress = row.progress == null
        ? null
        : TaskProgressSchema.safeParse(row.progress)

    return {
        id: row.id,
        namespace: row.namespace,
        title: row.title,
        prompt: row.prompt,
        column: row.column,
        machineId: row.machineId,
        workdir: row.workdir,
        isolation: row.isolation,
        worktreeName: row.worktreeName,
        baseRef: row.baseRef,
        branch: row.branch,
        worktreePath: row.worktreePath,
        spawn: spawn.data,
        currentSessionId: row.currentSessionId,
        lastRunId: row.lastRunId,
        lastRunStatus: row.lastRunStatus,
        lastError: row.lastError,
        pullRequest: pullRequest && pullRequest.success ? pullRequest.data : null,
        progress: progress && progress.success ? progress.data : null,
        archivedAt: row.archivedAt,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        seq: row.seq
    }
}

function toTaskRun(row: StoredTaskRun): TaskRun | null {
    if (!isTaskRunStatus(row.status)) return null
    const origin = (TASK_RUN_ORIGINS as readonly string[]).includes(row.origin) ? row.origin as TaskRunOrigin : 'user'

    return {
        id: row.id,
        taskId: row.taskId,
        sessionId: row.sessionId,
        status: row.status,
        origin,
        baseRef: row.baseRef,
        baseCommit: row.baseCommit,
        branch: row.branch,
        worktreePath: row.worktreePath,
        startedAt: row.startedAt,
        endedAt: row.endedAt,
        error: row.error
    }
}

/** Refuse duplicate or conflicting decisions against a handoff version that was already decided. */
function handoffAlreadyDecidedResponse(
    c: Context<WebAppEnv>,
    handoff: Pick<TaskHandoff, 'version' | 'decision'>
): Response {
    const error = handoff.decision === 'superseded'
        ? `Handoff v${handoff.version} has been superseded by newer conversation`
        : `Handoff v${handoff.version} has already been ${handoff.decision}`
    return c.json({
        error,
        code: 'handoff_already_decided',
        decision: handoff.decision,
        version: handoff.version
    }, 409)
}

/** Refuse ordinary task handoff / closure actions on a goal's lead conversation card. */
function goalLeadTaskResponse(c: Context<WebAppEnv>, goalId: string): Response {
    return c.json({
        error: 'Goal lead conversation cannot use ordinary task handoff actions; finish or manage the goal instead.',
        code: 'goal_lead_task',
        goalId
    }, 409)
}

/** Resolve `:id` within the caller's namespace, or produce the 404. */
function requireTask(
    c: Context<WebAppEnv>,
    store: Store
): { row: StoredTask; task: Task } | Response {
    const row = store.tasks.getByNamespace(c.req.param('id') ?? '', c.get('namespace'))
    if (!row) {
        return c.json({ error: 'Task not found' }, 404)
    }
    const denied = assertTaskAccess(c, store, row)
    if (denied) return denied
    const task = toTask(row)
    if (!task) {
        return c.json({ error: 'Task row is not readable', code: 'task_corrupt' }, 500)
    }
    return { row, task }
}

function requireOrchestrator(
    c: Context<WebAppEnv>,
    getTaskOrchestrator: () => TaskOrchestrator | null
): TaskOrchestrator | Response {
    const orchestrator = getTaskOrchestrator()
    if (!orchestrator) {
        return c.json({ error: 'Not connected' }, 503)
    }
    return orchestrator
}

/** Machines are namespaced; a task must not be able to name one it cannot see. */
function checkMachineAccess(
    c: Context<WebAppEnv>,
    getSyncEngine: () => SyncEngine | null,
    machineId: string
): Response | null {
    const engine = requireSyncEngine(c, getSyncEngine)
    if (engine instanceof Response) return engine
    const machine = requireMachine(c, engine, machineId)
    return machine instanceof Response ? machine : null
}

/**
 * Map a review-flow failure onto a status and a machine-readable code.
 *
 * Each of these is a different thing for the operator to do — add a token,
 * resume the session, fix a rejected push — so they get distinct codes rather
 * than one generic 500.
 */
function failureDiagnosticFields(failure: TaskReviewFailure): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    if ('errorKind' in failure && failure.errorKind) out.errorKind = failure.errorKind
    if ('resetAtMs' in failure && failure.resetAtMs !== undefined) out.resetAtMs = failure.resetAtMs
    if ('remediation' in failure && failure.remediation) out.remediation = failure.remediation
    return out
}

function reviewFailureResponse(c: Context<WebAppEnv>, failure: TaskReviewFailure): Response {
    const diagnostics = failureDiagnosticFields(failure)
    switch (failure.outcome) {
        case 'task-not-found':
            return c.json({ error: 'Task not found' }, 404)
        case 'no-branch':
            return c.json({ error: failure.message, code: 'task_no_branch' }, 400)
        case 'no-session':
            return c.json({ error: failure.message, code: 'session_offline' }, 409)
        case 'push-failed':
            return c.json({ error: failure.message, code: 'push_failed' }, 502)
        case 'no-pull-request':
            return c.json({ error: failure.message, code: 'no_pull_request' }, 404)
        case 'no-token':
            return c.json({
                error: `No access token configured for ${failure.host}`,
                code: 'git_host_no_token',
                host: failure.host
            }, 400)
        case 'unsupported-host':
            return c.json({
                error: `${failure.host} is not supported yet; only GitHub and GitHub Enterprise are`,
                code: 'git_host_unsupported',
                host: failure.host
            }, 400)
        case 'unauthorized':
            return c.json({ error: failure.message, code: 'git_host_unauthorized', ...diagnostics }, 403)
        case 'not-found':
            return c.json({ error: failure.message, code: 'git_host_not_found', ...diagnostics }, 404)
        case 'already-exists':
            return c.json({ error: failure.message, code: 'pull_request_exists', url: failure.url }, 409)
        case 'owner-only':
            return c.json({
                error: 'Pull requests use the hub owner\'s git host tokens and are only available to the owner',
                code: 'git_host_owner_only'
            }, 403)
        case 'rate-limited':
            return c.json({ error: failure.message, code: 'git_host_rate_limited', retryAt: failure.retryAt, ...diagnostics }, 429)
        case 'rejected':
        case 'network-error':
            return c.json({ error: failure.message, code: 'git_host_error', ...diagnostics }, 502)
    }
}

/** Map the orchestrator's refusal to adopt a session onto an HTTP answer. */
function adoptFailureResponse(
    c: Context<WebAppEnv>,
    result: Exclude<AdoptSessionResult, { outcome: 'adopted' }>,
    machineDenied: Response | null
): Response {
    if (result.outcome === 'not-found') {
        return c.json({ error: 'Session not found' }, 404)
    }
    if (result.outcome === 'already-on-board') {
        return c.json({ error: 'This session already belongs to a task', taskId: result.task?.id }, 409)
    }
    switch (result.reason) {
        case 'machine-not-allowed':
            return machineDenied ?? c.json({ error: 'Machine not found' }, 404)
        case 'not-resumable':
            return c.json({
                error: result.flavor === 'claude' || result.flavor === 'codex' || result.flavor === 'agy'
                    ? 'Session has no native session id to resume'
                    : `Adopting a ${result.flavor ?? 'unknown'} session is not supported yet`
            }, 400)
        case 'no-workdir':
            return c.json({ error: 'Session has no working directory to adopt' }, 400)
        case 'no-machine':
            return c.json({ error: 'Session is not bound to a machine' }, 400)
        case 'unknown-flavor':
            return c.json({ error: 'Session has an unknown agent flavor' }, 400)
        case 'assistant':
            return c.json({ error: 'An assistant session cannot be adopted' }, 400)
    }
}

/**
 * Live task count per column.
 *
 * Unscoped this is one grouped scan in SQL. Scoped it cannot be: ownership is
 * a path-prefix test the schema knows nothing about, so the rows are counted
 * in memory instead. There are hundreds of tasks, not millions, and a header
 * that counted somebody else's work would undo the filter it sits above.
 */
function countColumns(
    store: Store,
    namespace: string,
    scope: WorkspaceScope,
    hiddenTaskIds: ReadonlySet<string>
): Record<string, number> {
    if (!scope && hiddenTaskIds.size === 0) return store.tasks.countByColumn(namespace)

    const counts: Record<string, number> = {}
    for (const row of store.tasks.list(namespace, {})) {
        if (hiddenTaskIds.has(row.id)) continue
        if (!taskInScope(row, scope)) continue
        counts[row.column] = (counts[row.column] ?? 0) + 1
    }
    return counts
}

/** Build a factual follow-up prompt naming the actual checked-out branch / state. */
function buildFinishWorktreePrompt(options: {
    reason: 'dirty' | 'unmerged'
    branch: string | null
    detached?: boolean
    headSha?: string
    mergedPull?: { number: number; headBranch: string } | null
}): string {
    if (options.reason === 'dirty') {
        const branchNote = options.detached
            ? `（当前处于游离 HEAD${options.headSha ? ` ${options.headSha.slice(0, 7)}` : ''}）`
            : options.branch
                ? `（当前分支 \`${options.branch}\`）`
                : ''
        return `该任务工作区${branchNote}仍有未提交改动。请检查 git status 与 git diff，清理临时垃圾文件后将有效改动整理提交，推送当前分支到远端并打开或更新 PR，完成后汇报结果。`
    }

    if (options.detached) {
        const shaNote = options.headSha ? `（${options.headSha.slice(0, 7)}）` : ''
        const mergedPrefix = options.mergedPull
            ? `该任务关联的 PR #${options.mergedPull.number}（\`${options.mergedPull.headBranch}\`）已合并，但`
            : ''
        return `${mergedPrefix}工作区当前处于游离 HEAD${shaNote}，且存在尚未合入主线的本地提交。请检查 git status 与 git log，确认这些提交是否需要保留；如需保留请切到新分支推送并打开 PR，若已不需要请说明原因，完成后汇报结果。`
    }

    if (options.mergedPull) {
        if (options.branch && options.branch !== options.mergedPull.headBranch) {
            return `该任务关联的 PR #${options.mergedPull.number}（\`${options.mergedPull.headBranch}\`）已合并，但工作区当前检出在另一分支 \`${options.branch}\` 且仍有未合入主线的本地提交。请检查 git status 与 git log，确认这些提交是否需要保留；如需合入请推送并打开 PR，若为已废弃旧提交请直接说明，完成后汇报结果。`
        }
        if (options.branch) {
            return `该任务关联的 PR #${options.mergedPull.number}（\`${options.mergedPull.headBranch}\`）已合并，但当前分支 \`${options.branch}\` 在合并后仍有新的未合入本地提交。请检查 git status 与 git log，确认无误后推送并打开新 PR，完成后汇报结果。`
        }
    }

    const branchNote = options.branch ? ` \`${options.branch}\`` : ''
    return `该任务当前分支${branchNote}仍有未合入主线的本地提交。请检查 git status 与近期提交记录，确认无误后推送当前分支到远端并打开或更新 PR，完成后汇报结果。`
}

function buildFallbackQueuePulse(
    store: Store,
    engine: SyncEngine | null,
    quotaHealth: QuotaHealthTracker | null,
    namespace: string
): TaskQueuePulseResponse {
    const machines = engine ? engine.getMachinesByNamespace(namespace) : []
    const runningCounts = countRunningTasksByMachine(
        typeof store.tasks.listRunningTasks === 'function'
            ? store.tasks.listRunningTasks()
            : store.tasks.list(namespace, { column: 'running' })
    )
    const concurrency = resolveMachineConcurrencyConfig()
    const machineItems = machines
        .map((machine) => {
            const online = machine.active === true
            const maxConcurrent = resolveMachineConcurrencyLimit(machine.id, {
                defaultLimit: concurrency.defaultLimit,
                limitsByMachine: concurrency.limitsByMachine
            })
            const running = runningCounts[machine.id] ?? 0
            return {
                machineId: machine.id,
                name: getMachineDisplayName(machine),
                online,
                diskLow: isMachineDiskLow(machine.health),
                running,
                maxConcurrent,
                availableSlots: online ? Math.max(0, maxConcurrent - running) : 0,
                quotaDegradedFlavors: quotaHealth?.getDegradedFlavorsForMachine(machine.id) ?? []
            }
        })
        .sort((left, right) => left.machineId.localeCompare(right.machineId))

    let totalRunning = 0
    let totalCapacity = 0
    let totalAvailableSlots = 0
    for (const item of machineItems) {
        totalRunning += item.running
        if (!item.online) continue
        totalCapacity += item.maxConcurrent
        totalAvailableSlots += item.availableSlots
    }

    return {
        machines: machineItems,
        queued: [],
        totalRunning,
        totalCapacity,
        totalAvailableSlots,
        totalQueued: 0
    }
}

function createFallbackBatchMergeService(deps: {
    store: Store
    review: TaskReviewService
    orchestrator: TaskOrchestrator
    getSyncEngine: () => SyncEngine | null
    onTaskChanged: (row: StoredTask) => void
}): BatchMergeService {
    return new BatchMergeService({
        store: deps.store,
        review: deps.review,
        isSessionActive: (sessionId) => deps.getSyncEngine()?.getSession(sessionId)?.active === true,
        sendMessage: async (sessionId, text, meta) => {
            const engine = deps.getSyncEngine()
            if (!engine) throw new Error('Not connected')
            await engine.sendMessage(sessionId, {
                text,
                sentFrom: 'automation',
                automation: 'conflict',
                ...(meta ? { automationMeta: meta } : {})
            })
        },
        continueTask: (taskId, namespace, continueOptions) =>
            deps.orchestrator.continueTask(taskId, namespace, continueOptions),
        onTaskChanged: deps.onTaskChanged
    })
}

function replyStartTaskResult(
    c: Context<WebAppEnv>,
    result: StartTaskResult,
    deps: {
        store: Store
        isReviewing?: (taskId: string) => boolean
        getQueueSummary?: (taskId: string) => ReturnType<TaskQueueService['getQueueSummary']>
    }
): Response {
    switch (result.outcome) {
        case 'started': {
            const task = toTask(result.task)
            return task
                ? c.json({
                    task: hydrateSingleTask(deps.store, task, deps.isReviewing, deps.getQueueSummary),
                    runId: result.runId,
                    sessionId: result.sessionId
                })
                : c.json({ error: 'Task row is not readable' }, 500)
        }
        case 'queued': {
            const task = toTask(result.task)
            return task
                ? c.json({
                    task: hydrateSingleTask(deps.store, task, deps.isReviewing, deps.getQueueSummary),
                    queued: true,
                    queue: {
                        position: result.position,
                        queuedAt: result.queuedAt,
                        reason: result.reason
                    },
                    message: result.message
                }, 202)
                : c.json({ error: 'Task row is not readable' }, 500)
        }
        case 'task-not-found':
            return c.json({ error: 'Task not found' }, 404)
        case 'already-running':
            return c.json({ error: 'Task is already running', code: 'task_running' }, 409)
        case 'archived':
            return c.json({ error: 'Task is archived; unarchive it first', code: 'task_archived' }, 409)
        case 'no-machine':
            return c.json({ error: 'Task has no machine assigned', code: 'task_no_machine' }, 400)
        case 'invalid-spawn-config':
            return c.json({ error: `Invalid agent config: ${result.message}` }, 400)
        case 'spawn-failed':
            // The runner refused or was unreachable: upstream failure. The
            // run is already settled as failed and the task is in `blocked`.
            return c.json({ error: result.message, code: 'spawn_failed' }, 502)
        case 'prompt-failed':
            // The agent came up but never received the task. The run is
            // already settled as failed and the task is in `blocked`;
            // Start again to retry.
            return c.json({
                error: `Agent started but the prompt could not be delivered: ${result.message}`,
                code: 'prompt_delivery_failed'
            }, 502)
    }
}

function registerTaskSchedulingRoutes(
    app: Hono<WebAppEnv>,
    deps: {
        store: Store
        getSyncEngine: () => SyncEngine | null
        getTaskOrchestrator: () => TaskOrchestrator | null
        getTaskQueue?: () => TaskQueueService | null
        getBatchMerge?: () => BatchMergeService | null
        getQuotaHealth?: () => QuotaHealthTracker | null
        getTaskReview: () => TaskReviewService | null
        isReviewing?: (taskId: string) => boolean
        getQueueSummaryFn: () => ((taskId: string) => ReturnType<TaskQueueService['getQueueSummary']>) | undefined
        publishTaskRow: (row: StoredTask) => void
    }
): void {
    let fallbackBatchMerge: BatchMergeService | null = null

    const resolveBatchMergeService = (): BatchMergeService | null => {
        const configured = deps.getBatchMerge?.() ?? null
        if (configured) return configured
        const review = deps.getTaskReview()
        const orchestrator = deps.getTaskOrchestrator()
        if (!review || !orchestrator) return null
        if (!fallbackBatchMerge) {
            fallbackBatchMerge = createFallbackBatchMergeService({
                store: deps.store,
                review,
                orchestrator,
                getSyncEngine: deps.getSyncEngine,
                onTaskChanged: deps.publishTaskRow
            })
        }
        return fallbackBatchMerge
    }

    const handleQueuePulse = (c: Context<WebAppEnv>): Response => {
        const namespace = c.get('namespace')
        const scope = resolveWorkspaceScope(c, deps.store, c.req.query('workspaceUser'))
        if (scope instanceof Response) return scope

        const queue = deps.getTaskQueue?.() ?? null
        c.header('Cache-Control', 'no-store')
        if (queue) {
            return c.json(queue.getPulse(namespace, (row) => taskInScope(row, scope)))
        }
        return c.json(buildFallbackQueuePulse(
            deps.store,
            deps.getSyncEngine(),
            deps.getQuotaHealth?.() ?? null,
            namespace
        ))
    }

    /** Global per-machine concurrency pulse and FIFO queued tasks (namespace + workspace-user scoped). */
    app.get('/tasks/queue', handleQueuePulse)
    app.get('/tasks/capacity', handleQueuePulse)

    /** Low-risk PR serial safe batch merge with automatic conflict requeue back to the original agent. */
    app.post('/tasks/batch-merge', async (c) => {
        const namespace = c.get('namespace')
        if (!isGitHostOwner(namespace)) {
            return c.json({
                error: 'Pull requests use the hub owner\'s git host tokens and are only available to the owner',
                code: 'git_host_owner_only'
            }, 403)
        }

        const json = await c.req.json().catch(() => null)
        const parsed = BatchMergeTasksRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const authUser = getAuthUser(c)
        for (const taskId of parsed.data.taskIds) {
            const row = deps.store.tasks.getByNamespace(taskId, namespace)
            if (!row) continue
            const denied = assertTaskAccess(c, deps.store, row)
            if (denied) return denied
        }

        const batchMerge = resolveBatchMergeService()
        if (!batchMerge) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const result = await batchMerge.batchMerge({
            namespace,
            taskIds: parsed.data.taskIds,
            method: parsed.data.method,
            isTaskAllowed: (row) => isTaskVisibleToUser(row, authUser, deps.store)
        })
        if (!result.ok) {
            return c.json({
                error: 'Pull requests use the hub owner\'s git host tokens and are only available to the owner',
                code: 'git_host_owner_only'
            }, 403)
        }

        return c.json(result.value)
    })

    /** Cancel a queued task, removing it from the concurrency queue (and returning it to `backlog` by default). */
    app.post('/tasks/:id/dequeue', async (c) => {
        const resolved = requireTask(c, deps.store)
        if (resolved instanceof Response) return resolved

        const parsed = DequeueTaskRequestSchema.safeParse(await c.req.json().catch(() => ({})))
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const queue = deps.getTaskQueue?.() ?? null
        if (!queue) {
            return c.json({ error: 'Task queue unavailable', code: 'task_queue_unavailable' }, 503)
        }

        const result = queue.dequeueTask(resolved.row.id, c.get('namespace'), {
            moveToBacklog: parsed.data.moveToBacklog
        })
        if (result.outcome === 'task-not-found') {
            return c.json({ error: 'Task not found' }, 404)
        }
        if (result.outcome === 'not-queued') {
            return c.json({ error: 'Task is not queued', code: 'task_not_queued' }, 409)
        }

        const task = toTask(result.task)
        return task
            ? c.json({
                task: hydrateSingleTask(deps.store, task, deps.isReviewing, deps.getQueueSummaryFn()),
                dequeued: true
            })
            : c.json({ error: 'Task row is not readable' }, 500)
    })

    /** Read-only check whether a worktree task with no PR has commits ahead of its baseRef. */
    app.get('/tasks/:id/worktree-commits', async (c) => {
        const resolved = requireTask(c, deps.store)
        if (resolved instanceof Response) return resolved

        const review = deps.getTaskReview()
        if (!review) return c.json({ error: 'Not connected' }, 503)

        const result = await review.checkWorktreeCommits(resolved.row.id, c.get('namespace'))
        if (result.outcome !== 'ok') return reviewFailureResponse(c, result)
        c.header('Cache-Control', 'no-store')
        return c.json(result.value)
    })
}

export function createTasksRoutes(options: {
    store: Store
    getSyncEngine: () => SyncEngine | null
    getTaskOrchestrator: () => TaskOrchestrator | null
    getTaskQueue?: () => TaskQueueService | null
    getBatchMerge?: () => BatchMergeService | null
    getQuotaHealth?: () => QuotaHealthTracker | null
    getTaskReview: () => TaskReviewService | null
    getTaskWorktree: () => TaskWorktreeService | null
    dataDir?: string
    pilot?: Pilot
    isReviewing?: (taskId: string) => boolean
    getFixer?: () => BugFixService | null
    getDeployer?: () => DeployService | null
    publish?: (event: SyncEvent) => void
    onHandoffRejected?: (input: {
        task: StoredTask
        reason: string
        handoffId?: string | null
        handoffVersion?: number | null
        workspaceUserId?: string | null
    }) => void
}): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    const {
        store,
        getSyncEngine,
        getTaskOrchestrator,
        getTaskQueue,
        getBatchMerge,
        getQuotaHealth,
        getTaskReview,
        getTaskWorktree,
        dataDir,
        pilot,
        isReviewing,
        getFixer,
        getDeployer,
        publish,
        onHandoffRejected
    } = options

    const rejectingTaskIds = new Set<string>()

    const getQueueSummaryFn = () => {
        const queue = getTaskQueue?.() ?? null
        return queue ? (taskId: string) => queue.getQueueSummary(taskId) : undefined
    }

    const publishTaskRow = (row: StoredTask): void => {
        publish?.(buildHydratedTaskUpdatedEvent(store, row, isReviewing, getQueueSummaryFn()))
        getTaskQueue?.()?.onTaskChanged(row)
    }

    const requireReview = (c: Context<WebAppEnv>): TaskReviewService | Response => {
        const review = getTaskReview()
        return review ?? c.json({ error: 'Not connected' }, 503)
    }

    const hasOtherTaskSharingWorktree = (
        task: StoredTask,
        options?: { unarchivedOnly?: boolean }
    ): boolean => {
        if (!task.worktreePath || !task.machineId) return false
        const targetPath = normalizeWorktreePath(task.worktreePath)
        const others = store.tasks.list(task.namespace, {
            machineId: task.machineId,
            includeArchived: !options?.unarchivedOnly
        })
        return others.some((other) =>
            other.id !== task.id
            && other.worktreePath !== null
            && normalizeWorktreePath(other.worktreePath) === targetPath
        )
    }

    /** Uncommitted file count in the task's worktree, or null when it is clean
     *  or cannot be asked (no worktree, machine offline: teardown reports those). */
    const probeDirtyWorktree = async (row: StoredTask): Promise<number | null> => {
        const service = getTaskWorktree()
        if (!service) return null
        try {
            const probe = await service.probe(row)
            return probe.outcome === 'dirty' ? probe.changedFiles : null
        } catch {
            return null
        }
    }

    /**
     * One-click closure after an ordinary task lands in `done`:
     * 1. Best-effort retire any lingering session so no idle agent is left behind;
     * 2. Probe an independent (unshared) worktree for uncommitted changes — if dirty,
     *    keep the task done & unarchived and return `archiveSkipped` without throwing 409;
     * 3. Otherwise pause any active schedule and silently archive (leaving unmerged
     *    worktrees safely intact and merged PR worktrees to the background reaper).
     */
    const autoCloseCompletedTask = async (
        current: StoredTask,
        namespace: string
    ): Promise<{
        row: StoredTask
        autoArchived: boolean
        archiveSkipped?: TaskAutoArchiveSkipped
        mutated: boolean
    }> => {
        if (current.column !== 'done'
            || current.archivedAt !== null
            || store.taskGoals.getByLeadTask(current.id) !== null) {
            return { row: current, autoArchived: false, mutated: false }
        }

        const orchestrator = getTaskOrchestrator()
        if (orchestrator && typeof orchestrator.retireSession === 'function') {
            try {
                await orchestrator.retireSession(current)
            } catch {
                // Best-effort: retiring a live session must not block closure.
            }
        }

        const hasIndependentWorktree = Boolean(
            current.worktreePath
            && !hasOtherTaskSharingWorktree(current, { unarchivedOnly: true })
        )
        if (hasIndependentWorktree) {
            const dirty = await probeDirtyWorktree(current)
            if (dirty !== null && dirty > 0) {
                return {
                    row: current,
                    autoArchived: false,
                    archiveSkipped: { reason: 'dirty', changedFiles: dirty },
                    mutated: false
                }
            }
        }

        if (store.taskSchedules.get(current.id, namespace)?.enabled) {
            store.taskSchedules.pause(current.id, 'archived')
        }
        const archived = store.tasks.archive(current.id, namespace)
        if (!archived) {
            const latestRow = store.tasks.getByNamespace(current.id, namespace) ?? current
            return { row: latestRow, autoArchived: false, mutated: false }
        }
        if (archived.namespace === GIT_HOST_OWNER_NAMESPACE) {
            getFixer?.()?.onTaskArchived(archived.id)
        }
        return { row: archived, autoArchived: true, mutated: true }
    }

    app.get('/tasks', (c) => {
        const namespace = c.get('namespace')
        const query = c.req.query()

        if (query.column !== undefined && !isTaskColumn(query.column)) {
            return c.json({ error: 'Unknown column' }, 400)
        }

        const parsedLimit = query.limit !== undefined ? Number(query.limit) : undefined
        if (parsedLimit !== undefined && (!Number.isInteger(parsedLimit) || parsedLimit < 1)) {
            return c.json({ error: 'limit must be a positive integer' }, 400)
        }

        const scope = resolveWorkspaceScope(c, store, query.workspaceUser)
        if (scope instanceof Response) return scope

        const includeInternal = query.includeInternal === 'true'
        const hiddenTaskIds = includeInternal
            ? new Set<string>()
            : store.taskCorrections.listCreatedTaskIds(namespace)
        const needsPostFilter = Boolean(scope) || hiddenTaskIds.size > 0

        const rows = store.tasks.list(namespace, {
            column: query.column,
            machineId: query.machineId,
            includeArchived: query.includeArchived === 'true',
            // A scoped or internal-filtered list pages in the store's terms and
            // filters in memory, so the limit has to be applied after filtering.
            limit: needsPostFilter
                ? undefined
                : parsedLimit === undefined ? undefined : Math.min(parsedLimit, MAX_LIST_LIMIT)
        }).filter((row) => !hiddenTaskIds.has(row.id) && taskInScope(row, scope))

        const limited = needsPostFilter && parsedLimit !== undefined
            ? rows.slice(0, Math.min(parsedLimit, MAX_LIST_LIMIT))
            : rows

        // Unreadable rows are dropped rather than failing the whole list -
        // one bad task should not blank the view.
        const tasks = hydrateTasksWithSummaries(
            store,
            limited.map(toTask).filter((task): task is Task => task !== null).map(toTaskSummary),
            isReviewing,
            getQueueSummaryFn()
        )
        const response: TaskListResponse = { tasks, counts: countColumns(store, namespace, scope, hiddenTaskIds) }
        return c.json(response)
    })

    app.post('/tasks', async (c) => {
        const json = await c.req.json().catch(() => null)
        const parsed = CreateTaskRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const body = parsed.data
        const workdirDenied = assertWorkdirAccess(c, store, body.workdir)
        if (workdirDenied) return workdirDenied

        const created = await createAndStartTask(
            {
                store,
                getSyncEngine,
                getTaskOrchestrator,
                getTaskQueue,
                getQuotaHealth,
                isReviewing,
                getQueueSummary: getQueueSummaryFn(),
                publish
            },
            {
                namespace: c.get('namespace'),
                prompt: body.prompt,
                workdir: body.workdir,
                spawn: body.spawn,
                title: body.title,
                machineId: body.machineId,
                column: body.column,
                isolation: body.isolation,
                worktreeName: body.worktreeName,
                baseRef: body.baseRef,
                start: body.start,
                workspaceUserId: getAuthUser(c)?.workspaceUserId ?? null
            }
        )
        if (!created.ok) {
            return c.json(
                created.code ? { error: created.error, code: created.code } : { error: created.error },
                created.status
            )
        }

        const task = toTask(created.row)
        if (!task) {
            return c.json({ error: 'Task row is not readable' }, 500)
        }

        // The task exists either way - a failed start is reported alongside it
        // rather than as an error, so the client keeps the task it just made.
        const hydrated = hydrateSingleTask(store, task, isReviewing, getQueueSummaryFn())
        return c.json(
            created.start
                ? { task: hydrated, start: created.start }
                : { task: hydrated },
            201
        )
    })

    registerTaskSchedulingRoutes(app, {
        store,
        getSyncEngine,
        getTaskOrchestrator,
        getTaskQueue,
        getBatchMerge,
        getQuotaHealth,
        getTaskReview,
        isReviewing,
        getQueueSummaryFn,
        publishTaskRow
    })

    /**
     * Adopt an existing session as a task.
     *
     * The session is the source of truth for everything the task needs, so the
     * body carries only its id. Isolation is forced to `simple`: the
     * conversation is anchored to the directory it already ran in, and a
     * worktree would move the task somewhere the agent's own history does not
     * point.
     *
     * The task lands with one finished run already attached, which is what
     * makes it offer `Open chat` rather than `Start` — for a conversation that
     * already happened, reading it is the likely next move.
     */
    app.post('/tasks/adopt', async (c) => {
        const json = await c.req.json().catch(() => null)
        const parsed = AdoptTaskRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const orchestrator = requireOrchestrator(c, getTaskOrchestrator)
        if (orchestrator instanceof Response) return orchestrator

        const engine = getSyncEngine()
        const sessionToAdopt = engine?.getSession(parsed.data.sessionId)
        if (sessionToAdopt) {
            const sessionDenied = assertSessionAccess(c, store, sessionToAdopt)
            if (sessionDenied) return sessionDenied
        }

        // The orchestrator owns the adoption rules; this only maps its answer.
        const machineDenial: { response: Response | null } = { response: null }
        const result = orchestrator.adoptSession(parsed.data.sessionId, {
            namespace: c.get('namespace'),
            title: parsed.data.title,
            permissionMode: parsed.data.permissionMode,
            kind: parsed.data.kind,
            column: parsed.data.column,
            origin: 'user',
            requireResumable: true,
            allowMachine: (machineId) => {
                machineDenial.response = checkMachineAccess(c, getSyncEngine, machineId)
                return machineDenial.response === null
            }
        })
        if (result.outcome !== 'adopted') {
            return adoptFailureResponse(c, result, machineDenial.response)
        }
        const task = toTask(result.task)
        if (!task) {
            return c.json({ error: 'Task row is not readable' }, 500)
        }
        return c.json({ task }, 201)
    })

    app.get('/tasks/:id', (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved

        const runs = store.tasks
            .listRuns(resolved.row.id, DEFAULT_RUN_LIMIT)
            .map(toTaskRun)
            .filter((run): run is TaskRun => run !== null)

        const response: TaskDetailResponse = {
            task: hydrateSingleTask(store, resolved.task, isReviewing, getQueueSummaryFn()),
            runs
        }
        return c.json(response)
    })

    app.patch('/tasks/:id', async (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved

        const json = await c.req.json().catch(() => null)
        const parsed = UpdateTaskRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const body = parsed.data
        if (body.workdir !== undefined) {
            const workdirDenied = assertWorkdirAccess(c, store, body.workdir)
            if (workdirDenied) return workdirDenied
        }
        if (body.machineId) {
            const denied = checkMachineAccess(c, getSyncEngine, body.machineId)
            if (denied) return denied
        }

        // Editing where or how a task runs while it is running would describe
        // one thing and execute another. The live fields stay frozen until the
        // run settles; title and prompt remain editable.
        const touchesExecution = body.workdir !== undefined
            || body.isolation !== undefined
            || body.worktreeName !== undefined
            || body.baseRef !== undefined
            || body.spawn !== undefined
            || body.machineId !== undefined
        if (touchesExecution && store.tasks.getActiveRun(resolved.row.id)) {
            return c.json({
                error: 'Cannot change how a running task executes; cancel it first',
                code: 'task_running'
            }, 409)
        }

        const { kind, ...restBody } = body
        const nextSpawn = kind !== undefined
            ? { ...resolved.task.spawn, ...(restBody.spawn ?? {}), kind }
            : restBody.spawn
        const updatePayload = {
            ...restBody,
            ...(nextSpawn !== undefined ? { spawn: nextSpawn } : {})
        }

        const updated = store.tasks.update(resolved.row.id, c.get('namespace'), updatePayload)
        if (!updated) {
            return c.json({ error: 'Task not found' }, 404)
        }
        if (body.title !== undefined) {
            await getTaskOrchestrator()?.taskRenamed(updated)
        }
        publish?.(buildHydratedTaskUpdatedEvent(store, updated, isReviewing))

        const task = toTask(updated)
        return task ? c.json({ task: hydrateSingleTask(store, task, isReviewing) }) : c.json({ error: 'Task row is not readable' }, 500)
    })

    app.post('/tasks/:id/move', async (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved

        const json = await c.req.json().catch(() => null)
        const parsed = MoveTaskRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const moved = store.tasks.move(resolved.row.id, c.get('namespace'), parsed.data.column)
        if (!moved) {
            return c.json({ error: 'Task not found' }, 404)
        }
        publishTaskRow(moved)

        const task = toTask(moved)
        return task
            ? c.json({ task: hydrateSingleTask(store, task, isReviewing, getQueueSummaryFn()) })
            : c.json({ error: 'Task row is not readable' }, 500)
    })

    app.post('/tasks/:id/start', async (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved

        const orchestrator = requireOrchestrator(c, getTaskOrchestrator)
        if (orchestrator instanceof Response) return orchestrator

        const result = await orchestrator.startTask(resolved.row.id, c.get('namespace'), {
            origin: 'user',
            workspaceUserId: getAuthUser(c)?.workspaceUserId ?? null
        })
        return replyStartTaskResult(c, result, {
            store,
            isReviewing,
            getQueueSummary: getQueueSummaryFn()
        })
    })

    app.post('/tasks/:id/cancel', async (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved

        const orchestrator = requireOrchestrator(c, getTaskOrchestrator)
        if (orchestrator instanceof Response) return orchestrator

        const result = await orchestrator.cancelTask(resolved.row.id, c.get('namespace'))
        if (result.outcome === 'task-not-found') {
            return c.json({ error: 'Task not found' }, 404)
        }
        if (result.outcome === 'not-running') {
            return c.json({ error: 'Task is not running', code: 'task_not_running' }, 409)
        }

        const task = toTask(result.task)
        return task ? c.json({ task }) : c.json({ error: 'Task row is not readable' }, 500)
    })

    /**
     * Archive, the last step of `review -> done -> archive`.
     *
     * Two gates: a task must be in Done, and its run must be finished. Each
     * has an opt-out (`force`, `stopRun`) rather than being silently
     * permissive, because both describe something the operator meant to do --
     * retiring an unfinished task, or ending a live agent.
     *
     * `stopRun` is the common case, not an edge: a Claude Code session does not
     * exit between turns, so *every* task in Review still owns a `running` run
     * and would hit the active-run gate -- without `stopRun` the finish flow is
     * unreachable by design.
     *
     * Uncommitted work in the worktree is checked before anything is stopped:
     * the operator is asked first, and a refusal leaves the agent running.
     */
    app.post('/tasks/:id/archive', async (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved

        // An empty body is the common case (the archive button on an
        // already-settled task), so absent JSON means "no opt-outs", not a 400.
        const parsed = ArchiveTaskRequestSchema.safeParse(await c.req.json().catch(() => ({})))
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }
        const {
            force = false,
            stopRun = false,
            keepWorktree = false,
            forceWorktree = false
        } = parsed.data

        // Checked here rather than left to `store.tasks.archive` returning
        // null: from this point on the request tears things down, and a second
        // archive of the same task must not pay that price again.
        if (resolved.row.archivedAt !== null) {
            return c.json({ error: 'Task is already archived' }, 409)
        }

        if (resolved.row.column !== 'done' && !force) {
            return c.json({
                error: 'Only a task in Done can be archived',
                code: 'task_not_done',
                column: resolved.row.column
            }, 409)
        }

        const activeRun = store.tasks.getActiveRun(resolved.row.id)
        if (activeRun && !stopRun) {
            return c.json({ error: 'Cannot archive a running task; cancel it first', code: 'task_running' }, 409)
        }
        const canceller = activeRun ? requireOrchestrator(c, getTaskOrchestrator) : null
        if (canceller instanceof Response) return canceller

        // Never tear down a worktree that another unarchived card (e.g. a
        // session hand-off successor) is still actively using.
        const effectiveKeepWorktree = keepWorktree || hasOtherTaskSharingWorktree(resolved.row, { unarchivedOnly: true })

        // Asked before anything is stopped: refusing over uncommitted work
        // after the agent had been killed would cost the operator the session
        // for nothing. The same rule as deleting a task -- uncommitted work
        // stops the request instead of being reported -- and the task stays
        // reachable, so the operator can still commit or discard.
        if (!effectiveKeepWorktree && !forceWorktree) {
            const dirty = await probeDirtyWorktree(resolved.row)
            if (dirty !== null) {
                return c.json({
                    error: `The worktree has ${dirty} uncommitted change(s). `
                        + 'Commit them, or re-run with forceWorktree=true to archive anyway.',
                    code: 'worktree_dirty',
                    changedFiles: dirty
                }, 409)
            }
        }

        // An archived task is out of sight; it must not keep running on its
        // schedule. Paused before the teardown below, so no fire can start a
        // run while it is under way. Unarchiving does not resume it -- that
        // stays a decision.
        if (store.taskSchedules.get(resolved.row.id, c.get('namespace'))?.enabled) {
            store.taskSchedules.pause(resolved.row.id, 'archived')
        }

        let restoredBeforeArchive: StoredTask | null = null
        if (canceller) {
            // Cancelling settles the run into `ready` -- that is the rule for a
            // run the operator stopped. It is the wrong answer here only
            // because the cancel was an implementation detail of archiving,
            // not a decision to un-finish the task, so the column the caller
            // archived from is put back before we continue.
            const columnBefore = resolved.row.column
            const cancelled = await canceller.cancelTask(resolved.row.id, c.get('namespace'))
            if (cancelled.outcome === 'task-not-found') {
                return c.json({ error: 'Task not found' }, 404)
            }
            if (cancelled.outcome === 'canceled') {
                restoredBeforeArchive = store.tasks.move(resolved.row.id, c.get('namespace'), columnBefore)
            }
        }

        // Archiving hides the task, and nothing in the UI can reach a hidden
        // task's session again -- so a session still running under it has to be
        // retired here or not at all. The gate above does not cover this: it
        // only sees runs the store still calls `running`, and the session that
        // outlives a settled run (a restart is the usual way) is invisible to
        // it while the agent keeps going.
        const orchestrator = getTaskOrchestrator()
        const session = orchestrator ? await orchestrator.retireSession(resolved.row) : 'none'

        // Then the checkout, to reclaim the space. The branch is deliberately
        // kept -- `deleteBranch: false` -- because archiving is reversible:
        // every commit survives, and the runner rebuilds the worktree at the
        // same deterministic path if the task ever runs again. Deleting the
        // branch is `DELETE /tasks/:id`'s job, and that one is not reversible.
        let worktree: WorktreeTeardownResult = { outcome: 'skipped', reason: 'no-worktree' }
        const service = getTaskWorktree()
        if (!effectiveKeepWorktree && service) {
            worktree = await service.teardown(resolved.row, {
                force: forceWorktree,
                deleteBranch: false
            })

            // Probed clean above, but the agent may have written since; the
            // runner still refuses, and the task stays unarchived.
            if (worktree.outcome === 'dirty') {
                if (restoredBeforeArchive) {
                    publish?.(buildHydratedTaskUpdatedEvent(store, restoredBeforeArchive, isReviewing))
                }
                return c.json({
                    error: `The worktree has ${worktree.changedFiles} uncommitted change(s). `
                        + 'Commit them, or re-run with forceWorktree=true to archive anyway.',
                    code: 'worktree_dirty',
                    changedFiles: worktree.changedFiles,
                    session
                }, 409)
            }
        }

        const archived = store.tasks.archive(resolved.row.id, c.get('namespace'))
        if (!archived) {
            return c.json({ error: 'Task is already archived' }, 409)
        }
        if (archived.namespace === GIT_HOST_OWNER_NAMESPACE) {
            getFixer?.()?.onTaskArchived(archived.id)
        }
        publishTaskRow(archived)

        const task = toTask(archived)
        // The teardown outcomes ride along for the same reason they do on
        // delete: a branch left behind, or a machine that was offline, is
        // something the operator has to know rather than discover from `ps`.
        return task
            ? c.json({ task: hydrateSingleTask(store, task, isReviewing), worktree, session })
            : c.json({ error: 'Task row is not readable' }, 500)
    })

    app.post('/tasks/:id/unarchive', (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved

        const restored = store.tasks.unarchive(resolved.row.id, c.get('namespace'))
        if (!restored) {
            return c.json({ error: 'Task is not archived' }, 409)
        }
        publish?.(buildHydratedTaskUpdatedEvent(store, restored, isReviewing))

        const task = toTask(restored)
        return task ? c.json({ task: hydrateSingleTask(store, task, isReviewing) }) : c.json({ error: 'Task row is not readable' }, 500)
    })

    app.post('/tasks/:id/pr', async (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved

        const review = requireReview(c)
        if (review instanceof Response) return review

        // An empty body means "all defaults", like archive.
        const parsed = OpenPullRequestBodySchema.safeParse(await c.req.json().catch(() => ({})))
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }
        const result = await review.openPullRequest(resolved.row.id, c.get('namespace'), {
            baseBranch: parsed.data.baseBranch,
            title: parsed.data.title,
            draft: parsed.data.draft === true
        })
        if (result.outcome !== 'ok') return reviewFailureResponse(c, result)

        const refreshed = store.tasks.get(resolved.row.id)
        const task = refreshed ? toTask(refreshed) : null
        return task
            ? c.json({ task, pullRequest: result.value }, 201)
            : c.json({ error: 'Task row is not readable' }, 500)
    })

    app.post('/tasks/:id/pr/refresh', async (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved

        const review = requireReview(c)
        if (review instanceof Response) return review

        const result = await review.refreshPullRequest(resolved.row.id, c.get('namespace'))
        if (result.outcome !== 'ok') return reviewFailureResponse(c, result)

        const refreshed = store.tasks.get(resolved.row.id)
        const task = refreshed ? toTask(refreshed) : null
        return task
            ? c.json({ task: hydrateSingleTask(store, task, isReviewing), pullRequest: result.value })
            : c.json({ error: 'Task row is not readable' }, 500)
    })

    app.delete('/tasks/:id/pr', (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved

        const review = requireReview(c)
        if (review instanceof Response) return review

        const result = review.forgetPullRequest(resolved.row.id, c.get('namespace'))
        if (result.outcome !== 'ok') return reviewFailureResponse(c, result)

        const task = toTask(result.value)
        return task ? c.json({ task }) : c.json({ error: 'Task row is not readable' }, 500)
    })

    app.get('/tasks/:id/runs', (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved

        const query = c.req.query()
        const parsedLimit = query.limit !== undefined ? Number(query.limit) : undefined
        if (parsedLimit !== undefined && (!Number.isInteger(parsedLimit) || parsedLimit < 1)) {
            return c.json({ error: 'limit must be a positive integer' }, 400)
        }

        const runs = store.tasks
            .listRuns(resolved.row.id, Math.min(parsedLimit ?? DEFAULT_RUN_LIMIT, MAX_LIST_LIMIT))
            .map(toTaskRun)
            .filter((run): run is TaskRun => run !== null)

        return c.json({ runs })
    })

    /** dugong 2.0 C1: the automatic reviews of the card's PR, newest first. */
    app.get('/tasks/:id/auto-reviews', (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved
        return c.json({ reviews: store.taskAutoReviews.list(resolved.row.id) })
    })

    /** dugong 2.0 F8: repo and task memories delivered to this card's sessions. */
    app.get('/tasks/:id/memories', (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved
        const effectivePilot = pilot ?? createPilot(store.workspaceUsers, [])
        const memories = listTaskDeliveredMemories(store, effectivePilot, resolved.row).map(toPublicTaskDeliveredMemory)
        return c.json({ memories })
    })

    /** dugong 2.0 handoff cards for this task, newest version first. */
    app.get('/tasks/:id/handoffs', (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved
        const deployer = getDeployer?.() ?? null
        const deployAvailable = Boolean(
            deployer
            && resolved.task.pullRequest?.url
            && deployer.matchesPullUrl(resolved.task.pullRequest.url)
        )
        const response: TaskHandoffListResponse = {
            handoffs: store.taskHandoffs.list(resolved.row.id),
            deployAvailable
        }
        return c.json(response)
    })

    /** Serve a stored screenshot asset attached to a task handoff. */
    app.get('/tasks/:id/handoffs/:handoffId/assets/:assetId', async (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved
        if (!dataDir) return c.json({ error: 'Handoff assets unavailable' }, 503)

        const handoffId = c.req.param('handoffId') ?? ''
        const assetId = c.req.param('assetId') ?? ''
        const handoff = store.taskHandoffs.get(handoffId)
        if (!handoff || handoff.taskId !== resolved.row.id) {
            return c.json({ error: 'Handoff not found' }, 404)
        }
        const evidenceItem = handoff.evidence.find((item) => item.assetId === assetId)
        if (!evidenceItem) {
            return c.json({ error: 'Asset not found' }, 404)
        }
        try {
            const bytes = await readHandoffAsset(dataDir, handoff.id, assetId)
            return new Response(new Uint8Array(bytes), {
                status: 200,
                headers: {
                    'Content-Type': evidenceItem.mimeType || 'image/png',
                    'Cache-Control': 'private, max-age=3600',
                    'X-Content-Type-Options': 'nosniff'
                }
            })
        } catch {
            return c.json({ error: 'Asset not found' }, 404)
        }
    })

    /** Accept the task's handoff: mark latest handoff accepted, move ordinary cards to Done, and auto-close unless opted out or an open PR still awaits merge. */
    app.post('/tasks/:id/handoff/accept', async (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved

        const parsed = AcceptTaskHandoffRequestSchema.safeParse(await c.req.json().catch(() => ({})))
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const leadGoal = store.taskGoals.getByLeadTask(resolved.row.id)
        if (leadGoal) {
            return goalLeadTaskResponse(c, leadGoal.id)
        }

        const autoClose = parsed.data.autoClose !== false

        const namespace = c.get('namespace')
        const hasOpenPull = resolved.task.pullRequest?.state === 'open'
        const latest = store.taskHandoffs.latest(resolved.row.id)
        if (latest && latest.decision !== null && !(latest.decision === 'merged' && hasOpenPull)) {
            return handoffAlreadyDecidedResponse(c, latest)
        }
        let handoff = latest
        if (latest && latest.decision === null) {
            const decided = store.taskHandoffs.decide(latest.id, 'accepted')
            if (!decided) {
                const currentLatest = store.taskHandoffs.get(latest.id)
                return currentLatest && currentLatest.decision !== null
                    ? handoffAlreadyDecidedResponse(c, currentLatest)
                    : c.json({ error: 'Handoff not found' }, 404)
            }
            handoff = decided
        }

        const isConversation = getTaskKind(resolved.task) === 'conversation'
        // Never move a card with an unmerged open PR into Done or auto-archive
        // it on accept-only: the PR is still open on the forge and awaits merge.
        const targetColumn = (isConversation || hasOpenPull) ? 'review' : 'done'
        let current = store.tasks.move(resolved.row.id, namespace, targetColumn)
        if (!current) {
            return c.json({ error: 'Task not found' }, 404)
        }

        let autoArchived = false
        let archiveSkipped: TaskAutoArchiveSkipped | undefined
        if (autoClose && !isConversation && !hasOpenPull) {
            const closed = await autoCloseCompletedTask(current, namespace)
            current = closed.row
            autoArchived = closed.autoArchived
            archiveSkipped = closed.archiveSkipped
        }

        publishTaskRow(current)
        const task = toTask(current)
        return task
            ? c.json({
                task: hydrateSingleTask(store, task, isReviewing),
                handoff,
                autoArchived,
                ...(archiveSkipped ? { archiveSkipped } : {})
            })
            : c.json({ error: 'Task row is not readable' }, 500)
    })

    /** Reject the task's handoff with a reason: send the feedback back to the task's session and resume work. */
    app.post('/tasks/:id/handoff/reject', async (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved

        const json = await c.req.json().catch(() => null)
        const parsed = RejectTaskHandoffRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const leadGoal = store.taskGoals.getByLeadTask(resolved.row.id)
        if (leadGoal) {
            return goalLeadTaskResponse(c, leadGoal.id)
        }

        const namespace = c.get('namespace')
        const hasOpenPull = resolved.task.pullRequest?.state === 'open'
        const latest = store.taskHandoffs.latest(resolved.row.id)
        if (latest && latest.decision !== null && !(latest.decision === 'merged' && hasOpenPull)) {
            return handoffAlreadyDecidedResponse(c, latest)
        }
        if (rejectingTaskIds.has(resolved.row.id)) {
            return c.json({
                error: 'Handoff rejection is already in progress',
                code: 'handoff_decision_in_progress'
            }, 409)
        }

        const pendingHandoff = latest && latest.decision === null ? latest : null
        const label = pendingHandoff ? `交付单 v${pendingHandoff.version}` : '当前改动'
        const message = `验收打回（${label}）：\n${parsed.data.reason}\n\n请根据上述意见修改并验证，完成后提交新版交付单。`

        rejectingTaskIds.add(resolved.row.id)
        try {
            const engine = getSyncEngine()
            const orchestrator = getTaskOrchestrator()
            const live = resolved.row.currentSessionId ? engine?.getSession(resolved.row.currentSessionId) : undefined
            if (live?.active && engine) {
                try {
                    await engine.sendMessage(live.id, { text: message, sentFrom: 'webapp', handoffAction: 'reject' })
                } catch (error) {
                    return c.json({
                        error: `Failed to deliver rejection to session: ${error instanceof Error ? error.message : String(error)}`
                    }, 502)
                }
            } else if (orchestrator) {
                const resumed = await orchestrator.continueTask(resolved.row.id, namespace, {
                    origin: 'followup',
                    prompt: message,
                    preservePendingHandoff: true
                })
                if (resumed.outcome !== 'started') {
                    return c.json({
                        error: 'message' in resumed ? resumed.message : `Could not resume task (${resumed.outcome})`,
                        code: resumed.outcome
                    }, 409)
                }
            } else {
                return c.json({ error: 'Not connected' }, 503)
            }

            const handoff = pendingHandoff
                ? (store.taskHandoffs.decide(pendingHandoff.id, 'rejected', parsed.data.reason)
                    ?? store.taskHandoffs.get(pendingHandoff.id))
                : latest

            let current = store.tasks.getByNamespace(resolved.row.id, namespace) ?? resolved.row
            if (current.column !== 'running') {
                current = store.tasks.move(resolved.row.id, namespace, 'running') ?? current
            }
            publish?.(buildHydratedTaskUpdatedEvent(store, current, isReviewing))

            // Silently persist substantive rejection feedback into deduplicated repo
            // memory when the task maps unambiguously to a single active member.
            const effectivePilot = pilot ?? createPilot(store.workspaceUsers)
            const authUser = getAuthUser(c)
            let singleOwner = null as ReturnType<Store['workspaceUsers']['get']>
            if (authUser?.workspaceUserId) {
                const callerUser = store.workspaceUsers.get(authUser.workspaceUserId, namespace)
                if (
                    callerUser
                    && effectivePilot.includesUser(callerUser)
                    && isOwnedByWorkspaceUser([current.workdir, current.worktreePath], callerUser.paths)
                ) {
                    singleOwner = callerUser
                }
            }
            if (!singleOwner && (!authUser || authUser.role === 'admin')) {
                const owners = store.workspaceUsers
                    .list(namespace)
                    .filter((candidate) =>
                        effectivePilot.includesUser(candidate)
                        && isOwnedByWorkspaceUser([current.workdir, current.worktreePath], candidate.paths)
                    )
                if (owners.length === 1) {
                    singleOwner = owners[0]
                }
            }

            let autoSavedMemory: AutoSavedMemorySummary | undefined
            if (singleOwner && current.workdir) {
                try {
                    const saved = saveSilentRepoFeedbackMemory({
                        store,
                        namespace,
                        workspaceUserId: singleOwner.id,
                        workdir: current.workdir,
                        rawText: parsed.data.reason,
                        kind: 'handoff_reject',
                        sessionId: current.currentSessionId,
                        sourceTaskId: current.id,
                        publish
                    })
                    if (saved.outcome === 'created') {
                        autoSavedMemory = saved.summary
                    }
                } catch (error) {
                    console.warn('[tasks] silent handoff rejection memory capture failed:', error)
                }
            }

            try {
                onHandoffRejected?.({
                    task: current,
                    reason: parsed.data.reason,
                    handoffId: handoff?.id ?? null,
                    handoffVersion: handoff?.version ?? null,
                    workspaceUserId: singleOwner?.id ?? null
                })
            } catch (error) {
                console.warn('[tasks] onHandoffRejected hook failed:', error)
            }
            const task = toTask(current)
            return task
                ? c.json({
                    task: hydrateSingleTask(store, task, isReviewing),
                    handoff,
                    ...(autoSavedMemory ? { autoSavedMemory } : {})
                })
                : c.json({ error: 'Task row is not readable' }, 500)
        } finally {
            rejectingTaskIds.delete(resolved.row.id)
        }
    })

    /** Resume a finished task's agent to commit/push uncommitted or unmerged worktree changes. */
    app.post('/tasks/:id/finish-worktree', async (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved

        const json = await c.req.json().catch(() => ({}))
        const parsed = FinishTaskWorktreeRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }
        if (!resolved.row.worktreePath) {
            return c.json({ error: 'Task has no active worktree', code: 'worktree_missing' }, 409)
        }

        const pull = readStoredPull(resolved.row)
        const mergedPull = pull?.state === 'merged'
            ? { number: pull.number, headBranch: pull.headBranch }
            : null
        const mergedHeadSha = pull?.state === 'merged' && pull.headSha ? pull.headSha : undefined

        // Verify live worktree state before unarchiving or waking the session so
        // we never send a misleading "unmerged" nudge for a worktree whose HEAD
        // is already merged into the base branch or no longer exists.
        const worktreeService = getTaskWorktree()
        const probe = worktreeService
            ? await worktreeService.probe(resolved.row, { keepUnmerged: true, mergedHeadSha })
            : null
        if (probe?.outcome === 'not-a-worktree') {
            return c.json({
                error: 'Worktree directory no longer exists on disk.',
                code: 'worktree_missing'
            }, 409)
        }
        if (probe?.outcome === 'clean' && probe.merged === true) {
            return c.json({
                error: 'Worktree is clean and its current HEAD is already merged; no push or PR is needed.',
                code: 'worktree_already_merged',
                ...(probe.branch ? { branch: probe.branch } : {}),
                ...(probe.headSha ? { headSha: probe.headSha } : {})
            }, 409)
        }

        const namespace = c.get('namespace')
        const wasArchived = resolved.row.archivedAt !== null
        if (wasArchived) {
            store.tasks.unarchive(resolved.row.id, namespace)
        }
        const restoreArchived = () => {
            if (wasArchived) {
                store.tasks.archive(resolved.row.id, namespace)
            }
        }
        const effectiveReason: 'dirty' | 'unmerged' = probe?.outcome === 'dirty'
            ? 'dirty'
            : probe?.outcome === 'unmerged'
                ? 'unmerged'
                : (parsed.data.reason ?? 'dirty')
        const probedHead = probe && (probe.outcome === 'dirty' || probe.outcome === 'unmerged') ? probe : null
        const detached = probedHead?.detached === true
        const actualBranch = detached
            ? null
            : (probedHead?.branch ?? parsed.data.branch ?? resolved.row.branch)
        const prompt = buildFinishWorktreePrompt({
            reason: effectiveReason,
            branch: actualBranch,
            detached,
            headSha: probedHead?.headSha,
            mergedPull
        })

        const engine = getSyncEngine()
        const orchestrator = getTaskOrchestrator()
        const live = resolved.row.currentSessionId ? engine?.getSession(resolved.row.currentSessionId) : undefined
        let sessionId: string | null = resolved.row.currentSessionId
        if (live?.active && engine) {
            try {
                await engine.sendMessage(live.id, { text: prompt, sentFrom: 'webapp' })
            } catch (error) {
                restoreArchived()
                return c.json({
                    error: `Failed to deliver worktree finish request: ${error instanceof Error ? error.message : String(error)}`
                }, 502)
            }
        } else if (orchestrator) {
            const resumed = await orchestrator.continueTask(resolved.row.id, namespace, {
                origin: 'followup',
                prompt
            })
            if (resumed.outcome !== 'started') {
                restoreArchived()
                return c.json({
                    error: 'message' in resumed ? resumed.message : `Could not resume task (${resumed.outcome})`,
                    code: resumed.outcome
                }, 409)
            }
            sessionId = resumed.sessionId
        } else {
            restoreArchived()
            return c.json({ error: 'Not connected' }, 503)
        }

        let current = store.tasks.getByNamespace(resolved.row.id, namespace) ?? resolved.row
        if (current.column !== 'running') {
            current = store.tasks.move(resolved.row.id, namespace, 'running') ?? current
        }
        publish?.(buildHydratedTaskUpdatedEvent(store, current, isReviewing))
        const task = toTask(current)
        return task
            ? c.json({ task: hydrateSingleTask(store, task, isReviewing), sessionId })
            : c.json({ error: 'Task row is not readable' }, 500)
    })

    /** Merge the task's PR on the forge, mark handoff merged, and optionally kick off the deploy check pipeline. */
    app.post('/tasks/:id/handoff/merge', async (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved

        const leadGoal = store.taskGoals.getByLeadTask(resolved.row.id)
        if (leadGoal) {
            return goalLeadTaskResponse(c, leadGoal.id)
        }

        const review = requireReview(c)
        if (review instanceof Response) return review

        const parsed = MergeTaskPullRequestSchema.safeParse(await c.req.json().catch(() => ({})))
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const namespace = c.get('namespace')
        const merged = await review.mergePullRequest(resolved.row.id, namespace, {
            method: parsed.data.method
        })
        if (merged.outcome !== 'ok') return reviewFailureResponse(c, merged)

        // TaskReviewService.persist() already settles the latest handoff, moves
        // ordinary cards to `done`, and broadcasts `task-updated` on first merge.
        // Keep this fallback idempotent for already-merged PRs, conversation cards
        // returning to `review` from another column, and stubbed review services.
        let routeMutated = false
        const latest = store.taskHandoffs.latest(resolved.row.id)
        let handoff = latest
        if (latest && (latest.decision === null || latest.decision === 'accepted')) {
            const decided = store.taskHandoffs.decide(latest.id, 'merged')
            if (decided) {
                handoff = decided
                routeMutated = true
            } else {
                handoff = store.taskHandoffs.get(latest.id)
            }
        }

        let current = store.tasks.getByNamespace(resolved.row.id, namespace) ?? resolved.row
        const isConversation = getTaskKind(resolved.task) === 'conversation'
        const targetColumn = isConversation ? 'review' : 'done'
        if (current.column !== 'running' && current.archivedAt === null
            && (current.column !== targetColumn || (targetColumn === 'done' && store.tasks.getActiveRun(resolved.row.id) !== null))) {
            const moved = store.tasks.move(resolved.row.id, namespace, targetColumn)
            if (moved) {
                current = moved
                routeMutated = true
            }
        }

        let deploy: { started: boolean; queued?: boolean; runId?: string; message?: string; error?: string } | null = null
        if (parsed.data.deploy) {
            const deployer = getDeployer?.() ?? null
            if (!deployer) {
                deploy = { started: false, error: '当前 hub 未配置自动部署' }
            } else if (!merged.value.mergeCommitSha) {
                deploy = { started: false, error: 'PR 已合并，但未获取到合并提交号' }
            } else {
                const outcome = await deployer.startCheckForPull({
                    url: merged.value.url,
                    number: merged.value.number,
                    mergeCommit: merged.value.mergeCommitSha,
                    title: merged.value.title ?? null,
                    taskTitle: current.title,
                    sessionId: current.currentSessionId
                })
                deploy = outcome.ok
                    ? outcome.queued
                        ? { started: false, queued: true, message: outcome.message }
                        : { started: true, runId: outcome.run.id }
                    : { started: false, error: outcome.error }
            }
        }

        const autoClose = parsed.data.autoClose !== false
        let autoArchived = false
        let archiveSkipped: TaskAutoArchiveSkipped | undefined
        if (autoClose && !isConversation) {
            const closed = await autoCloseCompletedTask(current, namespace)
            current = closed.row
            autoArchived = closed.autoArchived
            archiveSkipped = closed.archiveSkipped
            if (closed.mutated) {
                routeMutated = true
            }
        }

        if (routeMutated) {
            publishTaskRow(current)
        }
        const task = toTask(current)
        return task
            ? c.json({
                task: hydrateSingleTask(store, task, isReviewing),
                pullRequest: merged.value,
                handoff,
                deploy,
                autoArchived,
                ...(archiveSkipped ? { archiveSkipped } : {})
            })
            : c.json({ error: 'Task row is not readable' }, 500)
    })

    app.delete('/tasks/:id', async (c) => {
        const resolved = requireTask(c, store)
        if (resolved instanceof Response) return resolved

        const query = c.req.query()
        const keepWorktree = query.worktree === 'keep'
        const effectiveKeepWorktree = keepWorktree || hasOtherTaskSharingWorktree(resolved.row)
        const force = query.force === 'true'
        const stopRun = query.stopRun === 'true'

        const activeRun = store.tasks.getActiveRun(resolved.row.id)
        if (activeRun && !stopRun) {
            return c.json({ error: 'Cannot delete a running task; cancel it first', code: 'task_running' }, 409)
        }
        const canceller = activeRun ? requireOrchestrator(c, getTaskOrchestrator) : null
        if (canceller instanceof Response) return canceller

        // Uncommitted work is the one thing that stops a delete, and it is
        // asked about before the run is cancelled or the agent stopped: a
        // refused delete must leave the task exactly as it was.
        if (!effectiveKeepWorktree && !force) {
            const dirty = await probeDirtyWorktree(resolved.row)
            if (dirty !== null) {
                return c.json({
                    error: `The worktree has ${dirty} uncommitted change(s). Re-run with force=true to delete anyway.`,
                    code: 'worktree_dirty',
                    changedFiles: dirty
                }, 409)
            }
        }

        if (canceller) {
            const cancelled = await canceller.cancelTask(resolved.row.id, c.get('namespace'))
            if (cancelled.outcome === 'task-not-found') {
                return c.json({ error: 'Task not found' }, 404)
            }
        }

        // A deleted task can no longer expose its session controls. Retire the
        // attached session even when the stored run was already settled (for
        // example after a hub restart), or the agent can outlive the only UI
        // that knows how to stop it.
        const orchestrator = getTaskOrchestrator()
        const session = orchestrator ? await orchestrator.retireSession(resolved.row) : 'none'

        let worktree: WorktreeTeardownResult = { outcome: 'skipped', reason: 'no-worktree' }
        const service = getTaskWorktree()
        if (!effectiveKeepWorktree && service) {
            worktree = await service.teardown(resolved.row, { force })

            // Probed clean above, but the agent may have written since. Every
            // other outcome leaves disk state behind at worst; this one would
            // destroy work the operator may not know exists, so it becomes a
            // question instead of an action.
            if (worktree.outcome === 'dirty') {
                return c.json({
                    error: `The worktree has ${worktree.changedFiles} uncommitted change(s). Re-run with force=true to delete anyway.`,
                    code: 'worktree_dirty',
                    changedFiles: worktree.changedFiles
                }, 409)
            }
        }

        const deleted = store.tasks.delete(resolved.row.id, c.get('namespace'))
        if (!deleted) {
            return c.json({ error: 'Task not found' }, 404)
        }
        if (resolved.row.namespace === GIT_HOST_OWNER_NAMESPACE) {
            getFixer?.()?.onTaskDeleted(resolved.row.id)
        }
        getTaskQueue?.()?.onTaskDeleted(resolved.row.id, resolved.row.namespace)
        publish?.({
            type: 'task-updated',
            taskId: resolved.row.id,
            namespace: resolved.row.namespace,
            data: null
        })

        // 200 rather than 204: the teardown outcome is worth reporting — a
        // branch kept because it was unmerged is something the operator needs
        // to know about, not something to swallow.
        return c.json({ deleted: true, worktree, session })
    })

    return app
}
