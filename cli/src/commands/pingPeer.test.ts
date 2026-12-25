import { afterEach, describe, expect, it, vi } from 'vitest'
import * as pingPeerMod from '@/modules/pingPeer/pingPeer'
import { PingPeerError } from '@/modules/pingPeer/pingPeer'
import * as tokenInit from '@/ui/tokenInit'
import { handlePingPeerCommand, parsePingPeerArgs } from './pingPeer'

describe('parsePingPeerArgs', () => {
    it('parses positional prefix + message', () => {
        expect(parsePingPeerArgs(['05d9f0f2', 'hello'])).toEqual({
            help: false,
            list: false,
            sessionIdPrefix: '05d9f0f2',
            message: 'hello'
        })
    })

    it('parses --message-file and --wait', () => {
        expect(parsePingPeerArgs(['abc', '--message-file', 'brief.md', '--wait', '30'])).toEqual({
            help: false,
            list: false,
            sessionIdPrefix: 'abc',
            messageFile: 'brief.md',
            waitActiveSecs: 30
        })
    })

    it('parses --list and --help', () => {
        expect(parsePingPeerArgs(['--list'])).toEqual({ help: false, list: true })
        expect(parsePingPeerArgs(['--help']).help).toBe(true)
    })

    it('rejects unknown flags', () => {
        expect(() => parsePingPeerArgs(['--host', 'evil'])).toThrow(PingPeerError)
    })
})

describe('handlePingPeerCommand', () => {
    const originalSessionId = process.env.DUGONG_SESSION_ID

    afterEach(() => {
        vi.restoreAllMocks()
        if (originalSessionId === undefined) {
            delete process.env.DUGONG_SESSION_ID
        } else {
            process.env.DUGONG_SESSION_ID = originalSessionId
        }
    })

    it('forwards DUGONG_SESSION_ID as callerSessionId when set and omits it for host CLI', async () => {
        vi.spyOn(tokenInit, 'initializeToken').mockResolvedValue(undefined)
        vi.spyOn(console, 'log').mockImplementation(() => {})
        const listSpy = vi.spyOn(pingPeerMod, 'listPeerSessions').mockResolvedValue([])
        const pingSpy = vi.spyOn(pingPeerMod, 'pingPeer').mockResolvedValue({
            sessionId: 'peer-1',
            name: 'Peer',
            resumed: false
        })

        delete process.env.DUGONG_SESSION_ID
        await handlePingPeerCommand(['--list'])
        expect(listSpy).toHaveBeenLastCalledWith(expect.objectContaining({ callerSessionId: undefined }))

        process.env.DUGONG_SESSION_ID = 'lee-sess-1'
        await handlePingPeerCommand(['--list'])
        expect(listSpy).toHaveBeenLastCalledWith(expect.objectContaining({ callerSessionId: 'lee-sess-1' }))

        await handlePingPeerCommand(['peer-1', 'hello'])
        expect(pingSpy).toHaveBeenLastCalledWith(expect.objectContaining({
            sessionIdPrefix: 'peer-1',
            message: 'hello',
            callerSessionId: 'lee-sess-1'
        }))
    })
})
