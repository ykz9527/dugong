import { beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { encodeTaskError, formatTaskErrorText, type Machine } from '@hapi/protocol'
import { Hono } from 'hono'
import { createConfiguration } from '../../configuration'
import { Store } from '../../store'
import type { Session, SyncEngine, SyncEvent } from '../../sync/syncEngine'
import type { StartTaskResult, TaskOrchestrator } from '../../sync/taskOrchestrator'
import type { CliEnv } from './cli'
import { createCliAssistantRoutes } from './cliAssistant'

let store: Store
let app: Hono<CliEnv>
let sessions: Map<string, Session>
let machines: Map<string, Machine>
let events: SyncEvent[]
let approvals: Array<{ sessionId: string; requestId: string }>
let denials: Array<{ sessionId: string; requestId: string; decision?: string }>
let startedTasks: Array<{ taskId: string; namespace: string }>
let orchestrator: TaskOrchestrator | null
let kaiId: string

const headers = { authorization: 'Bearer cli-secret', 'content-type': 'application/json' }

function session(id: string, metadata: Record<string, unknown>, extra: Partial<Session> = {}): Session {
    const s = { id, namespace: 'default', active: true, metadata, ...extra } as unknown as Session
    sessions.set(id, s)
    return s
}

function addMachine(id: string, namespace = 'default', active = true): Machine {
    const m = {
        id,
        namespace,
        active,
        activeAt: Date.now(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        seq: 1,
        metadata: { host: id, platform: 'linux' },
        metadataVersion: 1,
        runnerState: null,
        runnerStateVersion: 1
    } as unknown as Machine
    machines.set(id, m)
    return m
}

beforeAll(async () => {
    const config = await createConfiguration()
    config._setCliApiToken('cli-secret', 'env', false)
})

beforeEach(() => {
    store = new Store(':memory:')
    sessions = new Map()
    machines = new Map()
    events = []
    approvals = []
    denials = []
    startedTasks = []
    orchestrator = null
    kaiId = store.workspaceUsers.create({ namespace: 'default', name: 'Kai', paths: ['/home/kai'] }).id
    session('assistant', { path: '/hapi/assistant/kai', host: 'h', role: 'assistant', workspaceUserId: kaiId })
    store.assistant.setSessionId(kaiId, 'default', 'assistant')
    session('plain', { path: '/home/kai/repo', host: 'h' })
    const engine = {
        getSessionByNamespace: (id: string, ns: string) => {
            const s = sessions.get(id)
            return s && s.namespace === ns ? s : undefined
        },
        getMachine: (id: string) => machines.get(id),
        getOnlineMachinesByNamespace: (ns: string) =>
            [...machines.values()].filter((m) => m.namespace === ns && m.active),
        approvePermission: async (sessionId: string, requestId: string) => { approvals.push({ sessionId, requestId }) },
        denyPermission: async (sessionId: string, requestId: string, decision?: string) => {
            denials.push({ sessionId, requestId, decision })
        }
    } as unknown as SyncEngine
    app = new Hono<CliEnv>()
    app.route('/cli', createCliAssistantRoutes({
        store,
        getSyncEngine: () => engine,
        getTaskOrchestrator: () => orchestrator,
        publish: (event) => events.push(event)
    }))
})

const post = (path: string, body: Record<string, unknown>) =>
    app.request(`/cli/assistant/tools${path}`, { method: 'POST', headers, body: JSON.stringify(body) })

function makeTask(workdir: string) {
    return store.tasks.create({
        namespace: 'default', title: 't', prompt: 'p', workdir, machineId: null,
        isolation: 'simple', spawn: { flavor: 'claude' }
    } as Parameters<Store['tasks']['create']>[0])
}

describe('task assistant tool routes', () => {
    it('only answer a task assistant session, and only with the CLI token', async () => {
        expect((await post('/memories/read', { sessionId: 'plain', name: 'x' })).status).toBe(403)
        const noToken = await app.request('/cli/assistant/tools/memories?sessionId=assistant')
        expect(noToken.status).toBe(401)
    })

    it('writes as the assistant: creates, then updates in place keeping the person\'s version', async () => {
        const human = store.assistant.createMemory({
            namespace: 'default', workspaceUserId: kaiId, scope: 'repo', scopeRef: '/home/kai/hapi',
            name: 'check-schema', description: '发布前比对 schema', type: 'project', body: '人写的', author: 'human'
        })

        const updated = await post('/memories/write', {
            sessionId: 'assistant', scope: 'repo', scopeRef: '/home/kai/hapi/', name: 'check-schema',
            description: '发布前比对 schema', type: 'project', body: 'AI 补充的'
        })
        expect(await updated.json()).toMatchObject({ outcome: 'updated', memory: { id: human.id, body: 'AI 补充的', lastEditedBy: 'ai', previous: { body: '人写的' } } })

        const created = await post('/memories/write', {
            sessionId: 'assistant', scope: 'user', name: 'reply-in-chinese',
            description: '用中文回复', type: 'user', body: '…'
        })
        const createdBody = await created.json() as { outcome: string; memory: { scopeRef: string; createdBy: string; source: unknown } }
        expect(createdBody).toMatchObject({ outcome: 'created', memory: { scopeRef: kaiId, createdBy: 'ai', source: { sessionId: 'assistant' } } })
        expect(events.filter((e) => e.type === 'assistant-memory-updated')).toHaveLength(2)

        const badName = await post('/memories/write', {
            sessionId: 'assistant', scope: 'user', name: 'Not Kebab', description: 'd', type: 'user', body: ''
        })
        expect(badName.status).toBe(400)
    })

    it('cannot file a memory under, or look at, someone else\'s task', async () => {
        const mine = makeTask('/home/kai/repo')
        const theirs = makeTask('/home/ming/repo')

        const refused = await post('/memories/write', {
            sessionId: 'assistant', scope: 'task', scopeRef: theirs.id, name: 'peek', description: 'd', type: 'project', body: ''
        })
        expect(refused.status).toBe(404)
        expect((await app.request(`/cli/assistant/tools/tasks/${theirs.id}?sessionId=assistant`, { headers })).status).toBe(404)

        const list = await app.request('/cli/assistant/tools/tasks?sessionId=assistant', { headers })
        const { tasks } = await list.json() as { tasks: Array<{ id: string }> }
        expect(tasks.map((t) => t.id)).toEqual([mine.id])
    })

    it('hands back a deleted entry whole so it can be restored', async () => {
        store.assistant.createMemory({
            namespace: 'default', workspaceUserId: kaiId, scope: 'user', scopeRef: kaiId,
            name: 'stale', description: '过时的', type: 'project', body: '…', author: 'ai'
        })
        const res = await post('/memories/delete', { sessionId: 'assistant', name: 'stale' })
        expect(await res.json()).toMatchObject({ deleted: { name: 'stale', description: '过时的' } })
        expect(store.assistant.listMemories('default', kaiId)).toHaveLength(0)
    })

    it('refuses a session that only claims to be the person\'s assistant', async () => {
        // Self-reported metadata identical to the real assistant, but the hub
        // never assigned this session.
        session('impostor', { path: '/home/kai/repo', host: 'h', role: 'assistant', workspaceUserId: kaiId })
        const task = makeTask('/home/kai/repo')
        const calls: Array<[string, Record<string, unknown>]> = [
            [`/tasks/${task.id}/start`, {}],
            [`/tasks/${task.id}/cancel`, {}],
            [`/tasks/${task.id}/move`, { column: 'done' }],
            ['/peer-respond', { targetSessionId: 'plain', requestId: 'r', decision: 'approve' }]
        ]
        for (const [path, body] of calls) {
            expect((await post(path, { sessionId: 'impostor', ...body })).status).toBe(403)
            expect((await post(path, { sessionId: 'plain', ...body })).status).toBe(403)
        }
        expect(store.tasks.getByNamespace(task.id, 'default')?.column).not.toBe('done')
    })

    it('answers another session\'s prompt only for the person\'s own tasks', async () => {
        const runOn = (workdir: string, sessionId: string) => {
            const task = makeTask(workdir)
            store.sessions.getOrCreateSession(sessionId, { path: workdir }, {}, 'default', undefined, undefined, undefined, sessionId)
            store.tasks.startRun({ taskId: task.id, namespace: 'default', origin: 'manual', sessionId })
        }
        const pending = (requestId: string) => ({
            agentState: { requests: { [requestId]: { tool: 'Bash', arguments: {} } } }
        } as Partial<Session>)
        session('kai-task', { path: '/home/kai/repo', host: 'h' }, pending('req-1'))
        session('ming-task', { path: '/home/ming/repo', host: 'h' }, pending('req-2'))
        session('kai-by-hand', { path: '/home/kai/repo', host: 'h' }, pending('req-3'))
        session('kai-stopped', { path: '/home/kai/repo', host: 'h' }, { ...pending('req-4'), active: false })
        runOn('/home/kai/repo', 'kai-task')
        runOn('/home/ming/repo', 'ming-task')
        runOn('/home/kai/repo', 'kai-stopped')

        const respond = (targetSessionId: string, requestId: string, decision: 'approve' | 'deny' = 'approve') =>
            post('/peer-respond', { sessionId: 'assistant', targetSessionId, requestId, decision })

        expect((await respond('ming-task', 'req-2')).status).toBe(404)
        expect((await respond('kai-by-hand', 'req-3')).status).toBe(404)
        expect((await respond('kai-stopped', 'req-4')).status).toBe(409)
        expect((await respond('kai-task', 'req-1')).status).toBe(200)
        expect(approvals).toEqual([{ sessionId: 'kai-task', requestId: 'req-1' }])

        expect((await respond('kai-task', 'req-1', 'deny')).status).toBe(200)
        expect(denials).toEqual([{ sessionId: 'kai-task', requestId: 'req-1', decision: 'denied' }])
    })

    it('reports standing grants for the calling assistant\'s person', async () => {
        const check = async (tool: string) =>
            ((await (await app.request(`/cli/assistant/tools/grants?sessionId=assistant&tool=${tool}`, { headers })).json()) as { granted: boolean }).granted
        expect(await check('mcp__dugong__ping_peer')).toBe(false)
        store.assistant.addGrant(kaiId, 'mcp__dugong__ping_peer')
        expect(await check('mcp__dugong__ping_peer')).toBe(true)
        expect(await check('ping_peer')).toBe(true)
    })

    it('formats coded task and run errors returned by assistant task tool routes', async () => {
        const task = makeTask('/home/kai/repo')
        const r1 = store.tasks.startRun({ taskId: task.id, namespace: 'default', origin: 'user' })
        if (r1.outcome !== 'started') throw new Error('r1 not started')
        store.tasks.finishRun(r1.run.id, { status: 'orphaned', column: 'blocked', error: 'hapi:run.interrupted' })
        const r2 = store.tasks.startRun({ taskId: task.id, namespace: 'default', origin: 'user' })
        if (r2.outcome !== 'started') throw new Error('r2 not started')
        store.tasks.finishRun(r2.run.id, { status: 'failed', column: 'blocked', error: encodeTaskError('run.promptUndelivered', 'timeout') })

        const res = await app.request(`/cli/assistant/tools/tasks/${task.id}?sessionId=assistant`, { headers })
        expect(res.status).toBe(200)
        const body = await res.json() as {
            task: { lastError: string | null }
            runs: Array<{ id: string; error: string | null }>
        }
        expect(body.task.lastError).toBe(formatTaskErrorText(encodeTaskError('run.promptUndelivered', 'timeout'), 'zh-CN'))
        expect(body.task.lastError).not.toContain('dugong:')
        const errors = body.runs.map((run) => run.error)
        expect(errors).toContain(formatTaskErrorText('hapi:run.interrupted', 'zh-CN'))
        expect(errors).toContain(formatTaskErrorText(encodeTaskError('run.promptUndelivered', 'timeout'), 'zh-CN'))
        for (const err of errors) {
            expect(err ?? '').not.toContain('hapi:')
            expect(err ?? '').not.toContain('dugong:')
        }
    })
})

describe('questions for later', () => {
    it('files a question on the person\'s own task, lists it while open, and withdraws it once', async () => {
        const own = makeTask('/home/kai/repo')
        const others = makeTask('/home/ming/repo')
        const question = {
            sessionId: 'assistant', question: '先打通哪个子系统？', options: ['scheduler', 'kubelet'],
            chosen: 'scheduler', rationale: '依赖少', rollback: '回退 a1b2c3d 之后的 commit'
        }

        expect((await post('/questions/add', { ...question, taskId: others.id })).status).toBe(404)
        expect((await post('/questions/add', { ...question, chosen: 'etcd' })).status).toBe(400)

        const added = await post('/questions/add', { ...question, taskId: own.id })
        expect(added.status).toBe(200)
        const { id } = await added.json() as { id: string }
        expect(events.at(-1)).toEqual({ type: 'assistant-questions-updated', namespace: 'default', workspaceUserId: kaiId })

        const listed = await app.request('/cli/assistant/tools/questions?sessionId=assistant', { headers })
        expect((await listed.json() as { questions: Array<{ id: string }> }).questions.map((q) => q.id)).toEqual([id])

        expect((await post('/questions/withdraw', { sessionId: 'assistant', id })).status).toBe(200)
        expect((await post('/questions/withdraw', { sessionId: 'assistant', id })).status).toBe(409)
        const after = await app.request('/cli/assistant/tools/questions?sessionId=assistant', { headers })
        expect((await after.json() as { questions: unknown[] }).questions).toEqual([])
    })
})

describe('task_create assistant tool route', () => {
    function setupUser(paths: string[]) {
        const userId = store.workspaceUsers.create({ namespace: 'default', name: 'Alice', paths }).id
        const sessionId = `assistant-${userId}`
        session(sessionId, { path: `/dugong/assistant/${userId}`, host: 'h', role: 'assistant', workspaceUserId: userId })
        store.assistant.setSessionId(userId, 'default', sessionId)
        return { userId, sessionId }
    }

    function installMockOrchestrator(sessionIdToReturn = 'sess-new-1') {
        orchestrator = {
            startTask: async (taskId: string, namespace: string): Promise<StartTaskResult> => {
                startedTasks.push({ taskId, namespace })
                const existing = store.tasks.getByNamespace(taskId, namespace)
                if (!existing) return { outcome: 'task-not-found' }
                store.sessions.getOrCreateSession(
                    sessionIdToReturn,
                    { path: existing.workdir },
                    {},
                    namespace,
                    undefined,
                    undefined,
                    undefined,
                    sessionIdToReturn
                )
                const started = store.tasks.startRun({ taskId, namespace, origin: 'user', sessionId: sessionIdToReturn })
                if (started.outcome !== 'started') {
                    return { outcome: 'already-running', task: existing }
                }
                const updated = store.tasks.get(taskId) ?? started.task
                return { outcome: 'started', task: updated, runId: started.run.id, sessionId: sessionIdToReturn }
            }
        } as unknown as TaskOrchestrator
    }

    it('creates and auto-starts a task with smart defaults (single bound dir, derived title, auto machine)', async () => {
        const { userId, sessionId } = setupUser(['/home/user/project'])
        store.workspaceUsers.patchPreferences(userId, 'default', { lastFlavor: 'codex' })
        addMachine('machine-1')
        installMockOrchestrator('sess-auto-1')

        const res = await post('/tasks', {
            sessionId,
            prompt: 'Fix the flaky test in auth middleware\nAdd regression coverage too'
        })
        expect(res.status).toBe(201)
        const body = await res.json() as {
            task: {
                id: string
                title: string
                column: string
                workdir: string
                machineId: string | null
                isolation: string
                flavor: string
                currentSessionId: string | null
                sessionPath: string | null
            }
            start?: { outcome: string; sessionId: string }
        }
        expect(body.task).toMatchObject({
            title: 'Fix the flaky test in auth middleware',
            column: 'running',
            workdir: '/home/user/project',
            machineId: 'machine-1',
            isolation: 'simple',
            flavor: 'codex',
            currentSessionId: 'sess-auto-1',
            sessionPath: '/sessions/sess-auto-1'
        })
        expect(body.start).toMatchObject({ outcome: 'started', sessionId: 'sess-auto-1' })
        expect(startedTasks).toEqual([{ taskId: body.task.id, namespace: 'default' }])

        const stored = store.tasks.get(body.task.id)
        expect(stored?.spawn).toEqual({ flavor: 'codex', permissionMode: 'auto' })
    })

    it('creates a backlog task without starting when start is false', async () => {
        const { sessionId } = setupUser(['/home/user/project'])
        installMockOrchestrator('sess-should-not-run')

        const res = await post('/tasks', {
            sessionId,
            prompt: 'Draft release notes',
            workdir: '/home/user/project/docs',
            title: 'Release notes',
            isolation: 'worktree',
            flavor: 'claude',
            model: 'sonnet',
            permissionMode: 'plan',
            start: false
        })
        expect(res.status).toBe(201)
        const body = await res.json() as {
            task: {
                id: string
                title: string
                column: string
                workdir: string
                isolation: string
                flavor: string
                currentSessionId: string | null
                sessionPath: string | null
            }
            start?: unknown
        }
        expect(body.task).toMatchObject({
            title: 'Release notes',
            column: 'backlog',
            workdir: '/home/user/project/docs',
            isolation: 'worktree',
            flavor: 'claude',
            currentSessionId: null,
            sessionPath: null
        })
        expect(body.start).toBeUndefined()
        expect(startedTasks).toHaveLength(0)
        expect(events.some((e) => e.type === 'task-updated')).toBe(true)

        const stored = store.tasks.get(body.task.id)
        expect(stored?.spawn).toEqual({ flavor: 'claude', model: 'sonnet', permissionMode: 'plan' })
    })

    it('enforces multi-user directory isolation and rejects unauthorized or invalid paths', async () => {
        const { sessionId } = setupUser(['/home/user/project'])
        addMachine('machine-1')
        installMockOrchestrator()

        const forbiddenDirs = [
            '/home/bob/project',
            '/home/user/project/../../etc/passwd',
            '/home/user/project-other',
            '/etc'
        ]
        for (const workdir of forbiddenDirs) {
            const res = await post('/tasks', { sessionId, prompt: 'Read secrets', workdir })
            expect(res.status).toBe(403)
        }

        const relativeRes = await post('/tasks', { sessionId, prompt: 'Bad path', workdir: '../project' })
        expect(relativeRes.status).toBe(400)

        const impostorRes = await post('/tasks', { sessionId: 'plain', prompt: 'Sneak in', workdir: '/home/user/project' })
        expect(impostorRes.status).toBe(403)

        expect(store.tasks.list('default')).toHaveLength(0)
    })

    it('requires explicit workdir when user has multiple bound directories and rejects invalid flavor/permission combos', async () => {
        const { sessionId } = setupUser(['/home/user/app-a', '/home/user/app-b'])
        addMachine('machine-1')
        installMockOrchestrator()

        const ambiguous = await post('/tasks', { sessionId, prompt: 'Run tests' })
        expect(ambiguous.status).toBe(400)
        expect(await ambiguous.json()).toMatchObject({
            allowedPaths: ['/home/user/app-a', '/home/user/app-b']
        })

        const badMode = await post('/tasks', {
            sessionId,
            prompt: 'Run tests',
            workdir: '/home/user/app-a',
            flavor: 'claude',
            permissionMode: 'yolo'
        })
        expect(badMode.status).toBe(400)

        const invalidFlavor = await post('/tasks', {
            sessionId,
            prompt: 'Run tests',
            workdir: '/home/user/app-a',
            flavor: 'invalid-flavor'
        })
        expect(invalidFlavor.status).toBe(400)
    })

    it('fails cleanly with 400 when start is true and no online machine is available', async () => {
        const { sessionId } = setupUser(['/home/user/project'])
        installMockOrchestrator()

        const res = await post('/tasks', { sessionId, prompt: 'Run tests' })
        expect(res.status).toBe(400)
        expect(await res.json()).toMatchObject({ code: 'no_online_machine' })
        expect(store.tasks.list('default')).toHaveLength(0)
    })
})
