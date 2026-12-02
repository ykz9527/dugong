import { describe, expect, it } from 'bun:test'
import { toSessionSummary } from '@hapi/protocol'
import type { SyncEvent, SessionPatch } from '@hapi/protocol/types'
import { Store } from '../store'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'

function createPublisher(events: SyncEvent[]): EventPublisher {
    return {
        emit: (event: SyncEvent) => {
            events.push(event)
        }
    } as unknown as EventPublisher
}

function derivedWorkPatches(events: SyncEvent[], sessionId: string): Array<boolean | undefined> {
    return events
        .filter((event): event is Extract<SyncEvent, { type: 'session-updated' }> =>
            event.type === 'session-updated' && event.sessionId === sessionId)
        .map((event) => (event.data as SessionPatch | undefined)?.derivedToolWork)
        .filter((value) => value !== undefined)
}

const baseTime = 1_780_000_000_000

describe('derived tool work flag', () => {
    it('noteDerivedWork broadcasts only on change and surfaces in the summary', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))
        const session = cache.getOrCreateSession(
            'derived-work-broadcast',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            null,
            'default'
        )

        expect(session.derivedToolWork ?? false).toBe(false)
        expect(toSessionSummary(cache.getSession(session.id)!).derivedToolWork).toBe(false)

        cache.noteDerivedWork(session.id, true)
        expect(cache.getSession(session.id)?.derivedToolWork).toBe(true)
        expect(toSessionSummary(cache.getSession(session.id)!).derivedToolWork).toBe(true)
        expect(derivedWorkPatches(events, session.id)).toEqual([true])

        // Repeat call with the same value stays quiet (the sweep ticks every 5s).
        events.length = 0
        cache.noteDerivedWork(session.id, true)
        expect(events).toEqual([])

        cache.noteDerivedWork(session.id, false)
        expect(cache.getSession(session.id)?.derivedToolWork).toBe(false)
        expect(derivedWorkPatches(events, session.id)).toEqual([false])

        // Unknown sessions are a no-op, not a broadcast.
        events.length = 0
        cache.noteDerivedWork('never-seen', true)
        expect(events).toEqual([])
        store.close()
    })

    it('survives a cache refresh (transient, never persisted)', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))
        const session = cache.getOrCreateSession(
            'derived-work-refresh',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            null,
            'default'
        )

        cache.noteDerivedWork(session.id, true)
        cache.refreshSession(session.id)
        expect(cache.getSession(session.id)?.derivedToolWork).toBe(true)
        store.close()
    })

    it('handleSessionEnd clears the derived flag alongside background tasks', () => {
        const originalDateNow = Date.now
        Date.now = () => baseTime
        try {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))
            const session = cache.getOrCreateSession(
                'derived-work-end',
                { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
                null,
                'default'
            )

            cache.handleSessionAlive({ sid: session.id, time: baseTime, thinking: false })
            cache.setBackgroundTaskCount(session.id, { total: 1, agents: 0 })
            cache.noteDerivedWork(session.id, true)
            events.length = 0

            cache.handleSessionEnd({ sid: session.id, time: baseTime + 1_000 })

            const ended = cache.getSession(session.id)!
            expect(ended.active).toBe(false)
            expect(ended.backgroundTaskCount).toBe(0)
            expect(ended.derivedToolWork).toBe(false)
            expect(derivedWorkPatches(events, session.id)).toEqual([false])
            store.close()
        } finally {
            Date.now = originalDateNow
        }
    })

    it('expireInactive clears the derived flag', () => {
        const originalDateNow = Date.now
        Date.now = () => baseTime
        try {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))
            const session = cache.getOrCreateSession(
                'derived-work-expire',
                { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
                null,
                'default'
            )

            cache.handleSessionAlive({ sid: session.id, time: baseTime, thinking: false })
            cache.noteDerivedWork(session.id, true)
            events.length = 0

            const expired = cache.expireInactive(baseTime + 30_001)
            expect(expired).toEqual([session.id])

            const after = cache.getSession(session.id)!
            expect(after.active).toBe(false)
            expect(after.derivedToolWork).toBe(false)
            expect(derivedWorkPatches(events, session.id)).toEqual([false])
            store.close()
        } finally {
            Date.now = originalDateNow
        }
    })
})
