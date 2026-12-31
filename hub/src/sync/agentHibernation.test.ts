import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import type { SessionEndReason } from '@hapi/protocol'
import type { KillSessionRequest } from '@hapi/protocol/rpcMethods'
import type { Session, SyncEvent } from '@hapi/protocol/types'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { TerminalRegistry } from '../socket/terminalRegistry'
import { SSEManager } from '../sse/sseManager'
import { VisibilityTracker } from '../visibility/visibilityTracker'
import { NotificationHub } from '../notifications/notificationHub'
import type { NotificationChannel } from '../notifications/notificationTypes'
import type { WebAppEnv } from '../web/middleware/auth'
import { createMessagesRoutes } from '../web/routes/messages'
import { AgentHibernationController } from './agentHibernation'
import { SyncEngine } from './syncEngine'
import { TaskOrchestrator, runStatusForEndReason } from './taskOrchestrator'

type HarnessOptions = {
    env?: NodeJS.ProcessEnv
    enabled?: boolean
    idleMs?: number
    scanIntervalMs?: number
    initialNow?: number
    killImpl?: (sessionId: string, request: KillSessionRequest) => Promise<void>
    spawnImpl?: (machineId: string, existingSessionId?: string) => Promise<{ type: 'success'; sessionId: string } | { type: 'error'; message: string }>
}

function createHarness(options: HarnessOptions = {}) {
    let clock = options.initialNow ?? Date.now()
    let sessionSeq = 0
    const store = new Store(':memory:')
    const visibilityTracker = new VisibilityTracker()
    const sseManager = new SSEManager(0, visibilityTracker)
    const terminalRegistry = new TerminalRegistry({ idleTimeoutMs: 0 })

    const cliRooms = new Map<string, Set<string>>()
    const terminalRooms = new Map<string, Set<string>>()
    const emittedCliUpdates: Array<{ room: string; payload: unknown }> = []
    const emittedTerminalOutput: Array<{ room: string; payload: unknown }> = []

    const io = {
        of: (namespace: string) => {
            const rooms = namespace === '/terminal' ? terminalRooms : cliRooms
            const sink = namespace === '/terminal' ? emittedTerminalOutput : emittedCliUpdates
            return {
                adapter: { rooms },
                to: (room: string) => ({
                    emit: (_event: string, payload: unknown) => {
                        sink.push({ room, payload })
                    }
                })
            }
        }
    }

    const engine = new SyncEngine(store, io as never, new RpcRegistry(), sseManager)
    const events: SyncEvent[] = []
    engine.subscribe((event) => events.push(event))

    const killCalls: Array<{ sessionId: string; request: KillSessionRequest }> = []
    const spawnCalls: Array<{ machineId: string; existingSessionId?: string }> = []

    const gateway = (engine as unknown as {
        rpcGateway: {
            killSession: (sessionId: string, request?: KillSessionRequest) => Promise<void>
            spawnSession: (
                machineId: string,
                directory: string,
                agent?: string,
                model?: string,
                modelReasoningEffort?: string,
                yolo?: boolean,
                sessionType?: string,
                worktreeName?: string,
                resumeSessionId?: string,
                effort?: string,
                permissionMode?: string,
                serviceTier?: string,
                existingSessionId?: string
            ) => Promise<{ type: 'success'; sessionId: string } | { type: 'error'; message: string }>
        }
    }).rpcGateway

    gateway.killSession = async (sessionId: string, request: KillSessionRequest = {}) => {
        killCalls.push({ sessionId, request })
        if (options.killImpl) {
            await options.killImpl(sessionId, request)
            return
        }
        const current = engine.getSession(sessionId)
        if (current?.metadata) {
            const { archivedBy: _a, archiveReason: _r, ...rest } = current.metadata
            store.sessions.updateSessionMetadata(
                sessionId,
                {
                    ...rest,
                    lifecycleState: 'hibernated',
                    lifecycleStateSince: clock
                },
                current.metadataVersion,
                current.namespace,
                { touchUpdatedAt: false }
            )
            ;(engine as unknown as { sessionCache: { refreshSession: (id: string) => void } }).sessionCache.refreshSession(sessionId)
        }
        cliRooms.delete(`session:${sessionId}`)
        engine.handleSessionEnd({ sid: sessionId, time: clock, reason: request.hibernate ? 'hibernated' : 'terminated' })
    }

    gateway.spawnSession = async (
        machineId: string,
        _directory: string,
        _agent?: string,
        _model?: string,
        _modelReasoningEffort?: string,
        _yolo?: boolean,
        _sessionType?: string,
        _worktreeName?: string,
        _resumeSessionId?: string,
        _effort?: string,
        _permissionMode?: string,
        _serviceTier?: string,
        existingSessionId?: string
    ) => {
        spawnCalls.push({ machineId, existingSessionId })
        if (options.spawnImpl) {
            return await options.spawnImpl(machineId, existingSessionId)
        }
        const targetId = existingSessionId ?? 'spawned-session'
        cliRooms.set(`session:${targetId}`, new Set(['cli-resumed']))
        engine.handleSessionAlive({ sid: targetId, time: clock, thinking: false })
        return { type: 'success', sessionId: targetId }
    }

    const controller = new AgentHibernationController({
        syncEngine: engine,
        store,
        sseManager,
        terminalRegistry,
        getAgentTerminalSubscriberCount: (sessionId) => terminalRooms.get(`agent-session:${sessionId}`)?.size ?? 0,
        env: options.env,
        enabled: options.enabled,
        ...('idleMs' in options ? { idleMs: options.idleMs } : { idleMs: 60_000 }),
        ...('scanIntervalMs' in options ? { scanIntervalMs: options.scanIntervalMs } : { scanIntervalMs: 60_000 }),
        now: () => clock
    })

    const addOnlineMachine = (
        machineId = 'machine-1',
        host = 'devbox',
        capabilities?: { piExistingSessionResume?: boolean }
    ) => {
        engine.getOrCreateMachine(
            machineId,
            { host, platform: 'linux', version: '1.0.0' },
            { status: 'running', ...(capabilities ? { capabilities } : {}) },
            'default'
        )
        engine.handleMachineAlive({ machineId, time: clock })
    }

    const createIdleSession = (overrides?: {
        tag?: string
        flavor?: string
        machineId?: string
        host?: string
        path?: string
        claudeSessionId?: string
        codexSessionId?: string
        agySessionId?: string
        piSessionId?: string
        cursorSessionId?: string
        idleAgeMs?: number
        thinking?: boolean
        controlledByUser?: boolean
        requests?: Record<string, unknown>
        metadataExtra?: Record<string, unknown>
    }): Session => {
        const idleAgeMs = overrides?.idleAgeMs ?? 120_000
        const createdAt = clock - idleAgeMs
        const flavor = overrides?.flavor ?? 'claude'
        sessionSeq += 1
        const metadata: Record<string, unknown> = {
            path: overrides?.path ?? '/workspace/project',
            host: overrides?.host ?? 'devbox',
            machineId: overrides?.machineId ?? 'machine-1',
            flavor,
            lifecycleState: 'running',
            lifecycleStateSince: createdAt,
            ...(flavor === 'claude' ? { claudeSessionId: overrides?.claudeSessionId ?? `claude-native-${sessionSeq}` } : {}),
            ...(flavor === 'codex' ? { codexSessionId: overrides?.codexSessionId ?? `codex-native-${sessionSeq}` } : {}),
            ...(flavor === 'agy' ? { agySessionId: overrides?.agySessionId ?? `agy-native-${sessionSeq}` } : {}),
            ...(flavor === 'pi' ? { piSessionId: overrides?.piSessionId ?? `pi-native-${sessionSeq}` } : {}),
            ...(flavor === 'cursor' ? { cursorSessionId: overrides?.cursorSessionId ?? `cursor-native-${sessionSeq}` } : {}),
            ...(overrides?.metadataExtra ?? {})
        }
        const agentState = {
            controlledByUser: overrides?.controlledByUser ?? false,
            requests: overrides?.requests ?? {},
            completedRequests: {}
        }
        const session = engine.getOrCreateSession(
            overrides?.tag ?? `tag-${sessionSeq}-${Math.random().toString(36).slice(2)}`,
            metadata,
            agentState,
            'default'
        )
        cliRooms.set(`session:${session.id}`, new Set(['cli-1']))
        engine.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: overrides?.thinking ?? false })
        // Backdate persisted timestamps deterministically for clock-driven tests
        const live = engine.getSession(session.id)!
        live.createdAt = createdAt
        live.updatedAt = createdAt
        live.thinkingAt = createdAt
        live.activeTurnStartedAt = null
        live.derivedToolWork = false
        return live
    }

    const cleanup = () => {
        controller.stop()
        engine.stop()
        sseManager.stop()
    }

    return {
        store,
        engine,
        controller,
        sseManager,
        visibilityTracker,
        terminalRegistry,
        cliRooms,
        terminalRooms,
        events,
        killCalls,
        spawnCalls,
        emittedCliUpdates,
        emittedTerminalOutput,
        getNow: () => clock,
        setNow: (next: number) => { clock = next },
        advanceNow: (deltaMs: number) => { clock += deltaMs },
        addOnlineMachine,
        createIdleSession,
        cleanup
    }
}

describe('AgentHibernationController configuration', () => {
    it('enables by default with 30m idle window and clamps out-of-range idle env values', () => {
        const hDefault = createHarness({ env: {}, idleMs: undefined, scanIntervalMs: undefined })
        const hLow = createHarness({ env: { DUGONG_AGENT_HIBERNATION_IDLE_MS: '5000' }, idleMs: undefined })
        const hHigh = createHarness({ env: { DUGONG_AGENT_HIBERNATION_IDLE_MS: '999999999' }, idleMs: undefined })
        const hDisabledZero = createHarness({ env: { DUGONG_AGENT_HIBERNATION_ENABLED: '0' }, idleMs: undefined })
        const hDisabledFalse = createHarness({ env: { DUGONG_AGENT_HIBERNATION_ENABLED: 'false' }, idleMs: undefined })
        try {
            expect(hDefault.controller.config).toEqual({
                enabled: true,
                idleMs: 30 * 60 * 1000,
                scanIntervalMs: 60_000
            })
            expect(hLow.controller.config.idleMs).toBe(60_000)
            expect(hHigh.controller.config.idleMs).toBe(24 * 60 * 60 * 1000)
            expect(hDisabledZero.controller.config.enabled).toBe(false)
            expect(hDisabledFalse.controller.config.enabled).toBe(false)
        } finally {
            hDefault.cleanup()
            hLow.cleanup()
            hHigh.cleanup()
            hDisabledZero.cleanup()
            hDisabledFalse.cleanup()
        }
    })
})

describe('AgentHibernationController 8 safety gates', () => {
    it('Gate 1: blocks thinking, activeTurnStartedAt, derivedToolWork, inactive, and controlledByUser; allows done idle session', () => {
        const h = createHarness({ idleMs: 60_000 })
        try {
            h.addOnlineMachine()
            const session = h.createIdleSession({ idleAgeMs: 120_000 })
            expect(h.controller.evaluateSession(session).eligible).toBe(true)

            session.thinking = true
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'idle_state' })
            session.thinking = false

            session.activeTurnStartedAt = h.getNow() - 10_000
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'idle_state' })
            session.activeTurnStartedAt = null

            session.derivedToolWork = true
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'idle_state' })
            session.derivedToolWork = false

            session.agentState = { ...(session.agentState ?? {}), controlledByUser: true }
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'idle_state' })
            session.agentState = { ...(session.agentState ?? {}), controlledByUser: false }

            session.active = false
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'idle_state' })
            session.active = true

            expect(h.controller.evaluateSession(session).eligible).toBe(true)
        } finally {
            h.cleanup()
        }
    })

    it('Gate 2: blocks visible SSE viewer, allows hidden viewer, and resets idle clock when viewer leaves or hides', () => {
        const h = createHarness({ idleMs: 60_000 })
        try {
            h.addOnlineMachine()
            const session = h.createIdleSession({ idleAgeMs: 120_000 })

            // Hidden subscription does not block
            h.sseManager.subscribe({
                id: 'sub-hidden',
                namespace: 'default',
                sessionId: session.id,
                visibility: 'hidden',
                send: () => {},
                sendHeartbeat: () => {}
            })
            expect(h.controller.evaluateSession(session).eligible).toBe(true)

            // Switching to visible blocks hibernation
            h.visibilityTracker.setVisibility('sub-hidden', 'default', 'visible')
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'viewer_active' })

            // Switching back to hidden at t=10_005_000 resets idle clock
            h.advanceNow(5_000)
            h.visibilityTracker.setVisibility('sub-hidden', 'default', 'hidden')
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'idle_window_not_elapsed' })

            // Just before 60s elapsed -> still blocked
            h.advanceNow(59_999)
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'idle_window_not_elapsed' })

            // At 60s elapsed -> eligible
            h.advanceNow(1)
            expect(h.controller.evaluateSession(session).eligible).toBe(true)

            // Opening a second visible subscription then unsubscribing resets clock again
            h.sseManager.subscribe({
                id: 'sub-vis',
                namespace: 'default',
                sessionId: session.id,
                visibility: 'visible',
                send: () => {},
                sendHeartbeat: () => {}
            })
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'viewer_active' })
            h.advanceNow(10_000)
            h.sseManager.unsubscribe('sub-vis')
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'idle_window_not_elapsed' })

            h.advanceNow(60_000)
            expect(h.controller.evaluateSession(session).eligible).toBe(true)
        } finally {
            h.cleanup()
        }
    })

    it('Gate 3: blocks when user terminal or agent-terminal subscriber is attached', () => {
        const h = createHarness({ idleMs: 60_000 })
        try {
            h.addOnlineMachine()
            const session = h.createIdleSession({ idleAgeMs: 120_000 })

            h.terminalRegistry.register('term-1', session.id, 'web-sock-1', 'cli-sock-1')
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'terminal_attached' })
            h.terminalRegistry.remove('term-1')
            expect(h.controller.evaluateSession(session).eligible).toBe(true)

            h.terminalRooms.set(`agent-session:${session.id}`, new Set(['viewer-1']))
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'terminal_attached' })
            h.terminalRooms.delete(`agent-session:${session.id}`)
            expect(h.controller.evaluateSession(session).eligible).toBe(true)
        } finally {
            h.cleanup()
        }
    })

    it('Gate 4: blocks background tasks/agents/awaited, pending requests, queued/scheduled/indeterminate user messages; ignores non-user agent events', () => {
        const h = createHarness({ idleMs: 60_000 })
        try {
            h.addOnlineMachine()
            const session = h.createIdleSession({ idleAgeMs: 120_000 })

            // Background counts
            session.backgroundTaskCount = 1
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'pending_work' })
            session.backgroundTaskCount = 0

            session.backgroundAgentCount = 1
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'pending_work' })
            session.backgroundAgentCount = 0

            session.backgroundAwaitedCount = 1
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'pending_work' })
            session.backgroundAwaitedCount = 0

            // Pending permission/question request
            session.agentState = {
                ...(session.agentState ?? {}),
                requests: { 'req-1': { tool: 'Bash', arguments: {} } }
            }
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'pending_work' })
            session.agentState = { ...(session.agentState ?? {}), requests: {} }

            // Non-user agent event with localId (e.g. compaction marker) must NOT block
            h.store.messages.addMessage(
                session.id,
                { role: 'agent', content: { type: 'event', data: { type: 'message', message: 'compaction started' } } },
                'agent-event-1'
            )
            expect(h.controller.evaluateSession(session).eligible).toBe(true)

            // Queued immediate user message blocks
            h.store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'follow up' } },
                'local-queued-1'
            )
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'pending_work' })

            // Indeterminate user message still blocks
            h.store.messages.setMessagesDeliveryState(session.id, ['local-queued-1'], 'indeterminate')
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'pending_work' })

            // Once invoked, unblocks
            h.store.messages.markMessagesInvoked(session.id, ['local-queued-1'], h.getNow() - 90_000)
            expect(h.controller.evaluateSession(session).eligible).toBe(true)

            // Future scheduled user message blocks
            h.store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'later' } },
                'local-scheduled-1',
                h.getNow() + 600_000
            )
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'pending_work' })
            h.store.messages.cancelQueuedMessage(session.id, 'local-scheduled-1')
            expect(h.controller.evaluateSession(session).eligible).toBe(true)
        } finally {
            h.cleanup()
        }
    })

    it('Gate 5: blocks running task run, active goal lead, and unfinished transitions; allows done task and paused goal', () => {
        const h = createHarness({ idleMs: 60_000 })
        try {
            h.addOnlineMachine()
            const session = h.createIdleSession({ idleAgeMs: 120_000 })

            // Running task run blocks
            const task = h.store.tasks.create({
                namespace: 'default',
                title: 'Active card',
                prompt: 'Do work',
                workdir: '/workspace/project',
                machineId: 'machine-1',
                column: 'ready',
                spawn: { flavor: 'claude' }
            })
            const started = h.store.tasks.startRun({
                taskId: task.id,
                namespace: 'default',
                origin: 'user',
                sessionId: session.id,
                column: 'running'
            })
            expect(started.outcome).toBe('started')
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'task_goal_or_transition' })

            // Moving task to done settles the run -> unblocks
            h.store.tasks.move(task.id, 'default', 'done')
            expect(h.controller.evaluateSession(session).eligible).toBe(true)

            // Active goal lead blocks; paused goal lead allows
            const goal = h.store.taskGoals.create({
                namespace: 'default',
                workspaceUserId: 'user-1',
                title: 'Ship M2',
                machineId: 'machine-1',
                workdir: '/workspace/project',
                spawn: { flavor: 'claude' },
                leadTaskId: task.id
            })
            h.store.taskGoals.transition(goal.id, ['aligning'], 'active')
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'task_goal_or_transition' })

            h.store.taskGoals.transition(goal.id, ['active'], 'paused')
            expect(h.controller.evaluateSession(session).eligible).toBe(true)

            // Unfinished opencodeClearOperation blocks; completed allows
            session.metadata = {
                ...session.metadata!,
                opencodeClearOperation: { replacementSessionId: 'sess-next', state: 'reserved', updatedAt: h.getNow() }
            }
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'task_goal_or_transition' })
            session.metadata = {
                ...session.metadata!,
                opencodeClearOperation: { replacementSessionId: 'sess-next', state: 'completed', updatedAt: h.getNow() }
            }
            expect(h.controller.evaluateSession(session).eligible).toBe(true)
            session.metadata = { ...session.metadata!, opencodeClearOperation: undefined }

            // piResumeAttempt and ptyResumeAttempt block
            session.metadata = {
                ...session.metadata!,
                piResumeAttempt: { state: 'resuming', machineId: 'machine-1', startedAt: h.getNow() }
            }
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'task_goal_or_transition' })
            session.metadata = { ...session.metadata!, piResumeAttempt: undefined }

            session.metadata = {
                ...session.metadata!,
                ptyResumeAttempt: { state: 'resuming', machineId: 'machine-1', startedAt: h.getNow() }
            }
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'task_goal_or_transition' })
            session.metadata = { ...session.metadata!, ptyResumeAttempt: undefined }

            // historyActionsInFlight blocks
            const historySet = (h.engine as unknown as { historyActionsInFlight: Set<string> }).historyActionsInFlight
            historySet.add(session.id)
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'task_goal_or_transition' })
            historySet.delete(session.id)
            expect(h.controller.evaluateSession(session).eligible).toBe(true)
        } finally {
            h.cleanup()
        }
    })

    it('Gate 6: requires resumable target and online machine (excludes dsh, offline machine, strict cursor/pi machine, pi capability)', () => {
        const h = createHarness({ idleMs: 60_000 })
        try {
            // No online machine -> blocked
            const claudeSession = h.createIdleSession({ flavor: 'claude', idleAgeMs: 120_000 })
            expect(h.controller.evaluateSession(claudeSession)).toEqual({ eligible: false, reason: 'not_resumable_or_offline' })

            // Online machine without Pi resume capability
            h.addOnlineMachine('machine-1', 'devbox')
            expect(h.controller.evaluateSession(claudeSession).eligible).toBe(true)

            // Non-resumable flavor dsh -> blocked
            const dshSession = h.createIdleSession({ flavor: 'dsh', idleAgeMs: 120_000 })
            expect(h.controller.evaluateSession(dshSession)).toEqual({ eligible: false, reason: 'not_resumable_or_offline' })

            // Pi session requires runner capability + matching machineId
            const piSession = h.createIdleSession({ flavor: 'pi', machineId: 'machine-1', idleAgeMs: 120_000 })
            expect(h.controller.evaluateSession(piSession)).toEqual({ eligible: false, reason: 'not_resumable_or_offline' })

            h.addOnlineMachine('machine-pi', 'devbox', { piExistingSessionResume: true })
            const piReadySession = h.createIdleSession({ flavor: 'pi', machineId: 'machine-pi', idleAgeMs: 120_000 })
            expect(h.controller.evaluateSession(piReadySession).eligible).toBe(true)

            // Cursor requires strict machineId match (host fallback must not qualify)
            const cursorOtherMachine = h.createIdleSession({ flavor: 'cursor', machineId: 'offline-box', host: 'devbox', idleAgeMs: 120_000 })
            expect(h.controller.evaluateSession(cursorOtherMachine)).toEqual({ eligible: false, reason: 'not_resumable_or_offline' })
        } finally {
            h.cleanup()
        }
    })

    it('Gate 7: enforces exact idleMs baseline across all timestamps and ignores idle keepalive heartbeats', () => {
        const h = createHarness({ idleMs: 60_000 })
        try {
            h.addOnlineMachine()
            const session = h.createIdleSession({ idleAgeMs: 60_000 })

            // Exact threshold (60_000ms) passes
            expect(h.controller.evaluateSession(session).eligible).toBe(true)

            // Repeated idle keepalive (thinking: false) must NOT bump thinkingAt
            const beforeThinkingAt = session.thinkingAt
            h.engine.handleSessionAlive({ sid: session.id, time: h.getNow() - 1_000, thinking: false })
            expect(session.thinkingAt).toBe(beforeThinkingAt)
            expect(h.controller.evaluateSession(session).eligible).toBe(true)

            // 1ms short of threshold via updatedAt -> blocked
            session.updatedAt = h.getNow() - 59_999
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'idle_window_not_elapsed' })

            h.advanceNow(1)
            expect(h.controller.evaluateSession(session).eligible).toBe(true)

            // Recent lifecycleStateSince resets baseline
            session.metadata = { ...session.metadata!, lifecycleStateSince: h.getNow() - 30_000 }
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'idle_window_not_elapsed' })
            h.advanceNow(30_000)
            expect(h.controller.evaluateSession(session).eligible).toBe(true)
        } finally {
            h.cleanup()
        }
    })

    it('Gate 8: blocks hibernation during in-flight send/resume and rechecks before firing KillSession', async () => {
        const h = createHarness({ idleMs: 60_000 })
        try {
            h.addOnlineMachine()
            const session = h.createIdleSession({ idleAgeMs: 120_000 })

            const releaseSend = await h.engine.hibernationCoordinator.acquireSendGuard(session.id)
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'in_flight_race' })
            const duringSend = await h.controller.scan()
            expect(duringSend.hibernated).toEqual([])
            expect(h.killCalls).toHaveLength(0)
            releaseSend()

            const releaseResume = await h.engine.hibernationCoordinator.acquireResumeGuard(session.id)
            expect(h.controller.evaluateSession(session)).toEqual({ eligible: false, reason: 'in_flight_race' })
            releaseResume()

            expect(h.controller.evaluateSession(session).eligible).toBe(true)
        } finally {
            h.cleanup()
        }
    })
})

describe('AgentHibernationController execution, legacy fallback, and task/alert safety', () => {
    it('hibernates eligible session cleanly without writing archived, triggering notifications, or failing tasks', async () => {
        const h = createHarness({ idleMs: 60_000 })
        const completionCalls: Array<{ sessionId: string; reason: SessionEndReason }> = []
        const channel: NotificationChannel = {
            sendReady: async () => {},
            sendPermissionRequest: async () => {},
            sendTaskNotification: async () => {},
            sendSessionCompletion: async (session, reason) => {
                completionCalls.push({ sessionId: session.id, reason })
            }
        }
        const notificationHub = new NotificationHub(h.engine, [channel])
        const orchestrator = new TaskOrchestrator({
            store: h.store,
            getSession: (id) => {
                const s = h.engine.getSession(id)
                if (!s) return null
                return {
                    id: s.id,
                    namespace: s.namespace,
                    active: s.active,
                    thinking: s.thinking,
                    agentState: s.agentState,
                    lifecycleState: s.metadata?.lifecycleState ?? null
                }
            },
            spawnSession: async () => ({ type: 'error', message: 'unused' }),
            sendMessage: async () => {},
            subscribe: (listener) => h.engine.subscribe(listener)
        })

        try {
            h.addOnlineMachine()
            const session = h.createIdleSession({ idleAgeMs: 120_000 })

            const result = await h.controller.scan()
            expect(result.hibernated).toEqual([session.id])
            expect(h.killCalls).toEqual([{ sessionId: session.id, request: { hibernate: true } }])

            const after = h.engine.getSession(session.id)!
            expect(after.active).toBe(false)
            expect(after.metadata?.lifecycleState).toBe('hibernated')
            expect(after.metadata?.archivedBy).toBeUndefined()
            expect(after.metadata?.archiveReason).toBeUndefined()
            expect(completionCalls).toEqual([])
            expect(h.events.some((e) => e.type === 'session-ended' && e.sessionId === session.id && e.reason === 'hibernated')).toBe(true)
            expect(h.emittedTerminalOutput).toEqual([])

            // Verify TaskOrchestrator treats hibernated reason as non-settling (never failed/canceled)
            expect(runStatusForEndReason('hibernated')).toBeNull()
        } finally {
            orchestrator.stop()
            notificationHub.stop()
            h.cleanup()
        }
    })

    it('falls back to lifecycleState=hibernated when legacy CLI exits as archived/terminated, preserving metadata and never overwriting reactivated sessions', async () => {
        let legacyMode: 'legacy-archive' | 'reactivated' = 'legacy-archive'
        const h = createHarness({
            idleMs: 60_000,
            killImpl: async (sessionId) => {
                const current = h.engine.getSession(sessionId)!
                if (legacyMode === 'legacy-archive') {
                    // Legacy CLI ignores { hibernate: true } and writes archived + terminated
                    h.store.sessions.updateSessionMetadata(
                        sessionId,
                        {
                            ...current.metadata,
                            lifecycleState: 'archived',
                            lifecycleStateSince: h.getNow(),
                            archivedBy: 'cli',
                            archiveReason: 'User terminated'
                        },
                        current.metadataVersion,
                        current.namespace,
                        { touchUpdatedAt: false }
                    )
                    ;(h.engine as unknown as { sessionCache: { refreshSession: (id: string) => void } }).sessionCache.refreshSession(sessionId)
                    h.cliRooms.delete(`session:${sessionId}`)
                    h.engine.handleSessionEnd({ sid: sessionId, time: h.getNow(), reason: 'terminated' })
                    return
                }
                // Session reactivated immediately instead of staying stopped
                h.engine.handleSessionAlive({ sid: sessionId, time: h.getNow(), thinking: false })
            }
        })

        try {
            h.addOnlineMachine()
            const session = h.createIdleSession({
                idleAgeMs: 120_000,
                metadataExtra: { name: 'Keep My Title' }
            })

            const result = await h.controller.scan()
            expect(result.hibernated).toEqual([session.id])

            const after = h.engine.getSession(session.id)!
            expect(after.active).toBe(false)
            expect(after.metadata?.lifecycleState).toBe('hibernated')
            expect(after.metadata?.name).toBe('Keep My Title')
            expect(after.metadata?.archivedBy).toBeUndefined()
            expect(after.metadata?.archiveReason).toBeUndefined()
            // Hub upgraded legacy 'terminated' end event to 'hibernated'
            expect(h.events.some((e) => e.type === 'session-ended' && e.sessionId === session.id && e.reason === 'hibernated')).toBe(true)

            // Verify fallback never overwrites an active/reactivated session
            legacyMode = 'reactivated'
            const liveSession = h.createIdleSession({ idleAgeMs: 120_000 })
            const ok = await h.engine.hibernateSession(liveSession.id, { inactiveTimeoutMs: 50 })
            expect(ok).toBe(false)
            expect(h.engine.getSession(liveSession.id)?.active).toBe(true)
            expect(h.engine.getSession(liveSession.id)?.metadata?.lifecycleState).toBe('running')
        } finally {
            h.cleanup()
        }
    })
})

describe('Transparent wake on REST messages, automation sendMessage, and hibernate/wake race', () => {
    it('POST /api/sessions/:id/messages transparently wakes hibernated session and still returns 409 for archived/inactive sessions', async () => {
        const h = createHarness({ idleMs: 60_000 })
        try {
            h.addOnlineMachine()
            const hibernated = h.createIdleSession({ idleAgeMs: 120_000 })
            await h.controller.scan()
            expect(h.engine.getSession(hibernated.id)?.active).toBe(false)
            expect(h.engine.getSession(hibernated.id)?.metadata?.lifecycleState).toBe('hibernated')

            const archived = h.createIdleSession({ idleAgeMs: 120_000 })
            h.store.sessions.updateSessionMetadata(
                archived.id,
                { ...archived.metadata, lifecycleState: 'archived', archiveReason: 'User terminated' },
                archived.metadataVersion,
                archived.namespace,
                { touchUpdatedAt: false }
            )
            ;(h.engine as unknown as { sessionCache: { refreshSession: (id: string) => void } }).sessionCache.refreshSession(archived.id)
            h.engine.handleSessionEnd({ sid: archived.id, time: h.getNow(), reason: 'terminated' })

            const app = new Hono<WebAppEnv>()
            app.use('*', async (c, next) => {
                c.set('namespace', 'default')
                await next()
            })
            app.route('/api', createMessagesRoutes(() => h.engine, h.store))

            // Non-hibernated inactive session keeps 409 session_inactive
            const archivedResp = await app.request(`/api/sessions/${archived.id}/messages`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: 'hello archived' })
            })
            expect(archivedResp.status).toBe(409)
            expect(await archivedResp.json()).toMatchObject({ code: 'session_inactive' })

            // Hibernated session wakes transparently and delivers message
            const wakeResp = await app.request(`/api/sessions/${hibernated.id}/messages`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: 'wake up from REST' })
            })
            expect(wakeResp.status).toBe(200)
            expect(h.spawnCalls).toHaveLength(1)
            expect(h.engine.getSession(hibernated.id)?.active).toBe(true)
            expect(h.engine.getSession(hibernated.id)?.metadata?.lifecycleState).toBe('running')
            const delivered = h.store.messages.getAllMessages(hibernated.id)
            expect(delivered.some((m) => JSON.stringify(m.content).includes('wake up from REST'))).toBe(true)
        } finally {
            h.cleanup()
        }
    })

    it('SyncEngine.sendMessage (automation) transparently wakes hibernated session and coalesces concurrent wakes into single-flight', async () => {
        let releaseSpawn!: () => void
        const spawnGate = new Promise<void>((resolve) => { releaseSpawn = resolve })
        const h = createHarness({
            idleMs: 60_000,
            spawnImpl: async (_machineId, existingSessionId) => {
                await spawnGate
                const id = existingSessionId!
                h.cliRooms.set(`session:${id}`, new Set(['cli-woken']))
                h.engine.handleSessionAlive({ sid: id, time: h.getNow(), thinking: false })
                return { type: 'success', sessionId: id }
            }
        })

        try {
            h.addOnlineMachine()
            const session = h.createIdleSession({ idleAgeMs: 120_000 })
            await h.controller.scan()
            expect(h.engine.getSession(session.id)?.metadata?.lifecycleState).toBe('hibernated')

            // Fire two concurrent automation sends while spawn is pending
            const send1 = h.engine.sendMessage(session.id, {
                text: 'automation event 1',
                sentFrom: 'automation',
                automation: 'ci_failed'
            })
            const send2 = h.engine.sendMessage(session.id, {
                text: 'automation event 2',
                sentFrom: 'automation',
                automation: 'review_comment'
            })

            // Release the single spawn
            await Promise.resolve()
            releaseSpawn()
            await Promise.all([send1, send2])

            // Single-flight coalescing: only ONE spawn occurred
            expect(h.spawnCalls).toHaveLength(1)
            expect(h.engine.getSession(session.id)?.active).toBe(true)
            expect(h.engine.getSession(session.id)?.metadata?.lifecycleState).toBe('running')
            const allText = h.store.messages.getAllMessages(session.id).map((m) => JSON.stringify(m.content)).join('\n')
            expect(allText).toContain('automation event 1')
            expect(allText).toContain('automation event 2')
        } finally {
            h.cleanup()
        }
    })

    it('serializes concurrent hibernate and sendMessage without dropping the message or killing the woken session', async () => {
        let releaseKill!: () => void
        const killGate = new Promise<void>((resolve) => { releaseKill = resolve })

        const h = createHarness({
            idleMs: 60_000,
            killImpl: async (sessionId, request) => {
                await killGate
                const current = h.engine.getSession(sessionId)!
                const { archivedBy: _a, archiveReason: _r, ...rest } = current.metadata!
                h.store.sessions.updateSessionMetadata(
                    sessionId,
                    { ...rest, lifecycleState: 'hibernated', lifecycleStateSince: h.getNow() },
                    current.metadataVersion,
                    current.namespace,
                    { touchUpdatedAt: false }
                )
                ;(h.engine as unknown as { sessionCache: { refreshSession: (id: string) => void } }).sessionCache.refreshSession(sessionId)
                h.cliRooms.delete(`session:${sessionId}`)
                h.engine.handleSessionEnd({ sid: sessionId, time: h.getNow(), reason: request.hibernate ? 'hibernated' : 'terminated' })
            }
        })

        try {
            h.addOnlineMachine()
            const session1 = h.createIdleSession({ idleAgeMs: 120_000 })
            const session2 = h.createIdleSession({ idleAgeMs: 120_000 })

            // Start scan — session1 enters killSession and pauses on killGate
            const scanPromise = h.controller.scan()
            await Promise.resolve()

            // While session1 is mid-hibernation, sendMessage arrives for session1,
            // AND session2 becomes actively viewed (testing pre-kill recheck on session2)
            const sendPromise = h.engine.sendMessage(session1.id, { text: 'race message', sentFrom: 'webapp' })
            h.sseManager.subscribe({
                id: 'viewer-session-2',
                namespace: 'default',
                sessionId: session2.id,
                visibility: 'visible',
                send: () => {},
                sendHeartbeat: () => {}
            })

            // Let session1's kill finish
            releaseKill()
            const [scanResult] = await Promise.all([scanPromise, sendPromise])

            // Session1 hibernated, then was immediately woken and received the message
            expect(scanResult.hibernated).toEqual([session1.id])
            expect(h.spawnCalls).toHaveLength(1)
            expect(h.engine.getSession(session1.id)?.active).toBe(true)
            expect(h.engine.getSession(session1.id)?.metadata?.lifecycleState).toBe('running')
            expect(h.store.messages.getAllMessages(session1.id).some((m) => JSON.stringify(m.content).includes('race message'))).toBe(true)

            // Session2 was caught by pre-kill recheck and NEVER killed
            expect(h.killCalls.map((c) => c.sessionId)).toEqual([session1.id])
            expect(h.engine.getSession(session2.id)?.active).toBe(true)
        } finally {
            h.cleanup()
        }
    })
})
