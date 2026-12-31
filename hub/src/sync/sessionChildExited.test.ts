import { describe, expect, it } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { encodeTaskError, type SyncEvent } from '@hapi/protocol'
import { SyncEngine } from './syncEngine'
import { TaskOrchestrator } from './taskOrchestrator'

const NAMESPACE = 'default'
const MACHINE = 'machine-1'
const PID = 4242
const START_MARKER = 'Mon Jan  1 00:00:00 2024'

function collectEvents(): { events: SyncEvent[]; sink: { broadcast(event: SyncEvent): void } } {
    const events: SyncEvent[] = []
    return {
        events,
        sink: { broadcast(event: SyncEvent) { events.push(event) } }
    }
}

function createEngine(rooms?: Map<string, Set<string>>): {
    store: Store
    engine: SyncEngine
    events: SyncEvent[]
} {
    const store = new Store(':memory:')
    const { events, sink } = collectEvents()
    const io = rooms
        ? {
            of: (_name: string) => ({
                adapter: { rooms },
                to: () => ({ emit: () => {} })
            })
        }
        : {}
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), sink as never)
    return { store, engine, events }
}

function registerMachine(engine: SyncEngine): void {
    engine.getOrCreateMachine(
        MACHINE,
        { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
        null,
        NAMESPACE
    )
    engine.handleMachineAlive({ machineId: MACHINE, time: Date.now() })
}

function createOwnedSession(
    engine: SyncEngine,
    tag: string,
    overrides: Record<string, unknown> = {}
) {
    return engine.getOrCreateSession(
        tag,
        {
            path: '/tmp/project',
            host: 'localhost',
            machineId: MACHINE,
            hostPid: PID,
            hostStartMarker: START_MARKER,
            startedBy: 'runner',
            lifecycleState: 'running',
            flavor: 'claude',
            claudeSessionId: 'claude-session-1',
            ...overrides
        },
        null,
        NAMESPACE,
        'sonnet'
    )
}

function markActive(engine: SyncEngine, sessionId: string, thinking = true): void {
    engine.handleSessionAlive({
        sid: sessionId,
        time: Date.now(),
        thinking,
        mode: 'remote'
    })
}

describe('handleSessionChildExited owner guard', () => {
    it('marks the current owner inactive instead of waiting for the keep-alive grace', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-current-owner')
            markActive(engine, session.id)

            expect(engine.getSession(session.id)?.active).toBe(true)
            expect(engine.getSession(session.id)?.thinking).toBe(true)

            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })

            expect(handled).toBe(true)
            const after = engine.getSession(session.id)
            expect(after?.active).toBe(false)
            expect(after?.thinking).toBe(false)
            // "inactive, not archived": the row stays resumable.
            expect(after?.metadata?.lifecycleState).toBe('running')
            expect(after?.metadata?.archivedBy).toBeUndefined()
        } finally {
            engine.stop()
        }
    })

    it('ignores a late notice about an older pid after the session was resumed elsewhere', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-stale-pid')
            markActive(engine, session.id)

            // Resume elsewhere: same row, new process generation in metadata.
            engine.handleSessionEnd({ sid: session.id, time: Date.now(), reason: 'terminated' })
            const resumedPid = PID + 1
            const current = engine.getSession(session.id)!
            current.metadata = {
                ...current.metadata!,
                hostPid: resumedPid,
                hostStartMarker: 'Tue Jan  2 00:00:00 2024'
            }
            markActive(engine, session.id)

            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })

            expect(handled).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('ignores a reused pid whose process generation differs', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-stale-marker')
            markActive(engine, session.id)

            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: 'Wed Jan  3 00:00:00 2024',
                time: Date.now()
            })

            expect(handled).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('ignores a no-marker notice older than the current owner registration when the session has no start marker', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            // sessionFactory leaves hostStartMarker undefined when the
            // start-marker probe fails, so the guard must fall back to time.
            const firstRegistrationAt = Date.now() - 5_000
            const session = createOwnedSession(engine, 'child-exit-no-marker-stale', {
                hostStartMarker: undefined,
                lifecycleStateSince: firstRegistrationAt
            })
            markActive(engine, session.id)

            // The pid was reused: a new owner generation re-registered the same
            // pid (still without a marker) after the old process had exited.
            const reregisteredAt = Date.now() - 1_000
            const current = engine.getSession(session.id)!
            current.metadata = {
                ...current.metadata!,
                hostPid: PID,
                hostStartMarker: undefined,
                lifecycleStateSince: reregisteredAt
            }

            const staleHandled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: undefined,
                time: firstRegistrationAt + 1_000
            })
            expect(staleHandled).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)

            // A notice at or after the current owner's registration is about
            // the live owner and must still deactivate immediately.
            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: undefined,
                time: Date.now()
            })
            expect(handled).toBe(true)
            expect(engine.getSession(session.id)?.active).toBe(false)
            expect(engine.getSession(session.id)?.thinking).toBe(false)
        } finally {
            engine.stop()
        }
    })

    it('ignores a notice carrying a marker when the session registered none', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-notice-marker-only', {
                hostStartMarker: undefined
            })
            markActive(engine, session.id)

            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: 'Wed Jan  3 00:00:00 2024',
                time: Date.now()
            })

            expect(handled).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('ignores notices from a different machine or namespace', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-cross-machine')
            markActive(engine, session.id)

            expect(engine.handleSessionChildExited({
                machineId: 'machine-2',
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })).toBe(false)
            expect(engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: 'other',
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('is a no-op for an already inactive session', () => {
        const { engine, events } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-already-inactive')

            expect(engine.getSession(session.id)?.active).toBe(false)
            expect(engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })).toBe(false)
            expect(events.filter((event) => event.type === 'session-ended')).toHaveLength(0)
        } finally {
            engine.stop()
        }
    })
})

describe('handleSessionChildExited OOM & SIGKILL propagation to TaskOrchestrator', () => {
    function setupEngineWithOrchestrator(tag: string) {
        const { store, engine, events } = createEngine()
        const orchestrator = new TaskOrchestrator({
            store,
            getSession: (id) => engine.getSession(id),
            spawnSession: async () => ({ type: 'error', message: 'unused' }),
            sendMessage: async () => {},
            subscribe: (listener) => engine.subscribe(listener),
            reattachWindowMs: 0,
            logger: { error: () => {} }
        })
        orchestrator.start()

        registerMachine(engine)
        const session = createOwnedSession(engine, tag)
        markActive(engine, session.id)

        const task = store.tasks.create({
            namespace: NAMESPACE,
            title: 'OOM test card',
            prompt: 'run heavy build',
            workdir: '/home/user/project',
            machineId: MACHINE,
            spawn: { flavor: 'claude' },
            column: 'ready'
        })
        const started = store.tasks.startRun({
            taskId: task.id,
            namespace: NAMESPACE,
            origin: 'user',
            sessionId: session.id,
            column: 'running'
        })
        if (started.outcome !== 'started') {
            throw new Error(`Expected started run, got ${started.outcome}`)
        }
        // Push run.startedAt past STARTUP_GRACE_MS so a `session-updated` before
        // `session-ended` would wrongly settle the run as `orphaned` / `run.interrupted`.
        const db = (store as unknown as { db: Database }).db
        db.prepare('UPDATE task_runs SET started_at = ? WHERE id = ?')
            .run(Date.now() - 5 * 60_000, started.run.id)

        return { store, engine, events, session, task, unsubscribe: () => orchestrator.stop() }
    }

    it('settles an OOM-killed session as blocked with run.oomKilled instead of run.interrupted', () => {
        const { store, engine, events, session, task, unsubscribe } = setupEngineWithOrchestrator('child-exit-oom')
        try {
            const detail = 'systemd-oomd killed 18 process(es), scope=dugong-session-oom-1-abc123.scope'
            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now(),
                exitCode: null,
                signal: 'SIGKILL',
                reason: 'oom',
                detail
            })

            expect(handled).toBe(true)
            const endedIdx = events.findIndex((e) => e.type === 'session-ended' && e.sessionId === session.id)
            const updatedIdx = events.findIndex((e) => e.type === 'session-updated' && e.sessionId === session.id && e.data?.active === false)
            expect(endedIdx).toBeGreaterThanOrEqual(0)
            expect(updatedIdx).toBeGreaterThan(endedIdx)

            const updatedTask = store.tasks.get(task.id)
            expect(updatedTask?.column).toBe('blocked')
            expect(updatedTask?.lastRunStatus).toBe('failed')
            expect(updatedTask?.lastError).toBe(encodeTaskError('run.oomKilled', detail))
        } finally {
            unsubscribe()
            engine.stop()
        }
    })

    it('settles an unconfirmed SIGKILL child exit as blocked with run.killed', () => {
        const { store, engine, session, task, unsubscribe } = setupEngineWithOrchestrator('child-exit-sigkill')
        try {
            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now(),
                exitCode: null,
                signal: 'SIGKILL',
                reason: 'sigkill',
                detail: 'SIGKILL'
            })

            expect(handled).toBe(true)
            const updatedTask = store.tasks.get(task.id)
            expect(updatedTask?.column).toBe('blocked')
            expect(updatedTask?.lastRunStatus).toBe('failed')
            expect(updatedTask?.lastError).toBe(encodeTaskError('run.killed', 'SIGKILL'))
        } finally {
            unsubscribe()
            engine.stop()
        }
    })

    it('preserves backward-compatible run.sessionError settlement for legacy notices without reason', () => {
        const { store, engine, session, task, unsubscribe } = setupEngineWithOrchestrator('child-exit-legacy')
        try {
            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })

            expect(handled).toBe(true)
            const updatedTask = store.tasks.get(task.id)
            expect(updatedTask?.column).toBe('ready')
            expect(updatedTask?.lastRunStatus).toBe('failed')
            expect(updatedTask?.lastError).toBe(encodeTaskError('run.sessionError', 'error'))
        } finally {
            unsubscribe()
            engine.stop()
        }
    })
})
