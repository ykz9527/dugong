import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

let deferConnect = false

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
        if (deferConnect) {
            return
        }
        this.connected = true
        this.handlers.get('connect')?.()
    }

    trigger(event: string, data?: unknown): void {
        if (event === 'connect') {
            this.connected = true
        } else if (event === 'disconnect') {
            this.connected = false
        }
        this.handlers.get(event)?.(data)
    }

    disconnect(): void {
        this.connected = false
    }

    removeAllListeners(): void {
        this.handlers.clear()
    }

    writes(): Array<{ terminalId: string; data: string }> {
        return this.emitted
            .filter((entry) => entry.event === 'terminal:write')
            .map((entry) => entry.data as { terminalId: string; data: string })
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

import { MAX_PENDING_TERMINAL_INPUT_BYTES, useTerminalSocket } from './useTerminalSocket'

describe('useTerminalSocket', () => {
    beforeEach(() => {
        deferConnect = false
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

    it('queues early input while connecting and flushes in FIFO order on matching terminal:ready', () => {
        deferConnect = true
        const { result } = renderHook(() => useTerminalSocket({
            baseUrl: 'http://hub.test',
            token: 'tok',
            sessionId: 'session-1',
            terminalId: 'term-1'
        }))

        act(() => {
            result.current.connect(80, 24)
            result.current.write('echo first\r')
        })
        const socket = lastSocket!
        expect(result.current.state).toEqual({ status: 'connecting' })
        expect(socket.writes()).toEqual([])

        act(() => {
            socket.trigger('connect')
            result.current.write('echo second\r')
        })
        expect(socket.writes()).toEqual([])

        act(() => {
            socket.trigger('terminal:ready', { terminalId: 'term-other' })
        })
        expect(result.current.state).toEqual({ status: 'connecting' })
        expect(socket.writes()).toEqual([])

        act(() => {
            socket.trigger('terminal:ready', { terminalId: 'term-1' })
            result.current.write('echo third\r')
        })
        expect(result.current.state).toEqual({ status: 'connected' })
        expect(socket.writes()).toEqual([
            { terminalId: 'term-1', data: 'echo first\r' },
            { terminalId: 'term-1', data: 'echo second\r' },
            { terminalId: 'term-1', data: 'echo third\r' }
        ])
    })

    it('drops unsent backlog when Ctrl+C, Ctrl+Z, or Ctrl+\\ arrives and retains interrupt plus following keys', () => {
        const { result } = renderHook(() => useTerminalSocket({
            baseUrl: 'http://hub.test',
            token: 'tok',
            sessionId: 'session-1',
            terminalId: 'term-ctrlc'
        }))

        act(() => {
            result.current.connect(80, 24)
            result.current.write('mistyped paste\r')
            result.current.write('extra backlog')
            result.current.write('\x03')
            result.current.write('ls\r')
        })
        const firstSocket = lastSocket!
        act(() => firstSocket.trigger('terminal:ready', { terminalId: 'term-ctrlc' }))
        expect(firstSocket.writes()).toEqual([
            { terminalId: 'term-ctrlc', data: '\x03' },
            { terminalId: 'term-ctrlc', data: 'ls\r' }
        ])

        const second = renderHook(() => useTerminalSocket({
            baseUrl: 'http://hub.test',
            token: 'tok',
            sessionId: 'session-1',
            terminalId: 'term-ctrlz'
        }))
        act(() => {
            second.result.current.connect(80, 24)
            second.result.current.write('backlog')
            second.result.current.write('bad\x1akept')
            second.result.current.write('more')
            second.result.current.write('\x1c')
            second.result.current.write('pwd\r')
        })
        const secondSocket = lastSocket!
        act(() => secondSocket.trigger('terminal:ready', { terminalId: 'term-ctrlz' }))
        expect(secondSocket.writes()).toEqual([
            { terminalId: 'term-ctrlz', data: '\x1c' },
            { terminalId: 'term-ctrlz', data: 'pwd\r' }
        ])
    })

    it('caps pending input at 64KB safely without splitting surrogate pairs and still honors Ctrl+C', () => {
        const { result } = renderHook(() => useTerminalSocket({
            baseUrl: 'http://hub.test',
            token: 'tok',
            sessionId: 'session-1',
            terminalId: 'term-cap'
        }))
        const filler = 'a'.repeat(MAX_PENDING_TERMINAL_INPUT_BYTES - 2)
        const emoji = '\ud83d\ude80'

        act(() => {
            result.current.connect(80, 24)
            result.current.write(filler + emoji + 'overflow')
            result.current.write('dropped-after-cap')
        })
        const capSocket = lastSocket!
        act(() => capSocket.trigger('terminal:ready', { terminalId: 'term-cap' }))
        expect(capSocket.writes()).toEqual([
            { terminalId: 'term-cap', data: filler }
        ])

        const interrupted = renderHook(() => useTerminalSocket({
            baseUrl: 'http://hub.test',
            token: 'tok',
            sessionId: 'session-1',
            terminalId: 'term-cap-interrupt'
        }))
        act(() => {
            interrupted.result.current.connect(80, 24)
            interrupted.result.current.write('x'.repeat(MAX_PENDING_TERMINAL_INPUT_BYTES + 1024))
            interrupted.result.current.write('\x03')
        })
        const interruptSocket = lastSocket!
        act(() => interruptSocket.trigger('terminal:ready', { terminalId: 'term-cap-interrupt' }))
        expect(interruptSocket.writes()).toEqual([
            { terminalId: 'term-cap-interrupt', data: '\x03' }
        ])
    })

    it('clears queued input on terminalId change, terminal:error, terminal:exit, disconnect, and unmount', () => {
        // terminalId change isolation
        const switchHook = renderHook((props) => useTerminalSocket(props), {
            initialProps: {
                baseUrl: 'http://hub.test',
                token: 'tok',
                sessionId: 'session-1',
                terminalId: 'term-a'
            }
        })
        act(() => {
            switchHook.result.current.connect(80, 24)
            switchHook.result.current.write('secret-for-a\r')
        })
        const switchSocket = lastSocket!
        switchHook.rerender({
            baseUrl: 'http://hub.test',
            token: 'tok',
            sessionId: 'session-1',
            terminalId: 'term-b'
        })
        act(() => {
            switchHook.result.current.connect(80, 24)
            switchSocket.trigger('terminal:ready', { terminalId: 'term-a' })
            switchSocket.trigger('terminal:ready', { terminalId: 'term-b' })
        })
        expect(switchSocket.writes()).toEqual([])

        // terminal:error
        const errorHook = renderHook(() => useTerminalSocket({
            baseUrl: 'http://hub.test',
            token: 'tok',
            sessionId: 'session-1',
            terminalId: 'term-err'
        }))
        act(() => {
            errorHook.result.current.connect(80, 24)
            errorHook.result.current.write('pending-before-error')
        })
        const errSocket = lastSocket!
        act(() => {
            errSocket.trigger('terminal:error', { terminalId: 'term-err', message: 'failed' })
            errorHook.result.current.connect(80, 24)
            errSocket.trigger('terminal:ready', { terminalId: 'term-err' })
        })
        expect(errSocket.writes()).toEqual([])

        // terminal:exit
        const exitHook = renderHook(() => useTerminalSocket({
            baseUrl: 'http://hub.test',
            token: 'tok',
            sessionId: 'session-1',
            terminalId: 'term-exit'
        }))
        act(() => {
            exitHook.result.current.connect(80, 24)
            exitHook.result.current.write('pending-before-exit')
        })
        const exitSocket = lastSocket!
        act(() => {
            exitSocket.trigger('terminal:exit', { terminalId: 'term-exit', code: 0, signal: null })
            exitHook.result.current.connect(80, 24)
            exitSocket.trigger('terminal:ready', { terminalId: 'term-exit' })
        })
        expect(exitSocket.writes()).toEqual([])

        // disconnect()
        const discHook = renderHook(() => useTerminalSocket({
            baseUrl: 'http://hub.test',
            token: 'tok',
            sessionId: 'session-1',
            terminalId: 'term-disc'
        }))
        act(() => {
            discHook.result.current.connect(80, 24)
            discHook.result.current.write('pending-before-disconnect')
            discHook.result.current.disconnect()
            discHook.result.current.connect(80, 24)
        })
        const discSocket = lastSocket!
        act(() => discSocket.trigger('terminal:ready', { terminalId: 'term-disc' }))
        expect(discSocket.writes()).toEqual([])

        // unmount
        const unmountHook = renderHook(() => useTerminalSocket({
            baseUrl: 'http://hub.test',
            token: 'tok',
            sessionId: 'session-1',
            terminalId: 'term-unmount'
        }))
        act(() => {
            unmountHook.result.current.connect(80, 24)
            unmountHook.result.current.write('pending-before-unmount')
        })
        const unmountSocket = lastSocket!
        unmountHook.unmount()
        act(() => unmountSocket.trigger('terminal:ready', { terminalId: 'term-unmount' }))
        expect(unmountSocket.writes()).toEqual([])
    })
})
