import { beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { encodeTaskError, formatTaskErrorText, type Machine, type TaskPullRequest } from '@hapi/protocol'
import { Hono } from 'hono'
import { createConfiguration } from '../../configuration'
import { createPilot, type Pilot } from '../../pilot'
import { Store, type StoredTask } from '../../store'
import type { GoalLead } from '../../sync/goalLead'
import type { Session, SyncEngine, SyncEvent } from '../../sync/syncEngine'
import type { StartTaskResult, TaskOrchestrator } from '../../sync/taskOrchestrator'
import type { TaskReviewService } from '../../sync/taskReview'
import { TaskScheduler } from '../../sync/taskScheduler'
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

describe('full-site personal assistant control tool routes', () => {
    function buildFullRoutes(opts?: {
        namespace?: string
        disabledUserIds?: Set<string>
        goalLead?: GoalLead | null
        taskReview?: TaskReviewService | null
        orchestrator?: TaskOrchestrator | null
        handoffResult?: Awaited<ReturnType<SyncEngine['handoffSession']>>
        onHandoffSessionCall?: (sessionId: string, ns: string, input: Record<string, unknown>) => void
    }) {
        const ns = opts?.namespace ?? 'default'
        const localStore = new Store(':memory:')
        const localSessions = new Map<string, Session>()
        const localMachines = new Map<string, Machine>()
        const localEvents: SyncEvent[] = []
        const sentMessages: Array<{ sessionId: string; payload: Record<string, unknown> }> = []
        const rejectedNotices: Array<{ task: StoredTask; reason: string; handoffId?: string | null; handoffVersion?: number | null }> = []

        const alice = localStore.workspaceUsers.create({ namespace: ns, name: 'Alice', paths: ['/workspace/alice'] })
        const bob = localStore.workspaceUsers.create({ namespace: ns, name: 'Bob', paths: ['/workspace/bob'] })

        const aliceAssistant = {
            id: 'asst-alice',
            namespace: ns,
            active: true,
            metadata: { path: '/dugong/assistant/alice', host: 'box-1', role: 'assistant', workspaceUserId: alice.id }
        } as unknown as Session
        localSessions.set(aliceAssistant.id, aliceAssistant)
        localStore.assistant.setSessionId(alice.id, ns, aliceAssistant.id)

        const pilot: Pilot = createPilot(
            localStore.workspaceUsers,
            [],
            (userId) => !(opts?.disabledUserIds?.has(userId) ?? false)
        )

        const scheduler = new TaskScheduler({
            store: localStore,
            startTask: async () => ({ outcome: 'task-not-found' }),
            getSession: () => null,
            isMachineOnline: (id) => localMachines.get(id)?.active === true,
            retireSession: async () => 'none'
        })

        const engine = {
            getSession: (id: string) => localSessions.get(id),
            getSessionByNamespace: (id: string, targetNs: string) => {
                const s = localSessions.get(id)
                return s && s.namespace === targetNs ? s : undefined
            },
            getMachine: (id: string) => localMachines.get(id),
            getOnlineMachinesByNamespace: (targetNs: string) =>
                [...localMachines.values()].filter((m) => m.namespace === targetNs && m.active),
            sendMessage: async (sessionId: string, payload: Record<string, unknown>) => {
                sentMessages.push({ sessionId, payload })
            },
            handoffSession: async (
                sessionId: string,
                targetNs: string,
                input: Record<string, unknown>,
                handoffOpts?: { onSessionReady?: (info: { sessionId: string; title: string; permissionMode?: string }) => void }
            ) => {
                opts?.onHandoffSessionCall?.(sessionId, targetNs, input)
                const res = opts?.handoffResult ?? {
                    type: 'success' as const,
                    sessionId: 'sess-takeover-1',
                    title: 'Takeover title',
                    includedMessages: 5,
                    totalMessages: 5,
                    truncated: false
                }
                if (res.type === 'success') {
                    handoffOpts?.onSessionReady?.({
                        sessionId: res.sessionId,
                        title: res.title,
                        permissionMode: 'auto'
                    })
                }
                return res
            }
        } as unknown as SyncEngine

        const localApp = new Hono<CliEnv>()
        localApp.route('/cli', createCliAssistantRoutes({
            store: localStore,
            getSyncEngine: () => engine,
            getTaskOrchestrator: () => opts?.orchestrator ?? null,
            getTaskScheduler: () => scheduler,
            getTaskReview: () => opts?.taskReview ?? null,
            publish: (event) => localEvents.push(event),
            onHandoffRejected: (notice) => rejectedNotices.push(notice),
            pilot,
            getGoalLead: () => opts?.goalLead ?? null
        }))

        const nsHeaders = {
            authorization: `Bearer ${ns === 'default' ? 'cli-secret' : `cli-secret:${ns}`}`,
            'content-type': 'application/json'
        }

        const reqPost = (path: string, body: Record<string, unknown>) =>
            localApp.request(`/cli/assistant/tools${path}`, {
                method: 'POST',
                headers: nsHeaders,
                body: JSON.stringify({ sessionId: aliceAssistant.id, ...body })
            })
        const reqGet = (path: string) =>
            localApp.request(
                `/cli/assistant/tools${path}${path.includes('?') ? '&' : '?'}sessionId=${aliceAssistant.id}`,
                { headers: nsHeaders }
            )

        const registerMachine = (id: string, active = true, extra?: Partial<Machine>) => {
            const m = {
                id,
                namespace: ns,
                active,
                activeAt: Date.now(),
                createdAt: Date.now(),
                updatedAt: Date.now(),
                seq: 1,
                metadata: { host: 'box-1', platform: 'linux' },
                metadataVersion: 1,
                runnerState: null,
                runnerStateVersion: 1,
                ...extra
            } as unknown as Machine
            localMachines.set(id, m)
            return m
        }

        return {
            store: localStore,
            alice,
            bob,
            sessions: localSessions,
            machines: localMachines,
            events: localEvents,
            sentMessages,
            rejectedNotices,
            reqPost,
            reqGet,
            registerMachine
        }
    }

    it('goal_create validates workdir whitelist, calls GoalLead.create + setGrant, and rejects disabled/unauthorized callers', async () => {
        const createCalls: Array<Record<string, unknown>> = []
        const grantCalls: Array<{ goalId: string; level: number }> = []
        const mockLead = {
            create: async (ns: string, user: { id: string }, body: Record<string, unknown>) => {
                createCalls.push({ ns, userId: user.id, ...body })
                return {
                    ok: true as const,
                    value: {
                        id: 'goal-1',
                        namespace: ns,
                        workspaceUserId: user.id,
                        title: (body.title as string) ?? 'Derived goal',
                        status: 'aligning' as const,
                        leadTaskId: 'lead-task-1',
                        workdir: body.workdir as string,
                        isolation: (body.isolation as 'simple' | 'worktree') ?? 'worktree',
                        grantLevel: 2 as const
                    }
                }
            },
            setGrant: (goal: { id: string }, level: 1 | 2 | 3) => {
                grantCalls.push({ goalId: goal.id, level })
                return { ok: true as const, value: { ...goal, grantLevel: level } }
            }
        } as unknown as GoalLead

        const h = buildFullRoutes({ goalLead: mockLead })
        h.registerMachine('m-goal-1')

        // Forbidden workdir outside Alice's whitelist.
        expect((await h.reqPost('/goals', { workdir: '/workspace/bob/repo', text: 'Hijack' })).status).toBe(403)
        expect((await h.reqPost('/goals', { workdir: '../alice', text: 'Relative' })).status).toBe(400)
        expect(createCalls).toHaveLength(0)

        // Happy path.
        const res = await h.reqPost('/goals', {
            workdir: '/workspace/alice/repo',
            text: 'Ship dugong 2.1 release',
            title: '2.1 发布目标',
            isolation: 'worktree',
            flavor: 'agy',
            model: 'gemini-pro',
            grantLevel: 1
        })
        expect(res.status).toBe(201)
        const body = await res.json() as Record<string, unknown>
        expect(body).toMatchObject({
            id: 'goal-1',
            title: '2.1 发布目标',
            status: 'aligning',
            leadTaskId: 'lead-task-1',
            grantLevel: 1,
            goalPath: '/sessions/goals/goal-1'
        })
        expect(createCalls).toHaveLength(1)
        expect(createCalls[0]).toMatchObject({
            workdir: '/workspace/alice/repo',
            machineId: 'm-goal-1',
            isolation: 'worktree',
            spawn: { flavor: 'agy', model: 'gemini-pro' }
        })
        expect(grantCalls).toEqual([{ goalId: 'goal-1', level: 1 }])
    })

    it('task_schedule_list and task_schedule_set isolate per user and support create, pause, resume, prompt update, and remove', async () => {
        const h = buildFullRoutes()
        h.registerMachine('m-sched-1')

        const aliceTask = h.store.tasks.create({
            namespace: 'default',
            title: 'Nightly audit',
            prompt: 'Run nightly checks',
            workdir: '/workspace/alice/repo',
            machineId: 'm-sched-1',
            isolation: 'worktree',
            spawn: { flavor: 'claude', permissionMode: 'bypassPermissions' }
        })
        const bobTask = h.store.tasks.create({
            namespace: 'default',
            title: 'Bob nightly',
            prompt: 'Bob checks',
            workdir: '/workspace/bob/repo',
            machineId: 'm-sched-1',
            isolation: 'worktree',
            spawn: { flavor: 'claude', permissionMode: 'bypassPermissions' }
        })
        // Seed Bob's schedule directly to confirm list isolation.
        h.store.taskSchedules.upsert({
            taskId: bobTask.id,
            namespace: 'default',
            cron: '0 9 * * *',
            tz: 'Asia/Shanghai',
            catchup: true,
            overlap: 'skip',
            sessionMode: 'fresh',
            maxRunMs: 3600_000,
            nextRunAt: Date.now() + 60_000
        })

        // Cross-user task schedule set/list refused.
        expect((await h.reqPost(`/tasks/${bobTask.id}/schedule`, { cron: '0 10 * * *', tz: 'UTC' })).status).toBe(404)
        expect((await h.reqGet(`/schedules?taskId=${bobTask.id}`)).status).toBe(404)

        // Create schedule + update prompt on Alice's task.
        const created = await h.reqPost(`/tasks/${aliceTask.id}/schedule`, {
            cron: '0 9 * * 1-5',
            tz: 'Asia/Shanghai',
            overlap: 'queue_one',
            catchup: false,
            prompt: 'Run weekday checks'
        })
        expect(created.status).toBe(200)
        expect(await created.json()).toMatchObject({
            outcome: 'created',
            promptUpdated: true,
            schedule: { taskId: aliceTask.id, cron: '0 9 * * 1-5', tz: 'Asia/Shanghai', overlap: 'queue_one', catchup: false, enabled: true }
        })
        expect(h.store.tasks.get(aliceTask.id)?.prompt).toBe('Run weekday checks')

        // List returns only Alice's schedule, never Bob's.
        const listed = await h.reqGet('/schedules')
        expect(listed.status).toBe(200)
        const listBody = await listed.json() as { schedules: Array<{ taskId: string; taskTitle: string }> }
        expect(listBody.schedules).toHaveLength(1)
        expect(listBody.schedules[0]).toMatchObject({ taskId: aliceTask.id, taskTitle: 'Nightly audit' })

        // Pause -> enabled: false, then resume -> enabled: true.
        const paused = await h.reqPost(`/tasks/${aliceTask.id}/schedule`, { enabled: false })
        expect(paused.status).toBe(200)
        expect(await paused.json()).toMatchObject({ schedule: { enabled: false } })

        const resumed = await h.reqPost(`/tasks/${aliceTask.id}/schedule`, { enabled: true })
        expect(resumed.status).toBe(200)
        expect(await resumed.json()).toMatchObject({ schedule: { enabled: true } })

        // Invalid cron rejected with 400.
        const invalidCron = await h.reqPost(`/tasks/${aliceTask.id}/schedule`, { cron: '* * * * *', tz: 'UTC' })
        expect(invalidCron.status).toBe(400)

        // Remove schedule.
        const removed = await h.reqPost(`/tasks/${aliceTask.id}/schedule`, { remove: true })
        expect(removed.status).toBe(200)
        expect(await removed.json()).toMatchObject({ outcome: 'removed', deleted: true, schedule: null })
        expect(h.store.taskSchedules.get(aliceTask.id, 'default')).toBeNull()
    })

    it('task_handoff_accept advances ordinary tasks to done, keeps conversation cards in review, and task_handoff_reject resumes + notifies hubEventRouter', async () => {
        const continueCalls: Array<{ taskId: string; prompt?: string }> = []
        const mockOrch = {
            continueTask: async (taskId: string, _ns: string, opts?: { prompt?: string }) => {
                continueCalls.push({ taskId, prompt: opts?.prompt })
                return { outcome: 'started' as const, sessionId: 'sess-resumed-1' }
            }
        } as unknown as TaskOrchestrator

        const h = buildFullRoutes({ orchestrator: mockOrch })

        const ordinaryTask = h.store.tasks.create({
            namespace: 'default',
            title: 'Implement feature',
            prompt: 'build it',
            workdir: '/workspace/alice/repo',
            isolation: 'worktree',
            column: 'review',
            spawn: { flavor: 'claude' }
        })
        const h1 = h.store.taskHandoffs.create({
            taskId: ordinaryTask.id,
            changes: ['Implemented feature'],
            checks: [{ text: 'Tests pass', status: 'pass' }],
            evidence: []
        })

        const convoTask = h.store.tasks.create({
            namespace: 'default',
            title: 'Ongoing discussion',
            prompt: 'chat',
            workdir: '/workspace/alice/repo',
            isolation: 'simple',
            column: 'review',
            spawn: { flavor: 'claude', kind: 'conversation' }
        })
        const h2 = h.store.taskHandoffs.create({
            taskId: convoTask.id,
            changes: ['Answered question'],
            checks: [],
            evidence: []
        })

        const rejectTask = h.store.tasks.create({
            namespace: 'default',
            title: 'Needs rework',
            prompt: 'fix bug',
            workdir: '/workspace/alice/repo',
            isolation: 'worktree',
            column: 'review',
            spawn: { flavor: 'claude' }
        })
        const h3 = h.store.taskHandoffs.create({
            taskId: rejectTask.id,
            changes: ['First attempt'],
            checks: [],
            evidence: []
        })

        const bobTask = h.store.tasks.create({
            namespace: 'default',
            title: 'Bob task',
            prompt: 'p',
            workdir: '/workspace/bob/repo',
            isolation: 'simple',
            column: 'review',
            spawn: { flavor: 'claude' }
        })

        // Cross-user accept/reject refused.
        expect((await h.reqPost(`/tasks/${bobTask.id}/handoff/accept`, {})).status).toBe(404)
        expect((await h.reqPost(`/tasks/${bobTask.id}/handoff/reject`, { reason: 'no' })).status).toBe(404)

        // Ordinary task accept -> done + handoff accepted + task-updated broadcast.
        const accOrd = await h.reqPost(`/tasks/${ordinaryTask.id}/handoff/accept`, {})
        expect(accOrd.status).toBe(200)
        expect(await accOrd.json()).toMatchObject({
            outcome: 'accepted',
            task: { id: ordinaryTask.id, column: 'done' },
            handoff: { id: h1.id, decision: 'accepted' }
        })
        expect(h.store.tasks.get(ordinaryTask.id)?.column).toBe('done')
        // Duplicate accept -> 409.
        expect((await h.reqPost(`/tasks/${ordinaryTask.id}/handoff/accept`, {})).status).toBe(409)

        // Conversation card accept -> stays in review.
        const accConvo = await h.reqPost(`/tasks/${convoTask.id}/handoff/accept`, {})
        expect(accConvo.status).toBe(200)
        expect(await accConvo.json()).toMatchObject({
            outcome: 'accepted',
            task: { id: convoTask.id, column: 'review' },
            handoff: { id: h2.id, decision: 'accepted' }
        })

        // Reject requires non-empty reason.
        expect((await h.reqPost(`/tasks/${rejectTask.id}/handoff/reject`, { reason: '   ' })).status).toBe(400)

        // Reject marks handoff rejected, resumes via continueTask, moves to running, and fires onHandoffRejected.
        const rej = await h.reqPost(`/tasks/${rejectTask.id}/handoff/reject`, { reason: '缺少边界单测，请补齐' })
        expect(rej.status).toBe(200)
        expect(await rej.json()).toMatchObject({
            outcome: 'rejected',
            task: { id: rejectTask.id, column: 'running' },
            handoff: { id: h3.id, decision: 'rejected', decisionNote: '缺少边界单测，请补齐' }
        })
        expect(continueCalls).toHaveLength(1)
        expect(continueCalls[0].taskId).toBe(rejectTask.id)
        expect(continueCalls[0].prompt).toContain('缺少边界单测，请补齐')
        expect(h.rejectedNotices).toHaveLength(1)
        expect(h.rejectedNotices[0]).toMatchObject({
            reason: '缺少边界单测，请补齐',
            handoffId: h3.id,
            handoffVersion: 1
        })
    })

    it('task_pr_open and task_pr_merge enforce ownership and isGitHostOwner namespace boundary', async () => {
        const openCalls: Array<{ taskId: string; ns: string; opts?: Record<string, unknown> }> = []
        const mergeCalls: Array<{ taskId: string; ns: string; opts?: Record<string, unknown> }> = []
        const samplePull: TaskPullRequest = {
            url: 'https://github.com/example/repo/pull/42',
            number: 42,
            state: 'open',
            title: 'Add feature',
            headBranch: 'feat/demo',
            baseBranch: 'main',
            isDraft: false,
            mergeable: true,
            checks: 'passing',
            checkedAt: Date.now()
        }
        const mockReview = {
            openPullRequest: async (taskId: string, ns: string, opts?: Record<string, unknown>) => {
                openCalls.push({ taskId, ns, opts })
                return { outcome: 'ok' as const, value: samplePull }
            },
            mergePullRequest: async (taskId: string, ns: string, opts?: Record<string, unknown>) => {
                mergeCalls.push({ taskId, ns, opts })
                return { outcome: 'ok' as const, value: { ...samplePull, state: 'merged' as const } }
            }
        } as unknown as TaskReviewService

        // Owner namespace ('default'): succeeds on own task, rejects Bob's task.
        const owner = buildFullRoutes({ namespace: 'default', taskReview: mockReview })
        const aliceTask = owner.store.tasks.create({
            namespace: 'default',
            title: 'PR card',
            prompt: 'p',
            workdir: '/workspace/alice/repo',
            isolation: 'worktree',
            spawn: { flavor: 'claude' }
        })
        const bobTask = owner.store.tasks.create({
            namespace: 'default',
            title: 'Bob PR card',
            prompt: 'p',
            workdir: '/workspace/bob/repo',
            isolation: 'worktree',
            spawn: { flavor: 'claude' }
        })

        expect((await owner.reqPost(`/tasks/${bobTask.id}/pr/open`, {})).status).toBe(404)
        expect((await owner.reqPost(`/tasks/${bobTask.id}/pr/merge`, {})).status).toBe(404)

        const opened = await owner.reqPost(`/tasks/${aliceTask.id}/pr/open`, {
            title: 'feat: custom title',
            baseBranch: 'main',
            draft: true
        })
        expect(opened.status).toBe(201)
        expect(openCalls).toEqual([{
            taskId: aliceTask.id,
            ns: 'default',
            opts: { title: 'feat: custom title', baseBranch: 'main', draft: true }
        }])

        const merged = await owner.reqPost(`/tasks/${aliceTask.id}/pr/merge`, {})
        expect(merged.status).toBe(200)
        expect(mergeCalls).toEqual([{ taskId: aliceTask.id, ns: 'default', opts: { method: 'squash' } }])

        // Non-owner namespace ('team-b'): strictly rejected with 403 git_host_owner_only, never calls TaskReviewService!
        const nonOwner = buildFullRoutes({ namespace: 'team-b', taskReview: mockReview })
        const teamTask = nonOwner.store.tasks.create({
            namespace: 'team-b',
            title: 'Team PR card',
            prompt: 'p',
            workdir: '/workspace/alice/repo',
            isolation: 'worktree',
            spawn: { flavor: 'claude' }
        })
        const deniedOpen = await nonOwner.reqPost(`/tasks/${teamTask.id}/pr/open`, {})
        expect(deniedOpen.status).toBe(403)
        expect(await deniedOpen.json()).toMatchObject({ code: 'git_host_owner_only' })

        const deniedMerge = await nonOwner.reqPost(`/tasks/${teamTask.id}/pr/merge`, { method: 'squash' })
        expect(deniedMerge.status).toBe(403)
        expect(await deniedMerge.json()).toMatchObject({ code: 'git_host_owner_only' })
        expect(openCalls).toHaveLength(1)
        expect(mergeCalls).toHaveLength(1)
    })

    it('task_handoff_agent picks a heterogeneous flavor, cancels/retires the stuck session without deleting worktrees, and refuses offline machines early', async () => {
        const canceled: string[] = []
        const retired: string[] = []
        const adopted: Array<{ sessionId: string; title?: string }> = []
        const handoffCalls: Array<{ sessionId: string; ns: string; input: Record<string, unknown> }> = []

        const mockOrch = {
            cancelTask: async (taskId: string) => {
                canceled.push(taskId)
                return { outcome: 'canceled' as const }
            },
            retireSession: async (task: StoredTask) => {
                retired.push(task.id)
                return 'stopped' as const
            },
            adoptSession: (sessionId: string, opts: { title?: string }) => {
                adopted.push({ sessionId, title: opts.title })
                return { outcome: 'adopted' as const, task: { id: 'task-takeover-1' } }
            }
        } as unknown as TaskOrchestrator

        const h = buildFullRoutes({
            orchestrator: mockOrch,
            onHandoffSessionCall: (sessionId, ns, input) => handoffCalls.push({ sessionId, ns, input })
        })

        const stuckTask = h.store.tasks.create({
            namespace: 'default',
            title: 'Stuck refactor',
            prompt: 'refactor',
            workdir: '/workspace/alice/repo',
            machineId: 'm-ho-1',
            isolation: 'worktree',
            spawn: { flavor: 'claude' }
        })
        h.store.sessions.getOrCreateSession('sess-stuck-1', { path: '/workspace/alice/repo', host: 'box-1', machineId: 'm-ho-1', flavor: 'claude' }, {}, 'default', undefined, undefined, undefined, 'sess-stuck-1')
        h.store.tasks.startRun({ taskId: stuckTask.id, namespace: 'default', origin: 'user', sessionId: 'sess-stuck-1' })
        h.sessions.set('sess-stuck-1', {
            id: 'sess-stuck-1',
            namespace: 'default',
            active: true,
            metadata: { path: '/workspace/alice/repo', host: 'box-1', machineId: 'm-ho-1', flavor: 'claude' }
        } as unknown as Session)

        // 1) Offline machine -> fails early with 503 BEFORE cancelling or retiring the source task!
        h.registerMachine('m-ho-1', false)
        const offlineRes = await h.reqPost(`/tasks/${stuckTask.id}/handoff-agent`, { note: 'Take over' })
        expect(offlineRes.status).toBe(503)
        expect(canceled).toHaveLength(0)
        expect(handoffCalls).toHaveLength(0)

        // 2) Machine online advertising agy + claude -> auto-picks heterogeneous 'agy' (avoiding current 'claude').
        h.registerMachine('m-ho-1', true, {
            runnerState: {
                status: 'running',
                capabilities: {
                    agentConfigs: [
                        { flavor: 'claude', fields: [] },
                        { flavor: 'agy', fields: [] }
                    ]
                }
            }
        })
        const res = await h.reqPost(`/tasks/${stuckTask.id}/handoff-agent`, {
            targetModel: 'gemini-pro',
            note: 'Quota hit on claude, continue tests'
        })
        expect(res.status).toBe(201)
        expect(await res.json()).toMatchObject({
            outcome: 'handed_off',
            sourceTaskId: stuckTask.id,
            sourceSessionId: 'sess-stuck-1',
            targetFlavor: 'agy',
            targetModel: 'gemini-pro',
            sessionId: 'sess-takeover-1',
            taskId: 'task-takeover-1',
            sessionPath: '/sessions/sess-takeover-1'
        })
        expect(canceled).toEqual([stuckTask.id])
        expect(retired).toEqual([stuckTask.id])
        expect(adopted).toEqual([{ sessionId: 'sess-takeover-1', title: 'Takeover title' }])
        expect(handoffCalls).toHaveLength(1)
        expect(handoffCalls[0].input).toMatchObject({
            agent: 'agy',
            model: 'gemini-pro',
            instruction: 'Quota hit on claude, continue tests',
            includeToolSummary: true,
            includeScratchlist: true
        })

        // 3) Task without session -> 409 no_session; Bob's task -> 404.
        const noSessTask = h.store.tasks.create({
            namespace: 'default',
            title: 'Backlog only',
            prompt: 'p',
            workdir: '/workspace/alice/repo',
            isolation: 'simple',
            spawn: { flavor: 'claude' }
        })
        expect((await h.reqPost(`/tasks/${noSessTask.id}/handoff-agent`, {})).status).toBe(409)

        const bobTask = h.store.tasks.create({
            namespace: 'default',
            title: 'Bob task',
            prompt: 'p',
            workdir: '/workspace/bob/repo',
            isolation: 'simple',
            spawn: { flavor: 'claude' }
        })
        expect((await h.reqPost(`/tasks/${bobTask.id}/handoff-agent`, {})).status).toBe(404)
    })
})
