import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import type { DispatchInsightsResponse } from '@hapi/protocol/apiTypes'
import { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'
import { createInsightsRoutes } from './insights'

function setup() {
    const store = new Store(':memory:')
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', 'default')
        await next()
    })
    app.route('/api', createInsightsRoutes(store, ['ann']))
    const users = ['ann', 'bob'].map((name) => {
        const user = store.workspaceUsers.create({ namespace: 'default', name, paths: [`/srv/${name}`] })
        const session = store.sessions.getOrCreateSession(name, { path: `/srv/${name}/site`, host: 'h', flavor: 'claude' }, null, 'default', 'm')
        store.messages.addMessage(session.id, { role: 'agent', content: { type: 'event' } })
        return user
    })
    const get = async (query: string) => await app.request(`/api/insights${query}`)
    return { store, get, ann: users[0], bob: users[1] }
}

describe('GET /api/insights', () => {
    it('gives an admin everyone and a user only their own sessions', async () => {
        const { store, get, ann, bob } = setup()
        try {
            const admin = await (await get(`?timeZone=Asia/Shanghai&workspaceUser=${ann.id}`)).json() as DispatchInsightsResponse
            expect(admin.isAdmin).toBe(true)
            expect(admin.sessions.map((session) => session.ownerId).sort()).toEqual([ann.id, bob.id].sort())
            const own = await (await get(`?timeZone=Asia/Shanghai&workspaceUser=${bob.id}`)).json() as DispatchInsightsResponse
            expect(own.isAdmin).toBe(false)
            expect(own.sessions.map((session) => session.ownerId)).toEqual([bob.id])
        } finally {
            store.close()
        }
    })

    it('rejects an unknown time zone and an unknown user', async () => {
        const { store, get } = setup()
        try {
            expect((await get('?timeZone=Mars/Base')).status).toBe(400)
            expect((await get('?workspaceUser=gone')).status).toBe(404)
        } finally {
            store.close()
        }
    })
})
