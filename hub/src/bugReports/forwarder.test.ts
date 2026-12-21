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
import {
    DEPLOY_ACTOR,
    FIX_ACTOR,
    notifyBugReportUpdate,
    notifyFollowers,
    notifyReporter,
    TRIAGE_ACTOR,
    type BugReportPushSender
} from './notify'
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

    it('notifies center admins for needs_human/awaiting_deploy and edge reporter only on deployed or admin reply', async () => {
        const centerPushes: Array<{ user: string; payload: PushPayload }> = []
        const edgePushes: Array<{ user: string; payload: PushPayload }> = []
        const center = hub('37.1', { intakeToken: INTAKE_TOKEN, pushes: centerPushes })
        const edge = hub('37.2', { forwarding: true, pushes: edgePushes })
        const kzz = center.store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const lr = edge.store.workspaceUsers.create({ namespace: 'default', name: 'lr', paths: ['/home/lr'] })

        const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(String(input))
            return center.app.request(url.pathname, init)
        }) as typeof fetch
        const forwarder = new BugReportForwarder({
            store: edge.store,
            dataDir: edge.dataDir,
            center: { url: 'http://center', token: INTAKE_TOKEN },
            onCenterUpdate: (report, update) => void notifyFollowers(edge.sender, [], report, update),
            fetchImpl
        })

        const filed = await edge.app.request('/api/bug-reports', {
            method: 'POST',
            headers: await userHeaders(),
            body: JSON.stringify({ text: '希望支持 LaTeX 公式渲染', workspaceUserId: lr.id, client })
        })
        const { report: edgeReport } = await filed.json() as BugReportResponse
        await forwarder.kick()
        const centerId = edge.store.bugReports.get(edgeReport.id)?.centerId as string

        // Center triage routes feature_request -> needs_human: center admin gets pushed, edge reporter stays quiet.
        center.store.bugReports.setTriage(centerId, {
            classification: 'feature_request', severity: null, summary: '支持 LaTeX 公式渲染',
            knownIssue: null, duplicateOf: null, by: 'model', at: 1, error: null
        })
        const needsHuman = center.store.bugReports.addEvent(centerId, {
            status: 'needs_human',
            note: '这是新功能建议，转给负责人排期。',
            actorName: TRIAGE_ACTOR
        })
        if (!needsHuman) throw new Error('expected report')
        await notifyBugReportUpdate(center.sender, center.store, ['kzz'], needsHuman, {
            status: 'needs_human',
            note: '这是新功能建议，转给负责人排期。',
            source: 'system'
        })
        await forwarder.kick()

        expect(centerPushes).toHaveLength(1)
        expect(centerPushes[0]).toMatchObject({
            user: kzz.id,
            payload: {
                title: '新功能建议待判断',
                data: { type: 'bug-report-admin', url: `/settings/bug-reports?report=${centerId}` }
            }
        })
        expect(centerPushes[0]?.payload.body).toContain('提交人：lr（37.2）')
        expect(edge.store.bugReports.get(edgeReport.id)?.status).toBe('needs_human')
        expect(edgePushes).toEqual([])

        // Center fixer opens PR -> awaiting_deploy: center admin gets pushed, edge reporter still quiet.
        center.store.bugReports.setFix(centerId, {
            taskId: 'fix-1', startedAt: 2, cannotReproduce: 0,
            pullRequestUrl: 'https://github.com/ykz9527/dugong/pull/88'
        })
        const awaiting = center.store.bugReports.addEvent(centerId, {
            status: 'awaiting_deploy',
            actorName: FIX_ACTOR
        })
        if (!awaiting) throw new Error('expected report')
        await notifyBugReportUpdate(center.sender, center.store, ['kzz'], awaiting, {
            status: 'awaiting_deploy',
            note: null,
            source: 'system'
        })
        await forwarder.kick()

        expect(centerPushes).toHaveLength(2)
        expect(centerPushes[1]?.payload.title).toBe('修复已就绪，待合并部署')
        expect(centerPushes[1]?.payload.body).toContain('PR #88')
        expect(edgePushes).toEqual([])

        // Center deploy finishes -> deployed: edge reporter gets pushed with edge report URL.
        const deployed = center.store.bugReports.addEvent(centerId, {
            status: 'deployed',
            note: '刷新页面后生效',
            actorName: DEPLOY_ACTOR
        })
        if (!deployed) throw new Error('expected report')
        await notifyBugReportUpdate(center.sender, center.store, ['kzz'], deployed, {
            status: 'deployed',
            note: '刷新页面后生效',
            source: 'system'
        })
        await forwarder.kick()

        expect(centerPushes).toHaveLength(2)
        expect(edgePushes).toHaveLength(1)
        expect(edgePushes[0]).toMatchObject({
            user: lr.id,
            payload: {
                title: '已部署，刷新页面',
                data: { type: 'bug-report', url: `/settings/bug-reports?report=${edgeReport.id}` }
            }
        })
        expect(edgePushes[0]?.payload.body).toContain('刷新页面后生效')

        // Center admin leaves a manual note later -> edge reporter receives it.
        center.store.bugReports.addEvent(centerId, { note: '已补充文档说明', actorName: 'kzz' })
        await forwarder.kick()
        expect(edgePushes).toHaveLength(2)
        expect(edgePushes[1]?.payload.title).toBe('报告有新说明')
        expect(edgePushes[1]?.payload.body).toContain('已补充文档说明')
    })

    it('does not attach stale system notes when mirroring an admin reply or status change in the same poll', async () => {
        const edgePushes: Array<{ user: string; payload: PushPayload }> = []
        const center = hub('37.1', { intakeToken: INTAKE_TOKEN })
        const edge = hub('37.2', { forwarding: true, pushes: edgePushes })
        const lr = edge.store.workspaceUsers.create({ namespace: 'default', name: 'lr', paths: ['/home/lr'] })

        const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(String(input))
            return center.app.request(url.pathname, init)
        }) as typeof fetch
        const forwarder = new BugReportForwarder({
            store: edge.store,
            dataDir: edge.dataDir,
            center: { url: 'http://center', token: INTAKE_TOKEN },
            onCenterUpdate: (report, update) => void notifyFollowers(edge.sender, [], report, update),
            fetchImpl
        })

        // Case 1: triage puts report in needs_human with system note, then admin replies before next poll.
        const firstRes = await edge.app.request('/api/bug-reports', {
            method: 'POST', headers: await userHeaders(),
            body: JSON.stringify({ text: '想要暗色主题', workspaceUserId: lr.id, client })
        })
        const { report: first } = await firstRes.json() as BugReportResponse
        await forwarder.kick()
        const firstCenterId = edge.store.bugReports.get(first.id)?.centerId as string
        center.store.bugReports.addEvent(firstCenterId, { status: 'needs_human', note: '这是新功能建议，转给负责人排期。', actorName: TRIAGE_ACTOR })
        center.store.bugReports.addEvent(firstCenterId, { note: '下个月安排', actorName: 'kzz' })
        await forwarder.kick()

        expect(edgePushes).toHaveLength(1)
        expect(edgePushes[0]?.payload.title).toBe('报告有新说明')
        expect(edgePushes[0]?.payload.body).toContain('下个月安排')
        expect(edgePushes[0]?.payload.body).not.toContain('转给负责人排期')

        // Case 2: triage puts report in needs_human with system note, then admin closes without note before next poll.
        const secondRes = await edge.app.request('/api/bug-reports', {
            method: 'POST', headers: await userHeaders(),
            body: JSON.stringify({ text: '重复提的需求', workspaceUserId: lr.id, client })
        })
        const { report: second } = await secondRes.json() as BugReportResponse
        await forwarder.kick()
        const secondCenterId = edge.store.bugReports.get(second.id)?.centerId as string
        center.store.bugReports.addEvent(secondCenterId, { status: 'needs_human', note: '这是新功能建议，转给负责人排期。', actorName: TRIAGE_ACTOR })
        center.store.bugReports.addEvent(secondCenterId, { status: 'closed', actorName: 'kzz' })
        await forwarder.kick()

        expect(edgePushes).toHaveLength(2)
        expect(edgePushes[1]?.payload.title).toBe('已关闭')
        expect(edgePushes[1]?.payload.body).not.toContain('转给负责人排期')
    })
})
