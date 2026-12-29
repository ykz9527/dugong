import type { Task, TaskAutoReview, TaskAutoReviewSummary, TaskHandoffSummary } from '@hapi/protocol'
import type { Store, StoredTask } from '../store'
import { toTaskHandoffSummary } from '../store/taskHandoffStore'
import type { SyncEvent } from '../sync/syncEngine'

export type TaskSummaryExtra = {
    autoReviewSummary?: TaskAutoReviewSummary | null
    handoffSummary?: TaskHandoffSummary | null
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
    isReviewing?: (taskId: string) => boolean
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
        const isGoalLead = leadIds.has(task.id)
        if (!autoReviewSummary && !handoffSummary && !isGoalLead) return task
        return {
            ...task,
            ...(autoReviewSummary ? { autoReviewSummary } : {}),
            ...(handoffSummary ? { handoffSummary } : {}),
            ...(isGoalLead ? { isGoalLead: true } : {})
        }
    })
}

export function hydrateSingleTask(
    store: Store,
    task: Task,
    isReviewing?: (taskId: string) => boolean
): Task {
    const latestReview = store.taskAutoReviews.list(task.id)[0] ?? null
    const latestHandoff = store.taskHandoffs.latest(task.id)
    const autoReviewSummary = computeAutoReviewSummary(latestReview, isReviewing?.(task.id) === true)
    const handoffSummary = latestHandoff ? toTaskHandoffSummary(latestHandoff) : null
    const isGoalLead = store.taskGoals.getByLeadTask(task.id) !== null
    if (!autoReviewSummary && !handoffSummary && !isGoalLead) return task
    return {
        ...task,
        ...(autoReviewSummary ? { autoReviewSummary } : {}),
        ...(handoffSummary ? { handoffSummary } : {}),
        ...(isGoalLead ? { isGoalLead: true } : {})
    }
}

/** Build a `task-updated` SSE event carrying the hydrated 2.0 summaries so in-place patches keep them fresh. */
export function buildHydratedTaskUpdatedEvent(
    store: Store,
    row: StoredTask,
    isReviewing?: (taskId: string) => boolean
): SyncEvent {
    const latestReview = store.taskAutoReviews.list(row.id)[0] ?? null
    const latestHandoff = store.taskHandoffs.latest(row.id)
    const autoReviewSummary = computeAutoReviewSummary(latestReview, isReviewing?.(row.id) === true)
    const handoffSummary = latestHandoff ? toTaskHandoffSummary(latestHandoff) : null
    const isGoalLead = store.taskGoals.getByLeadTask(row.id) !== null
    const data = (!autoReviewSummary && !handoffSummary && !isGoalLead)
        ? row
        : {
            ...row,
            autoReviewSummary,
            handoffSummary,
            ...(isGoalLead ? { isGoalLead: true } : {})
        }
    return {
        type: 'task-updated',
        taskId: row.id,
        namespace: row.namespace,
        data
    }
}
