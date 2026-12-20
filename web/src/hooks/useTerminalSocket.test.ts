import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

class FakeSocket {
    connected = false
    auth: unknown
    readonly emitted: Array<{ event: string; data: unknown }> = []
    private readonly handlers = new Map<string, (arg?: unknown) => void>()

    constructor(auth: unknown) {
        this.auth = auth
    }

    on(event: string, handler: (arg?: unknown) => void): this {
        this.handlers.set(event, handler)
        return this
    }

    emit(event: string, data: unknown): boolean {
        this.emitted.push({ event, data })
        return true
    }

    connect(): void {
        this.connected = true
        this.handlers.get('connect')?.()
    }

    trigger(event: string, data?: unknown): void {
        this.handlers.get(event)?.(data)
    }

    disconnect(): void {
        this.connected = false
    }

    removeAllListeners(): void {
        this.handlers.clear()
    }
}

let lastSocket: FakeSocket | null = null
let lastManagerOptions: Record<string, unknown> | null = null

vi.mock('socket.io-client', () => ({
    Manager: class {
        constructor(_url: string, opts: Record<string, unknown>) {
            lastManagerOptions = opts
        }
        socket(_nsp: string, opts: { auth: unknown }): FakeSocket {
            lastSocket = new FakeSocket(opts.auth)
            return lastSocket
        }
    }
}))

import { useTerminalSocket } from './useTerminalSocket'

describe('useTerminalSocket', () => {
    beforeEach(() => {
        lastSocket = null
        lastManagerOptions = null
    })

    it('prefers websocket transport before polling with tryAllTransports and emits terminal:create on connect', () => {
        const { result } = renderHook(() => useTerminalSocket({
            baseUrl: 'http://10.176.37.1:3008',
            token: 'tok',
            sessionId: 'session-1',
            terminalId: 'term-1'
        }))

        act(() => result.current.connect(120, 30))

        expect(lastManagerOptions?.transports).toEqual(['websocket', 'polling'])
        expect(lastManagerOptions?.tryAllTransports).toBe(true)
        expect(lastSocket?.emitted).toEqual([{
            event: 'terminal:create',
            data: {
                sessionId: 'session-1',
                terminalId: 'term-1',
                cols: 120,
                rows: 30
            }
        }])
    })

    it('buffers terminal:output received before onOutput handler is registered and flushes it', () => {
        const { result } = renderHook(() => useTerminalSocket({
            baseUrl: 'http://10.176.37.1:3008',
            token: 'tok',
            sessionId: 'session-1',
            terminalId: 'term-1'
        }))

        act(() => result.current.connect(120, 30))
        act(() => lastSocket?.trigger('terminal:output', { terminalId: 'term-1', data: 'early prompt$ ' }))

        const received: string[] = []
        act(() => result.current.onOutput((data) => received.push(data)))
        expect(received).toEqual(['early prompt$ '])
    })

    it('retries transient CLI-not-connected errors after hub restart and recovers when CLI rejoins', () => {
        vi.useFakeTimers()
        try {
            const { result } = renderHook(() => useTerminalSocket({
                baseUrl: 'http://10.176.37.1:3008',
                token: 'tok',
                sessionId: 'session-1',
                terminalId: 'term-1'
            }))

            act(() => result.current.connect(120, 30))
            expect(lastSocket?.emitted).toHaveLength(1)

            act(() => lastSocket?.trigger('terminal:error', {
                terminalId: 'term-1',
                message: 'CLI is not connected for this session.'
            }))
            expect(result.current.state).toEqual({ status: 'connecting' })

            act(() => vi.advanceTimersByTime(500))
            expect(lastSocket?.emitted).toHaveLength(2)

            act(() => lastSocket?.trigger('terminal:ready', { terminalId: 'term-1' }))
            expect(result.current.state).toEqual({ status: 'connected' })

            // After a hub restart, session.active can briefly report false before
            // the CLI sends session-alive; once previously connected, retry it too.
            act(() => lastSocket?.trigger('terminal:error', {
                terminalId: 'term-1',
                message: 'Session is inactive or unavailable.'
            }))
            expect(result.current.state).toEqual({ status: 'connecting' })

            act(() => vi.advanceTimersByTime(500))
            expect(lastSocket?.emitted).toHaveLength(3)

            act(() => lastSocket?.trigger('terminal:ready', { terminalId: 'term-1' }))
            expect(result.current.state).toEqual({ status: 'connected' })
        } finally {
            vi.useRealTimers()
        }
    })

    it('fails immediately on Session is inactive when never connected', () => {
        const { result } = renderHook(() => useTerminalSocket({
            baseUrl: 'http://10.176.37.1:3008',
            token: 'tok',
            sessionId: 'session-1',
            terminalId: 'term-1'
        }))

        act(() => result.current.connect(120, 30))
        act(() => lastSocket?.trigger('terminal:error', {
            terminalId: 'term-1',
            message: 'Session is inactive or unavailable.'
        }))
        expect(result.current.state).toEqual({
            status: 'error',
            error: 'Session is inactive or unavailable.'
        })
    })
})
