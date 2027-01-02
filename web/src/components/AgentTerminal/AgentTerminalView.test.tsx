import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { XtermModules } from '@/lib/xtermLoader'
import { AgentTerminalView } from './AgentTerminalView'

const loadXtermMock = vi.fn<() => Promise<XtermModules>>()
const connectMock = vi.fn()
const disconnectMock = vi.fn()
const resubscribeMock = vi.fn()
const unsubscribeMock = vi.fn()
const resizeMock = vi.fn()
const sendInputMock = vi.fn()
let registeredOutputHandler: ((data: string) => void) | null = null

vi.mock('@/lib/xtermLoader', () => ({
    loadXterm: () => loadXtermMock()
}))

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        token: 'test-token',
        baseUrl: 'http://localhost:3006'
    })
}))

vi.mock('@/hooks/useAgentTerminalSocket', () => ({
    useAgentTerminalSocket: () => ({
        state: { status: 'connected' as const },
        connect: connectMock,
        disconnect: disconnectMock,
        resubscribe: resubscribeMock,
        unsubscribe: unsubscribeMock,
        onOutput: (handler: (data: string) => void) => {
            registeredOutputHandler = handler
        },
        resize: resizeMock,
        sendInput: sendInputMock
    })
}))

type Deferred<T> = {
    promise: Promise<T>
    resolve: (value: T) => void
    reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

function createFakeXtermModules() {
    const terminals: Array<{
        cols: number
        rows: number
        writes: string[]
        dataListeners: Array<(data: string) => void>
        open: ReturnType<typeof vi.fn>
        loadAddon: ReturnType<typeof vi.fn>
        write: ReturnType<typeof vi.fn>
        onData: ReturnType<typeof vi.fn>
        focus: ReturnType<typeof vi.fn>
        dispose: ReturnType<typeof vi.fn>
        disposeInput: ReturnType<typeof vi.fn>
    }> = []
    const fitAddons: Array<{ fit: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }> = []

    class FakeTerminal {
        cols = 90
        rows = 24
        writes: string[] = []
        dataListeners: Array<(data: string) => void> = []
        disposeInput = vi.fn()
        open = vi.fn()
        loadAddon = vi.fn()
        focus = vi.fn()
        dispose = vi.fn()
        write = vi.fn((data: string) => {
            this.writes.push(data)
        })
        onData = vi.fn((listener: (data: string) => void) => {
            this.dataListeners.push(listener)
            return { dispose: this.disposeInput }
        })

        constructor() {
            terminals.push(this)
        }
    }

    class FakeFitAddon {
        fit = vi.fn()
        dispose = vi.fn()

        constructor() {
            fitAddons.push(this)
        }
    }

    class FakeWebLinksAddon {
        dispose = vi.fn()
    }

    return {
        modules: {
            Terminal: FakeTerminal,
            FitAddon: FakeFitAddon,
            WebLinksAddon: FakeWebLinksAddon
        } as unknown as XtermModules,
        terminals,
        fitAddons
    }
}

describe('AgentTerminalView', () => {
    let observers: Array<{ observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = []

    beforeEach(() => {
        vi.clearAllMocks()
        registeredOutputHandler = null
        observers = []

        class MockResizeObserver {
            observe = vi.fn()
            unobserve = vi.fn()
            disconnect = vi.fn()

            constructor() {
                observers.push(this)
            }
        }

        vi.stubGlobal('ResizeObserver', MockResizeObserver)
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            callback(0)
            return 1
        })
        vi.stubGlobal('cancelAnimationFrame', vi.fn())
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.restoreAllMocks()
    })

    it('defers loading xterm while hidden on pure chat sessions', () => {
        render(<AgentTerminalView sessionId="session-1" visible={false} />)

        expect(loadXtermMock).not.toHaveBeenCalled()
        expect(resubscribeMock).not.toHaveBeenCalled()
        expect(connectMock).toHaveBeenCalledTimes(1)
    })

    it('buffers early output in order before xterm resolves and flushes once mounted', async () => {
        const deferred = createDeferred<XtermModules>()
        const fake = createFakeXtermModules()
        loadXtermMock.mockReturnValueOnce(deferred.promise)

        const view = render(<AgentTerminalView sessionId="session-1" visible={false} />)
        expect(loadXtermMock).not.toHaveBeenCalled()

        view.rerender(<AgentTerminalView sessionId="session-1" visible={true} />)

        await waitFor(() => {
            expect(loadXtermMock).toHaveBeenCalledTimes(1)
        })
        expect(resubscribeMock).toHaveBeenCalledTimes(1)
        expect(screen.getByRole('status')).toHaveTextContent('Loading…')

        registeredOutputHandler?.('line-1\r\n')
        registeredOutputHandler?.('line-2\r\n')
        registeredOutputHandler?.('prompt$ ')
        expect(fake.terminals).toHaveLength(0)

        await act(async () => {
            deferred.resolve(fake.modules)
            await deferred.promise
        })

        await waitFor(() => {
            expect(screen.queryByRole('status')).not.toBeInTheDocument()
        })
        expect(fake.terminals).toHaveLength(1)
        expect(fake.terminals[0].writes).toEqual(['line-1\r\n', 'line-2\r\n', 'prompt$ '])
        expect(fake.fitAddons[0].fit).toHaveBeenCalled()
        expect(resizeMock).toHaveBeenCalledWith(90, 24)

        registeredOutputHandler?.('live-output')
        expect(fake.terminals[0].writes).toEqual(['line-1\r\n', 'line-2\r\n', 'prompt$ ', 'live-output'])

        fake.terminals[0].dataListeners[0]('ls\r')
        expect(sendInputMock).toHaveBeenCalledWith('ls\r')

        view.unmount()
        expect(observers[0].disconnect).toHaveBeenCalledTimes(1)
        expect(fake.terminals[0].disposeInput).toHaveBeenCalledTimes(1)
        expect(fake.fitAddons[0].dispose).toHaveBeenCalledTimes(1)
        expect(fake.terminals[0].dispose).toHaveBeenCalledTimes(1)
    })

    it('discards initialization without leaks if unmounted before loadXterm resolves', async () => {
        const deferred = createDeferred<XtermModules>()
        const fake = createFakeXtermModules()
        loadXtermMock.mockReturnValueOnce(deferred.promise)

        const view = render(<AgentTerminalView sessionId="session-2" visible={true} />)
        registeredOutputHandler?.('early-output')
        view.unmount()

        await act(async () => {
            deferred.resolve(fake.modules)
            await deferred.promise
        })

        expect(fake.terminals).toHaveLength(0)
        expect(fake.fitAddons).toHaveLength(0)
        expect(observers).toHaveLength(0)
        expect(disconnectMock).toHaveBeenCalledTimes(1)
        expect(unsubscribeMock).toHaveBeenCalledTimes(1)
    })

    it('shows an error alert when xterm fails to load and flushes queued output after retry', async () => {
        const fake = createFakeXtermModules()
        loadXtermMock
            .mockRejectedValueOnce(new Error('Chunk load failed'))
            .mockResolvedValueOnce(fake.modules)

        render(<AgentTerminalView sessionId="session-3" visible={true} />)
        registeredOutputHandler?.('buffered-before-retry')

        const alert = await screen.findByRole('alert')
        expect(alert).toHaveTextContent('Chunk load failed')

        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

        await waitFor(() => {
            expect(fake.terminals).toHaveLength(1)
        })
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        expect(fake.terminals[0].writes).toEqual(['buffered-before-retry'])
    })
})
