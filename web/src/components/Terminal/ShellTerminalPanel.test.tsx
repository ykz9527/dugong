import { StrictMode, useEffect } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { ShellTerminalPanel } from './ShellTerminalPanel'

const connectMock = vi.fn()
const writeMock = vi.fn()
const resizeMock = vi.fn()
const disconnectMock = vi.fn()
let registeredOutputHandler: ((data: string) => void) | null = null

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: null,
        token: 'test-token',
        baseUrl: 'http://10.176.37.1:3008'
    })
}))

vi.mock('@/hooks/useTerminalSocket', () => ({
    useTerminalSocket: () => ({
        state: { status: 'connected' as const },
        connect: connectMock,
        write: writeMock,
        resize: resizeMock,
        disconnect: disconnectMock,
        onOutput: (handler: (data: string) => void) => {
            registeredOutputHandler = handler
        },
        onExit: vi.fn()
    })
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
        written.length = 0
        registeredOutputHandler = null
        deferMount = false
        triggerMount = null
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
})
