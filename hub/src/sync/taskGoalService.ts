import {
    isOwnedByWorkspaceUser,
    taskGoalProgress,
    type CreateTaskGoalRequestSchema,
    type TaskGoal,
    type TaskGoalDoneWhen,
    type TaskGoalStepDraft
} from '@hapi/protocol'
import type { z } from 'zod'
import type { Store, StoredTask, StoredTaskGoal, StoredWorkspaceUser } from '../store'
import { describeGoalSteps } from './taskGoalRunner'

/**
 * Goal edits shared by the web routes and the task assistant's tools. Pure
 * store work: callers publish the changes and wake the runner.
 */

export type GoalEditResult =
    | { outcome: 'ok'; goal: StoredTaskGoal; createdTasks: StoredTask[]; changedTasks: StoredTask[]; deletedTaskIds?: string[] }
    | { outcome: 'error'; status: 400 | 404 | 409; message: string }

const EDITABLE: ReadonlySet<string> = new Set(['draft', 'active', 'paused', 'review'])

export function toPublicGoal(goal: StoredTaskGoal): TaskGoal {
    const { pauseTaskId: _pauseTaskId, spawn: _spawn, ...rest } = goal
    return rest
}

/** For the assistant: the goal plus each card's title and state. */
export function describeGoal(store: Store, goal: StoredTaskGoal) {
    const views = describeGoalSteps(store, goal)
    return {
        ...toPublicGoal(goal),
        progress: taskGoalProgress(views.map((view) => view.state)),
        steps: views.map((view) => ({
            ...view.step,
            title: view.task?.title ?? null,
            column: view.task?.column ?? null,
            state: view.state
        }))
    }
}

function ownsDir(user: StoredWorkspaceUser, workdir: string): boolean {
    return isOwnedByWorkspaceUser([workdir], user.paths)
}

export function createGoal(
    store: Store,
    namespace: string,
    user: StoredWorkspaceUser,
    body: z.output<typeof CreateTaskGoalRequestSchema>
): GoalEditResult {
    if (!ownsDir(user, body.workdir)) {
        return { outcome: 'error', status: 400, message: 'workdir is outside this person\'s directories' }
    }
    const created: StoredTask[] = []
    const goal = store.taskGoals.create({
        namespace,
        workspaceUserId: user.id,
        title: body.title,
        machineId: body.machineId,
        workdir: body.workdir,
        spawn: body.spawn
    })
    for (const step of body.steps) {
        const task = createStepTask(store, goal, step)
        store.taskGoals.addStep(goal.id, task.id, step.doneWhen)
        created.push(task)
    }
    return { outcome: 'ok', goal: store.taskGoals.get(goal.id) ?? goal, createdTasks: created, changedTasks: [] }
}

function createStepTask(store: Store, goal: StoredTaskGoal, step: { title: string; prompt: string }): StoredTask {
    return store.tasks.create({
        namespace: goal.namespace,
        title: step.title,
        prompt: step.prompt,
        workdir: goal.workdir,
        spawn: goal.spawn,
        machineId: goal.machineId,
        isolation: 'worktree',
        column: 'backlog'
    })
}

/**
 * Replace the goal's ordered list. Started cards keep their place at the
 * front (their text is theirs now; only the done rule may change); new
 * entries become cards; unstarted cards left out leave the goal, and are
 * deleted if they never ran.
 */
export function updateGoal(
    store: Store,
    goal: StoredTaskGoal,
    patch: { title?: string; steps?: Array<TaskGoalStepDraft & { doneWhen: TaskGoalDoneWhen }> }
): GoalEditResult {
    if (!EDITABLE.has(goal.status)) {
        return { outcome: 'error', status: 409, message: `A ${goal.status} goal cannot be changed` }
    }
    if (patch.title !== undefined) store.taskGoals.setTitle(goal.id, patch.title)
    if (!patch.steps) {
        return { outcome: 'ok', goal: store.taskGoals.get(goal.id) ?? goal, createdTasks: [], changedTasks: [] }
    }

    const current = new Map(goal.steps.map((step) => [step.taskId, step]))
    const started = goal.steps.filter((step) => step.startedAt !== null).map((step) => step.taskId)
    const incomingIds = patch.steps.map((step) => step.taskId)
    for (const taskId of incomingIds) {
        if (taskId && !current.has(taskId)) {
            return { outcome: 'error', status: 400, message: `Card ${taskId} is not in this goal` }
        }
    }
    if (new Set(incomingIds.filter(Boolean)).size !== incomingIds.filter(Boolean).length) {
        return { outcome: 'error', status: 400, message: 'A card is listed twice' }
    }
    if (started.some((taskId, index) => incomingIds[index] !== taskId)) {
        return { outcome: 'error', status: 409, message: 'Started cards must stay first, in their order' }
    }

    const createdTasks: StoredTask[] = []
    const changedTasks: StoredTask[] = []
    const order: Array<{ taskId: string; doneWhen: TaskGoalDoneWhen }> = []
    const startedSet = new Set(started)
    for (const entry of patch.steps) {
        if (!entry.taskId) {
            const task = createStepTask(store, goal, entry)
            store.taskGoals.addStep(goal.id, task.id, entry.doneWhen)
            createdTasks.push(task)
            order.push({ taskId: task.id, doneWhen: entry.doneWhen })
            continue
        }
        if (!startedSet.has(entry.taskId)) {
            const task = store.tasks.get(entry.taskId)
            if (task && (task.title !== entry.title || task.prompt !== entry.prompt)) {
                const updated = store.tasks.update(task.id, goal.namespace, { title: entry.title, prompt: entry.prompt })
                if (updated) changedTasks.push(updated)
            }
        }
        order.push({ taskId: entry.taskId, doneWhen: entry.doneWhen })
    }

    const kept = new Set(order.map((entry) => entry.taskId))
    const deletedTaskIds: string[] = []
    for (const step of goal.steps) {
        if (kept.has(step.taskId)) continue
        store.taskGoals.removeStep(goal.id, step.taskId)
        const task = store.tasks.get(step.taskId)
        if (task && task.lastRunId === null && task.column === 'backlog' && store.tasks.delete(task.id, goal.namespace)) {
            deletedTaskIds.push(task.id)
        }
    }
    store.taskGoals.setSteps(goal.id, order)
    // More work for a goal that was waiting on its acceptance: run again.
    if (goal.status === 'review' && createdTasks.length > 0) {
        store.taskGoals.transition(goal.id, ['review'], 'active')
    }
    store.taskGoals.touch(goal.id)
    return { outcome: 'ok', goal: store.taskGoals.get(goal.id) ?? goal, createdTasks, changedTasks, deletedTaskIds }
}

/** Put an existing card at the end of a goal. */
export function addTaskToGoal(
    store: Store,
    goal: StoredTaskGoal,
    user: StoredWorkspaceUser,
    taskId: string,
    doneWhen: TaskGoalDoneWhen
): GoalEditResult {
    if (!EDITABLE.has(goal.status)) {
        return { outcome: 'error', status: 409, message: `A ${goal.status} goal cannot be changed` }
    }
    const task = store.tasks.getByNamespace(taskId, goal.namespace)
    if (!task || task.archivedAt !== null) return { outcome: 'error', status: 404, message: 'Card not found' }
    if (!isOwnedByWorkspaceUser([task.workdir, task.worktreePath], user.paths)) {
        return { outcome: 'error', status: 400, message: 'Card is outside this person\'s directories' }
    }
    // A card that already ran is not run again: when its turn comes the
    // runner counts it as started and it keeps its conversation.
    if (!store.taskGoals.addStep(goal.id, task.id, doneWhen)) {
        return { outcome: 'error', status: 409, message: 'Card is already in a goal' }
    }
    if (goal.status === 'review') store.taskGoals.transition(goal.id, ['review'], 'active')
    store.taskGoals.touch(goal.id)
    return { outcome: 'ok', goal: store.taskGoals.get(goal.id) ?? goal, createdTasks: [], changedTasks: [] }
}

/** Cancel a goal: nothing more starts, and its cards are free to join another goal. */
export function cancelGoal(store: Store, goal: StoredTaskGoal): boolean {
    if (!store.taskGoals.transition(goal.id, ['draft', 'active', 'paused', 'review'], 'cancelled')) return false
    for (const step of goal.steps) store.taskGoals.removeStep(goal.id, step.taskId)
    return true
}

/** Drop a draft and the cards it made (none of them ran). */
export function deleteDraftGoal(store: Store, goal: StoredTaskGoal): GoalEditResult {
    if (goal.status !== 'draft') {
        return { outcome: 'error', status: 409, message: 'Only a draft can be deleted; cancel a started goal instead' }
    }
    const deletedTaskIds: string[] = []
    for (const step of goal.steps) {
        const task = store.tasks.get(step.taskId)
        if (task && task.lastRunId === null && store.tasks.delete(task.id, goal.namespace)) deletedTaskIds.push(task.id)
    }
    store.taskGoals.delete(goal.id)
    return { outcome: 'ok', goal, createdTasks: [], changedTasks: [], deletedTaskIds }
}
