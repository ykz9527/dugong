import { describe, expect, it } from 'bun:test'
import { INSIGHT_DAYS } from '@hapi/protocol/apiTypes'
import { Store } from '../store'
import { collectSessionInsights, createDayGrid, measureActivity } from './dispatchInsights'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const NOW = Date.parse('2026-12-23T10:00:00+08:00')
const TODAY = INSIGHT_DAYS - 1

function minutes(...times: string[]): number[] {
    return times.map((time) => Date.parse(`${time}:00+08:00`) / MINUTE)
}

describe('createDayGrid', () => {
    it('covers 28 local days ending today', () => {
        const grid = createDayGrid(NOW, 'Asia/Shanghai')
        expect(grid.days).toHaveLength(INSIGHT_DAYS)
        expect([grid.days[0], grid.days[TODAY]]).toEqual(['2026-11-26', '2026-12-23'])
        expect(grid.starts[TODAY]).toBe(Date.parse('2026-12-23T00:00:00+08:00'))
        expect(grid.starts[TODAY + 1]).toBe(Date.parse('2026-12-24T00:00:00+08:00'))
    })

    it('neither skips nor repeats a date across a clock change', () => {
        const grid = createDayGrid(Date.parse('2026-11-10T12:00:00-05:00'), 'America/New_York')
        expect(new Set(grid.days).size).toBe(INSIGHT_DAYS)
        expect(grid.days).toContain('2026-11-01')
        const changed = grid.days.indexOf('2026-11-01')
        expect(grid.starts[changed + 1] - grid.starts[changed]).toBe(25 * HOUR)
    })
})

describe('measureActivity', () => {
    const grid = createDayGrid(NOW, 'Asia/Shanghai')

    it('counts a gap as work unless a person ends it', () => {
        const active = minutes('2026-12-22T09:00', '2026-12-22T09:20', '2026-12-22T11:20', '2026-12-22T11:25')
        const activity = measureActivity(grid, active, [Date.parse('2026-12-22T11:20:30+08:00')], null)
        // 20 min of work, two hours of waiting, 5 min of work, the last minute.
        expect(activity.work[TODAY - 1]).toBe(26)
        expect(activity.wait[TODAY - 1]).toBe(120)
        expect(activity.waiting.some(Boolean)).toBe(false)
    })

    it('does not count a long silence nobody ended', () => {
        const activity = measureActivity(grid, minutes('2026-12-22T09:00', '2026-12-22T15:00'), [], null)
        expect(activity.work[TODAY - 1]).toBe(2)
        expect(activity.wait[TODAY - 1]).toBe(0)
    })

    it('splits an open wait over days and marks the nights it crossed', () => {
        const activity = measureActivity(grid, minutes('2026-12-21T22:00'), [], { until: NOW, open: true })
        expect(activity.wait.slice(TODAY - 2)).toEqual([120, 24 * 60, 10 * 60])
        expect(activity.waiting.slice(TODAY - 2)).toEqual([1, 1, 0])
    })

    it('marks the nights a finished card waited without timing them', () => {
        const activity = measureActivity(grid, minutes('2026-12-21T22:00'), [], { until: Date.parse('2026-12-22T09:00:00+08:00'), open: false })
        expect(activity.wait.every((value) => value === 0)).toBe(true)
        expect(activity.waiting.slice(TODAY - 2)).toEqual([1, 0, 0])
    })
})

describe('collectSessionInsights', () => {
    it('describes a session by its task, owner and what it used', async () => {
        const store = new Store(':memory:')
        try {
            const user = store.workspaceUsers.create({ namespace: 'default', name: 'ann', paths: ['/srv/ann'] })
            const session = store.sessions.getOrCreateSession(
                'one', { path: '/srv/ann/site-worktrees/1', host: 'h', flavor: 'claude', worktree: { basePath: '/srv/ann/site' } }, null, 'default', 'm'
            )
            const add = (content: unknown, at: string, localId: string | null) => {
                const createdAt = Date.parse(`${at}:00+08:00`)
                store.messages.copyMessageToSession(session.id, { content, createdAt, localId, invokedAt: createdAt, scheduledAt: null })
            }
            add({ role: 'user', content: { type: 'text', text: 'go' } }, '2026-12-22T09:00', 'local-1')
            add({
                role: 'agent',
                content: { type: 'output', data: { type: 'assistant', message: { id: 'a', model: 'claude-x', usage: { input_tokens: 10, output_tokens: 5 } } } }
            }, '2026-12-22T09:10', null)
            // An agent row can carry a local id of its own.
            add({ role: 'agent', content: { type: 'event' } }, '2026-12-22T09:12', 'agy:1:result')

            const { sessions } = await collectSessionInsights(store, 'default', 'Asia/Shanghai', NOW)
            expect(sessions).toHaveLength(1)
            expect(sessions[0]).toMatchObject({
                sessionId: session.id, taskId: null, column: null, agent: 'claude', model: 'claude-x',
                workdir: '/srv/ann/site', ownerId: user.id, lastActiveAt: Date.parse('2026-12-22T09:12:00+08:00')
            })
            expect(sessions[0].work[TODAY - 1]).toBe(13)
            expect(sessions[0].tokens[TODAY - 1]).toBe(15)
            expect(sessions[0].turns[TODAY - 1]).toBe(1)
            expect(sessions[0].hours7[9]).toBe(1)
        } finally {
            store.close()
        }
    })
})
