import { describe, expect, it } from 'bun:test'
import { TerminalScrollbackBuffer } from './terminalScrollbackBuffer'

describe('TerminalScrollbackBuffer', () => {
    it('appends chunks lazily and joins them on read', () => {
        const buffer = new TerminalScrollbackBuffer(64)
        buffer.append('hello ')
        buffer.append('')
        buffer.append('dugong')

        expect(buffer.length).toBe(12)
        expect(buffer.read()).toBe('hello dugong')
        expect(buffer.read()).toBe('hello dugong')

        buffer.clear()
        expect(buffer.isEmpty()).toBe(true)
        expect(buffer.read()).toBe('')
    })

    it('drops oldest chunks to stay within max length while preserving the tail', () => {
        const buffer = new TerminalScrollbackBuffer(16)
        for (let i = 0; i < 100; i += 1) {
            buffer.append(`row-${i};`)
        }
        const out = buffer.read()
        expect(out.length).toBeLessThanOrEqual(16)
        expect(out.endsWith('row-99;')).toBe(true)
    })

    it('never leaves an orphaned UTF-16 low surrogate at the head after truncation', () => {
        // Rocket emoji is \ud83d\ude80 (2 UTF-16 code units).
        const emoji = '\ud83d\ude80'
        const singleChunk = new TerminalScrollbackBuffer(10)
        // 5 + 2 + 9 = 16 -> excess 6 drops 'aaaaa' + '\ud83d', leaving '\ude80' at cut.
        singleChunk.append(`aaaaa${emoji}123456789`)
        const singleOut = singleChunk.read()
        expect(singleOut).toBe('123456789')
        expect(singleOut.charCodeAt(0) >= 0xdc00 && singleOut.charCodeAt(0) <= 0xdfff).toBe(false)

        // Also protect when high and low surrogates span adjacent chunks.
        const splitChunks = new TerminalScrollbackBuffer(10)
        splitChunks.append('aaaaa\ud83d')
        splitChunks.append('\ude80123456789')
        expect(splitChunks.read()).toBe('123456789')
    })

    it('skips incomplete leading ANSI CSI sequences after truncation', () => {
        const buffer = new TerminalScrollbackBuffer(16)
        // 'aaaa' (4) + '\x1b[38;5;196m' (11) + 'hello world' (11) = 26 -> excess 10
        // Discards 'aaaa\x1b[38;5' (10 chars), leaving ';196mhello world'.
        buffer.append('aaaa\x1b[38;5;196mhello world')
        expect(buffer.read()).toBe('hello world')

        // Cut right after ESC before '['.
        const escSplit = new TerminalScrollbackBuffer(14)
        escSplit.append('aaa\x1b[31mhello_1234')
        expect(escSplit.read()).toBe('hello_1234')

        // CSI split across multiple chunks.
        const multiChunk = new TerminalScrollbackBuffer(14)
        multiChunk.append('aaaa\x1b[')
        multiChunk.append('38;2;255;')
        multiChunk.append('0;0mclean')
        expect(multiChunk.read()).toBe('clean')
    })

    it('skips incomplete leading ANSI OSC sequences terminated by BEL or ST', () => {
        // OSC terminated by BEL (\x07).
        const belOsc = new TerminalScrollbackBuffer(16)
        belOsc.append('aa\x1b]0;title\x07prompt$ ok')
        expect(belOsc.read()).toBe('prompt$ ok')

        // OSC terminated by ST (\x1b\\) split across chunks.
        const stOsc = new TerminalScrollbackBuffer(16)
        stOsc.append('aaaa\x1b]8;;https://ex')
        stOsc.append('ample\x1b')
        stOsc.append('\\link')
        expect(stOsc.read()).toBe('link')

        // Unterminated OSC without BEL/ST should not wipe normal output lines.
        const brokenOsc = new TerminalScrollbackBuffer(24)
        brokenOsc.append('aaaa\x1b]0;broken\nkeep this line')
        expect(brokenOsc.read()).toContain('keep this line')
    })

    it('does not strip plain text that merely looks like CSI parameters', () => {
        const buffer = new TerminalScrollbackBuffer(10)
        buffer.append('prefix123m hello')
        expect(buffer.read()).toBe('123m hello')
    })
})
