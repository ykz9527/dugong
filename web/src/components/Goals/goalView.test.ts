import { describe, expect, it } from 'vitest'
import type { TaskGoal, TaskSummary } from '@hapi/protocol'
import { buildGoalView, goalTaskIds, openCards } from './goalView'

const goal = (patch: Partial<TaskGoal> = {}): TaskGoal => ({
    id: 'g', namespace: 'default', workspaceUserId: 'u', title: 'Usage', status: 'active', pauseReason: null,
    machineId: 'm', workdir: '/repo', isolation: 'worktree', brief: { goal: 'g', accept: 'a', dont: 'd' }, briefConfirmedAt: 1, pendingBrief: null,
    grantLevel: 2, leadTaskId: 'lead', taskIds: ['a', 'b', 'c'], cardBudget: 12, wakesToday: 0, asks: [],
    createdAt: 1, updatedAt: 1, doneAt: null, ...patch
})

const task = (id: string, patch: Partial<TaskSummary> = {}) => ({
    id, title: id, column: 'ready', archivedAt: null, pullRequest: null, currentSessionId: null, ...patch
}) as unknown as TaskSummary

describe('buildGoalView', () => {
    it('reads each card off its column and PR, and says what the goal waits for', () => {
        const tasks = new Map([
            ['lead', task('lead', { column: 'running' })],
            ['a', task('a', { pullRequest: { state: 'merged' } as TaskSummary['pullRequest'] })],
            ['b', task('b', { column: 'running' })],
            ['c', task('c', { column: 'review', pullRequest: { state: 'open' } as TaskSummary['pullRequest'] })]
        ])
        const view = buildGoalView(goal(), tasks)
        expect(view.cards.map((card) => card.state)).toEqual(['merged', 'running', 'pr'])
        expect(view.merged).toBe(1)
        expect(view.note).toEqual({ key: 'goals.phase.active', params: { n: 1 }, red: false })
        expect(openCards(view).map((card) => card.task.id)).toEqual(['b', 'c'])

        const asked = buildGoalView(goal({ asks: [{ id: 'x', kind: 'merge', title: 't', detail: '', taskId: 'c', runId: null, createdAt: 1 }] }), tasks)
        expect(asked.note).toEqual({ key: 'goals.phase.needs-you', params: { n: 1 }, red: true })
        expect(buildGoalView(goal({ status: 'aligning', briefConfirmedAt: null }), tasks).note.key).toBe('goals.phase.confirm')
        expect(buildGoalView(goal({ status: 'aligning', brief: null, briefConfirmedAt: null }), tasks).note).toEqual({ key: 'goals.phase.aligning', red: false })
    })

    it('holds the lead and cards of both live and done goals so done goals stay grouped', () => {
        expect([...goalTaskIds([goal(), goal({ id: 'h', status: 'done', leadTaskId: 'l2', taskIds: ['z'] })])]).toEqual(['lead', 'a', 'b', 'c', 'l2', 'z'])
    })

    it('keeps an archived lead reachable while still filtering archived child cards out of view.cards', () => {
        const tasks = new Map([
            ['lead', task('lead', { column: 'done', archivedAt: 1234, currentSessionId: 'sess-lead' })],
            ['a', task('a', { column: 'running', archivedAt: null })],
            ['b', task('b', { column: 'done', archivedAt: 5678 })]
        ])
        const view = buildGoalView(goal({ taskIds: ['a', 'b'] }), tasks)
        expect(view.lead?.id).toBe('lead')
        expect(view.lead?.currentSessionId).toBe('sess-lead')
        expect(view.cards.map((card) => card.task.id)).toEqual(['a'])
        expect(view.running).toBe(1)
        expect(openCards(view).map((card) => card.task.id)).toEqual(['a'])
    })
})
