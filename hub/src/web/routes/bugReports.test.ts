import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import type { BugReportListResponse, BugReportResponse, CreateBugReportRequest } from '@hapi/protocol'
import { LogRing } from '../../bugReports/logRing'
import type { BugReportUpdate } from '../../bugReports/notify'
import { Store } from '../../store'
import { createAuthMiddleware, type WebAppEnv } from '../middleware/auth'
import { createBugReportRoutes } from './bugReports'

const JWT_SECRET = new TextEncoder().encode('test-secret')
const dirs: string[] = []

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function headers(namespace: string) {
    const token = await new SignJWT({ uid: 1, ns: namespace })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(JWT_SECRET)
    return { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
}

function setup(admins: string[] | null, retriage?: (id: string) => void) {
    const dataDir = mkdtempSync(join(tmpdir(), 'hapi-bug-reports-'))
    dirs.push(dataDir)
    const store = new Store(':memory:')
    const ring = new LogRing()
    const updates: BugReportUpdate[] = []
    const changedIds: string[] = []
    const app = new Hono<WebAppEnv>()
    app.use('*', createAuthMiddleware(JWT_SECRET))
    app.route('/api', createBugReportRoutes({
        store,
        getSyncEngine: () => null,
        dataDir,
        hubLabel: '37.1',
        admins,
        ring,
        retriage,
        onUpdated: (_report, update) => updates.push(update),
        onChanged: (row) => changedIds.push(row.id)
    }))
    return { app, store, ring, updates, changedIds }
}

function report(overrides: Partial<CreateBugReportRequest> = {}): CreateBugReportRequest {
    return {
        text: '发消息一直显示发送中',
        client: {
            route: '/sessions/s-1',
            webVersion: '0.30.0',
            userAgent: 'test',
            language: 'zh-CN',
            viewport: { width: 390, height: 844 },
            standalone: true,
            online: true,
            events: [{ at: 1, kind: 'fetch', message: 'POST /api/sessions/s-1/messages timed out' }]
        },
        ...overrides
    }
}

describe('bug report routes', () => {
    it('files a report with a screenshot and shows it to its reporter without the context', async () => {
        const { app, store, ring } = setup(['Kai'])
        const lee = store.workspaceUsers.create({ namespace: 'default', name: 'lee', paths: ['/home/lee'] })
        ring.push('error', 'send queue stuck')
        const h = await headers('default')

        const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')
        const created = await app.request('/api/bug-reports', {
            method: 'POST',
            headers: h,
            body: JSON.stringify(report({ workspaceUserId: lee.id, screenshots: [{ mimeType: 'image/png', content: png }] }))
        })
        expect(created.status).toBe(201)
        const { report: filed } = await created.json() as BugReportResponse
        expect(filed.reporterName).toBe('lee')
        expect(filed.sourceHub).toBe('37.1')
        expect(filed.status).toBe('received')
        expect(filed.context).toBeNull()

        const stored = store.bugReports.get(filed.id)
        const context = stored?.context as { client: { route: string }; logs: Array<{ text: string }>; hub: { label: string } }
        expect(context.client.route).toBe('/sessions/s-1')
        expect(context.hub.label).toBe('37.1')
        expect(context.logs.map((line) => line.text)).toContain('send queue stuck')

        const mine = await app.request(`/api/bug-reports?workspaceUser=${lee.id}`, { headers: h })
        const list = await mine.json() as BugReportListResponse
        expect(list.isAdmin).toBe(false)
        expect(list.reports.map((entry) => entry.id)).toEqual([filed.id])

        const shot = await app.request(`/api/bug-reports/${filed.id}/screenshots/0?workspaceUser=${lee.id}`, { headers: h })
        expect(shot.status).toBe(200)
        expect(shot.headers.get('content-type')).toBe('image/png')

        // Nobody selected: not lee's report.
        expect((await app.request(`/api/bug-reports/${filed.id}`, { headers: h })).status).toBe(404)
    })

    it('lets only admins list everything, read the context and move reports along', async () => {
        const { app, store, updates } = setup(['Kai'])
        const kai = store.workspaceUsers.create({ namespace: 'default', name: 'Kai', paths: ['/home/kai'] })
        const lr = store.workspaceUsers.create({ namespace: 'team', name: 'lr', paths: ['/home/lr'] })
        const owner = await headers('default')
        const team = await headers('team')

        const created = await app.request('/api/bug-reports', {
            method: 'POST', headers: team, body: JSON.stringify(report({ workspaceUserId: lr.id }))
        })
        const { report: filed } = await created.json() as BugReportResponse

        const all = await app.request(`/api/bug-reports?scope=all&workspaceUser=${kai.id}`, { headers: owner })
        const list = await all.json() as BugReportListResponse
        expect(list.isAdmin).toBe(true)
        expect(list.reports.map((entry) => entry.id)).toEqual([filed.id])

        const detail = await app.request(`/api/bug-reports/${filed.id}?workspaceUser=${kai.id}`, { headers: owner })
        expect(((await detail.json()) as BugReportResponse).report.context).not.toBeNull()

        const denied = await app.request(`/api/bug-reports/${filed.id}/events`, {
            method: 'POST', headers: team, body: JSON.stringify({ workspaceUserId: lr.id, status: 'closed' })
        })
        expect(denied.status).toBe(403)

        const moved = await app.request(`/api/bug-reports/${filed.id}/events`, {
            method: 'POST', headers: owner, body: JSON.stringify({ workspaceUserId: kai.id, status: 'fixing', note: '已定位' })
        })
        const updated = (await moved.json() as BugReportResponse).report
        expect(updated.status).toBe('fixing')
        expect(updated.events.map((event) => [event.kind, event.actorName])).toEqual([
            ['created', 'lr'], ['status', 'Kai'], ['note', 'Kai']
        ])
        expect(updates).toEqual([
            { status: 'fixing', note: '已定位', source: 'admin', actorUserId: kai.id }
        ])

        // A non-admin asking for everything gets their own list.
        const notAll = await app.request(`/api/bug-reports?scope=all&workspaceUser=${lr.id}`, { headers: team })
        expect(((await notAll.json()) as BugReportListResponse).isAdmin).toBe(false)
    })

    it('rejects an unknown reporter and oversized screenshots', async () => {
        const { app } = setup(null)
        const h = await headers('default')
        const unknown = await app.request('/api/bug-reports', {
            method: 'POST', headers: h, body: JSON.stringify(report({ workspaceUserId: 'ghost' }))
        })
        expect(unknown.status).toBe(404)

        const big = Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64')
        const tooBig = await app.request('/api/bug-reports', {
            method: 'POST', headers: h, body: JSON.stringify(report({ screenshots: [{ mimeType: 'image/png', content: big }] }))
        })
        expect(tooBig.status).toBe(413)
    })

    it('lets the reporter answer triage, and admins overrule or rerun it', async () => {
        const retriaged: string[] = []
        const { app, store } = setup(['Kai'], (id) => retriaged.push(id))
        const kai = store.workspaceUsers.create({ namespace: 'default', name: 'Kai', paths: ['/home/kai'] })
        const lee = store.workspaceUsers.create({ namespace: 'default', name: 'lee', paths: ['/home/lee'] })
        const h = await headers('default')
        const created = await app.request('/api/bug-reports', { method: 'POST', headers: h, body: JSON.stringify(report({ workspaceUserId: lee.id })) })
        const { report: filed } = await created.json() as BugReportResponse
        store.bugReports.setTriage(filed.id, {
            classification: 'unclear', severity: null, summary: 'vague', knownIssue: null, duplicateOf: null, by: 'model', at: 1, error: null
        })
        store.bugReports.addEvent(filed.id, { status: 'needs_info', note: '是哪个页面？', actorName: '自动分诊' })

        const post = (path: string, body: unknown) => app.request(`/api/bug-reports/${filed.id}/${path}`, { method: 'POST', headers: h, body: JSON.stringify(body) })
        expect((await post('reply', { workspaceUserId: kai.id, text: '不是我的' })).status).toBe(404)
        const replied = await post('reply', { workspaceUserId: lee.id, text: '会话页' })
        expect(replied.status).toBe(200)
        expect(retriaged).toEqual([filed.id])
        expect(store.bugReports.get(filed.id)).toMatchObject({ status: 'received', triage: null })
        expect(store.bugReports.listEvents(filed.id).at(-2)).toMatchObject({ kind: 'reply', note: '会话页', actorName: 'lee' })

        expect((await post('triage', { workspaceUserId: lee.id, retriage: true })).status).toBe(403)
        store.bugReports.setTriage(filed.id, {
            classification: 'config_or_usage', severity: null, summary: 'vague', knownIssue: null, duplicateOf: null, by: 'model', at: 2, error: null
        })
        store.bugReports.addEvent(filed.id, { status: 'needs_human', actorName: '自动分诊' })
        const overruled = await post('triage', { workspaceUserId: kai.id, classification: 'dugong_bug', severity: 'S1' })
        const { report: after } = await overruled.json() as BugReportResponse
        expect(after.status).toBe('queued')
        expect(after.triage).toMatchObject({ classification: 'dugong_bug', severity: 'S1', by: 'admin', summary: 'vague' })

        const rerun = await post('triage', { workspaceUserId: kai.id, retriage: true })
        expect(rerun.status).toBe(200)
        expect(retriaged).toEqual([filed.id, filed.id])
        expect(store.bugReports.get(filed.id)?.triage).toBeNull()
    })

    it('includes admin triage/fix metadata only in admin list responses and fires onChanged on mutations', async () => {
        const { app, store, changedIds } = setup(['Kai'])
        const kai = store.workspaceUsers.create({ namespace: 'default', name: 'Kai', paths: ['/home/kai'] })
        const lee = store.workspaceUsers.create({ namespace: 'default', name: 'lee', paths: ['/home/lee'] })
        const h = await headers('default')

        const created = await app.request('/api/bug-reports', {
            method: 'POST', headers: h, body: JSON.stringify(report({ workspaceUserId: lee.id }))
        })
        const { report: filed } = await created.json() as BugReportResponse
        expect(changedIds).toContain(filed.id)

        store.bugReports.setTriage(filed.id, {
            classification: 'feature_request', severity: null, summary: 'Support LaTeX',
            knownIssue: null, duplicateOf: null, by: 'model', at: 1, error: null
        })
        store.bugReports.setFix(filed.id, {
            taskId: 't-fix', startedAt: 2, cannotReproduce: 0,
            pullRequestUrl: 'https://github.com/ykz9527/dugong/pull/99'
        })

        const reporterList = await (await app.request(`/api/bug-reports?workspaceUser=${lee.id}`, { headers: h })).json() as BugReportListResponse
        expect(reporterList.reports[0]?.triageClassification).toBeUndefined()
        expect(reporterList.reports[0]?.fixPullRequestUrl).toBeUndefined()

        const adminList = await (await app.request(`/api/bug-reports?scope=all&workspaceUser=${kai.id}`, { headers: h })).json() as BugReportListResponse
        expect(adminList.reports[0]).toMatchObject({
            triageClassification: 'feature_request',
            triageSummary: 'Support LaTeX',
            fixPullRequestUrl: 'https://github.com/ykz9527/dugong/pull/99'
        })
    })
})
