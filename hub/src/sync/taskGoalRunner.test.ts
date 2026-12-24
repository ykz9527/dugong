import { beforeEach, describe, expect, it } from 'bun:test'
import { Store, type StoredTaskGoal } from '../store'
import type { StartTaskResult } from './taskOrchestrator'
import { TaskGoalRunner } from './taskGoalRunner'
import { createGoal, updateGoal } from './taskGoalService'

let store: Store
let runner: TaskGoalRunner
let started: string[]
let pushes: string[]
let startImpl: (taskId: string) => StartTaskResult
let userId: string

function goalWith(count: number, doneWhen: 'merged' | 'accepted' | 'manual' = 'merged'): StoredTaskGoal {
    const user = store.workspaceUsers.get(userId, 'default')!
    const result = createGoal(store, 'default', user, {
        workspaceUserId: userId,
        title: 'Export reports',
        machineId: 'box-1',
        workdir: '/home/kai/repo',
        spawn: { flavor: 'claude' },
        steps: Array.from({ length: count }, (_, index) => ({ title: `Card ${index + 1}`, prompt: `Do ${index + 1}`, doneWhen }))
    })
    if (result.outcome !== 'ok') throw new Error(result.message)
    store.taskGoals.transition(result.goal.id, ['draft'], 'active')
    return store.taskGoals.get(result.goal.id)!
}

function taskAt(goal: StoredTaskGoal, index: number) {
    return store.tasks.get(store.taskGoals.get(goal.id)!.steps[index]!.taskId)!
}

/** The card's run ends and it sits waiting for review: not done. */
function finishTurn(taskId: string) {
    const run = store.tasks.getActiveRun(taskId)!
    store.tasks.finishRun(run.id, { status: 'succeeded', column: 'review' })
}

function merge(taskId: string) {
    finishTurn(taskId)
    store.tasks.setPullRequest(taskId, 'default', {
        url: 'https://github.com/o/r/pull/1', number: 1, state: 'merged', headRef: 'b', baseRef: 'main', checkedAt: Date.now()
    } as never)
}

beforeEach(() => {
    store = new Store(':memory:')
    userId = store.workspaceUsers.create({ namespace: 'default', name: 'Kai', paths: ['/home/kai'] }).id
    started = []
    pushes = []
    startImpl = (taskId) => {
        const run = store.tasks.startRun({ taskId, namespace: 'default', origin: 'user' })
        if (run.outcome !== 'started') return { outcome: 'already-running', task: store.tasks.get(taskId)! }
        return { outcome: 'started', task: run.task, runId: run.run.id, sessionId: 's' }
    }
    runner = new TaskGoalRunner({
        store,
        startTask: async (taskId) => {
            started.push(taskId)
            return startImpl(taskId)
        },
        isPilotUser: () => true,
        notify: (_goal, title) => pushes.push(title),
        onGoalChanged: () => {},
        maxRunning: 3
    })
})

describe('TaskGoalRunner', () => {
    it('starts the first card, holds the next while the first only finished a turn, releases it on merge', async () => {
        const goal = goalWith(2)
        await runner.evaluate(goal.id)
        expect(started).toEqual([taskAt(goal, 0).id])

        finishTurn(taskAt(goal, 0).id)
        await runner.evaluate(goal.id)
        expect(started).toHaveLength(1)

        store.tasks.setPullRequest(taskAt(goal, 0).id, 'default', {
            url: 'https://github.com/o/r/pull/1', number: 1, state: 'merged', headRef: 'b', baseRef: 'main', checkedAt: Date.now()
        } as never)
        await runner.evaluate(goal.id)
        expect(started).toEqual([taskAt(goal, 0).id, taskAt(goal, 1).id])
    })

    it('never starts a card twice for the same state, even when evaluated concurrently or again', async () => {
        const goal = goalWith(2)
        await Promise.all([runner.evaluate(goal.id), runner.evaluate(goal.id), runner.tick()])
        await runner.evaluate(goal.id)
        expect(started).toHaveLength(1)
    })

    it('counts an accepted handoff as done for an accepted card', async () => {
        const goal = goalWith(2, 'accepted')
        await runner.evaluate(goal.id)
        const first = taskAt(goal, 0)
        finishTurn(first.id)
        const handoff = store.taskHandoffs.create({ taskId: first.id, headSha: null, changes: ['x'], checks: [], evidence: [] })
        store.taskHandoffs.decide(handoff.id, 'accepted', null)
        await runner.evaluate(goal.id)
        expect(started).toEqual([first.id, taskAt(goal, 1).id])
    })

    it('moves to review after the last card is done and tells the owner once', async () => {
        const goal = goalWith(1)
        await runner.evaluate(goal.id)
        merge(taskAt(goal, 0).id)
        await runner.evaluate(goal.id)
        await runner.evaluate(goal.id)
        expect(store.taskGoals.get(goal.id)!.status).toBe('review')
        expect(pushes).toEqual(['目标做完了'])
    })

    it('pauses with the reason when a card fails to start, without retrying, and restarts it on resume', async () => {
        const goal = goalWith(2)
        startImpl = (taskId) => ({
            outcome: 'spawn-failed',
            task: store.tasks.get(taskId)!,
            message: 'Insufficient free disk space on /home: 6.2 GiB available'
        })
        await runner.evaluate(goal.id)
        await runner.tick()
        const paused = store.taskGoals.get(goal.id)!
        expect(paused.status).toBe('paused')
        expect(paused.pauseReason).toStartWith('磁盘不够')
        expect(started).toHaveLength(1)
        expect(pushes).toEqual(['目标暂停了'])

        startImpl = (taskId) => {
            const run = store.tasks.startRun({ taskId, namespace: 'default', origin: 'user' })
            if (run.outcome !== 'started') throw new Error('not started')
            return { outcome: 'started', task: run.task, runId: run.run.id, sessionId: 's' }
        }
        expect(await runner.resume(goal.id)).toBe(true)
        expect(started).toEqual([taskAt(goal, 0).id, taskAt(goal, 0).id])
        expect(store.taskGoals.get(goal.id)!.status).toBe('active')
    })

    it('keeps the next card queued while the hub-wide limit is reached', async () => {
        const goals = [goalWith(1), goalWith(1), goalWith(1), goalWith(1)]
        await runner.tick()
        expect(started).toHaveLength(3)
        merge(taskAt(goals[0]!, 0).id)
        await runner.tick()
        expect(started).toHaveLength(4)
    })

    it('does not rerun a card that already ran by hand; it counts as started', async () => {
        const goal = goalWith(2)
        const second = taskAt(goal, 1)
        const run = store.tasks.startRun({ taskId: second.id, namespace: 'default', origin: 'user' })
        if (run.outcome === 'started') store.tasks.finishRun(run.run.id, { status: 'succeeded', column: 'review' })
        await runner.evaluate(goal.id)
        merge(taskAt(goal, 0).id)
        await runner.evaluate(goal.id)
        expect(started).toEqual([taskAt(goal, 0).id])
        expect(store.taskGoals.get(goal.id)!.steps[1]!.startedAt).not.toBeNull()
    })

    it('skips an archived card instead of waiting on it', async () => {
        const goal = goalWith(2)
        store.tasks.archive(taskAt(goal, 0).id, 'default')
        await runner.evaluate(goal.id)
        expect(started).toEqual([taskAt(goal, 1).id])
    })

    it('does nothing for a paused goal', async () => {
        const goal = goalWith(1)
        store.taskGoals.transition(goal.id, ['active'], 'paused')
        await runner.tick()
        expect(started).toHaveLength(0)
    })
})

describe('updateGoal', () => {
    it('keeps started cards first and refuses to reorder them', async () => {
        const goal = goalWith(3)
        await runner.evaluate(goal.id)
        const current = store.taskGoals.get(goal.id)!
        const [a, b, c] = current.steps.map((step) => store.tasks.get(step.taskId)!)
        const swapped = updateGoal(store, current, {
            steps: [b!, a!, c!].map((task) => ({ taskId: task.id, title: task.title, prompt: task.prompt, doneWhen: 'merged' as const }))
        })
        expect(swapped.outcome).toBe('error')

        const reordered = updateGoal(store, current, {
            steps: [
                { taskId: a!.id, title: a!.title, prompt: a!.prompt, doneWhen: 'merged' },
                { title: 'New card', prompt: 'Do new', doneWhen: 'manual' },
                { taskId: c!.id, title: 'Card three, renamed', prompt: c!.prompt, doneWhen: 'merged' }
            ]
        })
        expect(reordered.outcome).toBe('ok')
        const after = store.taskGoals.get(goal.id)!
        expect(after.steps).toHaveLength(3)
        expect(after.steps[0]!.taskId).toBe(a!.id)
        expect(store.tasks.get(after.steps[1]!.taskId)!.title).toBe('New card')
        expect(store.tasks.get(c!.id)!.title).toBe('Card three, renamed')
        // Left out and never ran: gone.
        expect(store.tasks.get(b!.id)).toBeNull()
    })
})
