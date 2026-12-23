import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import type { BugReportListResponse, BugReportResponse, CreateBugReportRequest, DeployBugReportResponse, DeployInvestigateResponse, DeployRunResponse } from '@hapi/protocol'
import { BugFixService } from '../../bugReports/fixer'
import { LogRing } from '../../bugReports/logRing'
import type { BugReportUpdate } from '../../bugReports/notify'
import { DeployService } from '../../deploy/service'
import { Store } from '../../store'
import type { Session } from '../../sync/syncEngine'
import { createAuthMiddleware, type WebAppEnv } from '../middleware/auth'
import { createBugReportRoutes } from './bugReports'
import { resolveWorkspaceScope, sessionInScope, taskInScope } from './workspaceScope'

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

        store.bugReports.setFix(filed.id, { taskId: 'stale-task-id', startedAt: 1, cannotReproduce: 0, pullRequestUrl: null })
        const rerun = await post('triage', { workspaceUserId: kai.id, retriage: true })
        expect(rerun.status).toBe(200)
        expect(retriaged).toEqual([filed.id, filed.id])
        expect(store.bugReports.get(filed.id)?.triage).toBeNull()
        expect(store.bugReports.get(filed.id)?.fix).toBeNull()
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

    it('lets an admin start a feature task via start-task without leaking it into reporter or admin sidebars', async () => {
        const dataDir = mkdtempSync(join(tmpdir(), 'hapi-bug-reports-start-'))
        dirs.push(dataDir)
        const store = new Store(':memory:')
        const ring = new LogRing()
        const changedIds: string[] = []
        const fixer = new BugFixService({
            store,
            config: {
                repo: '/srv/dugong-bugfix',
                machineId: 'm-1',
                baseRef: 'origin/main',
                dailyLimit: 3,
                perReporterDaily: 2,
                timeoutMs: 90 * 60_000,
                flavor: 'agy',
                profiles: { S1: {}, S2: {}, S3: {} }
            },
            pickMachine: () => 'm-1',
            startTask: async (taskId) => {
                store.sessions.getOrCreateSession('sess-feature-1', { path: '/srv/dugong-bugfix-worktrees/feat-1', host: 'h' }, null, 'default', undefined, undefined, undefined, 'sess-feature-1')
                const run = store.tasks.startRun({ taskId, namespace: 'default', origin: 'user' })
                if (run.outcome !== 'started') throw new Error('expected started run')
                store.tasks.attachRunSession(run.run.id, 'sess-feature-1')
                return { ok: true }
            },
            stopTask: async () => {},
            sendToTask: async () => {},
            idleTurn: () => null,
            retireTask: async () => {},
            openPullRequest: async () => ({ ok: true, url: 'https://github.com/ykz9527/dugong/pull/101' }),
            onUpdated: () => {}
        })
        const app = new Hono<WebAppEnv>()
        app.use('*', createAuthMiddleware(JWT_SECRET))
        app.route('/api', createBugReportRoutes({
            store,
            getSyncEngine: () => null,
            dataDir,
            hubLabel: 'hub-a',
            admins: ['Kai'],
            ring,
            getFixer: () => fixer,
            onChanged: (r) => changedIds.push(r.id)
        }))
        app.get('/test-scope', (c) => {
            const scope = resolveWorkspaceScope(c, store, c.req.query('workspaceUser'))
            if (scope instanceof Response) return scope
            const task = store.tasks.get(c.req.query('taskId')!)!
            const session = {
                id: 'sess-feature-1',
                metadata: { path: '/srv/dugong-bugfix-worktrees/feat-1' }
            } as unknown as Session
            return c.json({
                taskVisible: taskInScope(task, scope),
                sessionVisible: sessionInScope(session, scope)
            })
        })

        const kai = store.workspaceUsers.create({ namespace: 'default', name: 'Kai', paths: ['/home/kai'] })
        const alice = store.workspaceUsers.create({ namespace: 'default', name: 'alice', paths: ['/home/alice'] })
        const auth = await headers('default')

        const created = await app.request('/api/bug-reports', {
            method: 'POST',
            headers: auth,
            body: JSON.stringify(report({ workspaceUserId: alice.id, text: '支持切换 agent 复制会话' }))
        })
        const { report: filed } = await created.json() as BugReportResponse
        store.bugReports.setTriage(filed.id, {
            classification: 'feature_request',
            severity: null,
            summary: '支持切换 agent 复制会话',
            knownIssue: null,
            duplicateOf: null,
            by: 'model',
            at: 2,
            error: null
        })
        store.bugReports.addEvent(filed.id, { status: 'needs_human', actorName: '自动分诊' })

        // Non-admin cannot start a report task.
        const forbidden = await app.request(`/api/bug-reports/${filed.id}/start-task`, {
            method: 'POST',
            headers: auth,
            body: JSON.stringify({ workspaceUserId: alice.id })
        })
        expect(forbidden.status).toBe(403)

        // Admin approves and starts it with one click.
        const started = await app.request(`/api/bug-reports/${filed.id}/start-task`, {
            method: 'POST',
            headers: auth,
            body: JSON.stringify({ workspaceUserId: kai.id })
        })
        expect(started.status).toBe(200)
        const { report: startedReport } = await started.json() as BugReportResponse
        expect(startedReport.status).toBe('fixing')
        expect(startedReport.fix?.taskId).toBeTruthy()
        expect(startedReport.fix?.sessionId).toBe('sess-feature-1')
        expect(changedIds.at(-1)).toBe(filed.id)

        // Internal fix cards stay out of both the reporter's and admin's sidebars
        // (reporters track progress in their own bug-report section instead of getting a duplicate task card).
        const taskId = startedReport.fix!.taskId
        const reporterScope = await (await app.request(`/test-scope?workspaceUser=${alice.id}&taskId=${taskId}`, { headers: auth })).json() as { taskVisible: boolean; sessionVisible: boolean }
        expect(reporterScope).toEqual({ taskVisible: false, sessionVisible: false })

        const adminScope = await (await app.request(`/test-scope?workspaceUser=${kai.id}&taskId=${taskId}`, { headers: auth })).json() as { taskVisible: boolean; sessionVisible: boolean }
        expect(adminScope).toEqual({ taskVisible: false, sessionVisible: false })
    })

    it('exposes fixPullRequestState and runs one-click merge+deploy via POST /bug-reports/:id/deploy', async () => {
        const dataDir = mkdtempSync(join(tmpdir(), 'hapi-bug-reports-deploy-'))
        dirs.push(dataDir)
        const store = new Store(':memory:')
        const ring = new LogRing()
        const launched: Array<{ runId: string; phase: string; autoDeploy?: boolean; force?: boolean }> = []
        const task = store.tasks.create({
            namespace: 'default',
            title: 'fix math',
            prompt: 'fix',
            workdir: '/srv/dugong-bugfix',
            spawn: { flavor: 'agy' },
            machineId: 'm-1'
        })
        store.tasks.setPullRequest(task.id, 'default', {
            url: 'https://github.com/ykz9527/dugong/pull/87',
            number: 87,
            state: 'open',
            title: 'fix: math',
            headBranch: 'bugfix-1',
            baseBranch: 'main',
            isDraft: false,
            mergeable: true,
            checks: 'passing',
            mergeCommitSha: null,
            checkedAt: 10
        })
        const deployer = new DeployService({
            store,
            refreshPull: async () => ({
                url: 'https://github.com/ykz9527/dugong/pull/87',
                number: 87,
                state: 'open',
                title: 'fix: math',
                headBranch: 'bugfix-1',
                baseBranch: 'main',
                isDraft: false,
                mergeable: true,
                checks: 'passing',
                mergeCommitSha: null,
                checkedAt: 10
            }),
            mergePull: async () => ({
                ok: true,
                pull: { url: 'https://github.com/ykz9527/dugong/pull/87', number: 87, mergeCommit: 'c'.repeat(40) }
            }),
            launch: async (runId, phase, options) => {
                launched.push({
                    runId,
                    phase,
                    ...(options?.autoDeploy ? { autoDeploy: true } : {}),
                    ...(options?.force ? { force: true } : {})
                })
                return { ok: true }
            },
            isRunning: async () => true,
            cleanup: async () => {},
            onReportUpdated: () => {},
            notifyAdmins: async () => {},
            sendToTask: async () => {},
            investigateFailure: async () => ({ ok: true, taskId: 'task-inv-1', sessionId: 'sess-inv-1' })
        })
        const app = new Hono<WebAppEnv>()
        app.use('*', createAuthMiddleware(JWT_SECRET))
        app.route('/api', createBugReportRoutes({
            store,
            getSyncEngine: () => null,
            dataDir,
            hubLabel: 'hub-a',
            admins: ['Kai'],
            ring,
            getDeployer: () => deployer
        }))
        const kai = store.workspaceUsers.create({ namespace: 'default', name: 'Kai', paths: ['/home/kai'] })
        const alice = store.workspaceUsers.create({ namespace: 'default', name: 'alice', paths: ['/home/alice'] })
        const auth = await headers('default')

        const rep = store.bugReports.create({
            namespace: 'default',
            sourceHub: 'hub-a',
            reporterId: alice.id,
            reporterName: 'alice',
            text: 'math formulas broken',
            sessionId: null,
            taskId: null,
            screenshots: [],
            context: {}
        })
        store.bugReports.setFix(rep.id, { taskId: task.id, startedAt: 1, cannotReproduce: 0, pullRequestUrl: 'https://github.com/ykz9527/dugong/pull/87' })
        store.bugReports.addEvent(rep.id, { status: 'awaiting_deploy', actorName: '自动修复' })

        const listRes = await app.request(`/api/bug-reports?workspaceUser=${kai.id}&scope=all`, { headers: auth })
        const listBody = await listRes.json() as BugReportListResponse
        expect(listBody.reports[0]?.fixPullRequestState).toBe('open')

        const forbidden = await app.request(`/api/bug-reports/${rep.id}/deploy`, {
            method: 'POST',
            headers: auth,
            body: JSON.stringify({ workspaceUserId: alice.id })
        })
        expect(forbidden.status).toBe(403)

        const ok = await app.request(`/api/bug-reports/${rep.id}/deploy`, {
            method: 'POST',
            headers: auth,
            body: JSON.stringify({ workspaceUserId: kai.id })
        })
        expect(ok.status).toBe(200)
        const body = await ok.json() as DeployBugReportResponse
        expect(body.run?.status).toBe('checking')
        expect(launched).toEqual([{ runId: body.run!.id, phase: 'check', autoDeploy: true }])

        // Force-confirming a ready run passes `force: true` through to the deploy phase.
        store.deployRuns.transition(body.run!.id, ['checking'], 'ready', '等了 30 分钟，还有 2 个会话在跑')
        const forced = await app.request(`/api/bug-reports/deploys/${body.run!.id}/confirm`, {
            method: 'POST',
            headers: auth,
            body: JSON.stringify({ workspaceUserId: kai.id, force: true })
        })
        expect(forced.status).toBe(200)
        expect(launched.at(-1)).toEqual({ runId: body.run!.id, phase: 'deploy', force: true })

        // Manually marking a report deployed settles and archives its linked fix card.
        store.tasks.move(task.id, 'default', 'review')
        const markDeployed = await app.request(`/api/bug-reports/${rep.id}/events`, {
            method: 'POST',
            headers: auth,
            body: JSON.stringify({ workspaceUserId: kai.id, status: 'deployed' })
        })
        expect(markDeployed.status).toBe(200)
        expect(store.tasks.get(task.id)?.column).toBe('done')
        expect(store.tasks.get(task.id)?.archivedAt).not.toBeNull()

        // Retry and investigate endpoints on a failed deploy run require admin and delegate to DeployService.
        store.deployRuns.transition(body.run!.id, ['deploying'], 'failed', 'bun run test 失败')
        const retryForbidden = await app.request(`/api/bug-reports/deploys/${body.run!.id}/retry`, {
            method: 'POST',
            headers: auth,
            body: JSON.stringify({ workspaceUserId: alice.id })
        })
        expect(retryForbidden.status).toBe(403)

        const invRes = await app.request(`/api/bug-reports/deploys/${body.run!.id}/investigate`, {
            method: 'POST',
            headers: auth,
            body: JSON.stringify({ workspaceUserId: kai.id })
        })
        expect(invRes.status).toBe(200)
        const invBody = await invRes.json() as DeployInvestigateResponse
        expect(invBody).toMatchObject({ taskId: 'task-inv-1', sessionId: 'sess-inv-1' })

        const retryRes = await app.request(`/api/bug-reports/deploys/${body.run!.id}/retry`, {
            method: 'POST',
            headers: auth,
            body: JSON.stringify({ workspaceUserId: kai.id })
        })
        expect(retryRes.status).toBe(200)
        const retryBody = await retryRes.json() as DeployRunResponse
        expect(retryBody.run.id).not.toBe(body.run!.id)
        expect(retryBody.run.status).toBe('checking')
    })
})
