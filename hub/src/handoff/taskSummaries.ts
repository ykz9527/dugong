import type { Task, TaskAutoReview, TaskAutoReviewSummary, TaskHandoffSummary, TaskQueueSummary } from '@hapi/protocol'
import type { Store, StoredTask } from '../store'
import { toTaskHandoffSummary } from '../store/taskHandoffStore'
import type { SyncEvent } from '../sync/syncEngine'

export type TaskSummaryExtra = {
    autoReviewSummary?: TaskAutoReviewSummary | null
    handoffSummary?: TaskHandoffSummary | null
    queueSummary?: TaskQueueSummary | null
    isGoalLead?: boolean
}

export function computeAutoReviewSummary(
    review: TaskAutoReview | null,
    pending: boolean
): TaskAutoReviewSummary | null {
    if (!review && !pending) return null
    const majors = review ? review.findings.filter((finding) => finding.severity === 'major').length : 0
    const minors = review ? review.findings.length - majors : 0
    return {
        headSha: review?.headSha ?? null,
        outcome: review?.outcome ?? null,
        majors,
        minors,
        pending
    }
}

/** Batch-load derived 2.0 summaries for a list of tasks in indexed queries (no N+1). */
export function hydrateTasksWithSummaries<T extends Pick<Task, 'id'>>(
    store: Store,
    tasks: readonly T[],
    isReviewing?: (taskId: string) => boolean,
    getQueueSummary?: (taskId: string) => TaskQueueSummary | null
): Array<T & TaskSummaryExtra> {
    if (tasks.length === 0) return []
    const ids = tasks.map((task) => task.id)
    const reviews = store.taskAutoReviews.latestByTaskIds(ids)
    const handoffs = store.taskHandoffs.latestSummaryByTaskIds(ids)
    const leadIds = store.taskGoals.leadTaskIds(ids)
    return tasks.map((task) => {
        const autoReviewSummary = computeAutoReviewSummary(
            reviews.get(task.id) ?? null,
            isReviewing?.(task.id) === true
        )
        const handoffSummary = handoffs.get(task.id) ?? null
        const queueSummary = getQueueSummary?.(task.id) ?? null
        const isGoalLead = leadIds.has(task.id)
        if (!autoReviewSummary && !handoffSummary && !queueSummary && !isGoalLead) return task
        return {
            ...task,
            ...(autoReviewSummary ? { autoReviewSummary } : {}),
            ...(handoffSummary ? { handoffSummary } : {}),
            ...(queueSummary ? { queueSummary } : {}),
            ...(isGoalLead ? { isGoalLead: true } : {})
        }
    })
}

export function hydrateSingleTask(
    store: Store,
    task: Task,
    isReviewing?: (taskId: string) => boolean,
    getQueueSummary?: (taskId: string) => TaskQueueSummary | null
): Task {
    const latestReview = store.taskAutoReviews.list(task.id)[0] ?? null
    const latestHandoff = store.taskHandoffs.latest(task.id)
    const autoReviewSummary = computeAutoReviewSummary(latestReview, isReviewing?.(task.id) === true)
    const handoffSummary = latestHandoff ? toTaskHandoffSummary(latestHandoff) : null
    const queueSummary = getQueueSummary?.(task.id) ?? null
    const isGoalLead = store.taskGoals.getByLeadTask(task.id) !== null
    if (!autoReviewSummary && !handoffSummary && !queueSummary && !isGoalLead) return task
    return {
        ...task,
        ...(autoReviewSummary ? { autoReviewSummary } : {}),
        ...(handoffSummary ? { handoffSummary } : {}),
        ...(queueSummary ? { queueSummary } : {}),
        ...(isGoalLead ? { isGoalLead: true } : {})
    }
}

/** Build a `task-updated` SSE event carrying the hydrated 2.0 summaries so in-place patches keep them fresh. */
export function buildHydratedTaskUpdatedEvent(
    store: Store,
    row: StoredTask,
    isReviewing?: (taskId: string) => boolean,
    getQueueSummary?: (taskId: string) => TaskQueueSummary | null
): SyncEvent {
    const latestReview = store.taskAutoReviews.list(row.id)[0] ?? null
    const latestHandoff = store.taskHandoffs.latest(row.id)
    const autoReviewSummary = computeAutoReviewSummary(latestReview, isReviewing?.(row.id) === true)
    const handoffSummary = latestHandoff ? toTaskHandoffSummary(latestHandoff) : null
    const queueSummary = getQueueSummary?.(row.id) ?? null
    const isGoalLead = store.taskGoals.getByLeadTask(row.id) !== null
    const data = (!autoReviewSummary && !handoffSummary && !queueSummary && !isGoalLead && getQueueSummary === undefined)
        ? row
        : {
            ...row,
            autoReviewSummary,
            handoffSummary,
            ...(getQueueSummary !== undefined ? { queueSummary } : {}),
            ...(isGoalLead ? { isGoalLead: true } : {})
        }
    return {
        type: 'task-updated',
        taskId: row.id,
        namespace: row.namespace,
        data
    }
}
