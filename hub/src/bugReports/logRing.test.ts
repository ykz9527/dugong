import { describe, expect, it } from 'bun:test'
import { LogRing, redactLogText } from './logRing'

describe('redactLogText', () => {
    it('removes tokens, JWTs, push endpoints and secret-looking values', () => {
        const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOjEsIm5zIjoiZGVmYXVsdCJ9.c2lnbmF0dXJlLXRleHQ'
        const text = [
            'Authorization: Bearer abc.def-123',
            `cookie=${jwt}`,
            'GET /api/events?token=s3cr3t&visibility=visible',
            '{"cliApiToken":"tok-123","p256dh":"BNcR"}',
            'endpoint https://fcm.googleapis.com/fcm/send/dEviCe:Secret',
            'key sk-test-abcdefghijklmnopqrstuv'
        ].join('\n')
        const redacted = redactLogText(text)
        for (const secret of ['abc.def-123', jwt, 's3cr3t', 'tok-123', 'BNcR', 'dEviCe:Secret', 'sk-test-abcdefghijklmnopqrstuv']) {
            expect(redacted).not.toContain(secret)
        }
        expect(redacted).toContain('visibility=visible')
        expect(redacted).toContain('https://fcm.googleapis.com/')
    })

    it('keeps session ids readable', () => {
        const line = '<-- POST /api/sessions/0f8e3c2a-9b1d-4c7e-8a5f-2d6b4e1c9a70/messages'
        expect(redactLogText(line)).toBe(line)
    })
})

describe('LogRing', () => {
    it('keeps lines that mention an id, plus warnings and errors, inside the window', () => {
        const ring = new LogRing({ maxAgeMs: 60_000 })
        ring.push('log', 'old s-1 line', 1_000)
        ring.push('log', 'request for s-1', 50_000)
        ring.push('log', 'unrelated request', 51_000)
        ring.push('error', 'socket blew up', 52_000)
        ring.push('log', 'machine m-1 heartbeat', 53_000)

        const lines = ring.excerpt({ since: 40_000, ids: ['s-1', 'm-1'], limit: 10 })
        expect(lines.map((line) => line.text)).toEqual(['request for s-1', 'socket blew up', 'machine m-1 heartbeat'])
        expect(ring.excerpt({ since: 40_000, ids: ['s-1', 'm-1'], limit: 1 }).map((line) => line.text)).toEqual(['machine m-1 heartbeat'])
    })

    it('drops lines older than its age limit', () => {
        const ring = new LogRing({ maxAgeMs: 10_000 })
        ring.push('error', 'first', 0)
        ring.push('error', 'second', 20_000)
        expect(ring.excerpt({ since: 0, ids: [], limit: 10 }).map((line) => line.text)).toEqual(['second'])
    })
})
