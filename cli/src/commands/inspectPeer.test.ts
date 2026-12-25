import { afterEach, describe, expect, it, vi } from 'vitest'
import * as pingPeerMod from '@/modules/pingPeer/pingPeer'
import { PingPeerError } from '@/modules/pingPeer/pingPeer'
import * as tokenInit from '@/ui/tokenInit'
import { handleInspectPeerCommand, parseInspectPeerArgs } from './inspectPeer'

describe('parseInspectPeerArgs', () => {
    it('parses session id and optional limit', () => {
        expect(parseInspectPeerArgs(['7d55ed21-8a9f-4309-b4f8-30069df36b4b', '--limit', '20'])).toEqual({
            help: false,
            sessionIdPrefix: '7d55ed21-8a9f-4309-b4f8-30069df36b4b',
            messageLimit: 20
        })
    })

    it('parses --limit= form and help', () => {
        expect(parseInspectPeerArgs(['--help'])).toEqual({ help: true })
        expect(parseInspectPeerArgs(['aaaa', '--limit=5']).messageLimit).toBe(5)
    })

    it('rejects unknown flags', () => {
        expect(() => parseInspectPeerArgs(['aaaa', '--resume'])).toThrow(PingPeerError)
    })
})

describe('handleInspectPeerCommand', () => {
    const originalSessionId = process.env.DUGONG_SESSION_ID

    afterEach(() => {
        vi.restoreAllMocks()
        if (originalSessionId === undefined) {
            delete process.env.DUGONG_SESSION_ID
        } else {
            process.env.DUGONG_SESSION_ID = originalSessionId
        }
    })

    it('forwards DUGONG_SESSION_ID as callerSessionId when set', async () => {
        vi.spyOn(tokenInit, 'initializeToken').mockResolvedValue(undefined)
        vi.spyOn(console, 'log').mockImplementation(() => {})
        const inspectSpy = vi.spyOn(pingPeerMod, 'inspectPeer').mockResolvedValue({
            sessionId: 'peer-1',
            name: 'Peer',
            active: true,
            thinking: false,
            flavor: 'claude',
            path: '/home/lee/proj',
            lifecycleState: null,
            updatedAt: 1,
            messages: []
        })

        delete process.env.DUGONG_SESSION_ID
        await handleInspectPeerCommand(['peer-1', '--limit', '10'])
        expect(inspectSpy).toHaveBeenLastCalledWith({
            sessionIdPrefix: 'peer-1',
            messageLimit: 10,
            callerSessionId: undefined
        })

        process.env.DUGONG_SESSION_ID = 'lee-sess-1'
        await handleInspectPeerCommand(['peer-1'])
        expect(inspectSpy).toHaveBeenLastCalledWith({
            sessionIdPrefix: 'peer-1',
            messageLimit: undefined,
            callerSessionId: 'lee-sess-1'
        })
    })
})
