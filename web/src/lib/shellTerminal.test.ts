import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    getShellTerminalId,
    queueShellCommand,
    resetShellTerminalFallbackIdsForTests,
    takeShellCommand,
    typeCommandAtPrompt
} from './shellTerminal'

function fakeTerminal(bracketedPasteMode: boolean) {
    return {
        modes: { bracketedPasteMode } as { bracketedPasteMode: boolean } & Record<string, unknown>,
        paste: vi.fn(),
        focus: vi.fn(),
    }
}

describe('typeCommandAtPrompt', () => {
    it('pastes a one-line command without a newline, so it waits for Enter', () => {
        const terminal = fakeTerminal(false)
        expect(typeCommandAtPrompt(terminal as never, 'sudo chown -R me .')).toBe(true)
        expect(terminal.paste).toHaveBeenCalledWith('sudo chown -R me .')
    })

    it('pastes a multi-line command only when the shell has bracketed paste on', () => {
        const unsafe = fakeTerminal(false)
        expect(typeCommandAtPrompt(unsafe as never, 'cd /srv\nsudo make install')).toBe(false)
        expect(unsafe.paste).not.toHaveBeenCalled()

        const safe = fakeTerminal(true)
        expect(typeCommandAtPrompt(safe as never, 'cd /srv\nsudo make install')).toBe(true)
        expect(safe.paste).toHaveBeenCalledWith('cd /srv\nsudo make install')
    })
})

describe('queueShellCommand', () => {
    it('hands the latest command over once, without trailing newlines', () => {
        queueShellCommand('s1', 'ls\n')
        queueShellCommand('s1', 'sudo ls /root\n\n')
        expect(takeShellCommand('s1')).toBe('sudo ls /root')
        expect(takeShellCommand('s1')).toBeNull()
    })
})

describe('getShellTerminalId', () => {
    beforeEach(() => {
        window.sessionStorage.clear()
        resetShellTerminalFallbackIdsForTests()
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('reuses the same in-memory id across calls when sessionStorage.setItem throws QuotaExceededError', () => {
        const storageProto = Object.getPrototypeOf(window.sessionStorage) as Storage
        vi.spyOn(storageProto, 'setItem').mockImplementation(() => {
            throw new DOMException('QuotaExceededError', 'QuotaExceededError')
        })

        const first = getShellTerminalId('session-full')
        const second = getShellTerminalId('session-full')
        const third = getShellTerminalId('session-full')

        expect(first).toMatch(/^term-session-full-/)
        expect(second).toBe(first)
        expect(third).toBe(first)
    })

    it('persists fallback id back to sessionStorage once quota frees up and respects separate tab storage', () => {
        const storageProto = Object.getPrototypeOf(window.sessionStorage) as Storage
        let failWrites = true
        const origSetItem = storageProto.setItem
        vi.spyOn(storageProto, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
            if (failWrites) {
                throw new DOMException('QuotaExceededError', 'QuotaExceededError')
            }
            return origSetItem.call(this, key, value)
        })

        const first = getShellTerminalId('session-recover')
        failWrites = false
        const second = getShellTerminalId('session-recover')
        expect(second).toBe(first)
        expect(window.sessionStorage.getItem('dugong.shellTerminal.v1.session-recover')).toBe(first)

        // Simulating a different tab (empty sessionStorage) must generate a fresh id.
        window.sessionStorage.clear()
        const otherTab = getShellTerminalId('session-recover')
        expect(otherTab).not.toBe(first)
    })
})
