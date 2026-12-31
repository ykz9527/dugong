import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { TrustSummaryResponseSchema } from '@hapi/protocol'
import { createPilot } from '../../pilot'
import { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'
import { createTrustRoutes } from './trust'

function buildHarness() {
    const store = new Store(':memory:')
    const pilotUser = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
    const regularUser = store.workspaceUsers.create({ namespace: 'default', name: 'other', paths: ['/home/other'] })
    const pilot = createPilot(store.workspaceUsers, ['kzz'])

    const task = store.tasks.create({
        namespace: 'default',
        title: 'Trust card',
        prompt: 'Ship metrics',
        workdir: '/home/kzz/dugong',
        spawn: { flavor: 'claude' },
        column: 'review'
    })
    const handoff = store.taskHandoffs.create({
        taskId: task.id,
        changes: ['Added summary route'],
        checks: [{ text: 'tests pass', status: 'pass' }],
        evidence: [{ kind: 'test', label: 'bun test', summary: 'ok', passed: true }]
    })
    store.taskHandoffs.decide(handoff.id, 'accepted')

    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', 'default')
        await next()
    })
    app.route('/api', createTrustRoutes({ store, pilot }))

    return { app, store, pilotUser, regularUser, task }
}

describe('trust routes', () => {
    it('returns 400 when workspaceUser is missing or window is invalid', async () => {
        const { app, pilotUser } = buildHarness()

        const missingUser = await app.request('/api/trust/summary')
        expect(missingUser.status).toBe(400)

        const badWindow = await app.request(`/api/trust/summary?workspaceUser=${pilotUser.id}&window=99d`)
        expect(badWindow.status).toBe(400)
    })

    it('returns 404 for unknown workspace user and serves trust summary to any active workspace user while enforcing member isolation', async () => {
        const { app, store, pilotUser, regularUser } = buildHarness()

        const unknown = await app.request('/api/trust/summary?workspaceUser=no-such-user')
        expect(unknown.status).toBe(404)

        const regularRes = await app.request(`/api/trust/summary?workspaceUser=${regularUser.id}`)
        expect(regularRes.status).toBe(200)
        const regularParsed = TrustSummaryResponseSchema.parse(await regularRes.json())
        expect(regularParsed.overview.tasksTotal).toBe(0)

        // Locked member can read own summary but is denied (403) when targeting another user
        const memberApp = new Hono<WebAppEnv>()
        memberApp.use('*', async (c, next) => {
            c.set('namespace', 'default')
            c.set('authUser', {
                id: regularUser.id,
                username: 'other',
                name: 'other',
                role: 'member',
                pilot: false,
                namespace: 'default',
                workspaceUserId: regularUser.id,
                mustChangePassword: false
            })
            await next()
        })
        memberApp.route('/api', createTrustRoutes({ store, pilot: createPilot(store.workspaceUsers, []) }))

        expect((await memberApp.request(`/api/trust/summary?workspaceUser=${regularUser.id}`)).status).toBe(200)
        expect((await memberApp.request(`/api/trust/summary?workspaceUser=${pilotUser.id}`)).status).toBe(403)
    })

    it('returns validated trust summary for pilot users across windows', async () => {
        const { app, pilotUser } = buildHarness()

        const defaultRes = await app.request(`/api/trust/summary?workspaceUser=${pilotUser.id}`)
        expect(defaultRes.status).toBe(200)
        const parsed = TrustSummaryResponseSchema.parse(await defaultRes.json())
        expect(parsed.window).toBe('30d')
        expect(parsed.overview.tasksTotal).toBe(1)
        expect(parsed.handoffs.total).toBe(1)
        expect(parsed.handoffs.acceptanceRate).toBe(1)
        expect(parsed.handoffs.evidenceRate).toBe(1)
        expect(parsed.byRepo).toHaveLength(1)
        expect(parsed.byRepo[0].name).toBe('dugong')

        const allRes = await app.request(`/api/trust/summary?workspaceUser=${pilotUser.id}&window=all`)
        expect(allRes.status).toBe(200)
        const allParsed = TrustSummaryResponseSchema.parse(await allRes.json())
        expect(allParsed.window).toBe('all')
        expect(allParsed.since).toBeNull()
    })
})
