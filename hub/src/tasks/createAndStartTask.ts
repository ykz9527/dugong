import {
    deriveTaskTitle,
    type TaskColumn,
    type TaskIsolation,
    type TaskQueueReason,
    type TaskQueueSummary,
    type TaskSpawnConfig
} from '@hapi/protocol'
import { buildHydratedTaskUpdatedEvent } from '../handoff/taskSummaries'
import type { Store, StoredTask } from '../store'
import { selectMachineForHub } from '../sync/machineSelection'
import type { QuotaHealthTracker } from '../sync/quotaHealthTracker'
import type { SyncEngine, SyncEvent } from '../sync/syncEngine'
import type { StartTaskResult, TaskOrchestrator } from '../sync/taskOrchestrator'
import type { TaskQueueService } from '../sync/taskQueue'

export type CreateAndStartTaskInput = {
    namespace: string
    prompt: string
    workdir: string
    spawn: TaskSpawnConfig
    title?: string
    machineId?: string
    column?: TaskColumn
    isolation?: TaskIsolation
    worktreeName?: string
    baseRef?: string
    start?: boolean
    workspaceUserId?: string | null
}

export type CreateAndStartTaskDeps = {
    store: Store
    getSyncEngine: () => SyncEngine | null
    getTaskOrchestrator: () => TaskOrchestrator | null
    getTaskQueue?: () => TaskQueueService | null
    getQuotaHealth?: () => QuotaHealthTracker | null
    isReviewing?: (taskId: string) => boolean
    getQueueSummary?: (taskId: string) => TaskQueueSummary | null
    publish?: (event: SyncEvent) => void
}

export type CreateAndStartTaskStartSummary =
    | { outcome: 'started'; runId: string; sessionId: string }
    | { outcome: 'queued'; position: number; queuedAt: number; reason: TaskQueueReason; message: string }
    | { outcome: Exclude<StartTaskResult['outcome'], 'started' | 'queued'>; message?: string }

export type CreateAndStartTaskResult =
    | {
        ok: true
        row: StoredTask
        start?: CreateAndStartTaskStartSummary
    }
    | {
        ok: false
        status: 400 | 403 | 404 | 503
        error: string
        code?: string
    }

/**
 * Shared task creation + optional immediate start used by both the web REST
 * route (`POST /tasks`) and the personal assistant tool route
 * (`POST /assistant/tools/tasks`).
 *
 * Callers own authentication, workspace directory authorization, and schema /
 * default-config resolution; this function owns title derivation, machine
 * validation / auto-selection, persistence, SSE broadcast, and starting.
 */
export async function createAndStartTask(
    deps: CreateAndStartTaskDeps,
    input: CreateAndStartTaskInput
): Promise<CreateAndStartTaskResult> {
    let resolvedMachineId = input.machineId
    if (resolvedMachineId) {
        const engine = deps.getSyncEngine()
        if (!engine) {
            return { ok: false, status: 503, error: 'Not connected' }
        }
        const machine = engine.getMachine(resolvedMachineId)
        if (!machine) {
            return { ok: false, status: 404, error: 'Machine not found' }
        }
        if (machine.namespace !== input.namespace) {
            return { ok: false, status: 403, error: 'Machine access denied' }
        }
    }

    const title = input.title ?? deriveTaskTitle(input.prompt)
    if (!title) {
        return { ok: false, status: 400, error: 'Could not derive a title from the prompt; supply one' }
    }

    // Checked before creating: a 503 must not leave an unstarted task behind.
    const orchestrator = input.start ? deps.getTaskOrchestrator() : null
    if (input.start && !orchestrator) {
        return { ok: false, status: 503, error: 'Not connected' }
    }

    const taskQueue = deps.getTaskQueue?.() ?? null
    const quotaHealth = deps.getQuotaHealth?.() ?? null
    const getQueueSummary = deps.getQueueSummary
        ?? (taskQueue ? (taskId: string) => taskQueue.getQueueSummary(taskId) : undefined)

    if (input.start && !resolvedMachineId) {
        const engine = deps.getSyncEngine()
        if (!engine) {
            return { ok: false, status: 503, error: 'Not connected' }
        }
        const onlineMachines = typeof engine.getOnlineMachinesByNamespace === 'function'
            ? engine.getOnlineMachinesByNamespace(input.namespace)
            : []
        if (onlineMachines.length === 0) {
            return {
                ok: false,
                status: 400,
                error: 'No online machine available to start this task',
                code: 'no_online_machine'
            }
        }
        if (!taskQueue) {
            const selected = await selectMachineForHub({
                engine,
                store: deps.store,
                namespace: input.namespace,
                workdir: input.workdir,
                workspaceUserId: input.workspaceUserId ?? null,
                flavor: input.spawn.flavor,
                quotaHealth
            })
            if (!selected) {
                return {
                    ok: false,
                    status: 400,
                    error: 'No online machine available to start this task',
                    code: 'no_online_machine'
                }
            }
            resolvedMachineId = selected.id
        }
    }

    const row = deps.store.tasks.create({
        namespace: input.namespace,
        title,
        prompt: input.prompt,
        workdir: input.workdir,
        spawn: input.spawn,
        column: input.column ?? (input.start && !resolvedMachineId && taskQueue ? 'ready' : undefined),
        machineId: resolvedMachineId,
        isolation: input.isolation,
        worktreeName: input.worktreeName,
        baseRef: input.baseRef
    })

    if (!orchestrator) {
        deps.publish?.(buildHydratedTaskUpdatedEvent(deps.store, row, deps.isReviewing, getQueueSummary))
        return { ok: true, row }
    }

    const started = await orchestrator.startTask(row.id, input.namespace, {
        origin: 'user',
        workspaceUserId: input.workspaceUserId ?? null
    })
    const refreshed = deps.store.tasks.get(row.id)
    if (
        refreshed
        && started.outcome !== 'started'
        && started.outcome !== 'queued'
        && started.outcome !== 'spawn-failed'
        && started.outcome !== 'prompt-failed'
    ) {
        deps.publish?.(buildHydratedTaskUpdatedEvent(deps.store, refreshed, deps.isReviewing, getQueueSummary))
    }

    return {
        ok: true,
        row: refreshed ?? row,
        start: started.outcome === 'started'
            ? { outcome: started.outcome, runId: started.runId, sessionId: started.sessionId }
            : started.outcome === 'queued'
                ? {
                    outcome: started.outcome,
                    position: started.position,
                    queuedAt: started.queuedAt,
                    reason: started.reason,
                    message: started.message
                }
                : { outcome: started.outcome, message: 'message' in started ? started.message : undefined }
    }
}
