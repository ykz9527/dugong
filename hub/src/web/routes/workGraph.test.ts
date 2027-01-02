import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import { createConfiguration, resetConfigurationForTests } from '../../configuration'
import { DugongAuth } from '../../auth'
import type { WebAppEnv } from '../middleware/auth'
import { createAuthMiddleware } from '../middleware/auth'
import { createAuthRoutes, createAuthSessionRoutes } from './auth'
import { createAdminUserRoutes } from './adminUsers'
import { Store } from '../../store'
import { createWorkGraphRoutes } from './workGraph'
import { HUB_DOMAIN_EVENT, PROTOCOL_VERSION, WORK_GRAPH_MAX_BODY_BYTES, type HubDomainEventSummary } from '@hapi/protocol'

const JWT_SECRET = new TextEncoder().encode('test-secret')

async function authHeaders(namespace: string, userId = 1) {
    const token = await new SignJWT({ uid: userId, ns: namespace })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(JWT_SECRET)
    return { authorization: `Bearer ${token}` }
}

function createApp(store: Store) {
    const app = new Hono<WebAppEnv>()
    app.get('/health', (c) => c.json({
        status: 'ok',
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { workGraph: true }
    }))
    app.use('/api/*', createAuthMiddleware(JWT_SECRET))
    app.route('/api', createWorkGraphRoutes(store))
    return app
}

describe('work-graph routes', () => {
    it('advertises workGraph capability on /health without auth', async () => {
        const store = new Store(':memory:')
        const app = createApp(store)
        const response = await app.request('/health')
        expect(response.status).toBe(200)
        const body = await response.json() as {
            status: string
            protocolVersion: number
            capabilities?: { workGraph?: boolean }
        }
        expect(body.status).toBe('ok')
        expect(body.protocolVersion).toBe(PROTOCOL_VERSION)
        expect(body.capabilities?.workGraph).toBe(true)
    })

    it('writes and queries events within the authenticated namespace', async () => {
        const store = new Store(':memory:')
        const app = createApp(store)
        const headers = await authHeaders('default')

        const create = await app.request('/api/work-graph/events', {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({
                source_kind: 'session',
                source_ref: 'sess-1',
                event_type: 'work_ad',
                related_session_id: 'sess-1',
                summary: 'Implementing ledger',
                principal: { kind: 'human', id: '1' }
            })
        })
        expect(create.status).toBe(201)
        const created = await create.json() as { event: { id: string }; inserted: boolean }
        expect(created.inserted).toBe(true)

        const list = await app.request('/api/work-graph/events?related_session_id=sess-1', {
            headers
        })
        expect(list.status).toBe(200)
        const listed = await list.json() as { events: Array<{ id: string; summary: string | null }> }
        expect(listed.events).toHaveLength(1)
        expect(listed.events[0]?.id).toBe(created.event.id)
        expect(listed.events[0]?.summary).toBe('Implementing ledger')
    })

    it('does not leak events across namespaces', async () => {
        const store = new Store(':memory:')
        const app = createApp(store)
        const alphaHeaders = await authHeaders('alpha')
        const betaHeaders = await authHeaders('beta')

        const create = await app.request('/api/work-graph/events', {
            method: 'POST',
            headers: { ...alphaHeaders, 'content-type': 'application/json' },
            body: JSON.stringify({
                source_kind: 'session',
                source_ref: 'sess-a',
                event_type: 'work_ad',
                related_session_id: 'sess-a',
                summary: 'alpha only',
                principal: { kind: 'human', id: '1' }
            })
        })
        const created = await create.json() as { event: { id: string } }

        const betaGet = await app.request(`/api/work-graph/events/${created.event.id}`, {
            headers: betaHeaders
        })
        expect(betaGet.status).toBe(404)

        const betaList = await app.request('/api/work-graph/events?related_session_id=sess-a', {
            headers: betaHeaders
        })
        const listed = await betaList.json() as { events: unknown[] }
        expect(listed.events).toHaveLength(0)
    })

    it('refuses agent principal without matching authenticated owner', async () => {
        const store = new Store(':memory:')
        const app = createApp(store)
        const headers = await authHeaders('default', 1)

        const response = await app.request('/api/work-graph/events', {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({
                source_kind: 'session',
                source_ref: 'worker',
                event_type: 'work_ad',
                principal: { kind: 'agent', id: 'worker', on_behalf_of: '999' }
            })
        })
        expect(response.status).toBe(403)
    })

    it('idempotent POST returns existing row without duplicate', async () => {
        const store = new Store(':memory:')
        const app = createApp(store)
        const headers = await authHeaders('default')
        const body = {
            source_kind: 'session',
            source_ref: 'sess-1',
            event_type: 'work_ad',
            related_session_id: 'sess-1',
            summary: 'once',
            idempotency_key: 'dedupe-me',
            principal: { kind: 'human', id: '1' }
        }

        const first = await app.request('/api/work-graph/events', {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify(body)
        })
        expect(first.status).toBe(201)
        const firstJson = await first.json() as { event: { id: string }; inserted: boolean }

        const second = await app.request('/api/work-graph/events', {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({ ...body, summary: 'retry' })
        })
        expect(second.status).toBe(200)
        const secondJson = await second.json() as { event: { id: string; summary: string | null }; inserted: boolean }
        expect(secondJson.inserted).toBe(false)
        expect(secondJson.event.id).toBe(firstJson.event.id)
        expect(secondJson.event.summary).toBe('once')
    })

    it('rejects oversized POST bodies with 413', async () => {
        const store = new Store(':memory:')
        const app = createApp(store)
        const headers = await authHeaders('default')
        const oversized = 'x'.repeat(WORK_GRAPH_MAX_BODY_BYTES + 1)
        const response = await app.request('/api/work-graph/events', {
            method: 'POST',
            headers: {
                ...headers,
                'content-type': 'application/json',
                'content-length': String(oversized.length)
            },
            body: oversized
        })
        expect(response.status).toBe(413)
    })

    it('rejects reserved AGENT_NOTIFY_SUMMARY provenance on HTTP writes', async () => {
        const store = new Store(':memory:')
        const app = createApp(store)
        const headers = await authHeaders('default')
        const response = await app.request('/api/work-graph/events', {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({
                source_kind: 'session',
                source_ref: 'sess-1',
                event_type: 'work_ad',
                related_session_id: 'sess-1',
                provenance: 'AGENT_NOTIFY_SUMMARY',
                payload_json: {
                    status: 'done',
                    causeMessageId: 'msg-forged',
                    causeText: 'FORGED CAUSE TEXT'
                },
                principal: { kind: 'human', id: '1' }
            })
        })
        expect(response.status).toBe(400)
        const body = await response.json() as { error: string }
        expect(body.error).toBe('Reserved provenance')
        expect(store.workGraph.listByRelatedSession('default', 'sess-1')).toHaveLength(0)
    })

    it('rejects fractional list limit with 400 (not SQLite 500)', async () => {
        const store = new Store(':memory:')
        const app = createApp(store)
        const headers = await authHeaders('default')
        const response = await app.request(
            '/api/work-graph/events?related_session_id=sess-1&limit=1.5',
            { headers }
        )
        expect(response.status).toBe(400)
        const body = await response.json() as { error: string }
        expect(body.error).toBe('Invalid limit')
    })

    it('supports filtering GET /api/work-graph/events by sinceTs, types, and limit without related_session_id', async () => {
        const store = new Store(':memory:')
        const app = createApp(store)
        const headers = await authHeaders('default')
        const now = Date.now()

        store.workGraph.insertEvent('default', {
            source_kind: 'task',
            source_ref: 'task-1',
            event_type: HUB_DOMAIN_EVENT.TASK_BLOCKED,
            summary: 'Old blocked',
            severity: 'urgent',
            tags: ['user:u1', 'repo:/workspace/demo-app'],
            principal: { kind: 'service', id: 'hub-event-router', on_behalf_of: '1' }
        }, { ts: now - 50_000 })

        const recentBlocked = store.workGraph.insertEvent('default', {
            source_kind: 'task',
            source_ref: 'task-2',
            event_type: HUB_DOMAIN_EVENT.TASK_BLOCKED,
            summary: 'Recent blocked',
            severity: 'urgent',
            tags: ['user:u1', 'repo:/workspace/demo-app'],
            principal: { kind: 'service', id: 'hub-event-router', on_behalf_of: '1' }
        }, { ts: now - 5_000 })

        const recentMergeable = store.workGraph.insertEvent('default', {
            source_kind: 'pr',
            source_ref: 'https://github.com/example/demo-app/pull/10',
            event_type: HUB_DOMAIN_EVENT.TASK_PR_MERGEABLE,
            summary: 'Mergeable PR',
            severity: 'info',
            tags: ['user:u2', 'repo:/home/user/other-app'],
            principal: { kind: 'service', id: 'hub-event-router', on_behalf_of: '1' }
        }, { ts: now - 1_000 })

        const invalidSince = await app.request('/api/work-graph/events?sinceTs=-1', { headers })
        expect(invalidSince.status).toBe(400)

        const res = await app.request(
            `/api/work-graph/events?sinceTs=${now - 10_000}&types=${HUB_DOMAIN_EVENT.TASK_BLOCKED},${HUB_DOMAIN_EVENT.TASK_PR_MERGEABLE}&limit=10`,
            { headers }
        )
        expect(res.status).toBe(200)
        const data = await res.json() as {
            events: Array<{ id: string }>
            summaries: HubDomainEventSummary[]
        }
        expect(data.events.map((e) => e.id)).toEqual([recentMergeable.event.id, recentBlocked.event.id])
        expect(data.summaries[0]?.severity).toBe('info')
        expect(data.summaries[1]?.severity).toBe('urgent')
    })
})

describe('work-graph Better Auth member isolation', () => {
    const tempDirs: string[] = []
    const originalDugongHome = process.env.DUGONG_HOME
    const originalDbPath = process.env.DB_PATH
    const originalCliApiToken = process.env.CLI_API_TOKEN

    afterAll(() => {
        if (originalDugongHome === undefined) delete process.env.DUGONG_HOME
        else process.env.DUGONG_HOME = originalDugongHome
        if (originalDbPath === undefined) delete process.env.DB_PATH
        else process.env.DB_PATH = originalDbPath
        if (originalCliApiToken === undefined) delete process.env.CLI_API_TOKEN
        else process.env.CLI_API_TOKEN = originalCliApiToken
        resetConfigurationForTests()
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('restricts non-admin members to their own user:<workspaceUserId> events while letting admins view member scopes', async () => {
        const homeDir = mkdtempSync(join(tmpdir(), 'dugong-wg-auth-home-'))
        tempDirs.push(homeDir)
        process.env.DUGONG_HOME = homeDir
        delete process.env.DB_PATH
        process.env.CLI_API_TOKEN = process.env.CLI_API_TOKEN || 'test-workgraph-cli-token-123456'
        const config = await createConfiguration()

        const store = new Store(':memory:')
        const jwtSecret = randomBytes(32)
        const dugongAuth = new DugongAuth({ store, jwtSecret, baseURL: 'http://localhost:3006' })

        const adminWs = store.workspaceUsers.create({
            namespace: 'default',
            name: 'admin',
            paths: ['/workspace/demo-app']
        })
        const memberWs = store.workspaceUsers.create({
            namespace: 'default',
            name: 'alice',
            paths: ['/home/user/alice-app']
        })
        await dugongAuth.initialize({ bugAdmins: ['admin'], pilotUsers: ['admin', 'alice'] })

        const app = new Hono<WebAppEnv>()
        app.route('/api', createAuthRoutes(jwtSecret, store, dugongAuth))
        app.use('/api/*', createAuthMiddleware(jwtSecret, dugongAuth, store))
        app.route('/api', createAuthSessionRoutes(dugongAuth))
        app.route('/api', createAdminUserRoutes(dugongAuth))
        app.route('/api', createWorkGraphRoutes(store))

        // Bootstrap admin
        const bootRes = await app.request('/api/auth/bootstrap/complete', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                accessToken: config.cliApiToken,
                claimUserId: adminWs.id,
                username: 'admin',
                password: 'AdminPassword123'
            })
        })
        expect(bootRes.status).toBe(201)
        const adminAuth = await bootRes.json() as { token: string }

        // Activate non-admin member alice
        const resetRes = await app.request(`/api/admin/users/${memberWs.id}/reset-password`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${adminAuth.token}`
            },
            body: JSON.stringify({ password: 'MemberPassword123', mustChangePassword: false })
        })
        expect(resetRes.status).toBe(200)

        const memberLogin = await app.request('/api/auth/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: 'alice', password: 'MemberPassword123' })
        })
        expect(memberLogin.status).toBe(200)
        const memberAuth = await memberLogin.json() as { token: string }

        const now = Date.now()
        const adminEvent = store.workGraph.insertEvent('default', {
            source_kind: 'task',
            source_ref: 'task-admin',
            event_type: HUB_DOMAIN_EVENT.TASK_BLOCKED,
            summary: 'Admin private event',
            tags: [`user:${adminWs.id}`, 'repo:/workspace/demo-app'],
            principal: { kind: 'service', id: 'hub-event-router', on_behalf_of: '1' }
        }, { ts: now - 2_000 })

        const memberEvent = store.workGraph.insertEvent('default', {
            source_kind: 'task',
            source_ref: 'task-alice',
            event_type: HUB_DOMAIN_EVENT.TASK_REVIEW_READY,
            summary: 'Alice own event',
            tags: [`user:${memberWs.id}`, 'repo:/home/user/alice-app'],
            principal: { kind: 'service', id: 'hub-event-router', on_behalf_of: '1' }
        }, { ts: now - 1_000 })

        // Untagged system event must not leak to locked non-admin member
        store.workGraph.insertEvent('default', {
            source_kind: 'deploy',
            source_ref: 'dep-untagged',
            event_type: HUB_DOMAIN_EVENT.DEPLOY_STATE_CHANGED,
            summary: 'System deploy event',
            tags: [],
            principal: { kind: 'service', id: 'hub-event-router', on_behalf_of: '1' }
        }, { ts: now - 500 })

        // Non-admin member only sees own user:<workspaceUserId> events
        const memberListRes = await app.request('/api/work-graph/events', {
            headers: { authorization: `Bearer ${memberAuth.token}` }
        })
        expect(memberListRes.status).toBe(200)
        const memberList = await memberListRes.json() as { events: Array<{ id: string }> }
        expect(memberList.events.map((e) => e.id)).toEqual([memberEvent.event.id])

        // Non-admin member cannot request another workspaceUser's view
        const crossUserRes = await app.request(`/api/work-graph/events?workspaceUser=${adminWs.id}`, {
            headers: { authorization: `Bearer ${memberAuth.token}` }
        })
        expect(crossUserRes.status).toBe(403)

        // Non-admin member cannot read another member's event by ID
        const crossEventRes = await app.request(`/api/work-graph/events/${adminEvent.event.id}`, {
            headers: { authorization: `Bearer ${memberAuth.token}` }
        })
        expect(crossEventRes.status).toBe(403)

        // Non-admin member can read their own event by ID
        const ownEventRes = await app.request(`/api/work-graph/events/${memberEvent.event.id}`, {
            headers: { authorization: `Bearer ${memberAuth.token}` }
        })
        expect(ownEventRes.status).toBe(200)

        // Admin can see all events in namespace without filter
        const adminAllRes = await app.request('/api/work-graph/events', {
            headers: { authorization: `Bearer ${adminAuth.token}` }
        })
        expect(adminAllRes.status).toBe(200)
        const adminAll = await adminAllRes.json() as { events: Array<{ id: string }> }
        expect(adminAll.events).toHaveLength(3)

        // Admin can also scope down to a specific member view
        const adminScopedRes = await app.request(`/api/work-graph/events?workspaceUser=${memberWs.id}`, {
            headers: { authorization: `Bearer ${adminAuth.token}` }
        })
        expect(adminScopedRes.status).toBe(200)
        const adminScoped = await adminScopedRes.json() as { events: Array<{ id: string }> }
        expect(adminScoped.events.map((e) => e.id)).toEqual([memberEvent.event.id])
    })

    it('fails closed (403) when a locked member without a workspaceUserId queries missing related_session_id or recent events', async () => {
        const store = new Store(':memory:')
        store.workGraph.insertEvent('default', {
            source_kind: 'session',
            source_ref: 'sess-unowned',
            event_type: HUB_DOMAIN_EVENT.TASK_BLOCKED,
            related_session_id: 'sess-unowned',
            summary: 'Unowned session event',
            tags: ['user:someone-else'],
            principal: { kind: 'service', id: 'hub-event-router', on_behalf_of: '1' }
        })

        const app = new Hono<WebAppEnv>()
        app.use('/api/*', async (c, next) => {
            c.set('userId', 1)
            c.set('namespace', 'default')
            c.set('authUser', {
                id: 'auth-unbound',
                username: 'unbound',
                name: 'Unbound Member',
                role: 'member',
                namespace: 'default',
                workspaceUserId: '',
                mustChangePassword: false,
                pilot: false
            })
            c.set('authToken', 'fake')
            await next()
        })
        app.route('/api', createWorkGraphRoutes(store))

        const bySession = await app.request('/api/work-graph/events?related_session_id=sess-unowned')
        expect(bySession.status).toBe(403)

        const recent = await app.request('/api/work-graph/events')
        expect(recent.status).toBe(403)
    })
})
