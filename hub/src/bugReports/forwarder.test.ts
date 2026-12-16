import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import type { BugReportResponse, CreateBugReportRequest } from '@hapi/protocol'
import { Store } from '../store'
import { createAuthMiddleware, type WebAppEnv } from '../web/middleware/auth'
import { createBugReportIntakeRoutes, createBugReportRoutes } from '../web/routes/bugReports'
import { BugReportForwarder } from './forwarder'
import { notifyReporter, type BugReportPushSender } from './notify'
import { LogRing } from './logRing'
import type { PushPayload } from '../push/pushService'

const JWT_SECRET = new TextEncoder().encode('test-secret')
const INTAKE_TOKEN = 'intake-secret'
const dirs: string[] = []

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function userHeaders() {
    const token = await new SignJWT({ uid: 1, ns: 'default' })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(JWT_SECRET)
    return { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
}

/** One hub: intake (own token) before user auth, like server.ts. */
function hub(label: string, opts: { intakeToken?: string; forwarding?: boolean; pushes?: Array<{ user: string; payload: PushPayload }> }) {
    const dataDir = mkdtempSync(join(tmpdir(), `hapi-bug-${label}-`))
    dirs.push(dataDir)
    const store = new Store(':memory:')
    const sender: BugReportPushSender = {
        sendToWorkspaceUser: async (_namespace, user, payload) => {
            opts.pushes?.push({ user, payload })
            return 1
        }
    }
    const app = new Hono<WebAppEnv>()
    app.route('/api', createBugReportIntakeRoutes({ store, dataDir, token: opts.intakeToken ?? null }))
    app.use('/api/*', createAuthMiddleware(JWT_SECRET))
    app.route('/api', createBugReportRoutes({
        store,
        getSyncEngine: () => null,
        dataDir,
        hubLabel: label,
        admins: null,
        ring: new LogRing(),
        forwarding: opts.forwarding,
        onUpdated: (report, update) => void notifyReporter(sender, report, update)
    }))
    return { app, store, dataDir, sender }
}

const client: CreateBugReportRequest['client'] = {
    route: '/sessions', webVersion: '0.30.0', userAgent: 'test', language: 'zh-CN',
    viewport: { width: 390, height: 844 }, standalone: true, online: true, events: []
}

describe('forwarding to the center hub', () => {
    it('delivers a report once, mirrors the center and tells the reporter', async () => {
        const center = hub('37.1', { intakeToken: INTAKE_TOKEN })
        const pushes: Array<{ user: string; payload: PushPayload }> = []
        const edge = hub('37.2', { forwarding: true, pushes })
        let centerUp = false
        const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
            if (!centerUp) throw new Error('connect ECONNREFUSED')
            const url = new URL(String(input))
            return center.app.request(url.pathname, init)
        }) as typeof fetch
        const forwarder = new BugReportForwarder({
            store: edge.store,
            dataDir: edge.dataDir,
            center: { url: 'http://center', token: INTAKE_TOKEN },
            onCenterUpdate: (report, update) => void notifyReporter(edge.sender, report, update),
            fetchImpl
        })

        const lr = edge.store.workspaceUsers.create({ namespace: 'default', name: 'lr', paths: ['/home/lr'] })
        const filed = await edge.app.request('/api/bug-reports', {
            method: 'POST',
            headers: await userHeaders(),
            body: JSON.stringify({
                text: 'lr 的会话在 37.1 上看不到',
                workspaceUserId: lr.id,
                client,
                screenshots: [{ mimeType: 'image/png', content: Buffer.from('png-bytes').toString('base64') }]
            })
        })
        const { report } = await filed.json() as BugReportResponse
        expect(report.forwarding).toBe('pending')

        // Center down: stays pending, nothing lost.
        await forwarder.kick()
        expect(edge.store.bugReports.get(report.id)?.forwarding).toBe('pending')

        centerUp = true
        await forwarder.kick()
        const local = edge.store.bugReports.get(report.id)
        expect(local?.forwarding).toBe('sent')
        const central = center.store.bugReports.get(local?.centerId as string)
        expect(central).toMatchObject({ sourceHub: '37.2', reporterName: 'lr', reporterId: null, originId: report.id, namespace: 'default' })
        expect(central?.screenshots).toHaveLength(1)
        // Not "mine" for someone on the center who files without a user.
        expect(center.store.bugReports.listByReporter('default', null)).toEqual([])

        // Same report again (a retry after a lost answer): same center row.
        const again = await center.app.request('/api/bug-reports/intake', {
            method: 'POST',
            headers: { authorization: `Bearer ${INTAKE_TOKEN}`, 'content-type': 'application/json' },
            body: JSON.stringify({
                originId: report.id, sourceHub: '37.2', reporterName: 'lr', text: 'x',
                sessionId: null, createdAt: 1, context: null, screenshots: []
            })
        })
        expect(((await again.json()) as { id: string }).id).toBe(central?.id as string)
        expect(center.store.bugReports.listAll()).toHaveLength(1)

        // Local admins cannot move a forwarded report.
        const blocked = await edge.app.request(`/api/bug-reports/${report.id}/events`, {
            method: 'POST', headers: await userHeaders(), body: JSON.stringify({ status: 'fixing' })
        })
        expect(blocked.status).toBe(409)

        // An admin on the center moves it; the edge mirrors and pushes lr.
        await center.app.request(`/api/bug-reports/${central?.id}/events`, {
            method: 'POST', headers: await userHeaders(), body: JSON.stringify({ status: 'fixing', note: '已定位' })
        })
        await forwarder.kick()
        expect(edge.store.bugReports.get(report.id)?.status).toBe('fixing')
        expect(edge.store.bugReports.listEvents(report.id).map((e) => e.kind)).toEqual(['created', 'status', 'note'])
        expect(pushes).toHaveLength(1)
        expect(pushes[0]).toMatchObject({ user: lr.id, payload: { title: '正在修', data: { url: `/settings/bug-reports?report=${report.id}` } } })
        expect(pushes[0]?.payload.body).toContain('已定位')

        // Nothing new: no second push.
        await forwarder.kick()
        expect(pushes).toHaveLength(1)
    })

    it('refuses intake without the token, and when this hub is not a center', async () => {
        const center = hub('37.1', { intakeToken: INTAKE_TOKEN })
        const wrong = await center.app.request('/api/bug-reports/intake/status', {
            method: 'POST', headers: { authorization: 'Bearer nope', 'content-type': 'application/json' }, body: '{"ids":[]}'
        })
        expect(wrong.status).toBe(401)
        // A user's JWT is not an intake token either.
        const user = await center.app.request('/api/bug-reports/intake/status', {
            method: 'POST', headers: await userHeaders(), body: '{"ids":[]}'
        })
        expect(user.status).toBe(401)

        const plain = hub('37.3', {})
        const off = await plain.app.request('/api/bug-reports/intake/status', {
            method: 'POST', headers: { authorization: `Bearer ${INTAKE_TOKEN}`, 'content-type': 'application/json' }, body: '{"ids":[]}'
        })
        expect(off.status).toBe(404)
    })
})
