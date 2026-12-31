import { describe, expect, it } from 'bun:test'
import {
    appendAgentTerminalOutput,
    clearAgentTerminalBuffer,
    getAgentTerminalReplay
} from './agentTerminalBuffer'

describe('agentTerminalBuffer', () => {
    it('preserves trailing alt-screen-exit stripping while rolling over safely at 256KB', () => {
        const MAX = 256 * 1024
        const sid = 'agent-safe-rollover'
        clearAgentTerminalBuffer(sid)

        appendAgentTerminalOutput(sid, `${'a'.repeat(64)}\x1b]0;window title\x07`)
        appendAgentTerminalOutput(sid, `${'b'.repeat(MAX - 40)}\x1b[?1049hFINAL FRAME\x1b[?1049l\x1b[?25h`)

        const replay = getAgentTerminalReplay(sid)
        expect(replay.length).toBeLessThanOrEqual(MAX)
        expect(replay.startsWith('bbbb')).toBe(true)
        expect(replay).toContain('FINAL FRAME')
        expect(replay).not.toContain('\x1b[?1049l')

        clearAgentTerminalBuffer(sid)
    })

    it('avoids leaving orphaned UTF-16 low surrogates on rollover', () => {
        const MAX = 256 * 1024
        const sid = 'agent-safe-surrogate'
        clearAgentTerminalBuffer(sid)

        appendAgentTerminalOutput(sid, `${'a'.repeat(40)}\ud83d`)
        appendAgentTerminalOutput(sid, `\ude00${'c'.repeat(MAX - 1)}`)

        const replay = getAgentTerminalReplay(sid)
        expect(replay.length).toBeLessThanOrEqual(MAX)
        expect(replay.charCodeAt(0)).toBe('c'.charCodeAt(0))

        clearAgentTerminalBuffer(sid)
    })
})
