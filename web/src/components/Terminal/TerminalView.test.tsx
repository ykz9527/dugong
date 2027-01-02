import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { XtermModules } from '@/lib/xtermLoader'
import { TerminalView } from './TerminalView'

const loadXtermMock = vi.fn<() => Promise<XtermModules>>()

vi.mock('@/lib/xtermLoader', () => ({
    loadXterm: () => loadXtermMock()
}))

vi.mock('@/lib/terminalFont', () => ({
    ensureBuiltinFontLoaded: vi.fn(async () => false),
    getFontProvider: () => ({
        getFontFamily: () => 'monospace'
    })
}))

vi.mock('@/hooks/useTerminalFontSize', () => ({
    getInitialTerminalFontSize: () => 14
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
        options: Record<string, unknown>
        cols: number
        rows: number
        open: ReturnType<typeof vi.fn>
        loadAddon: ReturnType<typeof vi.fn>
        dispose: ReturnType<typeof vi.fn>
        blur: ReturnType<typeof vi.fn>
        refresh: ReturnType<typeof vi.fn>
    }> = []
    const fitAddons: Array<{ fit: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }> = []
    const webLinksAddons: Array<{ dispose: ReturnType<typeof vi.fn> }> = []

    class FakeTerminal {
        options: Record<string, unknown>
        cols = 80
        rows = 24
        open = vi.fn()
        loadAddon = vi.fn()
        dispose = vi.fn()
        blur = vi.fn()
        refresh = vi.fn()

        constructor(options: Record<string, unknown> = {}) {
            this.options = { ...options }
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

        constructor() {
            webLinksAddons.push(this)
        }
    }

    return {
        modules: {
            Terminal: FakeTerminal,
            FitAddon: FakeFitAddon,
            WebLinksAddon: FakeWebLinksAddon
        } as unknown as XtermModules,
        terminals,
        fitAddons,
        webLinksAddons
    }
}

describe('TerminalView', () => {
    let observers: Array<{ observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = []

    beforeEach(() => {
        vi.clearAllMocks()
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
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
            x: 0,
            y: 0,
            width: 640,
            height: 320,
            top: 0,
            right: 640,
            bottom: 320,
            left: 0,
            toJSON: () => ({})
        })
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.restoreAllMocks()
    })

    it('shows a loading placeholder while xterm loads and mounts once resolved', async () => {
        const deferred = createDeferred<XtermModules>()
        const fake = createFakeXtermModules()
        loadXtermMock.mockReturnValueOnce(deferred.promise)

        const onMount = vi.fn()
        const onResize = vi.fn()

        render(<TerminalView onMount={onMount} onResize={onResize} />)

        expect(screen.getByRole('status')).toHaveTextContent('Loading…')
        expect(fake.terminals).toHaveLength(0)
        expect(onMount).not.toHaveBeenCalled()

        await act(async () => {
            deferred.resolve(fake.modules)
            await deferred.promise
        })

        await waitFor(() => {
            expect(screen.queryByRole('status')).not.toBeInTheDocument()
        })
        expect(fake.terminals).toHaveLength(1)
        expect(fake.terminals[0].open).toHaveBeenCalledTimes(1)
        expect(fake.terminals[0].loadAddon).toHaveBeenCalledTimes(2)
        expect(fake.fitAddons[0].fit).toHaveBeenCalled()
        expect(onMount).toHaveBeenCalledWith(fake.terminals[0])
        expect(onResize).toHaveBeenCalledWith(80, 24)
    })

    it('applies disableStdin updates received before loadXterm finishes', async () => {
        const deferred = createDeferred<XtermModules>()
        const fake = createFakeXtermModules()
        loadXtermMock.mockReturnValueOnce(deferred.promise)

        const view = render(<TerminalView disableStdin={false} />)
        view.rerender(<TerminalView disableStdin={true} />)

        await act(async () => {
            deferred.resolve(fake.modules)
            await deferred.promise
        })

        await waitFor(() => {
            expect(fake.terminals).toHaveLength(1)
        })
        expect(fake.terminals[0].options.disableStdin).toBe(true)
    })

    it('discards initialization without leaks when unmounted before loadXterm resolves', async () => {
        const deferred = createDeferred<XtermModules>()
        const fake = createFakeXtermModules()
        loadXtermMock.mockReturnValueOnce(deferred.promise)

        const onMount = vi.fn()
        const onResize = vi.fn()

        const view = render(<TerminalView onMount={onMount} onResize={onResize} />)
        view.unmount()

        await act(async () => {
            deferred.resolve(fake.modules)
            await deferred.promise
        })

        expect(fake.terminals).toHaveLength(0)
        expect(fake.fitAddons).toHaveLength(0)
        expect(fake.webLinksAddons).toHaveLength(0)
        expect(observers).toHaveLength(0)
        expect(onMount).not.toHaveBeenCalled()
        expect(onResize).not.toHaveBeenCalled()
    })

    it('handles StrictMode double mount and disposes resources on unmount', async () => {
        const deferred = createDeferred<XtermModules>()
        const fake = createFakeXtermModules()
        loadXtermMock.mockReturnValue(deferred.promise)

        const onMount = vi.fn()
        const view = render(
            <StrictMode>
                <TerminalView onMount={onMount} />
            </StrictMode>
        )

        await act(async () => {
            deferred.resolve(fake.modules)
            await deferred.promise
        })

        await waitFor(() => {
            expect(onMount).toHaveBeenCalledTimes(1)
        })
        expect(fake.terminals).toHaveLength(1)
        expect(observers).toHaveLength(1)

        view.unmount()
        expect(observers[0].disconnect).toHaveBeenCalledTimes(1)
        expect(fake.fitAddons[0].dispose).toHaveBeenCalledTimes(1)
        expect(fake.webLinksAddons[0].dispose).toHaveBeenCalledTimes(1)
        expect(fake.terminals[0].dispose).toHaveBeenCalledTimes(1)
    })

    it('shows an error alert on load failure and recovers when retrying', async () => {
        const fake = createFakeXtermModules()
        loadXtermMock
            .mockRejectedValueOnce(new Error('Network offline'))
            .mockResolvedValueOnce(fake.modules)

        const onMount = vi.fn()
        render(<TerminalView onMount={onMount} />)

        const alert = await screen.findByRole('alert')
        expect(alert).toHaveTextContent('Network offline')
        expect(onMount).not.toHaveBeenCalled()

        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

        await waitFor(() => {
            expect(onMount).toHaveBeenCalledTimes(1)
        })
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        expect(fake.terminals).toHaveLength(1)
    })
})
