import { describe, expect, it } from 'vitest'
import { INSIGHT_DAYS, type SessionInsight, type TaskSummary, type WorkspaceUser } from '@hapi/protocol'
import {
    backlogByDay,
    buildInsightRows,
    countByStatus,
    filteredTaskIds,
    groupRows,
    openTaskPoints,
    projectName,
    usageByUser
} from './insights'

const TODAY = INSIGHT_DAYS - 1

function series(values: Record<number, number> = {}): number[] {
    return Array.from({ length: INSIGHT_DAYS }, (_, day) => values[day] ?? 0)
}

function session(patch: Partial<SessionInsight>): SessionInsight {
    return {
        sessionId: 's', taskId: null, title: null, workdir: '/srv/site', agent: 'claude', model: 'm', machineId: null, machineName: 'box',
        ownerId: 'ann', column: null, archived: false, lastActiveAt: 1, work: series(), wait: series(), tokens: series(), turns: series(),
        waiting: series(), hours7: new Array(24).fill(0), hours14: new Array(24).fill(0), ...patch
    }
}

function task(id: string, column: TaskSummary['column']): TaskSummary {
    return { id, title: id, column, archivedAt: null, workdir: '/srv/site', spawn: { flavor: 'codex' }, currentSessionId: null, updatedAt: 1 } as unknown as TaskSummary
}

const users = [{ id: 'ann', name: 'Ann' }, { id: 'bob', name: 'Bob' }] as WorkspaceUser[]

function build(sessions: SessionInsight[], tasks: TaskSummary[]) {
    return buildInsightRows({
        sessions, tasks, users, unknownLabel: '?',
        laneOf: (entry) => entry.column === 'running' ? 'working' : entry.column === 'done' ? 'done' : 'needs-you'
    })
}

describe('dispatch insights', () => {
    it('counts a card once however many sessions it had, and one that never ran', () => {
        const rows = build(
            [session({ sessionId: 'a', taskId: 't1' }), session({ sessionId: 'b', taskId: 't1' }), session({ sessionId: 'c', taskId: 't2', column: 'review' })],
            [task('t1', 'review'), task('t3', 'blocked')]
        )
        expect(countByStatus(rows, 7)).toMatchObject({ waiting: 2, stopped: 1, working: 0 })
        expect(backlogByDay(rows, 7).at(-1)).toBe(3)
    })

    it('files a worktree under its project', () => {
        expect(['/srv/site', '/srv/site-worktrees/1222-ab', '/srv/site-worktrees'].map(projectName)).toEqual(['site', 'site', 'site-worktrees'])
    })

    it('filters cards by several facts at once and by day', () => {
        const rows = build([
            session({ sessionId: 'a', taskId: 't1', work: series({ [TODAY]: 5 }) }),
            session({ sessionId: 'b', taskId: 't2', agent: 'codex', work: series({ [TODAY]: 5 }) }),
            session({ sessionId: 'c', taskId: 't3', work: series({ 0: 5 }) })
        ], [])
        expect(filteredTaskIds(rows, {})).toBeNull()
        expect([...filteredTaskIds(rows, { day: TODAY })!]).toEqual(['t1', 't2'])
        expect([...filteredTaskIds(rows, { day: TODAY, agent: 'Codex' })!]).toEqual(['t2'])
    })

    it('compares with the period before and folds small groups', () => {
        const rows = build(['one', 'two', 'three'].map((name, index) => session({
            sessionId: name, workdir: `/srv/${name}`, work: series({ [TODAY]: 60 * (3 - index), [TODAY - 7]: 60 })
        })), [])
        const groups = groupRows(rows, 'project', 'work', 7, 2, 'rest')
        expect(groups.map(({ name, value, previous, rest }) => ({ name, value, previous, rest }))).toEqual([
            { name: 'one', value: 3, previous: 1, rest: false },
            { name: 'rest', value: 3, previous: 2, rest: true }
        ])
    })

    it('adds up a card across its sessions for the scatter', () => {
        const rows = build([
            session({ sessionId: 'new', taskId: 't1', lastActiveAt: 2, work: series({ [TODAY]: 60 }), wait: series({ [TODAY]: 30 }) }),
            session({ sessionId: 'old', taskId: 't1', lastActiveAt: 1, work: series({ [TODAY]: 60 }) }),
            session({ sessionId: 'x', taskId: 't2', column: 'done', work: series({ [TODAY]: 60 }) })
        ], [task('t1', 'review')])
        expect(openTaskPoints(rows, 7)).toMatchObject([{ taskId: 't1', sessionId: 'new', workHours: 2, waitHours: 0.5 }])
    })

    it('lists every user, idle ones too, and unowned work only when there is some', () => {
        const active = session({ sessionId: 'a', work: series({ [TODAY]: 120 }), turns: series({ [TODAY]: 4 }) })
        expect(usageByUser(build([active], []), users, 7, 'none').map((user) => [user.name, user.workHours, user.minutesPerTurn])).toEqual([['Ann', 2, 30], ['Bob', 0, null]])
        expect(usageByUser(build([session({ ownerId: null, work: series({ [TODAY]: 60 }) })], []), users, 7, 'none').at(-1)?.name).toBe('none')
    })
})
