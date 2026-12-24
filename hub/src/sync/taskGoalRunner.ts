import {
    TaskHandoffDecisionSchema,
    taskGoalStepState,
    type TaskGoalStep,
    type TaskGoalStepState
} from '@hapi/protocol'
import type { Store, StoredTask, StoredTaskGoal } from '../store'
import type { StartTaskResult } from './taskOrchestrator'

/**
 * Starts a goal's cards one after another (`docs/dugong-2.0/goals-design.md`).
 *
 * One rule: the next card starts only when every card before it is done by
 * its own `doneWhen`. A card waiting on a person holds the goal where it is;
 * a card that fails to start pauses the goal and tells its owner once. Nothing
 * retries by itself — a full disk or a spent quota would only fail again.
 *
 * Evaluation is idempotent and driven by a short tick plus pokes, so a hub
 * restart or an event seen twice cannot start a card twice: the start goes
 * through `claimStart`, a conditional write only one caller wins.
 */

export const GOAL_TICK_MS = 15_000
/** Held like the scheduler's first fire: agents reconnect after a restart. */
export const GOAL_FIRST_TICK_MS = 30_000
export const DEFAULT_GOAL_MAX_RUNNING = 3

export function readGoalMaxRunning(env: NodeJS.ProcessEnv = process.env): number {
    const parsed = Number(env.DUGONG_GOAL_MAX_RUNNING)
    return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_GOAL_MAX_RUNNING
}

export type TaskGoalRunnerDeps = {
    store: Store
    startTask: (taskId: string, namespace: string) => Promise<StartTaskResult>
    /** Goals run only for pilot users; checked on every evaluation. */
    isPilotUser: (namespace: string, workspaceUserId: string) => boolean
    notify: (goal: StoredTaskGoal, title: string, body: string) => void
    onGoalChanged: (goal: StoredTaskGoal) => void
    maxRunning?: number
    now?: () => number
}

export type GoalStepView = { step: TaskGoalStep; task: StoredTask | null; state: TaskGoalStepState }

/** Each step with its card and state; the first not-done, not-removed step is "next". */
export function describeGoalSteps(store: Store, goal: Pick<StoredTaskGoal, 'steps'>): GoalStepView[] {
    let nextSeen = false
    return goal.steps.map((step) => {
        const task = store.tasks.get(step.taskId)
        const facts = task ? stepFacts(store, task) : null
        const provisional = taskGoalStepState(step, facts, false)
        const isNext = !nextSeen && provisional !== 'done' && provisional !== 'removed'
        if (isNext) nextSeen = true
        const state = isNext ? taskGoalStepState(step, facts, true) : provisional
        return { step, task, state }
    })
}

function stepFacts(store: Store, task: StoredTask) {
    const pull = task.pullRequest as { state?: unknown } | null
    const decision = TaskHandoffDecisionSchema.safeParse(store.taskHandoffs.latest(task.id)?.decision)
    return {
        column: task.column,
        pullState: typeof pull?.state === 'string' ? pull.state : null,
        handoffDecision: decision.success ? decision.data : null,
        archivedAt: task.archivedAt
    }
}

/** A short, owner-readable reason for a start that did not happen. */
export function describeStartFailure(result: StartTaskResult): string {
    const detail = 'message' in result && typeof result.message === 'string' ? result.message.slice(0, 200) : ''
    if (/disk space|No space left/i.test(detail)) return `磁盘不够：${detail}`
    if (/RPC handler not registered|machine is offline|not connected/i.test(detail)) return `机器不在线：${detail}`
    switch (result.outcome) {
        case 'no-machine': return '没有指定机器'
        case 'archived': return '这张卡已归档'
        case 'task-not-found': return '这张卡不见了'
        case 'invalid-spawn-config': return `启动设置有误：${detail}`
        default: return detail ? `启动失败：${detail}` : '启动失败'
    }
}

export class TaskGoalRunner {
    private readonly deps: TaskGoalRunnerDeps
    private readonly inFlight = new Set<string>()
    private timer: ReturnType<typeof setInterval> | null = null
    private firstTick: ReturnType<typeof setTimeout> | null = null

    constructor(deps: TaskGoalRunnerDeps) {
        this.deps = deps
    }

    start(): void {
        if (this.timer || this.firstTick) return
        this.firstTick = setTimeout(() => {
            this.firstTick = null
            void this.tick()
            this.timer = setInterval(() => void this.tick(), GOAL_TICK_MS)
        }, GOAL_FIRST_TICK_MS)
    }

    stop(): void {
        if (this.firstTick) clearTimeout(this.firstTick)
        if (this.timer) clearInterval(this.timer)
        this.firstTick = null
        this.timer = null
    }

    async tick(): Promise<void> {
        for (const goal of this.deps.store.taskGoals.listByStatus('active')) {
            await this.evaluate(goal.id)
        }
    }

    /** Re-check the goal a card belongs to (after a merge, an accept, a move). */
    pokeTask(taskId: string): void {
        const goalId = this.deps.store.taskGoals.goalIdForTask(taskId)
        if (goalId) void this.evaluate(goalId)
    }

    async evaluate(goalId: string): Promise<void> {
        if (this.inFlight.has(goalId)) return
        this.inFlight.add(goalId)
        try {
            await this.evaluateOnce(goalId)
        } finally {
            this.inFlight.delete(goalId)
        }
    }

    private async evaluateOnce(goalId: string): Promise<void> {
        const { store } = this.deps
        const goal = store.taskGoals.get(goalId)
        if (!goal || goal.status !== 'active') return
        if (!this.deps.isPilotUser(goal.namespace, goal.workspaceUserId)) return

        const views = describeGoalSteps(store, goal)
        const next = views.find((view) => view.state !== 'done' && view.state !== 'removed')
        if (!next) {
            if (views.some((view) => view.state === 'done') && store.taskGoals.transition(goal.id, ['active'], 'review')) {
                this.changed(goal.id)
                this.deps.notify(goal, '目标做完了', `「${goal.title}」每张卡都做完了，等你验收。`)
            }
            return
        }
        if (next.step.startedAt !== null || !next.task) return

        // A card someone already ran by hand counts as started: running it
        // again would replace the conversation it has.
        if (next.task.lastRunId !== null || store.tasks.getActiveRun(next.task.id)) {
            store.taskGoals.markStarted(goal.id, next.task.id)
            this.changed(goal.id)
            return
        }

        if (this.runningCount() >= (this.deps.maxRunning ?? DEFAULT_GOAL_MAX_RUNNING)) return
        if (!store.taskGoals.claimStart(goal.id, next.task.id)) return
        this.changed(goal.id)
        await this.startStep(goal, next.task)
    }

    private async startStep(goal: StoredTaskGoal, task: StoredTask): Promise<void> {
        let result: StartTaskResult
        try {
            result = await this.deps.startTask(task.id, goal.namespace)
        } catch (error) {
            result = { outcome: 'spawn-failed', task, message: error instanceof Error ? error.message : String(error) }
        }
        if (result.outcome === 'started' || result.outcome === 'already-running') return

        const reason = describeStartFailure(result)
        if (this.deps.store.taskGoals.transition(goal.id, ['active'], 'paused', { reason, taskId: task.id })) {
            this.changed(goal.id)
            this.deps.notify(goal, '目标暂停了', `「${goal.title}」的「${task.title}」没能启动：${reason}`)
        }
    }

    /** Cards the hub started for goals that are running right now. */
    private runningCount(): number {
        const { store } = this.deps
        return store.taskGoals.listStartedTaskIdsOfActiveGoals()
            .filter((taskId) => store.tasks.getActiveRun(taskId) !== null)
            .length
    }

    /**
     * Continue a paused goal. A card whose start failed is started again
     * right away (that is what the person asked for); otherwise the goal
     * picks up where it stopped on its own.
     */
    async resume(goalId: string): Promise<boolean> {
        const { store } = this.deps
        const goal = store.taskGoals.get(goalId)
        if (!goal || !store.taskGoals.transition(goal.id, ['paused'], 'active')) return false
        this.changed(goal.id)

        const failed = goal.pauseTaskId ? store.tasks.get(goal.pauseTaskId) : null
        const view = failed ? describeGoalSteps(store, goal).find((entry) => entry.task?.id === failed.id) : null
        if (failed && view && view.state !== 'done' && view.state !== 'removed' && !store.tasks.getActiveRun(failed.id)) {
            if (this.inFlight.has(goal.id)) return true
            this.inFlight.add(goal.id)
            try {
                await this.startStep(goal, failed)
            } finally {
                this.inFlight.delete(goal.id)
            }
            return true
        }
        await this.evaluate(goal.id)
        return true
    }

    private changed(goalId: string): void {
        const goal = this.deps.store.taskGoals.get(goalId)
        if (goal) this.deps.onGoalChanged(goal)
    }
}
