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

    it('prefers websocket transport before polling and emits terminal:create on connect', () => {
        const { result } = renderHook(() => useTerminalSocket({
            baseUrl: 'http://10.176.37.1:3008',
            token: 'tok',
            sessionId: 'session-1',
            terminalId: 'term-1'
        }))

        act(() => result.current.connect(120, 30))

        expect(lastManagerOptions?.transports).toEqual(['websocket', 'polling'])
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
})
