import { z } from 'zod'
import { TaskSpawnConfigSchema, type TaskHandoffDecision } from './task'

/**
 * Goals (`docs/dugong-2.0/goals-design.md`): a few cards with an order, run
 * one after another. The hub starts the next card only once the previous one
 * is done by its `doneWhen` rule — every rule is a person's act (a merge, an
 * accepted handoff, a drag to Done), never the end of an agent's turn.
 */

export const TASK_GOAL_STATUSES = ['draft', 'active', 'paused', 'review', 'done', 'cancelled'] as const
export type TaskGoalStatus = typeof TASK_GOAL_STATUSES[number]
export const TaskGoalStatusSchema = z.enum(TASK_GOAL_STATUSES)

export const TASK_GOAL_DONE_WHEN = ['merged', 'accepted', 'manual'] as const
export type TaskGoalDoneWhen = typeof TASK_GOAL_DONE_WHEN[number]
export const TaskGoalDoneWhenSchema = z.enum(TASK_GOAL_DONE_WHEN)

export const TaskGoalStepSchema = z.object({
    taskId: z.string(),
    position: z.number().int().nonnegative(),
    doneWhen: TaskGoalDoneWhenSchema,
    /** Set when the hub (or a person, via the goal) started this card. A
     *  started step's order is fixed. */
    startedAt: z.number().nullable()
})
export type TaskGoalStep = z.infer<typeof TaskGoalStepSchema>

export const TaskGoalSchema = z.object({
    id: z.string(),
    namespace: z.string(),
    workspaceUserId: z.string(),
    title: z.string(),
    status: TaskGoalStatusSchema,
    /** Why the goal stopped by itself (start failed, card removed); null when
     *  paused by hand or running. */
    pauseReason: z.string().nullable(),
    /** Where new cards of this goal run. */
    machineId: z.string().nullable(),
    workdir: z.string(),
    steps: z.array(TaskGoalStepSchema),
    createdAt: z.number(),
    updatedAt: z.number()
})
export type TaskGoal = z.infer<typeof TaskGoalSchema>

export const TaskGoalListResponseSchema = z.object({ goals: z.array(TaskGoalSchema) })
export type TaskGoalListResponse = z.infer<typeof TaskGoalListResponseSchema>

const StepDraftSchema = z.object({
    /** An existing card of this goal; absent for a new one. */
    taskId: z.string().min(1).optional(),
    title: z.string().trim().min(1).max(200),
    prompt: z.string().trim().min(1).max(20_000),
    doneWhen: TaskGoalDoneWhenSchema.default('merged')
})
export type TaskGoalStepDraft = z.input<typeof StepDraftSchema>

export const CreateTaskGoalRequestSchema = z.object({
    workspaceUserId: z.string().min(1),
    title: z.string().trim().min(1).max(200),
    machineId: z.string().min(1),
    workdir: z.string().trim().min(1),
    spawn: TaskSpawnConfigSchema.default({ flavor: 'claude' }),
    steps: z.array(StepDraftSchema.omit({ taskId: true })).min(1).max(20)
})
export type CreateTaskGoalRequest = z.input<typeof CreateTaskGoalRequestSchema>

/** The whole ordered list. Started cards must keep their place at the front;
 *  new entries (no `taskId`) become cards; unstarted cards left out leave the goal. */
export const UpdateTaskGoalRequestSchema = z.object({
    title: z.string().trim().min(1).max(200).optional(),
    steps: z.array(StepDraftSchema).min(1).max(20).optional()
})
export type UpdateTaskGoalRequest = z.input<typeof UpdateTaskGoalRequestSchema>

export const AddTaskToGoalRequestSchema = z.object({
    taskId: z.string().min(1),
    doneWhen: TaskGoalDoneWhenSchema.default('merged')
})
export type AddTaskToGoalRequest = z.input<typeof AddTaskToGoalRequestSchema>

/** What the done check reads off a card. */
export type TaskGoalStepFacts = {
    column: string
    pullState: string | null
    handoffDecision: TaskHandoffDecision | null
}

/**
 * Whether a card counts as done for its goal. A drag to Done always counts:
 * it is a person saying so, and it is the way out when a rule cannot be met
 * (a PR merged by hand somewhere the hub cannot see).
 */
export function isTaskGoalStepDone(doneWhen: TaskGoalDoneWhen, facts: TaskGoalStepFacts): boolean {
    if (facts.column === 'done') return true
    if (doneWhen === 'merged') return facts.pullState === 'merged'
    if (doneWhen === 'accepted') return facts.handoffDecision === 'accepted' || facts.handoffDecision === 'merged'
    return false
}

export type TaskGoalStepState =
    | 'done'
    /** Started and its card is running. */
    | 'running'
    /** Started and waiting on a person (review, blocked, failed run). */
    | 'needs-you'
    /** Next in line but not started: over the hub-wide limit, or the goal is paused. */
    | 'queued'
    | 'waiting'
    /** Card archived or gone; not counted. */
    | 'removed'

export function taskGoalStepState(
    step: Pick<TaskGoalStep, 'doneWhen' | 'startedAt'>,
    task: (TaskGoalStepFacts & { archivedAt: number | null }) | null,
    isNext: boolean
): TaskGoalStepState {
    if (!task) return 'removed'
    if (isTaskGoalStepDone(step.doneWhen, task)) return 'done'
    if (task.archivedAt !== null) return 'removed'
    if (step.startedAt === null) return isNext ? 'queued' : 'waiting'
    return task.column === 'running' ? 'running' : 'needs-you'
}

/** Done count over the steps that still count (removed ones do not). */
export function taskGoalProgress(states: readonly TaskGoalStepState[]): { done: number; total: number } {
    const counted = states.filter((state) => state !== 'removed')
    return { done: counted.filter((state) => state === 'done').length, total: counted.length }
}
