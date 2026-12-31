import { z } from 'zod'
import { TaskIsolationSchema, TaskSpawnConfigSchema } from './task'

/**
 * Goals (`docs/dugong-2.0/goals-design.md`): one lead conversation that
 * agrees the goal with its owner, then opens task cards and drives them to
 * merged and deployed. Only the owner says the goal is done.
 */

export const GOAL_LEAD_FLAVORS = ['claude', 'agy'] as const
export type GoalLeadFlavor = typeof GOAL_LEAD_FLAVORS[number]

export function isGoalLeadFlavor(flavor: string | null | undefined): flavor is GoalLeadFlavor {
    return flavor === 'claude' || flavor === 'agy'
}

export const TASK_GOAL_STATUSES = ['aligning', 'active', 'paused', 'review', 'done'] as const
export type TaskGoalStatus = typeof TASK_GOAL_STATUSES[number]
export const TaskGoalStatusSchema = z.enum(TASK_GOAL_STATUSES)

/**
 * What the lead may do without asking. 1: open cards, talk to them, answer
 * their questions. 2: also merge a card's PR once CI is green. 3: also deploy
 * a ready deploy run. Everything above the level becomes an ask.
 */
export const TASK_GOAL_GRANT_LEVELS = [1, 2, 3] as const
export type TaskGoalGrantLevel = typeof TASK_GOAL_GRANT_LEVELS[number]
export const TaskGoalGrantLevelSchema = z.union([z.literal(1), z.literal(2), z.literal(3)])
export const DEFAULT_TASK_GOAL_GRANT: TaskGoalGrantLevel = 2

/** Cards a goal may open before its owner allows more. */
export const TASK_GOAL_CARD_BUDGET = 12
/** Baseline cards of one goal running at once. */
export const TASK_GOAL_MAX_RUNNING = 3
/** Upper ceiling when goal concurrency scales elastically with online machine capacity. */
export const TASK_GOAL_ELASTIC_MAX_RUNNING = 12
/** Times a day the hub wakes a lead before it pauses the goal. */
export const TASK_GOAL_DAILY_WAKES = 60

/**
 * Elastically compute a goal's concurrent running card cap from online machine
 * capacity: keeps `TASK_GOAL_MAX_RUNNING` (3) as baseline floor, expands up to
 * `TASK_GOAL_ELASTIC_MAX_RUNNING` (12) as online capacity grows, and respects
 * current available headroom plus `cardBudget`.
 */
export function computeGoalMaxRunningCards(options: {
    totalOnlineCapacity: number
    totalAvailableSlots?: number
    goalRunningCards?: number
    cardBudget?: number
    minRunning?: number
    maxRunning?: number
}): number {
    const floor = Math.max(1, Math.floor(options.minRunning ?? TASK_GOAL_MAX_RUNNING))
    const ceiling = Math.max(floor, Math.floor(options.maxRunning ?? TASK_GOAL_ELASTIC_MAX_RUNNING))
    const totalCapacity = Number.isFinite(options.totalOnlineCapacity) && options.totalOnlineCapacity > 0
        ? Math.floor(options.totalOnlineCapacity)
        : 0
    const effectiveAvailable = options.totalAvailableSlots !== undefined
        ? (Number.isFinite(options.totalAvailableSlots) && options.totalAvailableSlots > 0
            ? Math.floor(options.totalAvailableSlots)
            : 0)
        + (Number.isFinite(options.goalRunningCards ?? 0) && (options.goalRunningCards ?? 0) > 0
            ? Math.floor(options.goalRunningCards ?? 0)
            : 0)
        : totalCapacity
    const capacityBound = Math.min(totalCapacity, effectiveAvailable)
    let resolved = Math.max(floor, Math.min(ceiling, capacityBound))
    if (options.cardBudget !== undefined && Number.isFinite(options.cardBudget) && options.cardBudget > 0) {
        resolved = Math.min(resolved, Math.floor(options.cardBudget))
    }
    return Math.max(1, resolved)
}

const briefField = z.string().trim().min(1).max(4000)
export const TaskGoalBriefSchema = z.object({
    /** What is to be reached. */
    goal: briefField,
    /** How the owner will check it. */
    accept: briefField,
    /** What must not be touched. */
    dont: briefField
})
export type TaskGoalBrief = z.infer<typeof TaskGoalBriefSchema>

export const TASK_GOAL_ASK_KINDS = ['ask', 'merge', 'deploy'] as const
export type TaskGoalAskKind = typeof TASK_GOAL_ASK_KINDS[number]

/** Something the lead needs from the owner. Open until answered or dismissed. */
export const TaskGoalAskSchema = z.object({
    id: z.string(),
    kind: z.enum(TASK_GOAL_ASK_KINDS),
    title: z.string(),
    detail: z.string(),
    /** merge: the card whose PR to merge. */
    taskId: z.string().nullable(),
    /** deploy: the deploy run to confirm. */
    runId: z.string().nullable(),
    createdAt: z.number()
})
export type TaskGoalAsk = z.infer<typeof TaskGoalAskSchema>

export const TaskGoalSchema = z.object({
    id: z.string(),
    namespace: z.string(),
    workspaceUserId: z.string(),
    title: z.string(),
    status: TaskGoalStatusSchema,
    /** Why the goal stopped by itself (wake limit); null when paused by hand. */
    pauseReason: z.string().nullable(),
    machineId: z.string().nullable(),
    /** Source repository or working directory the cards work in. */
    workdir: z.string(),
    /** Default card isolation mode (`worktree` for Git repos, `simple` for plain directories). */
    isolation: TaskIsolationSchema,
    brief: TaskGoalBriefSchema.nullable(),
    briefConfirmedAt: z.number().nullable(),
    /** The lead's rewrite of a confirmed brief, waiting for the owner. */
    pendingBrief: TaskGoalBriefSchema.nullable(),
    grantLevel: TaskGoalGrantLevelSchema,
    /** The card that holds the lead conversation. */
    leadTaskId: z.string(),
    /** The cards the lead opened, oldest first. */
    taskIds: z.array(z.string()),
    cardBudget: z.number().int().nonnegative(),
    wakesToday: z.number().int().nonnegative(),
    asks: z.array(TaskGoalAskSchema),
    createdAt: z.number(),
    updatedAt: z.number(),
    doneAt: z.number().nullable()
})
export type TaskGoal = z.infer<typeof TaskGoalSchema>

export const TaskGoalListResponseSchema = z.object({ goals: z.array(TaskGoalSchema) })
export type TaskGoalListResponse = z.infer<typeof TaskGoalListResponseSchema>

export const CreateTaskGoalRequestSchema = z.object({
    workspaceUserId: z.string().min(1),
    /** The owner's first words; also the lead's first message. */
    text: z.string().trim().min(1).max(20_000),
    title: z.string().trim().min(1).max(200).optional(),
    /** Omitted or empty lets the hub auto-select the best online machine. */
    machineId: z.string().trim().optional().transform((value) => (value && value.length > 0 ? value : undefined)),
    workdir: z.string().trim().min(1),
    /** Default isolation for child cards; omitted auto-detects (`worktree` for Git repos, `simple` otherwise). */
    isolation: TaskIsolationSchema.optional(),
    /** Agent settings for the lead and its cards (Claude or agy). */
    spawn: TaskSpawnConfigSchema.default({ flavor: 'claude' })
})
export type CreateTaskGoalRequest = z.input<typeof CreateTaskGoalRequestSchema>

export const ConfirmTaskGoalBriefRequestSchema = z.object({
    grantLevel: TaskGoalGrantLevelSchema.optional()
})
export type ConfirmTaskGoalBriefRequest = z.input<typeof ConfirmTaskGoalBriefRequestSchema>

export const SetTaskGoalGrantRequestSchema = z.object({ grantLevel: TaskGoalGrantLevelSchema })

export const FinishTaskGoalRequestSchema = z.object({
    /** Cards still running or with an open PR: stop them (true) or let them go as plain cards (false). */
    stopOpen: z.boolean().default(true)
})
export type FinishTaskGoalRequest = z.input<typeof FinishTaskGoalRequestSchema>

export const AnswerTaskGoalAskRequestSchema = z.object({
    /** approve: do it (merge / deploy) or mark an ask answered; dismiss: no. */
    action: z.enum(['approve', 'dismiss'])
})
export type AnswerTaskGoalAskRequest = z.input<typeof AnswerTaskGoalAskRequestSchema>

/** Words in the goal row, from status and what the owner is asked. */
export type TaskGoalPhase = 'aligning' | 'confirm' | 'needs-you' | 'active' | 'paused' | 'review' | 'done'

export function taskGoalPhase(goal: Pick<TaskGoal, 'status' | 'brief' | 'pendingBrief' | 'asks'>): TaskGoalPhase {
    if (goal.status === 'done') return 'done'
    if (goal.status === 'paused') return 'paused'
    if (goal.status === 'review') return 'review'
    if (goal.status === 'aligning') return goal.brief ? 'confirm' : 'aligning'
    if (goal.asks.length > 0 || goal.pendingBrief) return 'needs-you'
    return 'active'
}

/** A phase that wants the owner (red in the list). */
export function taskGoalWantsOwner(phase: TaskGoalPhase): boolean {
    return phase === 'confirm' || phase === 'needs-you' || phase === 'review'
}

/** Messages the hub writes into a goal's lead conversation. */
/** The lead's tools send their `DUGONG_GOAL_LEAD` value back in this header. */
export const GOAL_LEAD_HEADER = 'x-dugong-goal-lead'

export const GOAL_KICKOFF_MARKER = '[dugong:goal]'
export const GOAL_EVENT_MARKER = '[dugong:goal-events]'

/**
 * What a chat shows for a hub-written lead message: the owner's own words
 * for the kickoff, the event lines for a wake-up; never the context block.
 */
export function parseGoalLeadMessage(text: string): { kind: 'kickoff'; text: string } | { kind: 'events'; lines: string[] } | null {
    const trimmed = text.trimStart()
    const marker = trimmed.startsWith(GOAL_EVENT_MARKER) ? 'events' : trimmed.startsWith(GOAL_KICKOFF_MARKER) ? 'kickoff' : null
    if (!marker) return null
    const withoutContext = trimmed.replace(/<goal-context>[\s\S]*?<\/goal-context>/, '')
    const body = withoutContext.slice(withoutContext.indexOf(']') + 1).trim()
    if (marker === 'kickoff') return { kind: 'kickoff', text: body }
    return { kind: 'events', lines: body.split('\n').map((line) => line.replace(/^-\s*/, '').trim()).filter(Boolean) }
}
