import { taskGoalPhase, taskGoalWantsOwner, type TaskGoal, type TaskGoalPhase, type TaskSummary } from '@hapi/protocol'

export type GoalCardState = 'running' | 'merged' | 'pr' | 'stopped'

export type GoalCardView = { task: TaskSummary; state: GoalCardState }

export type GoalNote = { key: string; params?: Record<string, string | number>; red: boolean }

export type GoalView = {
    goal: TaskGoal
    /** The card holding the lead conversation. */
    lead: TaskSummary | null
    cards: GoalCardView[]
    phase: TaskGoalPhase
    merged: number
    running: number
    note: GoalNote
}

/** Goals still in play; shown in the top Goals section and Dispatch. */
export function isLiveGoal(goal: TaskGoal): boolean {
    return goal.status !== 'done'
}

/** Finished goals; shown as grouped goal rows inside the sidebar Done lane. */
export function isDoneGoal(goal: TaskGoal): boolean {
    return goal.status === 'done'
}

function cardState(task: TaskSummary): GoalCardState {
    if (task.pullRequest?.state === 'merged') return 'merged'
    if (task.column === 'running') return 'running'
    if (task.pullRequest?.state === 'open') return 'pr'
    return 'stopped'
}

export function buildGoalView(goal: TaskGoal, tasksById: ReadonlyMap<string, TaskSummary>): GoalView {
    const cards = goal.taskIds
        .map((taskId) => tasksById.get(taskId))
        .filter((task): task is TaskSummary => Boolean(task && task.archivedAt === null))
        .map((task) => ({ task, state: cardState(task) }))
    const phase = taskGoalPhase(goal)
    const running = cards.filter((card) => card.state === 'running').length
    return {
        goal,
        lead: tasksById.get(goal.leadTaskId) ?? null,
        cards,
        phase,
        merged: cards.filter((card) => card.state === 'merged').length,
        running,
        note: noteFor(goal, phase, running)
    }
}

function noteFor(goal: TaskGoal, phase: TaskGoalPhase, running: number): GoalNote {
    const red = taskGoalWantsOwner(phase)
    if (phase === 'needs-you') return { key: 'goals.phase.needs-you', params: { n: goal.asks.length + (goal.pendingBrief ? 1 : 0) }, red }
    if (phase === 'active') return { key: 'goals.phase.active', params: { n: running }, red }
    if (phase === 'paused' && goal.pauseReason) return { key: 'goals.phase.pausedReason', params: { reason: goal.pauseReason }, red: true }
    return { key: `goals.phase.${phase}`, red }
}

/** Task ids held by goals (lead and cards): live goals show them under Goals, done goals keep them grouped under their Done goal row instead of scattering into plain tasks. */
export function goalTaskIds(goals: readonly TaskGoal[]): Set<string> {
    return new Set(goals.flatMap((goal) => [goal.leadTaskId, ...goal.taskIds]))
}

/** Cards that would be cut off by finishing now: still running, or a PR not merged. */
export function openCards(view: GoalView): GoalCardView[] {
    return view.cards.filter((card) => card.state === 'running' || card.state === 'pr')
}
