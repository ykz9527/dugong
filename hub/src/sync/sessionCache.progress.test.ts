import { describe, expect, it } from 'bun:test'
import type { SyncEvent } from '@hapi/protocol/types'
import { Store } from '../store'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'

const baseTime = 1_780_000_000_000

function setup(thinking: boolean) {
    const events: SyncEvent[] = []
    const publisher = { emit: (event: SyncEvent) => { events.push(event) } } as unknown as EventPublisher
    const cache = new SessionCache(new Store(':memory:'), publisher)
    const session = cache.getOrCreateSession('s-progress', { path: '/tmp/project', host: 'localhost', flavor: 'claude' }, null, 'default')
    cache.handleSessionAlive({ sid: session.id, time: Date.now(), thinking })
    events.length = 0
    return { cache, events, sessionId: session.id }
}

const report = {
    phase: 'tool' as const,
    toolName: 'Write',
    outputChars: 1200,
    phaseElapsedMs: 4_000,
    sinceOutputMs: 200
}

function progressEvents(events: SyncEvent[]) {
    return events.filter((event) => event.type === 'session-progress')
}

describe('SessionCache turn progress', () => {
    it('stamps a report on the hub clock and keeps a phase start steady', () => {
        const { cache, events, sessionId } = setup(true)
        cache.handleSessionProgress(sessionId, report, baseTime)
        expect(cache.getProgress(sessionId)).toEqual({
            phase: 'tool',
            toolName: 'Write',
            outputChars: 1200,
            phaseStartedAt: baseTime - 4_000,
            lastOutputAt: baseTime - 200
        })

        // Same phase a second later, with transport jitter in the elapsed time.
        cache.handleSessionProgress(sessionId, { ...report, outputChars: 2400, phaseElapsedMs: 5_100, sinceOutputMs: 0 }, baseTime + 1_000)
        expect(cache.getProgress(sessionId)).toMatchObject({ phaseStartedAt: baseTime - 4_000, outputChars: 2400, lastOutputAt: baseTime + 1_000 })
        expect(progressEvents(events)).toHaveLength(2)
    })

    it('drops reports outside a turn', () => {
        const { cache, events, sessionId } = setup(false)
        cache.handleSessionProgress(sessionId, report, baseTime)
        expect(cache.getProgress(sessionId)).toBeNull()
        expect(events).toEqual([])
    })

    it('clears progress when the turn ends', () => {
        const { cache, events, sessionId } = setup(true)
        cache.handleSessionProgress(sessionId, report, baseTime)
        cache.handleSessionAlive({ sid: sessionId, time: Date.now(), thinking: false })
        expect(cache.getProgress(sessionId)).toBeNull()
        expect(progressEvents(events).at(-1)).toMatchObject({ sessionId, progress: null })

        // A late report from the finished turn does not bring it back.
        cache.handleSessionProgress(sessionId, report, baseTime + 500)
        expect(cache.getProgress(sessionId)).toBeNull()
    })

    it('clears progress when the session ends', () => {
        const { cache, events, sessionId } = setup(true)
        cache.handleSessionProgress(sessionId, report, baseTime)
        cache.handleSessionEnd({ sid: sessionId, time: Date.now() })
        expect(cache.getProgress(sessionId)).toBeNull()
        expect(progressEvents(events).at(-1)).toMatchObject({ progress: null })
    })
})
