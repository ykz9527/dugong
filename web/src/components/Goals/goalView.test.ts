import { describe, expect, it } from 'vitest'
import type { TaskGoal, TaskSummary } from '@hapi/protocol'
import { buildGoalView, goalTaskIds, nextAfter } from './goalView'

function task(id: string, patch: Partial<TaskSummary> = {}): TaskSummary {
    return {
        id, namespace: 'default', title: id, column: 'backlog', machineId: 'm', workdir: '/w', isolation: 'worktree',
        worktreeName: null, baseRef: null, branch: null, worktreePath: null, spawn: { flavor: 'claude' },
        currentSessionId: null, lastRunId: null, lastRunStatus: null, lastError: null, pullRequest: null,
        archivedAt: null, createdAt: 0, updatedAt: 0, seq: 0, ...patch
    } as TaskSummary
}

function goal(status: TaskGoal['status'], startedFirst: boolean): TaskGoal {
    return {
        id: 'g', namespace: 'default', workspaceUserId: 'u', title: 'G', status, pauseReason: null, machineId: 'm', workdir: '/w',
        steps: [
            { taskId: 'a', position: 0, doneWhen: 'merged', startedAt: 1 },
            { taskId: 'b', position: 1, doneWhen: 'merged', startedAt: startedFirst ? 2 : null },
            { taskId: 'c', position: 2, doneWhen: 'accepted', startedAt: null }
        ],
        createdAt: 0, updatedAt: 0
    }
}

describe('buildGoalView', () => {
    it('counts merged cards as done and shows the card that waits on a person', () => {
        const tasks = new Map([
            ['a', task('a', { column: 'review', pullRequest: { state: 'merged' } as TaskSummary['pullRequest'] })],
            ['b', task('b', { column: 'review' })],
            ['c', task('c')]
        ])
        const view = buildGoalView(goal('active', true), tasks)
        expect(view.steps.map((step) => step.state)).toEqual(['done', 'needs-you', 'waiting'])
        expect(view.progress).toEqual({ done: 1, total: 3 })
        expect(view.note).toEqual({ key: 'goals.note.needsYou', params: { n: 2 }, red: true })
        expect(nextAfter(view, view.current!)).toEqual({ key: 'goals.then.merged.next', params: { n: 3 }, red: false })
    })

    it('leaves archived cards out of the count and marks the next unstarted card queued', () => {
        const tasks = new Map([
            ['a', task('a', { archivedAt: 5 })],
            ['b', task('b')],
            ['c', task('c')]
        ])
        const view = buildGoalView(goal('active', false), tasks)
        expect(view.steps.map((step) => step.state)).toEqual(['removed', 'queued', 'waiting'])
        expect(view.progress).toEqual({ done: 0, total: 2 })
    })

    it('holds a live goal\'s cards out of the lanes, but not a finished one\'s', () => {
        expect([...goalTaskIds([goal('draft', false)])]).toEqual(['a', 'b', 'c'])
        expect(goalTaskIds([goal('done', true), goal('cancelled', true)]).size).toBe(0)
    })
})
