import { afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { CREATABLE_AGENT_FLAVORS, HUB_DOMAIN_EVENT, type AutoSavedMemorySummary, type TaskPullRequest } from '@hapi/protocol'
import { createConfiguration } from '../../configuration'
import { createPilot } from '../../pilot'
import { Store } from '../../store'
import { HubEventRouter } from '../../sync/hubEventRouter'
import type { SyncEvent } from '../../sync/syncEngine'
import { TaskOrchestrator } from '../../sync/taskOrchestrator'
import type { TaskReviewService } from '../../sync/taskReview'
import type { TaskWorktreeService, WorktreeProbeResult } from '../../sync/taskWorktree'
import { buildTaskMemoryIndex } from '../../tasks/taskMemories'
import type { DeployService } from '../../deploy/service'
import type { WebAppEnv } from '../middleware/auth'
import { createAssistantRoutes } from './assistant'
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

function buildHarness(options?: {
    pilotUsers?: string[]
    deployRepoMatch?: boolean
    deployQueuedMessage?: string
    probeWorktree?: () => Promise<WorktreeProbeResult>
}) {
    const store = new Store(':memory:')
    const dataDir = makeTempDir()
    store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
    store.workspaceUsers.create({ namespace: 'default', name: 'other', paths: ['/home/other'] })
    const pilot = createPilot(store.workspaceUsers, options?.pilotUsers ?? ['kzz'])

    const published: SyncEvent[] = []
    const sentMessages: Array<{ sessionId: string; text: string; sentFrom: string }> = []
    const continuedTasks: Array<{ taskId: string; prompt?: string }> = []
    const retiredTasks: string[] = []
    const probedWorktrees: string[] = []
    const deployChecks: Array<{ url: string; number: number; mergeCommit: string }> = []
    const reviewing = new Set<string>()
    let liveSessionActive = true
    let probeImpl: () => Promise<WorktreeProbeResult> = options?.probeWorktree ?? (async () => ({ outcome: 'clean' }))

    const createTaskWithSession = (
        workdir: string,
        tag: string,
        pull?: TaskPullRequest,
        extra?: { worktreePath?: string | null }
    ) => {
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
            worktreePath: extra?.worktreePath ?? null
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
            if (options?.deployQueuedMessage) {
                return { ok: true as const, queued: true as const, pendingCount: 1, message: options.deployQueuedMessage }
            }
            return { ok: true as const, run: { id: 'deploy-run-1' } }
        }
    } as unknown as DeployService

    const fakeWorktree = {
        probe: async (row: { id: string; worktreePath: string | null }) => {
            if (!row.worktreePath) return { outcome: 'skipped' as const, reason: 'no-worktree' as const }
            probedWorktrees.push(row.id)
            return await probeImpl()
        }
    } as unknown as TaskWorktreeService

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
            },
            retireSession: async (row: { id: string }) => {
                retiredTasks.push(row.id)
                return 'stopped' as const
            }
        } as never),
        getTaskReview: () => fakeReview,
        getTaskWorktree: () => fakeWorktree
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
        retiredTasks,
        probedWorktrees,
        deployChecks,
        reviewing,
        setLiveSessionActive: (active: boolean) => { liveSessionActive = active },
        setProbeImpl: (fn: () => Promise<WorktreeProbeResult>) => { probeImpl = fn },
        createTaskWithSession
    }
}

describe('task handoffs end-to-end routes', () => {
    it('submits versioned handoffs with verified screenshots for any active task and serves assets', async () => {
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
        const { task: otherTask, sessionId: otherSessionId } = h.createTaskWithSession('/home/other/app', 'sess-other')

        // Regular member task is also allowed to submit handoffs by default.
        const regularOk = await h.cliApp.request('/cli/tasks/handoff', {
            method: 'POST',
            headers: { Authorization: 'Bearer test-cli-token', 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: otherSessionId, changes: ['changed x'] })
        })
        expect(regularOk.status).toBe(201)
        expect(h.store.taskHandoffs.list(otherTask.id)).toHaveLength(1)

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

        const crossTask = await h.apiApp.request(`/tasks/${otherTask.id}/handoffs/${body1.handoff.id}/assets/${shot!.assetId}`)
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
            decision: null,
            summary: 'Added handoff banner · Added merge endpoint'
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
        expect(h.store.tasks.get(task.id)?.lastRunStatus).toBe('succeeded')
        expect(h.store.tasks.getActiveRun(task.id)).toBeNull()

        // Accept moves a second task to done without touching PR.
        const { task: docTask } = h.createTaskWithSession('/home/kzz/notes', 'sess-2')
        h.store.taskHandoffs.create({ taskId: docTask.id, changes: ['Updated docs'], checks: [], evidence: [] })
        const acceptRes = await h.apiApp.request(`/tasks/${docTask.id}/handoff/accept`, { method: 'POST' })
        expect(acceptRes.status).toBe(200)
        expect(h.store.taskHandoffs.latest(docTask.id)?.decision).toBe('accepted')
        expect(h.store.tasks.get(docTask.id)?.column).toBe('done')
        expect(h.store.tasks.get(docTask.id)?.lastRunStatus).toBe('succeeded')
        expect(h.store.tasks.getActiveRun(docTask.id)).toBeNull()
    })

    it('returns deploy.queued without error when startCheckForPull queues a PR behind a busy deploy', async () => {
        const queuedMessage = '当前部署正在进行（#36，上线观测中），已加入待部署队列，结束后将自动合并补查'
        const h = buildHarness({ deployRepoMatch: true, deployQueuedMessage: queuedMessage })
        const { task } = h.createTaskWithSession('/home/kzz/dugong', 'sess-queued', {
            url: 'https://github.com/ykz9527/dugong/pull/88',
            number: 88,
            state: 'open',
            title: 'queued fix',
            headBranch: 'fix/queued',
            baseBranch: 'main',
            isDraft: false,
            mergeable: true,
            checks: 'passing',
            mergeCommitSha: null,
            checkedAt: Date.now()
        })
        h.store.taskHandoffs.create({ taskId: task.id, changes: ['fix'], checks: [], evidence: [] })
        const mergeRes = await h.apiApp.request(`/tasks/${task.id}/handoff/merge`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ method: 'squash', deploy: true })
        })
        expect(mergeRes.status).toBe(200)
        const body = await mergeRes.json() as { deploy: { started: boolean; queued?: boolean; message?: string; error?: string } }
        expect(body.deploy).toEqual({ started: false, queued: true, message: queuedMessage })
        expect(h.deployChecks).toHaveLength(1)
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

    it('blocks accept/reject with 409 when a pending handoff was superseded by direct user chat, allows v2, and preserves rejected on explicit reject', async () => {
        const store = new Store(':memory:')
        const dataDir = makeTempDir()
        store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const pilot = createPilot(store.workspaceUsers, ['kzz'])

        const listeners: Array<(event: SyncEvent) => void> = []
        const emit = (event: SyncEvent) => {
            for (const listener of listeners) listener(event)
        }
        let sessionActive = true
        let sessionThinking = false
        const published: SyncEvent[] = []
        const sentPayloads: Array<{ sessionId: string; text: string; sentFrom?: string; handoffAction?: string }> = []

        const dispatchMessage = async (
            sessionId: string,
            payload: { text: string; sentFrom?: string; handoffAction?: 'reject' }
        ) => {
            sentPayloads.push({ sessionId, ...payload })
            const msg = store.messages.addMessage(
                sessionId,
                {
                    role: 'user',
                    content: { type: 'text', text: payload.text },
                    meta: {
                        sentFrom: payload.sentFrom ?? 'webapp',
                        ...(payload.handoffAction ? { handoffAction: payload.handoffAction } : {})
                    }
                },
                `local-${sentPayloads.length}`
            )
            emit({
                type: 'message-received',
                sessionId,
                message: {
                    id: msg.id,
                    seq: msg.seq,
                    localId: msg.localId,
                    content: msg.content,
                    createdAt: msg.createdAt,
                    invokedAt: msg.invokedAt,
                    scheduledAt: msg.scheduledAt
                }
            })
        }

        const orchestrator = new TaskOrchestrator({
            store,
            getSession: (id) => ({ id, namespace: 'default', active: sessionActive, thinking: sessionThinking }),
            spawnSession: async () => ({ type: 'error', message: 'unused' }),
            reopenSession: async (id) => {
                sessionActive = true
                return { type: 'success', sessionId: id }
            },
            sendMessage: async (sessionId, text, opts) => {
                await dispatchMessage(sessionId, { text, sentFrom: 'webapp', handoffAction: opts?.handoffAction })
            },
            subscribe: (listener) => {
                listeners.push(listener)
                return () => {
                    const idx = listeners.indexOf(listener)
                    if (idx >= 0) listeners.splice(idx, 1)
                }
            },
            onTaskChanged: (row) => {
                published.push({ type: 'task-updated', taskId: row.id, namespace: row.namespace, data: row })
            },
            reattachWindowMs: 0,
            logger: { error: () => {} }
        })
        orchestrator.start()

        try {
            const fakeReview = {
                mergePullRequest: async (taskId: string, namespace: string) => {
                    const row = store.tasks.getByNamespace(taskId, namespace)
                    const pull = row?.pullRequest as TaskPullRequest | null
                    if (!pull) return { outcome: 'no-pull-request' as const, message: 'No PR' }
                    const merged: TaskPullRequest = { ...pull, state: 'merged', mergeCommitSha: 'deadbeef' }
                    store.tasks.setPullRequest(taskId, namespace, merged)
                    return { outcome: 'ok' as const, value: merged }
                }
            } as unknown as TaskReviewService

            const apiApp = new Hono<WebAppEnv>()
            apiApp.use('*', async (c, next) => {
                c.set('namespace', 'default')
                c.set('userId', 1)
                await next()
            })
            apiApp.route('/', createTasksRoutes({
                store,
                dataDir,
                publish: (event) => published.push(event),
                getSyncEngine: () => ({
                    getSession: (id: string) => ({ id, active: sessionActive }),
                    sendMessage: dispatchMessage
                } as never),
                getTaskOrchestrator: () => orchestrator,
                getTaskReview: () => fakeReview,
                getTaskWorktree: () => null
            }))

            process.env.CLI_API_TOKEN = 'test-cli-token'
            const cliApp = new Hono()
            cliApp.route('/cli', createCliHandoffRoutes({
                store,
                dataDir,
                pilot,
                publish: (event) => published.push(event)
            }))

            const session = store.sessions.getOrCreateSession('tag-ppt-e2e', { path: '/home/kzz/ppt' }, {}, 'default')
            const task = store.tasks.create({
                namespace: 'default',
                title: 'PPT 制作任务',
                prompt: '制作 12 页母库',
                workdir: '/home/kzz/ppt',
                machineId: 'm-1',
                spawn: { flavor: 'claude', kind: 'conversation' }
            })
            const run = store.tasks.startRun({ taskId: task.id, namespace: 'default', origin: 'user', sessionId: session.id, column: 'review' })
            if (run.outcome !== 'started') throw new Error('startRun failed')
            store.tasks.finishRun(run.run.id, { status: 'succeeded', column: 'review' })

            // 1. Agent submits v1 handoff.
            const submitV1 = await cliApp.request('/cli/tasks/handoff', {
                method: 'POST',
                headers: { Authorization: 'Bearer test-cli-token', 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sessionId: session.id,
                    changes: ['V1 12 页母库'],
                    checks: [{ text: '方案 A 还是 B？', status: 'question' }],
                    evidence: []
                })
            })
            expect(submitV1.status).toBe(201)
            const v1Id = ((await submitV1.json()) as { handoff: { id: string } }).handoff.id

            // 2. User directly writes feedback in chat instead of clicking Reject.
            await dispatchMessage(session.id, { text: '重做 V2：去大黑块、改为双色', sentFrom: 'webapp' })
            expect(store.taskHandoffs.get(v1Id)?.decision).toBe('superseded')

            // Agent does V2 sample slides without submitting a new handoff, returns to review.
            sessionThinking = true
            emit({ type: 'session-updated', sessionId: session.id })
            expect(store.tasks.get(task.id)?.column).toBe('running')
            sessionThinking = false
            emit({ type: 'session-updated', sessionId: session.id })
            expect(store.tasks.get(task.id)?.column).toBe('review')

            // GET /tasks hydrates handoffSummary.decision === 'superseded'.
            const listRes = await apiApp.request('/tasks')
            const listBody = await listRes.json() as { tasks: Array<{ id: string; handoffSummary?: { version: number; decision: string | null } }> }
            expect(listBody.tasks.find((item) => item.id === task.id)?.handoffSummary).toMatchObject({
                version: 1,
                decision: 'superseded'
            })

            // Accepting or rejecting superseded v1 is refused with 409 handoff_already_decided.
            const acceptStale = await apiApp.request(`/tasks/${task.id}/handoff/accept`, { method: 'POST' })
            expect(acceptStale.status).toBe(409)
            expect(await acceptStale.json()).toMatchObject({
                code: 'handoff_already_decided',
                decision: 'superseded',
                version: 1
            })
            const rejectStale = await apiApp.request(`/tasks/${task.id}/handoff/reject`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ reason: '旧卡片不应再被打回' })
            })
            expect(rejectStale.status).toBe(409)
            expect(await rejectStale.json()).toMatchObject({
                code: 'handoff_already_decided',
                decision: 'superseded',
                version: 1
            })

            // 3. Agent submits v2 -> explicit Reject on live session marks v2 `rejected` (NOT superseded) with reason intact.
            const submitV2 = await cliApp.request('/cli/tasks/handoff', {
                method: 'POST',
                headers: { Authorization: 'Bearer test-cli-token', 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sessionId: session.id,
                    changes: ['V2 双色样板'],
                    checks: [{ text: '双色对齐', status: 'pass' }],
                    evidence: []
                })
            })
            expect(submitV2.status).toBe(201)
            const v2Id = ((await submitV2.json()) as { handoff: { id: string } }).handoff.id

            const rejectV2 = await apiApp.request(`/tasks/${task.id}/handoff/reject`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ reason: '字号再放大一档' })
            })
            expect(rejectV2.status).toBe(200)
            expect(store.taskHandoffs.get(v2Id)?.decision).toBe('rejected')
            expect(store.taskHandoffs.get(v2Id)?.decisionNote).toBe('字号再放大一档')

            // 4. Agent submits v3 while session is inactive -> explicit Reject via continueTask also marks v3 `rejected` (NOT superseded).
            sessionActive = false
            const submitV3 = await cliApp.request('/cli/tasks/handoff', {
                method: 'POST',
                headers: { Authorization: 'Bearer test-cli-token', 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sessionId: session.id,
                    changes: ['V3 调整字号'],
                    checks: [],
                    evidence: []
                })
            })
            expect(submitV3.status).toBe(201)
            const v3Id = ((await submitV3.json()) as { handoff: { id: string } }).handoff.id
            const rejectV3 = await apiApp.request(`/tasks/${task.id}/handoff/reject`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ reason: '再补一页封面' })
            })
            expect(rejectV3.status).toBe(200)
            expect(store.taskHandoffs.get(v3Id)?.decision).toBe('rejected')
            expect(store.taskHandoffs.get(v3Id)?.decisionNote).toBe('再补一页封面')

            // 5. Agent submits v4 -> Accept succeeds while v1(superseded), v2(rejected), v3(rejected) history stay intact.
            const submitV4 = await cliApp.request('/cli/tasks/handoff', {
                method: 'POST',
                headers: { Authorization: 'Bearer test-cli-token', 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sessionId: session.id,
                    changes: ['V4 终版'],
                    checks: [{ text: '验收通过', status: 'pass' }],
                    evidence: []
                })
            })
            expect(submitV4.status).toBe(201)
            const acceptV4 = await apiApp.request(`/tasks/${task.id}/handoff/accept`, { method: 'POST' })
            expect(acceptV4.status).toBe(200)

            const historyRes = await apiApp.request(`/tasks/${task.id}/handoffs`)
            const historyBody = await historyRes.json() as { handoffs: Array<{ version: number; decision: string | null; decisionNote: string | null }> }
            expect(historyBody.handoffs.map((item) => [item.version, item.decision, item.decisionNote])).toEqual([
                [4, 'accepted', null],
                [3, 'rejected', '再补一页封面'],
                [2, 'rejected', '字号再放大一档'],
                [1, 'superseded', null]
            ])

            // 6. Merging an open PR whose latest handoff is superseded succeeds and preserves `superseded`.
            const prSession = store.sessions.getOrCreateSession('tag-pr-sup', { path: '/home/kzz/dugong' }, {}, 'default')
            const prTask = store.tasks.create({
                namespace: 'default',
                title: 'PR with superseded handoff',
                prompt: 'fix',
                workdir: '/home/kzz/dugong',
                machineId: 'm-1',
                spawn: { flavor: 'codex' }
            })
            store.tasks.startRun({ taskId: prTask.id, namespace: 'default', origin: 'user', sessionId: prSession.id, column: 'review' })
            store.tasks.setPullRequest(prTask.id, 'default', {
                url: 'https://github.com/ykz9527/dugong/pull/99',
                number: 99,
                state: 'open',
                title: 'PR 99',
                headBranch: 'feat/99',
                baseBranch: 'main',
                isDraft: false,
                mergeable: true,
                checks: 'passing',
                checkedAt: 1,
                headSha: 'abc1234'
            })
            const prHandoff = store.taskHandoffs.create({ taskId: prTask.id, changes: ['v1'], checks: [], evidence: [] })
            store.taskHandoffs.supersedePending(prTask.id)

            const mergeSupRes = await apiApp.request(`/tasks/${prTask.id}/handoff/merge`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ method: 'squash', deploy: false })
            })
            expect(mergeSupRes.status).toBe(200)
            expect(store.taskHandoffs.get(prHandoff.id)?.decision).toBe('superseded')
            expect(store.tasks.get(prTask.id)?.column).toBe('done')
            expect(store.tasks.get(prTask.id)?.archivedAt).not.toBeNull()
        } finally {
            orchestrator.stop()
            store.close()
        }
    })

    it('auto-closes ordinary tasks on accept/merge by default, guards dirty worktrees without 409, and honors autoClose: false and conversation kind', async () => {
        const h = buildHarness({ deployRepoMatch: false })

        // 1. Default accept on clean worktree retires session, pauses schedule, auto-archives, and broadcasts task-updated.
        const { task: cleanTask } = h.createTaskWithSession('/home/kzz/dugong', 'sess-clean', undefined, {
            worktreePath: '/home/kzz/dugong-wt-clean'
        })
        h.store.taskSchedules.upsert({
            taskId: cleanTask.id,
            namespace: 'default',
            cron: '0 9 * * *',
            tz: 'UTC',
            catchup: false,
            overlap: 'skip',
            sessionMode: 'fresh',
            maxRunMs: 3_600_000,
            nextRunAt: Date.now() + 60_000
        })
        const cleanAcceptRes = await h.apiApp.request(`/tasks/${cleanTask.id}/handoff/accept`, { method: 'POST' })
        expect(cleanAcceptRes.status).toBe(200)
        const cleanAcceptBody = await cleanAcceptRes.json() as {
            task: { column: string; archivedAt: number | null }
            autoArchived: boolean
            archiveSkipped?: unknown
        }
        expect(cleanAcceptBody.autoArchived).toBe(true)
        expect(cleanAcceptBody.archiveSkipped).toBeUndefined()
        expect(cleanAcceptBody.task.column).toBe('done')
        expect(cleanAcceptBody.task.archivedAt).not.toBeNull()
        expect(h.retiredTasks).toContain(cleanTask.id)
        expect(h.probedWorktrees).toContain(cleanTask.id)
        expect(h.store.taskSchedules.get(cleanTask.id)?.enabled).toBe(false)
        expect(h.published.at(-1)).toMatchObject({
            type: 'task-updated',
            taskId: cleanTask.id,
            data: expect.objectContaining({ column: 'done', archivedAt: cleanAcceptBody.task.archivedAt })
        })

        // 2. Dirty independent worktree returns 200 with archiveSkipped and keeps task done & unarchived.
        h.setProbeImpl(async () => ({ outcome: 'dirty', changedFiles: 4 }))
        const { task: dirtyAcceptTask } = h.createTaskWithSession('/home/kzz/dugong', 'sess-dirty-acc', undefined, {
            worktreePath: '/home/kzz/dugong-wt-dirty-1'
        })
        const dirtyAcceptRes = await h.apiApp.request(`/tasks/${dirtyAcceptTask.id}/handoff/accept`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ autoClose: true })
        })
        expect(dirtyAcceptRes.status).toBe(200)
        const dirtyAcceptBody = await dirtyAcceptRes.json() as {
            task: { column: string; archivedAt: number | null }
            autoArchived: boolean
            archiveSkipped?: { reason: string; changedFiles: number }
        }
        expect(dirtyAcceptBody.autoArchived).toBe(false)
        expect(dirtyAcceptBody.archiveSkipped).toEqual({ reason: 'dirty', changedFiles: 4 })
        expect(dirtyAcceptBody.task.column).toBe('done')
        expect(dirtyAcceptBody.task.archivedAt).toBeNull()
        expect(h.store.tasks.get(dirtyAcceptTask.id)?.archivedAt).toBeNull()
        expect(h.retiredTasks).toContain(dirtyAcceptTask.id)

        // Dirty worktree on merge also returns 200 with archiveSkipped without 409.
        const { task: dirtyMergeTask } = h.createTaskWithSession('/home/kzz/dugong', 'sess-dirty-mrg', {
            url: 'https://github.com/ykz9527/dugong/pull/101',
            number: 101,
            state: 'open',
            title: 'Dirty PR',
            headBranch: 'feat/dirty',
            baseBranch: 'main',
            isDraft: false,
            mergeable: true,
            checks: 'passing',
            checkedAt: 1,
            headSha: 'aaaa111'
        }, { worktreePath: '/home/kzz/dugong-wt-dirty-2' })
        const dirtyMergeRes = await h.apiApp.request(`/tasks/${dirtyMergeTask.id}/handoff/merge`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ method: 'squash', deploy: false })
        })
        expect(dirtyMergeRes.status).toBe(200)
        const dirtyMergeBody = await dirtyMergeRes.json() as {
            task: { column: string; archivedAt: number | null }
            autoArchived: boolean
            archiveSkipped?: { reason: string; changedFiles: number }
        }
        expect(dirtyMergeBody.autoArchived).toBe(false)
        expect(dirtyMergeBody.archiveSkipped).toEqual({ reason: 'dirty', changedFiles: 4 })
        expect(dirtyMergeBody.task.column).toBe('done')
        expect(dirtyMergeBody.task.archivedAt).toBeNull()

        // 3. Explicit autoClose: false keeps task done & unarchived without retiring session or probing worktree.
        const { task: optOutAcceptTask } = h.createTaskWithSession('/home/kzz/dugong', 'sess-optout-acc', undefined, {
            worktreePath: '/home/kzz/dugong-wt-optout-1'
        })
        const optOutAcceptRes = await h.apiApp.request(`/tasks/${optOutAcceptTask.id}/handoff/accept`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ autoClose: false })
        })
        expect(optOutAcceptRes.status).toBe(200)
        const optOutAcceptBody = await optOutAcceptRes.json() as {
            task: { column: string; archivedAt: number | null }
            autoArchived: boolean
        }
        expect(optOutAcceptBody.autoArchived).toBe(false)
        expect(optOutAcceptBody.task.column).toBe('done')
        expect(optOutAcceptBody.task.archivedAt).toBeNull()
        expect(h.retiredTasks).not.toContain(optOutAcceptTask.id)
        expect(h.probedWorktrees).not.toContain(optOutAcceptTask.id)

        const { task: optOutMergeTask } = h.createTaskWithSession('/home/kzz/dugong', 'sess-optout-mrg', {
            url: 'https://github.com/ykz9527/dugong/pull/102',
            number: 102,
            state: 'open',
            title: 'Opt out merge',
            headBranch: 'feat/optout',
            baseBranch: 'main',
            isDraft: false,
            mergeable: true,
            checks: 'passing',
            checkedAt: 1,
            headSha: 'bbbb222'
        }, { worktreePath: '/home/kzz/dugong-wt-optout-2' })
        const optOutMergeRes = await h.apiApp.request(`/tasks/${optOutMergeTask.id}/handoff/merge`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ method: 'squash', deploy: false, autoClose: false })
        })
        expect(optOutMergeRes.status).toBe(200)
        const optOutMergeBody = await optOutMergeRes.json() as {
            task: { column: string; archivedAt: number | null }
            autoArchived: boolean
        }
        expect(optOutMergeBody.autoArchived).toBe(false)
        expect(optOutMergeBody.task.column).toBe('done')
        expect(optOutMergeBody.task.archivedAt).toBeNull()
        expect(h.retiredTasks).not.toContain(optOutMergeTask.id)

        // 4. Conversation tasks never auto-archive or retire session even when autoClose is true.
        h.setProbeImpl(async () => ({ outcome: 'clean' }))
        const { task: convTask } = h.createTaskWithSession('/home/kzz/dugong', 'sess-conv-no-close', {
            url: 'https://github.com/ykz9527/dugong/pull/103',
            number: 103,
            state: 'open',
            title: 'Conv PR',
            headBranch: 'feat/conv',
            baseBranch: 'main',
            isDraft: false,
            mergeable: true,
            checks: 'passing',
            checkedAt: 1,
            headSha: 'cccc333'
        })
        h.store.tasks.update(convTask.id, 'default', { spawn: { flavor: CREATABLE_AGENT_FLAVORS[0], kind: 'conversation' } })
        const convMergeRes = await h.apiApp.request(`/tasks/${convTask.id}/handoff/merge`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ method: 'squash', deploy: false, autoClose: true })
        })
        expect(convMergeRes.status).toBe(200)
        const convMergeBody = await convMergeRes.json() as {
            task: { column: string; archivedAt: number | null }
            autoArchived: boolean
        }
        expect(convMergeBody.autoArchived).toBe(false)
        expect(convMergeBody.task.column).toBe('review')
        expect(convMergeBody.task.archivedAt).toBeNull()
        expect(h.retiredTasks).not.toContain(convTask.id)

        const convAcceptRes = await h.apiApp.request(`/tasks/${convTask.id}/handoff/accept`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ autoClose: true })
        })
        expect(convAcceptRes.status).toBe(200)
        const convAcceptBody = await convAcceptRes.json() as {
            task: { column: string; archivedAt: number | null }
            autoArchived: boolean
        }
        expect(convAcceptBody.autoArchived).toBe(false)
        expect(convAcceptBody.task.column).toBe('review')
        expect(convAcceptBody.task.archivedAt).toBeNull()
        expect(h.retiredTasks).not.toContain(convTask.id)
    })

    it('rejects ordinary handoff accept/reject/merge on a goal lead task and hydrates isGoalLead', async () => {
        const h = buildHarness({ deployRepoMatch: false })
        const user = h.store.workspaceUsers.list('default').find((u) => u.name === 'kzz')!
        const { task: leadTask } = h.createTaskWithSession('/home/user/dugong', 'sess-goal-lead')
        const goal = h.store.taskGoals.create({
            namespace: 'default',
            workspaceUserId: user.id,
            title: 'Ship goal safely',
            machineId: 'm-1',
            workdir: '/home/user/dugong',
            isolation: 'simple',
            spawn: { flavor: CREATABLE_AGENT_FLAVORS[0] },
            leadTaskId: leadTask.id
        })
        const { task: ordinaryTask } = h.createTaskWithSession('/home/user/dugong', 'sess-ordinary')

        // Task list & detail hydrate `isGoalLead: true` only for goal lead cards.
        const listRes = await h.apiApp.request('/tasks')
        expect(listRes.status).toBe(200)
        const listBody = await listRes.json() as { tasks: Array<{ id: string; isGoalLead?: boolean }> }
        expect(listBody.tasks.find((item) => item.id === leadTask.id)?.isGoalLead).toBe(true)
        expect(listBody.tasks.find((item) => item.id === ordinaryTask.id)?.isGoalLead).toBeUndefined()

        const detailRes = await h.apiApp.request(`/tasks/${leadTask.id}`)
        expect(detailRes.status).toBe(200)
        const detailBody = await detailRes.json() as { task: { isGoalLead?: boolean } }
        expect(detailBody.task.isGoalLead).toBe(true)

        // POST /handoff/accept refuses goal lead with 409 and never moves, stops, or archives it.
        const acceptRes = await h.apiApp.request(`/tasks/${leadTask.id}/handoff/accept`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ autoClose: true })
        })
        expect(acceptRes.status).toBe(409)
        expect(await acceptRes.json()).toMatchObject({ code: 'goal_lead_task', goalId: goal.id })
        expect(h.store.tasks.get(leadTask.id)?.column).toBe('review')
        expect(h.store.tasks.get(leadTask.id)?.archivedAt).toBeNull()
        expect(h.retiredTasks).not.toContain(leadTask.id)

        // POST /handoff/reject refuses goal lead with 409 without sending feedback or mutating column.
        const rejectRes = await h.apiApp.request(`/tasks/${leadTask.id}/handoff/reject`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: 'Do not treat lead as ordinary card' })
        })
        expect(rejectRes.status).toBe(409)
        expect(await rejectRes.json()).toMatchObject({ code: 'goal_lead_task', goalId: goal.id })
        expect(h.sentMessages).toHaveLength(0)
        expect(h.store.tasks.get(leadTask.id)?.column).toBe('review')
        expect(h.store.tasks.get(leadTask.id)?.archivedAt).toBeNull()

        // POST /handoff/merge also refuses goal lead with 409.
        const mergeRes = await h.apiApp.request(`/tasks/${leadTask.id}/handoff/merge`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ method: 'squash', deploy: false })
        })
        expect(mergeRes.status).toBe(409)
        expect(await mergeRes.json()).toMatchObject({ code: 'goal_lead_task', goalId: goal.id })
        expect(h.store.tasks.get(leadTask.id)?.archivedAt).toBeNull()
    })

    it('keeps a task with an unmerged open PR in review and unarchived on /handoff/accept even when autoClose is true', async () => {
        const h = buildHarness({ deployRepoMatch: false })
        const { task: pendingPrTask } = h.createTaskWithSession('/home/user/dugong', 'sess-open-pr-pending', {
            url: 'https://github.com/ykz9527/dugong/pull/150',
            number: 150,
            state: 'open',
            title: 'CI still running',
            headBranch: 'feat/pr-150',
            baseBranch: 'main',
            isDraft: false,
            mergeable: true,
            checks: 'pending',
            mergeState: 'clean',
            checkedAt: 1,
            headSha: 'dddd444'
        }, { worktreePath: '/home/user/dugong-wt-150' })
        const v1 = h.store.taskHandoffs.create({ taskId: pendingPrTask.id, changes: ['v1'], checks: [], evidence: [] })

        // Even with default/explicit autoClose: true, accepting while PR is open must NOT move to done, retire session, or archive.
        const acceptRes = await h.apiApp.request(`/tasks/${pendingPrTask.id}/handoff/accept`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ autoClose: true })
        })
        expect(acceptRes.status).toBe(200)
        const acceptBody = await acceptRes.json() as {
            task: { column: string; archivedAt: number | null }
            handoff: { decision: string | null } | null
            autoArchived: boolean
        }
        expect(acceptBody.autoArchived).toBe(false)
        expect(acceptBody.task.column).toBe('review')
        expect(acceptBody.task.archivedAt).toBeNull()
        expect(acceptBody.handoff?.decision).toBe('accepted')
        expect(h.store.tasks.get(pendingPrTask.id)?.column).toBe('review')
        expect(h.store.tasks.get(pendingPrTask.id)?.archivedAt).toBeNull()
        expect(h.retiredTasks).not.toContain(pendingPrTask.id)

        // Once the PR is merged via /handoff/merge, handoff upgrades to merged and the card moves to done & auto-archives.
        const mergeRes = await h.apiApp.request(`/tasks/${pendingPrTask.id}/handoff/merge`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ method: 'squash', deploy: false })
        })
        expect(mergeRes.status).toBe(200)
        const mergeBody = await mergeRes.json() as {
            task: { column: string; archivedAt: number | null }
            autoArchived: boolean
        }
        expect(mergeBody.autoArchived).toBe(true)
        expect(mergeBody.task.column).toBe('done')
        expect(mergeBody.task.archivedAt).not.toBeNull()
        expect(h.store.taskHandoffs.get(v1.id)?.decision).toBe('merged')
        expect(h.retiredTasks).toContain(pendingPrTask.id)
    })

    it('silently captures deduplicated repo feedback memory on substantive /handoff/reject, injects it into taskMemories, supports undo, and emits clustered domain events', async () => {
        const store = new Store(':memory:')
        const alice = store.workspaceUsers.create({ namespace: 'default', name: 'alice', paths: ['/workspace/demo-app'] })
        const sharedA = store.workspaceUsers.create({ namespace: 'default', name: 'shared-a', paths: ['/workspace/shared-repo'] })
        store.workspaceUsers.create({ namespace: 'default', name: 'shared-b', paths: ['/workspace/shared-repo'] })
        const pilot = createPilot(store.workspaceUsers)
        const now = 1_750_000_000_000
        const router = new HubEventRouter({ store, getOwnerUserId: () => '1', now: () => now })
        const published: SyncEvent[] = []
        const sentMessages: Array<{ sessionId: string; text: string }> = []

        const fakeEngine = {
            getSession: (id: string) => ({ id, active: true, namespace: 'default' }),
            sendMessage: async (sessionId: string, payload: { text: string }) => {
                sentMessages.push({ sessionId, text: payload.text })
            }
        } as unknown as Parameters<typeof createTasksRoutes>[0]['getSyncEngine'] extends () => infer T ? NonNullable<T> : never

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createTasksRoutes({
            store,
            pilot,
            getSyncEngine: () => fakeEngine,
            getTaskOrchestrator: () => null,
            getTaskReview: () => null,
            getTaskWorktree: () => null,
            publish: (event) => published.push(event),
            onHandoffRejected: (notice) => router.onHandoffRejected(notice)
        }))
        app.route('/api', createAssistantRoutes({
            store,
            publish: (event) => published.push(event),
            getAssistantService: () => null
        }))

        const makeReviewTask = (workdir: string, tag: string) => {
            const session = store.sessions.getOrCreateSession(`tag-${tag}`, { path: workdir }, {}, 'default')
            const task = store.tasks.create({
                namespace: 'default',
                title: `Task ${tag}`,
                prompt: 'Implement feature',
                workdir,
                machineId: 'm-1',
                spawn: { flavor: CREATABLE_AGENT_FLAVORS[0] }
            })
            store.tasks.startRun({ taskId: task.id, namespace: 'default', origin: 'user', sessionId: session.id, column: 'review' })
            const handoff = store.taskHandoffs.create({ taskId: task.id, changes: ['Initial'], checks: [], evidence: [] })
            return { task: store.tasks.get(task.id)!, session, handoff }
        }

        // 1. Substantive rejection (>= 8 chars, single active owner) silently saves repo feedback memory.
        const first = makeReviewTask('/workspace/demo-app', 'reject-1')
        const res1 = await app.request(`/api/tasks/${first.task.id}/handoff/reject`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: '窄屏按钮溢出了，请补 390px 截图并修复换行' })
        })
        expect(res1.status).toBe(200)
        const body1 = await res1.json() as { autoSavedMemory?: AutoSavedMemorySummary }
        expect(body1.autoSavedMemory).toBeDefined()
        expect(body1.autoSavedMemory?.scope).toBe('repo')
        expect(body1.autoSavedMemory?.description).toContain('390px')
        expect(published.some((e) => e.type === 'assistant-memory-updated' && e.memoryId === body1.autoSavedMemory?.id)).toBe(true)

        // Immediately injected into subsequent tasks in the same repo via taskMemories.
        const second = makeReviewTask('/workspace/demo-app', 'reject-2')
        const injected = buildTaskMemoryIndex(store, pilot, second.task)
        expect(injected).toContain('390px')

        // 2. Duplicate rejection reason on another task deduplicates (no second memory row, no autoSavedMemory).
        const resDup = await app.request(`/api/tasks/${second.task.id}/handoff/reject`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: '窄屏按钮溢出了，请补 390px 截图并修复换行！' })
        })
        expect(resDup.status).toBe(200)
        const bodyDup = await resDup.json() as { autoSavedMemory?: AutoSavedMemorySummary }
        expect(bodyDup.autoSavedMemory).toBeUndefined()
        expect(store.assistant.listMemories('default', alice.id)).toHaveLength(1)

        // Domain event router clusters both rejections under repo:/workspace/demo-app with recentRepoCount = 2.
        const digest = router.getUserEventDigest('default', alice.id, { now })
        expect(digest.countsByType[HUB_DOMAIN_EVENT.TASK_HANDOFF_REJECTED]).toBe(2)
        expect(digest.correctionClusters).toHaveLength(1)
        expect(digest.correctionClusters[0]?.repo).toBe('/workspace/demo-app')
        expect(digest.correctionClusters[0]?.rejectionCount).toBe(2)
        expect(digest.correctionClusters[0]?.distinctTaskCount).toBe(2)
        const latestRejectEvent = digest.recentEvents.find((e) => e.eventType === HUB_DOMAIN_EVENT.TASK_HANDOFF_REJECTED)
        expect(latestRejectEvent?.tags).toContain('repo:/workspace/demo-app')
        expect((latestRejectEvent?.payload as { recentRepoCount?: number } | null)?.recentRepoCount).toBe(2)

        // 3. Short rejection (< 8 chars) does NOT save repo memory.
        const third = makeReviewTask('/workspace/demo-app', 'reject-short')
        const resShort = await app.request(`/api/tasks/${third.task.id}/handoff/reject`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: '再改下' })
        })
        expect(resShort.status).toBe(200)
        expect((await resShort.json() as { autoSavedMemory?: AutoSavedMemorySummary }).autoSavedMemory).toBeUndefined()
        expect(store.assistant.listMemories('default', alice.id)).toHaveLength(1)

        // 4. Ambiguous multi-owner repo (without caller authUser) does NOT attribute memory to either member.
        const sharedTask = makeReviewTask('/workspace/shared-repo', 'reject-shared')
        const resShared = await app.request(`/api/tasks/${sharedTask.task.id}/handoff/reject`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: '请统一改用单色 pill 按钮样式' })
        })
        expect(resShared.status).toBe(200)
        expect((await resShared.json() as { autoSavedMemory?: AutoSavedMemorySummary }).autoSavedMemory).toBeUndefined()
        expect(store.assistant.listMemories('default', sharedA.id)).toHaveLength(0)

        // 5. Undo via DELETE /api/assistant/memories/:id removes the auto-saved memory and ledger entry.
        const undoRes = await app.request(`/api/assistant/memories/${body1.autoSavedMemory!.id}`, { method: 'DELETE' })
        expect(undoRes.status).toBe(200)
        expect(store.assistant.listMemories('default', alice.id)).toHaveLength(0)
        expect(store.taskCorrections.listForUser('default', alice.id)).toHaveLength(0)

        router.stop()
        store.close()
    })
})
