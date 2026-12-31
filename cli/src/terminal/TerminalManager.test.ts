import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    TerminalManager,
    normalizeTerminalInputForHost,
    resolveShellCommand
} from './TerminalManager'

const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
const originalTerminalShell = process.env.DUGONG_TERMINAL_SHELL
const originalComSpec = process.env.ComSpec
const globalWithBun = globalThis as unknown as {
    Bun?: {
        spawn?: unknown
        which?: unknown
    }
}
const originalBun = globalWithBun.Bun

function setPlatform(value: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', {
        value,
        configurable: true
    })
}

describe('TerminalManager Windows support', () => {
    beforeAll(() => {
        if (!originalPlatformDescriptor?.configurable) {
            throw new Error('process.platform is not configurable in this runtime')
        }
    })

    beforeEach(() => {
        vi.clearAllMocks()
        process.env.ComSpec = 'C:\\Windows\\System32\\cmd.exe'
        process.env.DUGONG_TERMINAL_SHELL = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
        setPlatform('win32')
    })

    afterAll(() => {
        if (originalPlatformDescriptor) {
            Object.defineProperty(process, 'platform', originalPlatformDescriptor)
        }
        if (originalBun === undefined) {
            delete globalWithBun.Bun
        } else {
            globalWithBun.Bun = originalBun
        }
        if (originalTerminalShell === undefined) {
            delete process.env.DUGONG_TERMINAL_SHELL
        } else {
            process.env.DUGONG_TERMINAL_SHELL = originalTerminalShell
        }
        if (originalComSpec === undefined) {
            delete process.env.ComSpec
        } else {
            process.env.ComSpec = originalComSpec
        }
    })

    it('resolves an explicit Windows terminal shell command', () => {
        expect(resolveShellCommand()).toEqual(['C:\\Program Files\\PowerShell\\7\\pwsh.exe'])
    })

    it('normalizes lone line feeds to carriage returns for Windows terminal input', () => {
        expect(normalizeTerminalInputForHost('echo one\nsecond\r\nthird\n')).toBe('echo one\rsecond\r\nthird\r')
    })

    it('opens a Windows PTY instead of rejecting the request', () => {
        const terminal = {
            write: vi.fn(),
            resize: vi.fn(),
            close: vi.fn()
        } as unknown as Bun.Terminal

        const proc = {
            terminal,
            killed: false,
            exitCode: null,
            signalCode: null,
            kill: vi.fn()
        } as unknown as Bun.Subprocess

        const spawnMock = vi.fn(() => proc)
        globalWithBun.Bun = {
            spawn: spawnMock
        }

        const ready: unknown[] = []
        const errors: unknown[] = []
        const manager = new TerminalManager({
            sessionId: 'session-1',
            getSessionPath: () => 'C:\\workspace\\project',
            onReady: (payload) => ready.push(payload),
            onOutput: () => {},
            onExit: () => {},
            onError: (payload) => errors.push(payload),
            idleTimeoutMs: 0
        })

        manager.create('terminal-1', 120, 30)
        manager.write('terminal-1', 'echo one\n')

        expect(errors).toEqual([])
        expect(ready).toEqual([{ sessionId: 'session-1', terminalId: 'terminal-1' }])
        expect(spawnMock).toHaveBeenCalledWith(
            ['C:\\Program Files\\PowerShell\\7\\pwsh.exe'],
            expect.objectContaining({
                cwd: 'C:\\workspace\\project',
                terminal: expect.objectContaining({
                    cols: 120,
                    rows: 30
                })
            })
        )
        expect(terminal.write).toHaveBeenCalledWith('echo one\r')
    })

    it('replays local output buffer when reattaching after hub restart unless skipReplay is set', () => {
        vi.useFakeTimers()
        try {
            const terminal = {
                write: vi.fn(),
                resize: vi.fn(),
                close: vi.fn()
            } as unknown as Bun.Terminal

            const proc = {
                terminal,
                killed: false,
                exitCode: null,
                signalCode: null,
                kill: vi.fn()
            } as unknown as Bun.Subprocess

            let dataCallback: ((term: unknown, chunk: Uint8Array) => void) | undefined
            const spawnMock = vi.fn((_cmd: string[], opts: { terminal?: { data?: (term: unknown, chunk: Uint8Array) => void } }) => {
                dataCallback = opts.terminal?.data
                return proc
            })
            globalWithBun.Bun = { spawn: spawnMock }

            const outputs: string[] = []
            const manager = new TerminalManager({
                sessionId: 'session-1',
                getSessionPath: () => 'C:\\workspace\\project',
                onReady: () => {},
                onOutput: (payload) => outputs.push(payload.data),
                onExit: () => {},
                onError: () => {},
                idleTimeoutMs: 0
            })

            manager.create('terminal-1', 120, 30)
            dataCallback?.(terminal, new TextEncoder().encode('prompt$ '))
            expect(outputs).toEqual([])
            vi.advanceTimersByTime(5)
            expect(outputs).toEqual(['prompt$ '])

            // Reattach without skipReplay (e.g. hub restarted and lost its buffer): CLI replays scrollback
            // and clears any pending sub-5ms tail so it is not emitted twice.
            outputs.length = 0
            dataCallback?.(terminal, new TextEncoder().encode('ls'))
            manager.create('terminal-1', 120, 30)
            vi.advanceTimersByTime(5)
            expect(outputs).toEqual(['prompt$ ls'])

            // Reattach with skipReplay: true (hub already replayed its buffer): CLI stays quiet.
            outputs.length = 0
            manager.create('terminal-1', 120, 30, { skipReplay: true })
            expect(outputs).toEqual([])
            manager.closeAll()
        } finally {
            vi.useRealTimers()
        }
    })

    it('batches PTY output frames, flushes tail before onExit and close, and truncates local buffer safely at 256KB', () => {
        vi.useFakeTimers()
        try {
            const events: string[] = []
            let capturedTerminalData: ((terminal: Bun.Terminal, data: Uint8Array) => void) | null = null
            let capturedOnExit: ((subprocess: Bun.Subprocess, exitCode: number | null) => void) | null = null

            const terminal = {
                write: vi.fn(),
                resize: vi.fn(),
                close: vi.fn()
            } as unknown as Bun.Terminal

            const proc = {
                terminal,
                killed: false,
                exitCode: null,
                signalCode: null,
                kill: vi.fn(() => {
                    events.push('kill')
                })
            } as unknown as Bun.Subprocess

            const spawnMock = vi.fn((_cmd: string[], opts: {
                terminal: { data: (terminal: Bun.Terminal, data: Uint8Array) => void }
                onExit: (subprocess: Bun.Subprocess, exitCode: number | null) => void
            }) => {
                capturedTerminalData = opts.terminal.data
                capturedOnExit = opts.onExit
                return proc
            })
            globalWithBun.Bun = { spawn: spawnMock }

            const outputs: string[] = []
            const manager = new TerminalManager({
                sessionId: 'session-1',
                getSessionPath: () => 'C:\\workspace\\project',
                onReady: () => {},
                onOutput: (payload) => {
                    outputs.push(payload.data)
                    events.push(`output:${payload.data.length <= 40 ? payload.data : `len=${payload.data.length}`}`)
                },
                onExit: (payload) => events.push(`exit:${payload.code}`),
                onError: (payload) => events.push(`error:${payload.message}`),
                idleTimeoutMs: 0
            })

            const encoder = new TextEncoder()
            manager.create('terminal-1', 120, 30)

            // Rapid small chunks are coalesced into one frame after 5ms.
            capturedTerminalData!(terminal, encoder.encode('chunk-1 '))
            capturedTerminalData!(terminal, encoder.encode('chunk-2'))
            expect(events).toEqual([])

            vi.advanceTimersByTime(5)
            expect(events).toEqual(['output:chunk-1 chunk-2'])

            // Tail output emitted right before exit must flush BEFORE onExit.
            capturedTerminalData!(terminal, encoder.encode('fatal: trailing message\n'))
            capturedOnExit!(proc, 1)
            expect(events).toEqual([
                'output:chunk-1 chunk-2',
                'output:fatal: trailing message\n',
                'exit:1',
                'kill'
            ])

            // Verify close() flushes pending tail before killing the PTY.
            events.length = 0
            manager.create('terminal-2', 120, 30)
            capturedTerminalData!(terminal, encoder.encode('closing tail'))
            manager.close('terminal-2')
            expect(events).toEqual(['output:closing tail', 'kill'])

            // Verify local 256KB scrollback replay trims safely without orphaned CSI params or low surrogates.
            const MAX = 256 * 1024
            outputs.length = 0
            manager.create('terminal-3', 120, 30)
            capturedTerminalData!(terminal, encoder.encode(`${'a'.repeat(50)}\x1b[38;5;196m${'b'.repeat(MAX - 5)}`))
            vi.advanceTimersByTime(5)
            outputs.length = 0
            manager.create('terminal-3', 120, 30)
            expect(outputs).toHaveLength(1)
            expect(outputs[0]!.length).toBeLessThanOrEqual(MAX)
            expect(outputs[0]!.startsWith('bbbb')).toBe(true)
            manager.closeAll()
        } finally {
            vi.useRealTimers()
        }
    })

    it('nudges rows by 1 and restores on same-size empty-buffer reattach so shells repaint', () => {
        vi.useFakeTimers()
        try {
            const terminal = {
                write: vi.fn(),
                resize: vi.fn(),
                close: vi.fn()
            } as unknown as Bun.Terminal

            const proc = {
                terminal,
                killed: false,
                exitCode: null,
                signalCode: null,
                kill: vi.fn()
            } as unknown as Bun.Subprocess

            globalWithBun.Bun = { spawn: vi.fn(() => proc) }

            const manager = new TerminalManager({
                sessionId: 'session-1',
                getSessionPath: () => 'C:\\workspace\\project',
                onReady: () => {},
                onOutput: () => {},
                onExit: () => {},
                onError: () => {},
                idleTimeoutMs: 0
            })

            manager.create('terminal-empty', 100, 24)
            // Reattach at identical size with empty outputBuffer (e.g. hub restart before output)
            manager.create('terminal-empty', 100, 24)
            expect(terminal.resize).toHaveBeenCalledWith(100, 23)

            vi.advanceTimersByTime(60)
            expect(terminal.resize).toHaveBeenLastCalledWith(100, 24)
            manager.closeAll()
        } finally {
            vi.useRealTimers()
        }
    })
})
