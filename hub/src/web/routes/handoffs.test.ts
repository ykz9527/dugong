import { afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import type { TaskPullRequest } from '@hapi/protocol'
import { createConfiguration } from '../../configuration'
import { createPilot } from '../../pilot'
import { Store } from '../../store'
import type { SyncEvent } from '../../sync/syncEngine'
import type { TaskReviewService } from '../../sync/taskReview'
import type { DeployService } from '../../deploy/service'
import type { WebAppEnv } from '../middleware/auth'
import { createCliHandoffRoutes } from './cliHandoff'
import { createTasksRoutes } from './tasks'

// Minimal valid 1x1 PNG bytes.
const TINY_PNG = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
    'hex'
)

const tempDirs: string[] = []
function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'dugong-handoff-test-'))
    tempDirs.push(dir)
    return dir
}

beforeAll(async () => {
    const config = await createConfiguration()
    config._setCliApiToken('test-cli-token', 'env', false)
})

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir) rmSync(dir, { recursive: true, force: true })
    }
})

function buildHarness(options?: { pilotUsers?: string[]; deployRepoMatch?: boolean }) {
    const store = new Store(':memory:')
    const dataDir = makeTempDir()
    store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
    store.workspaceUsers.create({ namespace: 'default', name: 'other', paths: ['/home/other'] })
    const pilot = createPilot(store.workspaceUsers, options?.pilotUsers ?? ['kzz'])

    const published: SyncEvent[] = []
    const sentMessages: Array<{ sessionId: string; text: string; sentFrom: string }> = []
    const continuedTasks: Array<{ taskId: string; prompt?: string }> = []
    const deployChecks: Array<{ url: string; number: number; mergeCommit: string }> = []
    const reviewing = new Set<string>()
    let liveSessionActive = true

    const createTaskWithSession = (workdir: string, tag: string, pull?: TaskPullRequest) => {
        const session = store.sessions.getOrCreateSession(`tag-${tag}`, { path: workdir }, {}, 'default')
        const task = store.tasks.create({
            namespace: 'default',
            title: 'Ship handoff',
            prompt: 'Build handoff card',
            workdir,
            machineId: 'm-1',
            spawn: { flavor: 'codex' }
        })
        const started = store.tasks.startRun({
            taskId: task.id,
            namespace: 'default',
            origin: 'user',
            baseRef: 'main',
            baseCommit: '1111111',
            branch: 'feat/handoff',
            worktreePath: null
        })
        if (started.outcome !== 'started') throw new Error('startRun failed')
        store.tasks.attachRunSession(started.run.id, session.id)
        store.tasks.move(task.id, 'default', 'review')
        if (pull) store.tasks.setPullRequest(task.id, 'default', pull)
        return { task: store.tasks.get(task.id)!, sessionId: session.id }
    }

    const fakeReview = {
        mergePullRequest: async (taskId: string, namespace: string) => {
            const task = store.tasks.getByNamespace(taskId, namespace)
            const pull = task?.pullRequest as TaskPullRequest | null
            if (!pull) return { outcome: 'no-pull-request' as const, message: 'No PR' }
            const merged: TaskPullRequest = { ...pull, state: 'merged', mergeCommitSha: 'deadbeef12345678' }
            store.tasks.setPullRequest(taskId, namespace, merged)
            return { outcome: 'ok' as const, value: merged }
        }
    } as unknown as TaskReviewService

    const fakeDeployer = {
        matchesPullUrl: () => options?.deployRepoMatch === true,
        startCheckForPull: async (pull: { url: string; number: number; mergeCommit: string }) => {
            deployChecks.push(pull)
            return { ok: true as const, run: { id: 'deploy-run-1' } }
        }
    } as unknown as DeployService

    const apiApp = new Hono<WebAppEnv>()
    apiApp.use('*', async (c, next) => {
        c.set('namespace', 'default')
        c.set('userId', 1)
        await next()
    })
    apiApp.route('/', createTasksRoutes({
        store,
        dataDir,
        isReviewing: (id) => reviewing.has(id),
        getDeployer: () => fakeDeployer,
        publish: (event) => published.push(event),
        getSyncEngine: () => ({
            getSession: (id: string) => liveSessionActive ? { id, active: true } : { id, active: false },
            sendMessage: async (sessionId: string, payload: { text: string; sentFrom: string }) => {
                sentMessages.push({ sessionId, text: payload.text, sentFrom: payload.sentFrom })
            }
        } as never),
        getTaskOrchestrator: () => ({
            continueTask: async (taskId: string, _ns: string, opts: { prompt?: string }) => {
                continuedTasks.push({ taskId, prompt: opts.prompt })
                return { outcome: 'started' as const, sessionId: 'resumed-session' }
            }
        } as never),
        getTaskReview: () => fakeReview,
        getTaskWorktree: () => null
    }))

    // CLI handoff route uses cliAuth which validates against getConfiguration().cliApiToken;
    // set a deterministic test token for this process.
    process.env.CLI_API_TOKEN = 'test-cli-token'
    const cliApp = new Hono()
    cliApp.route('/cli', createCliHandoffRoutes({
        store,
        dataDir,
        pilot,
        isReviewing: (id) => reviewing.has(id),
        publish: (event) => published.push(event)
    }))

    return {
        store,
        dataDir,
        apiApp,
        cliApp,
        published,
        sentMessages,
        continuedTasks,
        deployChecks,
        reviewing,
        setLiveSessionActive: (active: boolean) => { liveSessionActive = active },
        createTaskWithSession
    }
}

describe('task handoffs end-to-end routes', () => {
    it('submits versioned handoffs with verified screenshots, blocks non-pilot cards, and serves assets', async () => {
        const h = buildHarness({ deployRepoMatch: true })
        const { task: pilotTask, sessionId: pilotSessionId } = h.createTaskWithSession('/home/kzz/dugong', 'sess-pilot', {
            url: 'https://github.com/ykz9527/dugong/pull/42',
            number: 42,
            state: 'open',
            title: 'Handoff',
            headBranch: 'feat/handoff',
            baseBranch: 'main',
            isDraft: false,
            mergeable: true,
            checks: 'passing',
            checkedAt: 1,
            headSha: 'aaaaaaa1111'
        })
        const { task: nonPilotTask, sessionId: otherSessionId } = h.createTaskWithSession('/home/other/app', 'sess-other')

        // Non-pilot task is rejected with 403.
        const denied = await h.cliApp.request('/cli/tasks/handoff', {
            method: 'POST',
            headers: { Authorization: 'Bearer test-cli-token', 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: otherSessionId, changes: ['changed x'] })
        })
        expect(denied.status).toBe(403)
        expect(h.store.taskHandoffs.list(nonPilotTask.id)).toEqual([])

        // Spoofed PNG magic bytes rejected with 400.
        const badPng = await h.cliApp.request('/cli/tasks/handoff', {
            method: 'POST',
            headers: { Authorization: 'Bearer test-cli-token', 'Content-Type': 'application/json' },
            body: JSON.stringify({
                sessionId: pilotSessionId,
                changes: ['added banner'],
                screenshots: [{ label: 'fake', mimeType: 'image/png', content: Buffer.from('not-a-png').toString('base64') }]
            })
        })
        expect(badPng.status).toBe(400)

        // Valid v1 submission with real PNG + checks + plain test evidence.
        const ok1 = await h.cliApp.request('/cli/tasks/handoff', {
            method: 'POST',
            headers: { Authorization: 'Bearer test-cli-token', 'Content-Type': 'application/json' },
            body: JSON.stringify({
                sessionId: pilotSessionId,
                headSha: 'aaaaaaa1111',
                changes: ['Added handoff banner', 'Added merge endpoint'],
                checks: [
                    { text: 'Banner shows 3 columns', status: 'pass' },
                    { text: 'Should non-pilot users see banner?', status: 'question' }
                ],
                evidence: [
                    { kind: 'test', label: 'hub tests (1850 passed)', passed: true, assetId: 'forged-id' }
                ],
                screenshots: [
                    { label: 'desktop-banner', summary: '/sessions/1', mimeType: 'image/png', content: TINY_PNG.toString('base64') }
                ]
            })
        })
        expect(ok1.status).toBe(201)
        const body1 = await ok1.json() as { handoff: { id: string; version: number; evidence: Array<{ kind: string; assetId?: string | null }> } }
        expect(body1.handoff.version).toBe(1)
        expect(body1.handoff.evidence).toHaveLength(2)
        const shot = body1.handoff.evidence.find((e) => e.kind === 'screenshot')
        const plain = body1.handoff.evidence.find((e) => e.kind === 'test')
        expect(shot?.assetId).toBeTruthy()
        expect(plain?.assetId).toBeNull()

        // Serve screenshot asset for owning task; reject cross-task lookup.
        const assetRes = await h.apiApp.request(`/tasks/${pilotTask.id}/handoffs/${body1.handoff.id}/assets/${shot!.assetId}`)
        expect(assetRes.status).toBe(200)
        expect(assetRes.headers.get('content-type')).toBe('image/png')
        expect(assetRes.headers.get('x-content-type-options')).toBe('nosniff')
        expect(Buffer.from(await assetRes.arrayBuffer())).toEqual(TINY_PNG)

        const crossTask = await h.apiApp.request(`/tasks/${nonPilotTask.id}/handoffs/${body1.handoff.id}/assets/${shot!.assetId}`)
        expect(crossTask.status).toBe(404)

        // Task list hydrates handoffSummary and autoReviewSummary (including pending reviewing state).
        h.reviewing.add(pilotTask.id)
        const listRes = await h.apiApp.request('/tasks')
        expect(listRes.status).toBe(200)
        const listBody = await listRes.json() as { tasks: Array<{ id: string; handoffSummary?: unknown; autoReviewSummary?: unknown }> }
        const pilotRow = listBody.tasks.find((t) => t.id === pilotTask.id)
        expect(pilotRow?.handoffSummary).toEqual({
            version: 1,
            evidenceCount: 2,
            questionCount: 1,
            decision: null
        })
        expect(pilotRow?.autoReviewSummary).toEqual({
            headSha: null,
            outcome: null,
            majors: 0,
            minors: 0,
            pending: true
        })

        // GET /tasks/:id/handoffs reports deployAvailable=true.
        const handoffsRes = await h.apiApp.request(`/tasks/${pilotTask.id}/handoffs`)
        expect(handoffsRes.status).toBe(200)
        const handoffsBody = await handoffsRes.json() as { handoffs: unknown[]; deployAvailable: boolean }
        expect(handoffsBody.handoffs).toHaveLength(1)
        expect(handoffsBody.deployAvailable).toBe(true)
    })

    it('handles accept, reject (live & inactive resume), and merge+deploy actions', async () => {
        const h = buildHarness({ deployRepoMatch: true })
        const { task } = h.createTaskWithSession('/home/kzz/dugong', 'sess-1', {
            url: 'https://github.com/ykz9527/dugong/pull/42',
            number: 42,
            state: 'open',
            title: 'Handoff',
            headBranch: 'feat/handoff',
            baseBranch: 'main',
            isDraft: false,
            mergeable: true,
            checks: 'passing',
            checkedAt: 1,
            headSha: 'aaaaaaa1111'
        })
        h.store.taskHandoffs.create({
            taskId: task.id,
            changes: ['v1'],
            checks: [],
            evidence: []
        })

        // Reject delivers feedback to active session, marks v1 rejected, moves to running.
        const rejectRes = await h.apiApp.request(`/tasks/${task.id}/handoff/reject`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: '请补一张窄屏截图' })
        })
        expect(rejectRes.status).toBe(200)
        expect(h.sentMessages).toHaveLength(1)
        expect(h.sentMessages[0].text).toContain('请补一张窄屏截图')
        expect(h.store.taskHandoffs.latest(task.id)?.decision).toBe('rejected')
        expect(h.store.tasks.get(task.id)?.column).toBe('running')

        // Inactive session falls back to orchestrator.continueTask on reject.
        h.setLiveSessionActive(false)
        h.store.tasks.move(task.id, 'default', 'review')
        h.store.taskHandoffs.create({ taskId: task.id, changes: ['v2'], checks: [], evidence: [] })
        const rejectInactive = await h.apiApp.request(`/tasks/${task.id}/handoff/reject`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: '还缺深色模式检查' })
        })
        expect(rejectInactive.status).toBe(200)
        expect(h.continuedTasks).toHaveLength(1)
        expect(h.continuedTasks[0].prompt).toContain('还缺深色模式检查')

        // Merge + deploy merges PR, marks handoff merged, moves to done, starts deploy check.
        h.store.tasks.move(task.id, 'default', 'review')
        h.store.taskHandoffs.create({ taskId: task.id, changes: ['v3'], checks: [], evidence: [] })
        const mergeRes = await h.apiApp.request(`/tasks/${task.id}/handoff/merge`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ method: 'squash', deploy: true })
        })
        expect(mergeRes.status).toBe(200)
        const mergeBody = await mergeRes.json() as { pullRequest: TaskPullRequest; deploy: { started: boolean; runId?: string } }
        expect(mergeBody.pullRequest.state).toBe('merged')
        expect(mergeBody.deploy).toEqual({ started: true, runId: 'deploy-run-1' })
        expect(h.deployChecks).toHaveLength(1)
        expect(h.store.taskHandoffs.latest(task.id)?.decision).toBe('merged')
        expect(h.store.tasks.get(task.id)?.column).toBe('done')

        // Accept moves a second task to done without touching PR.
        const { task: docTask } = h.createTaskWithSession('/home/kzz/notes', 'sess-2')
        h.store.taskHandoffs.create({ taskId: docTask.id, changes: ['Updated docs'], checks: [], evidence: [] })
        const acceptRes = await h.apiApp.request(`/tasks/${docTask.id}/handoff/accept`, { method: 'POST' })
        expect(acceptRes.status).toBe(200)
        expect(h.store.taskHandoffs.latest(docTask.id)?.decision).toBe('accepted')
        expect(h.store.tasks.get(docTask.id)?.column).toBe('done')
    })

    it('returns conversation cards to review (not done) after merge or accept, and allows switching kind while live', async () => {
        const h = buildHarness({ deployRepoMatch: true })
        const { task } = h.createTaskWithSession('/home/kzz/dugong', 'sess-conv-1', {
            url: 'https://github.com/ykz9527/dugong/pull/43',
            number: 43,
            state: 'open',
            title: 'Ongoing round 1',
            headBranch: 'feat/r1',
            baseBranch: 'main',
            isDraft: false,
            mergeable: true,
            checks: 'passing',
            checkedAt: 1,
            headSha: 'bbbbbbb2222'
        })

        // Switching kind via PATCH /tasks/:id works even while an active run exists.
        const patchRes = await h.apiApp.request(`/tasks/${task.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kind: 'conversation' })
        })
        expect(patchRes.status).toBe(200)
        expect((h.store.tasks.get(task.id)?.spawn as { kind?: string }).kind).toBe('conversation')

        h.store.taskHandoffs.create({ taskId: task.id, changes: ['round 1'], checks: [], evidence: [] })
        const mergeRes = await h.apiApp.request(`/tasks/${task.id}/handoff/merge`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ method: 'squash', deploy: false })
        })
        expect(mergeRes.status).toBe(200)
        expect(h.store.taskHandoffs.latest(task.id)?.decision).toBe('merged')
        expect(h.store.tasks.get(task.id)?.column).toBe('review')

        // Accept on a conversation card also returns to review rather than done.
        h.store.taskHandoffs.create({ taskId: task.id, changes: ['round 2'], checks: [], evidence: [] })
        const acceptRes = await h.apiApp.request(`/tasks/${task.id}/handoff/accept`, { method: 'POST' })
        expect(acceptRes.status).toBe(200)
        expect(h.store.taskHandoffs.latest(task.id)?.decision).toBe('accepted')
        expect(h.store.tasks.get(task.id)?.column).toBe('review')
    })

    it('rejects duplicate/conflicting decisions on already-decided handoffs, preserves history, and allows deciding newer versions', async () => {
        const h = buildHarness({ deployRepoMatch: false })
        const { task } = h.createTaskWithSession('/home/kzz/dugong', 'sess-idempotent')
        const v1 = h.store.taskHandoffs.create({
            taskId: task.id,
            changes: ['v1 changes'],
            checks: [{ text: 'Ready?', status: 'question' }],
            evidence: []
        })

        // First rejection succeeds.
        const firstReject = await h.apiApp.request(`/tasks/${task.id}/handoff/reject`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: '后续再说' })
        })
        expect(firstReject.status).toBe(200)
        expect(h.sentMessages).toHaveLength(1)
        const rejectedSnapshot = h.store.taskHandoffs.get(v1.id)
        expect(rejectedSnapshot?.decision).toBe('rejected')
        expect(rejectedSnapshot?.decisionNote).toBe('后续再说')

        // Agent returns to review without submitting v2.
        h.store.tasks.move(task.id, 'default', 'review')

        // Repeating reject on already-rejected v1 is blocked with 409 without sending another message or mutating v1.
        const dupReject = await h.apiApp.request(`/tasks/${task.id}/handoff/reject`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: '重复打回' })
        })
        expect(dupReject.status).toBe(409)
        expect(await dupReject.json()).toMatchObject({
            code: 'handoff_already_decided',
            decision: 'rejected',
            version: 1
        })
        expect(h.sentMessages).toHaveLength(1)
        expect(h.store.tasks.get(task.id)?.column).toBe('review')
        expect(h.store.taskHandoffs.get(v1.id)?.decisionNote).toBe('后续再说')
        expect(h.store.taskHandoffs.get(v1.id)?.decidedAt).toBe(rejectedSnapshot?.decidedAt)

        // Accepting an already-rejected v1 is also blocked with 409 and does not move the task to done.
        const acceptRejected = await h.apiApp.request(`/tasks/${task.id}/handoff/accept`, { method: 'POST' })
        expect(acceptRejected.status).toBe(409)
        expect(await acceptRejected.json()).toMatchObject({
            code: 'handoff_already_decided',
            decision: 'rejected',
            version: 1
        })
        expect(h.store.tasks.get(task.id)?.column).toBe('review')
        expect(h.store.taskHandoffs.get(v1.id)?.decision).toBe('rejected')

        // Once the agent submits v2, accept succeeds on v2 and v1 history remains intact.
        const v2 = h.store.taskHandoffs.create({
            taskId: task.id,
            changes: ['v2 changes'],
            checks: [{ text: 'Verified', status: 'pass' }],
            evidence: []
        })
        const acceptV2 = await h.apiApp.request(`/tasks/${task.id}/handoff/accept`, { method: 'POST' })
        expect(acceptV2.status).toBe(200)
        expect(h.store.taskHandoffs.get(v2.id)?.decision).toBe('accepted')
        expect(h.store.taskHandoffs.get(v1.id)?.decision).toBe('rejected')
        expect(h.store.taskHandoffs.get(v1.id)?.decisionNote).toBe('后续再说')

        // Duplicate accept and reject on already-accepted v2 are both rejected with 409.
        const dupAccept = await h.apiApp.request(`/tasks/${task.id}/handoff/accept`, { method: 'POST' })
        expect(dupAccept.status).toBe(409)
        expect(await dupAccept.json()).toMatchObject({
            code: 'handoff_already_decided',
            decision: 'accepted',
            version: 2
        })
        const rejectAccepted = await h.apiApp.request(`/tasks/${task.id}/handoff/reject`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: '反悔了' })
        })
        expect(rejectAccepted.status).toBe(409)
        expect(h.sentMessages).toHaveLength(1)
        expect(h.store.taskHandoffs.get(v2.id)?.decision).toBe('accepted')

        // GET /tasks/:id/handoffs still returns full history (v2 accepted + v1 rejected with note).
        const historyRes = await h.apiApp.request(`/tasks/${task.id}/handoffs`)
        expect(historyRes.status).toBe(200)
        const historyBody = await historyRes.json() as { handoffs: Array<{ version: number; decision: string | null; decisionNote: string | null }> }
        expect(historyBody.handoffs.map((item) => [item.version, item.decision, item.decisionNote])).toEqual([
            [2, 'accepted', null],
            [1, 'rejected', '后续再说']
        ])
    })

    it('preserves a rejected handoff decision when merging an open PR directly, while upgrading accepted to merged', async () => {
        const h = buildHarness({ deployRepoMatch: false })
        const pull: TaskPullRequest = {
            url: 'https://github.com/ykz9527/dugong/pull/88',
            number: 88,
            state: 'open',
            title: 'PR with rejected handoff',
            headBranch: 'feat/pr-88',
            baseBranch: 'main',
            isDraft: false,
            mergeable: true,
            checks: 'passing',
            checkedAt: 1,
            headSha: 'ccccccc3333'
        }
        const { task: rejectedTask } = h.createTaskWithSession('/home/kzz/dugong', 'sess-pr-rej', pull)
        const rejHandoff = h.store.taskHandoffs.create({ taskId: rejectedTask.id, changes: ['v1'], checks: [], evidence: [] })
        h.store.taskHandoffs.decide(rejHandoff.id, 'rejected', '先别合并旧版')

        const mergeRejectedRes = await h.apiApp.request(`/tasks/${rejectedTask.id}/handoff/merge`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ method: 'squash', deploy: false })
        })
        expect(mergeRejectedRes.status).toBe(200)
        expect(h.store.taskHandoffs.get(rejHandoff.id)?.decision).toBe('rejected')
        expect(h.store.taskHandoffs.get(rejHandoff.id)?.decisionNote).toBe('先别合并旧版')
        expect(h.store.tasks.get(rejectedTask.id)?.column).toBe('done')

        // Merging a PR whose handoff was accepted-only still upgrades decision from accepted -> merged.
        const { task: acceptedTask } = h.createTaskWithSession('/home/kzz/dugong', 'sess-pr-acc', { ...pull, number: 89 })
        const accHandoff = h.store.taskHandoffs.create({ taskId: acceptedTask.id, changes: ['v1'], checks: [], evidence: [] })
        const accRes = await h.apiApp.request(`/tasks/${acceptedTask.id}/handoff/accept`, { method: 'POST' })
        expect(accRes.status).toBe(200)
        expect(h.store.taskHandoffs.get(accHandoff.id)?.decision).toBe('accepted')

        const mergeAcceptedRes = await h.apiApp.request(`/tasks/${acceptedTask.id}/handoff/merge`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ method: 'squash', deploy: false })
        })
        expect(mergeAcceptedRes.status).toBe(200)
        expect(h.store.taskHandoffs.get(accHandoff.id)?.decision).toBe('merged')
    })
})
