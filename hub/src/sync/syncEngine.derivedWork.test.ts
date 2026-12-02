import { describe, expect, it } from 'bun:test'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import type { SyncEvent, SessionPatch } from '@hapi/protocol/types'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'

function createEngine(store: Store): { engine: SyncEngine; events: SyncEvent[] } {
    const events: SyncEvent[] = []
    const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
    engine.subscribe((event) => { events.push(event) })
    return { engine, events }
}

function acpToolCall(callId: string): unknown {
    return {
        role: 'agent',
        content: {
            type: AGENT_MESSAGE_PAYLOAD_TYPE,
            data: { type: 'tool-call', callId, name: 'Bash', input: {}, status: 'in_progress' }
        }
    }
}

function acpToolCallResult(callId: string): unknown {
    return {
        role: 'agent',
        content: {
            type: AGENT_MESSAGE_PAYLOAD_TYPE,
            data: { type: 'tool-call-result', callId, output: 'done' }
        }
    }
}

function derivedWorkPatches(events: SyncEvent[], sessionId: string): Array<boolean | undefined> {
    return events
        .filter((event): event is Extract<SyncEvent, { type: 'session-updated' }> =>
            event.type === 'session-updated' && event.sessionId === sessionId)
        .map((event) => (event.data as SessionPatch | undefined)?.derivedToolWork)
        .filter((value) => value !== undefined)
}

function tick(engine: SyncEngine): void {
    ;(engine as unknown as { expireInactive(): void }).expireInactive()
}

describe('sync engine derived tool work sweep', () => {
    it('derives open tool work for a connected non-thinking session and clears it when the call settles', () => {
        const store = new Store(':memory:')
        const { engine, events } = createEngine(store)
        try {
            const session = engine.getOrCreateSession(
                'engine-derived-sweep',
                { path: '/tmp/project', host: 'localhost', flavor: 'gemini' },
                null,
                'default'
            )
            engine.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: false })

            // Autonomous round: the result already flipped thinking off, but a
            // tool call never settled.
            store.messages.addMessage(session.id, acpToolCall('call-1'))
            tick(engine)

            expect(engine.getSession(session.id)?.derivedToolWork).toBe(true)
            expect(derivedWorkPatches(events, session.id)).toEqual([true])

            store.messages.addMessage(session.id, acpToolCallResult('call-1'))
            tick(engine)

            expect(engine.getSession(session.id)?.derivedToolWork).toBe(false)
            expect(derivedWorkPatches(events, session.id)).toEqual([true, false])
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('skips thinking sessions and clears a stale flag once the session turns ineligible', () => {
        const store = new Store(':memory:')
        const { engine } = createEngine(store)
        try {
            const session = engine.getOrCreateSession(
                'engine-derived-thinking',
                { path: '/tmp/project', host: 'localhost', flavor: 'gemini' },
                null,
                'default'
            )
            engine.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: false })
            store.messages.addMessage(session.id, acpToolCall('call-1'))
            tick(engine)
            expect(engine.getSession(session.id)?.derivedToolWork).toBe(true)

            // A foreground turn starts: thinking carries the spinner itself, so
            // the derived flag must not linger.
            engine.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: true })
            tick(engine)
            expect(engine.getSession(session.id)?.derivedToolWork ?? false).toBe(false)

            // And a thinking session with open work never derives the flag.
            store.messages.addMessage(session.id, acpToolCall('call-2'))
            tick(engine)
            expect(engine.getSession(session.id)?.derivedToolWork ?? false).toBe(false)
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('skips sessions that already show background work', () => {
        const store = new Store(':memory:')
        const { engine } = createEngine(store)
        try {
            const withTasks = engine.getOrCreateSession(
                'engine-derived-tasks',
                { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
                null,
                'default'
            )
            engine.handleSessionAlive({ sid: withTasks.id, time: Date.now(), thinking: false })
            store.messages.addMessage(withTasks.id, acpToolCall('call-t'))
            ;(engine as unknown as {
                sessionCache: { setBackgroundTaskCount(id: string, counts: { total: number; agents: number }): void }
            }).sessionCache.setBackgroundTaskCount(withTasks.id, { total: 1, agents: 0 })

            tick(engine)

            expect(engine.getSession(withTasks.id)?.derivedToolWork ?? false).toBe(false)
        } finally {
            engine.stop()
            store.close()
        }
    })
})
