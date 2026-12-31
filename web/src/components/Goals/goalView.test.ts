import { describe, expect, it } from 'vitest'
import type { TaskGoal, TaskSummary } from '@hapi/protocol'
import {
    buildGoalView,
    buildGoalViewForSession,
    countAttentionGoals,
    goalNeedsOwner,
    goalStatusColumn,
    goalTaskIds,
    isGoalLeadUnread,
    openCards
} from './goalView'

const goal = (patch: Partial<TaskGoal> = {}): TaskGoal => ({
    id: 'g',
    namespace: 'default',
    workspaceUserId: 'u',
    title: 'Usage',
    status: 'active',
    pauseReason: null,
    machineId: 'm',
    workdir: '/workspace/demo-app',
    isolation: 'worktree',
    brief: { goal: 'g', accept: 'a', dont: 'd' },
    briefConfirmedAt: 1,
    pendingBrief: null,
    grantLevel: 2,
    leadTaskId: 'lead',
    taskIds: ['a', 'b', 'c'],
    cardBudget: 12,
    wakesToday: 0,
    asks: [],
    createdAt: 1,
    updatedAt: 1,
    doneAt: null,
    ...patch
})

const task = (id: string, patch: Partial<TaskSummary> = {}) => ({
    id,
    title: id,
    column: 'ready',
    archivedAt: null,
    pullRequest: null,
    currentSessionId: null,
    ...patch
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
        expect(view.state).toBe('working')
        expect(view.note).toEqual({ key: 'goals.phase.active', params: { n: 1 }, red: false })
        expect(openCards(view).map((card) => card.task.id)).toEqual(['b', 'c'])

        const asked = buildGoalView(
            goal({ asks: [{ id: 'x', kind: 'merge', title: 't', detail: '', taskId: 'c', runId: null, createdAt: 1 }] }),
            tasks
        )
        expect(asked.state).toBe('attention')
        expect(asked.note).toEqual({ key: 'goals.phase.needs-you', params: { n: 1 }, red: true })
        expect(buildGoalView(goal({ status: 'aligning', briefConfirmedAt: null }), tasks).note.key).toBe('goals.phase.confirm')
        expect(buildGoalView(goal({ status: 'aligning', brief: null, briefConfirmedAt: null }), tasks).note).toEqual({
            key: 'goals.phase.aligning',
            red: false
        })
    })

    it('derives attention, working, and idle states from goal phase and live lead session state', () => {
        const idleTasks = new Map([
            ['lead', task('lead', { column: 'review', currentSessionId: 'sess-lead' })]
        ])

        // 1. Paused (with or without pauseReason) -> attention + red
        const pausedNoReason = buildGoalView(goal({ status: 'paused', taskIds: [] }), idleTasks)
        expect(pausedNoReason.state).toBe('attention')
        expect(pausedNoReason.note).toEqual({ key: 'goals.phase.paused', red: true })
        expect(goalNeedsOwner(pausedNoReason)).toBe(true)

        const pausedWithReason = buildGoalView(goal({ status: 'paused', pauseReason: 'wake cap', taskIds: [] }), idleTasks)
        expect(pausedWithReason.state).toBe('attention')
        expect(pausedWithReason.note).toEqual({ key: 'goals.phase.pausedReason', params: { reason: 'wake cap' }, red: true })

        // 2. Review / pendingBrief / aligning-with-brief -> attention
        expect(buildGoalView(goal({ status: 'review', taskIds: [] }), idleTasks).state).toBe('attention')
        expect(buildGoalView(goal({ pendingBrief: { goal: 'g2', accept: 'a2', dont: 'd2' }, taskIds: [] }), idleTasks).state).toBe('attention')
        expect(buildGoalView(goal({ status: 'aligning', briefConfirmedAt: null, taskIds: [] }), idleTasks).state).toBe('attention')

        // 3. Lead pending permission requests -> attention + approval note
        const singlePerm = buildGoalView(goal({ status: 'aligning', brief: null, briefConfirmedAt: null, taskIds: [] }), idleTasks, {
            leadSession: { active: true, thinking: false, pendingRequestsCount: 1, updatedAt: 500 }
        })
        expect(singlePerm.state).toBe('attention')
        expect(singlePerm.leadPendingRequests).toBe(1)
        expect(singlePerm.note).toEqual({ key: 'goals.phase.leadPermission', red: true })

        const multiPerm = buildGoalView(goal({ taskIds: [] }), idleTasks, {
            leadSession: { active: true, thinking: false, pendingRequestsCount: 3, updatedAt: 500 }
        })
        expect(multiPerm.state).toBe('attention')
        expect(multiPerm.note).toEqual({ key: 'goals.phase.leadPermissionCount', params: { n: 3 }, red: true })

        // 4. Unread reply on idle lead during aligning/active -> attention + leadUnread note
        const aligningUnread = buildGoalView(goal({ status: 'aligning', brief: null, briefConfirmedAt: null, taskIds: [] }), idleTasks, {
            leadSession: { active: true, thinking: false, pendingRequestsCount: 0, updatedAt: 500 },
            leadUnread: true
        })
        expect(aligningUnread.state).toBe('attention')
        expect(aligningUnread.leadUnread).toBe(true)
        expect(aligningUnread.note).toEqual({ key: 'goals.phase.leadUnread', red: true })

        // While lead is still thinking, unread does not trigger attention -> working
        const leadThinking = buildGoalView(goal({ status: 'aligning', brief: null, briefConfirmedAt: null, taskIds: [] }), idleTasks, {
            leadSession: { active: true, thinking: true, pendingRequestsCount: 0, updatedAt: 500 },
            leadUnread: true
        })
        expect(leadThinking.state).toBe('working')
        expect(leadThinking.leadUnread).toBe(false)
        expect(leadThinking.leadWorking).toBe(true)
        expect(leadThinking.note).toEqual({ key: 'goals.phase.aligning', red: false })

        // Idle active goal with no running cards and read lead -> idle
        const idleActive = buildGoalView(goal({ taskIds: [] }), idleTasks, {
            leadSession: { active: true, thinking: false, pendingRequestsCount: 0, updatedAt: 500 },
            leadUnread: false
        })
        expect(idleActive.state).toBe('idle')
        expect(goalNeedsOwner(idleActive)).toBe(false)

        // Done goals never trigger attention even if unread or pending flags are passed
        const doneGoal = buildGoalView(goal({ status: 'done', taskIds: [] }), idleTasks, {
            leadSession: { active: true, thinking: false, pendingRequestsCount: 2, updatedAt: 999 },
            leadUnread: true
        })
        expect(doneGoal.state).toBe('idle')
        expect(doneGoal.leadUnread).toBe(false)
        expect(doneGoal.leadPendingRequests).toBe(0)
        expect(goalNeedsOwner(doneGoal)).toBe(false)
    })

    it('maps presentation state to StatusDot columns and evaluates unread watermarks', () => {
        expect(goalStatusColumn('attention')).toBe('blocked')
        expect(goalStatusColumn('working')).toBe('running')
        expect(goalStatusColumn('idle')).toBe('backlog')

        expect(isGoalLeadUnread({ thinking: false, updatedAt: 500 }, { lastSeenAt: 400 })).toBe(true)
        expect(isGoalLeadUnread({ thinking: false, updatedAt: 500 }, { lastSeenAt: 500 })).toBe(false)
        expect(isGoalLeadUnread({ thinking: true, updatedAt: 500 }, { lastSeenAt: 400 })).toBe(false)
        expect(isGoalLeadUnread({ thinking: false, updatedAt: 500 }, { selected: true, lastSeenAt: 400 })).toBe(false)
        expect(isGoalLeadUnread({ thinking: false, updatedAt: 500 }, { selected: true, lastSeenAt: 400, manualUnreadAt: 500 })).toBe(true)
        expect(isGoalLeadUnread({ thinking: false, updatedAt: 0 }, { lastSeenAt: 0 })).toBe(false)
    })

    it('counts live attention goals via buildGoalViewForSession and countAttentionGoals', () => {
        const tasksById = new Map([
            ['l1', task('l1', { column: 'review', currentSessionId: 's1' })],
            ['l2', task('l2', { column: 'review', currentSessionId: 's2' })],
            ['l3', task('l3', { column: 'done', currentSessionId: 's3' })]
        ])
        const sessionsById = new Map([
            ['s1', { active: true, thinking: false, pendingRequestsCount: 0, updatedAt: 2000 }],
            ['s2', { active: true, thinking: true, pendingRequestsCount: 0, updatedAt: 2000 }],
            ['s3', { active: false, thinking: false, pendingRequestsCount: 0, updatedAt: 2000 }]
        ])
        const views = [
            buildGoalViewForSession(goal({ id: 'g1', status: 'aligning', brief: null, briefConfirmedAt: null, leadTaskId: 'l1', taskIds: [] }), tasksById, sessionsById, {
                getLastSeenAt: () => 1000
            }),
            buildGoalViewForSession(goal({ id: 'g2', status: 'active', leadTaskId: 'l2', taskIds: [] }), tasksById, sessionsById, {
                getLastSeenAt: () => 1000
            }),
            buildGoalViewForSession(goal({ id: 'g3', status: 'done', leadTaskId: 'l3', taskIds: [] }), tasksById, sessionsById, {
                getLastSeenAt: () => 1000
            })
        ]
        expect(views.map((v) => v.state)).toEqual(['attention', 'working', 'idle'])
        expect(countAttentionGoals(views)).toBe(1)
    })

    it('holds the lead and cards of both live and done goals so done goals stay grouped', () => {
        expect([...goalTaskIds([goal(), goal({ id: 'h', status: 'done', leadTaskId: 'l2', taskIds: ['z'] })])]).toEqual([
            'lead', 'a', 'b', 'c', 'l2', 'z'
        ])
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
