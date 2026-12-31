import {
    taskGoalPhase,
    type TaskColumn,
    type TaskGoal,
    type TaskGoalPhase,
    type TaskSummary
} from '@hapi/protocol'

export type GoalCardState = 'running' | 'merged' | 'pr' | 'stopped'

export type GoalCardView = { task: TaskSummary; state: GoalCardState }

export type GoalNote = { key: string; params?: Record<string, string | number>; red: boolean }

export type GoalLeadSessionState = {
    active?: boolean
    thinking?: boolean
    pendingRequestsCount?: number
    updatedAt?: number
}

export type GoalPresentationState = 'attention' | 'working' | 'idle'

export type BuildGoalViewOptions = {
    leadSession?: GoalLeadSessionState | null
    leadUnread?: boolean
}

export type GoalView = {
    goal: TaskGoal
    /** The card holding the lead conversation. */
    lead: TaskSummary | null
    cards: GoalCardView[]
    phase: TaskGoalPhase
    /** Unified live presentation state across goal phase, child cards, and lead session. */
    state: GoalPresentationState
    /** Pending permission / question requests on the lead conversation. */
    leadPendingRequests: number
    /** True when the live goal's lead session is idle with an unread reply waiting for the owner. */
    leadUnread: boolean
    /** True when the lead conversation is actively thinking or running. */
    leadWorking: boolean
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

/** Maps unified goal presentation state onto the shared 3-tone StatusDot palette. */
export function goalStatusColumn(state: GoalPresentationState): TaskColumn {
    if (state === 'attention') return 'blocked'
    if (state === 'working') return 'running'
    return 'backlog'
}

/** True when a lead conversation is idle and has unread activity newer than the owner's watermark. */
export function isGoalLeadUnread(
    leadSession: GoalLeadSessionState | null | undefined,
    options: {
        selected?: boolean
        lastSeenAt: number
        manualUnreadAt?: number | null
    }
): boolean {
    if (!leadSession || leadSession.thinking === true) return false
    const updatedAt = leadSession.updatedAt
    if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) {
        return false
    }
    if (options.selected) {
        return options.manualUnreadAt === updatedAt
    }
    return updatedAt > options.lastSeenAt
}

function cardState(task: TaskSummary): GoalCardState {
    if (task.pullRequest?.state === 'merged') return 'merged'
    if (task.column === 'running') return 'running'
    if (task.pullRequest?.state === 'open') return 'pr'
    return 'stopped'
}

export function buildGoalView(
    goal: TaskGoal,
    tasksById: ReadonlyMap<string, TaskSummary>,
    options?: BuildGoalViewOptions
): GoalView {
    const lead = tasksById.get(goal.leadTaskId) ?? null
    const cards = goal.taskIds
        .map((taskId) => tasksById.get(taskId))
        .filter((task): task is TaskSummary => Boolean(task && task.archivedAt === null))
        .map((task) => ({ task, state: cardState(task) }))
    const phase = taskGoalPhase(goal)
    const running = cards.filter((card) => card.state === 'running').length
    const isDone = goal.status === 'done'
    const leadSession = options?.leadSession ?? null
    const leadThinking = !isDone && leadSession?.thinking === true
    const leadPendingRequests = !isDone ? Math.max(0, leadSession?.pendingRequestsCount ?? 0) : 0
    const leadUnread = !isDone && !leadThinking && options?.leadUnread === true
    const leadWorking = !isDone && (leadThinking || lead?.column === 'running')

    const hasGoalAttention = !isDone && (
        goal.status === 'paused'
        || goal.status === 'review'
        || goal.pendingBrief !== null
        || goal.asks.length > 0
        || (goal.status === 'aligning' && goal.brief !== null)
    )

    const state: GoalPresentationState = isDone
        ? 'idle'
        : (hasGoalAttention || leadPendingRequests > 0 || leadUnread)
            ? 'attention'
            : (leadWorking || running > 0)
                ? 'working'
                : 'idle'

    return {
        goal,
        lead,
        cards,
        phase,
        state,
        leadPendingRequests,
        leadUnread,
        leadWorking,
        merged: cards.filter((card) => card.state === 'merged').length,
        running,
        note: noteFor(goal, phase, running, leadPendingRequests, leadUnread)
    }
}

export function buildGoalViewForSession(
    goal: TaskGoal,
    tasksById: ReadonlyMap<string, TaskSummary>,
    sessionsById: ReadonlyMap<string, GoalLeadSessionState>,
    options?: {
        selectedGoalId?: string | null
        getLastSeenAt?: (sessionId: string) => number
        getManualUnreadAt?: (sessionId: string) => number | null
    }
): GoalView {
    const lead = tasksById.get(goal.leadTaskId) ?? null
    const leadSessionId = lead?.currentSessionId ?? null
    const leadSession = leadSessionId ? sessionsById.get(leadSessionId) ?? null : null
    const leadUnread = leadSessionId && leadSession
        ? isGoalLeadUnread(leadSession, {
            selected: options?.selectedGoalId === goal.id,
            lastSeenAt: options?.getLastSeenAt ? options.getLastSeenAt(leadSessionId) : 0,
            manualUnreadAt: options?.getManualUnreadAt ? options.getManualUnreadAt(leadSessionId) : null
        })
        : false
    return buildGoalView(goal, tasksById, { leadSession, leadUnread })
}

function noteFor(
    goal: TaskGoal,
    phase: TaskGoalPhase,
    running: number,
    leadPendingRequests: number,
    leadUnread: boolean
): GoalNote {
    if (phase === 'done') return { key: 'goals.phase.done', red: false }
    if (phase === 'paused') {
        return goal.pauseReason
            ? { key: 'goals.phase.pausedReason', params: { reason: goal.pauseReason }, red: true }
            : { key: 'goals.phase.paused', red: true }
    }
    if (phase === 'review') return { key: 'goals.phase.review', red: true }
    if (phase === 'confirm') return { key: 'goals.phase.confirm', red: true }
    if (phase === 'needs-you') {
        return {
            key: 'goals.phase.needs-you',
            params: { n: goal.asks.length + (goal.pendingBrief ? 1 : 0) },
            red: true
        }
    }
    if (leadPendingRequests > 0) {
        return leadPendingRequests > 1
            ? { key: 'goals.phase.leadPermissionCount', params: { n: leadPendingRequests }, red: true }
            : { key: 'goals.phase.leadPermission', red: true }
    }
    if (leadUnread) {
        return { key: 'goals.phase.leadUnread', red: true }
    }
    if (phase === 'active') return { key: 'goals.phase.active', params: { n: running }, red: false }
    return { key: `goals.phase.${phase}`, red: false }
}

/** True when a live goal currently needs the owner to step in. */
export function goalNeedsOwner(view: GoalView): boolean {
    return isLiveGoal(view.goal) && view.state === 'attention'
}

/** Count of live goals waiting on the owner. */
export function countAttentionGoals(views: readonly GoalView[]): number {
    let count = 0
    for (const view of views) {
        if (goalNeedsOwner(view)) count += 1
    }
    return count
}

/** Task ids held by goals (lead and cards): live goals show them under Goals, done goals keep them grouped under their Done goal row instead of scattering into plain tasks. */
export function goalTaskIds(goals: readonly TaskGoal[]): Set<string> {
    return new Set(goals.flatMap((goal) => [goal.leadTaskId, ...goal.taskIds]))
}

/** Cards that would be cut off by finishing now: still running, or a PR not merged. */
export function openCards(view: GoalView): GoalCardView[] {
    return view.cards.filter((card) => card.state === 'running' || card.state === 'pr')
}
