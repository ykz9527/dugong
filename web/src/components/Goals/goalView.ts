import {
    taskGoalProgress,
    taskGoalStepState,
    type TaskGoal,
    type TaskGoalStep,
    type TaskGoalStepState,
    type TaskSummary
} from '@hapi/protocol'

export type GoalStepView = {
    step: TaskGoalStep
    task: TaskSummary | null
    state: TaskGoalStepState
    /** 1-based place in the goal. */
    number: number
}

export type GoalNote = { key: string; params?: Record<string, string | number>; red: boolean }

export type GoalView = {
    goal: TaskGoal
    steps: GoalStepView[]
    /** The first step that is neither done nor removed. */
    current: GoalStepView | null
    progress: { done: number; total: number }
    note: GoalNote
}

/** Goals still in play: not accepted, not cancelled. */
export function isLiveGoal(goal: TaskGoal): boolean {
    return goal.status !== 'done' && goal.status !== 'cancelled'
}

export function buildGoalView(goal: TaskGoal, tasksById: ReadonlyMap<string, TaskSummary>): GoalView {
    let nextSeen = false
    const steps = goal.steps.map((step, index): GoalStepView => {
        const task = tasksById.get(step.taskId) ?? null
        const facts = task ? {
            column: task.column,
            pullState: task.pullRequest?.state ?? null,
            handoffDecision: task.handoffSummary?.decision ?? null,
            archivedAt: task.archivedAt
        } : null
        let state = taskGoalStepState(step, facts, false)
        if (!nextSeen && state !== 'done' && state !== 'removed') {
            nextSeen = true
            state = taskGoalStepState(step, facts, goal.status === 'active' || goal.status === 'paused')
        }
        return { step, task, state, number: index + 1 }
    })
    const current = steps.find((view) => view.state !== 'done' && view.state !== 'removed') ?? null
    const progress = taskGoalProgress(steps.map((view) => view.state))
    return { goal, steps, current, progress, note: noteFor(goal, current) }
}

function noteFor(goal: TaskGoal, current: GoalStepView | null): GoalNote {
    switch (goal.status) {
        case 'draft': return { key: 'goals.note.draft', red: true }
        case 'review': return { key: 'goals.note.review', red: true }
        case 'done': return { key: 'goals.note.done', red: false }
        case 'cancelled': return { key: 'goals.note.cancelled', red: false }
        case 'paused': return goal.pauseReason
            ? { key: 'goals.note.pausedReason', params: { reason: shortReason(goal.pauseReason) }, red: true }
            : { key: 'goals.note.paused', red: false }
    }
    if (!current) return { key: 'goals.note.running', red: false }
    if (current.state === 'needs-you') return { key: 'goals.note.needsYou', params: { n: current.number }, red: true }
    if (current.state === 'queued') return { key: 'goals.note.queued', params: { n: current.number }, red: false }
    return { key: 'goals.note.working', params: { n: current.number }, red: false }
}

/** "磁盘不够：…" → "磁盘不够". */
function shortReason(reason: string): string {
    return reason.split(/[：:]/)[0]!.trim()
}

/** For a card waiting on a person: what the hub does once it is done. */
export function nextAfter(view: GoalView, step: GoalStepView): GoalNote | null {
    // A paused goal starts nothing by itself, whatever happens to this card.
    if (view.goal.status !== 'active') return null
    const later = view.steps.find((candidate) => candidate.number > step.number && candidate.state !== 'done' && candidate.state !== 'removed')
    const key = step.step.doneWhen === 'merged' ? 'merged' : step.step.doneWhen === 'accepted' ? 'accepted' : 'manual'
    return later
        ? { key: `goals.then.${key}.next`, params: { n: later.number }, red: false }
        : { key: `goals.then.${key}.last`, red: false }
}

/** Task ids held by live goals: the sidebar shows them under their goal, not in the lanes. */
export function goalTaskIds(goals: readonly TaskGoal[]): Set<string> {
    return new Set(goals.filter(isLiveGoal).flatMap((goal) => goal.steps.map((step) => step.taskId)))
}
