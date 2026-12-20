import { StrictMode, useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { resetShellTerminalFallbackIdsForTests } from '@/lib/shellTerminal'
import { ShellTerminalPanel } from './ShellTerminalPanel'

const connectMock = vi.fn()
const writeMock = vi.fn()
const resizeMock = vi.fn()
const disconnectMock = vi.fn()
const capturedTerminalIds: string[] = []
let registeredOutputHandler: ((data: string) => void) | null = null

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: null,
        token: 'test-token',
        baseUrl: 'http://10.176.37.1:3008'
    })
}))

vi.mock('@/hooks/useTerminalSocket', () => ({
    useTerminalSocket: (opts: { terminalId: string }) => {
        capturedTerminalIds.push(opts.terminalId)
        return {
            state: { status: 'connected' as const },
            connect: connectMock,
            write: writeMock,
            resize: resizeMock,
            disconnect: disconnectMock,
            onOutput: (handler: (data: string) => void) => {
                registeredOutputHandler = handler
            },
            onExit: vi.fn()
        }
    }
}))

const written: string[] = []
let deferMount = false
let triggerMount: (() => void) | null = null

vi.mock('@/components/Terminal/TerminalView', () => ({
    TerminalView: (props: {
        onMount?: (terminal: { write: (d: string) => void; onData: () => { dispose: () => void }; focus: () => void }) => void
        onResize?: (cols: number, rows: number) => void
    }) => {
        useEffect(() => {
            const fakeTerminal = {
                write: (data: string) => written.push(data),
                onData: () => ({ dispose: vi.fn() }),
                focus: vi.fn()
            }
            if (deferMount) {
                triggerMount = () => props.onMount?.(fakeTerminal)
            } else {
                props.onMount?.(fakeTerminal)
            }
            props.onResize?.(100, 24)
        }, [])
        return <div data-testid="terminal-view" />
    }
}))

describe('ShellTerminalPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        window.sessionStorage.clear()
        resetShellTerminalFallbackIdsForTests()
        capturedTerminalIds.length = 0
        written.length = 0
        registeredOutputHandler = null
        deferMount = false
        triggerMount = null
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('reconnects after StrictMode effect cleanup instead of staying disconnected', () => {
        render(
            <StrictMode>
                <I18nProvider>
                    <ShellTerminalPanel sessionId="session-1" cwd="/tmp/work" onClose={vi.fn()} />
                </I18nProvider>
            </StrictMode>
        )

        // StrictMode runs mount -> cleanup (disconnect) -> remount: connect must run again
        // rather than falling into resize() while disconnected.
        expect(disconnectMock).toHaveBeenCalledTimes(1)
        expect(connectMock).toHaveBeenCalledTimes(2)
        expect(resizeMock).not.toHaveBeenCalled()
    })

    it('buffers output received before terminal mount and writes it once mounted', () => {
        deferMount = true
        render(
            <I18nProvider>
                <ShellTerminalPanel sessionId="session-1" cwd="/tmp/work" onClose={vi.fn()} />
            </I18nProvider>
        )

        registeredOutputHandler?.('prompt$ ')
        expect(written).toEqual([])

        triggerMount?.()
        expect(written).toEqual(['prompt$ '])
    })

    it('keeps a stable terminalId across re-renders and reopens when sessionStorage is full', () => {
        const storageProto = Object.getPrototypeOf(window.sessionStorage) as Storage
        vi.spyOn(storageProto, 'setItem').mockImplementation(() => {
            throw new DOMException('QuotaExceededError', 'QuotaExceededError')
        })

        const view = render(
            <I18nProvider>
                <ShellTerminalPanel sessionId="session-quota" cwd="/tmp/work" onClose={vi.fn()} />
            </I18nProvider>
        )
        view.rerender(
            <I18nProvider>
                <ShellTerminalPanel sessionId="session-quota" cwd="/tmp/work-2" onClose={vi.fn()} />
            </I18nProvider>
        )
        view.unmount()
        render(
            <I18nProvider>
                <ShellTerminalPanel sessionId="session-quota" cwd="/tmp/work" onClose={vi.fn()} />
            </I18nProvider>
        )

        expect(capturedTerminalIds.length).toBeGreaterThanOrEqual(3)
        expect(new Set(capturedTerminalIds).size).toBe(1)
    })
})
