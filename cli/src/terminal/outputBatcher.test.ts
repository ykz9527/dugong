import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    createTerminalOutputBatcher,
    DEFAULT_TERMINAL_OUTPUT_FLUSH_MS,
    DEFAULT_TERMINAL_OUTPUT_MAX_BYTES,
    DEFAULT_TERMINAL_OUTPUT_MAX_CHUNKS
} from './outputBatcher'

describe('createTerminalOutputBatcher', () => {
    beforeEach(() => {
        vi.useFakeTimers()
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it('coalesces small chunks within the 5ms flush window and unrefs its timer', () => {
        const unref = vi.fn()
        const realSetTimeout = globalThis.setTimeout
        const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
            ...args: Parameters<typeof setTimeout>
        ) => {
            const handle = realSetTimeout(...args)
            Object.defineProperty(handle, 'unref', { value: unref, configurable: true })
            return handle
        }) as typeof setTimeout)

        try {
            const flushed: string[] = []
            const batcher = createTerminalOutputBatcher((data) => flushed.push(data))

            batcher.push('hello ')
            batcher.push('dugong')
            batcher.push('!')

            expect(flushed).toEqual([])
            expect(unref).toHaveBeenCalledTimes(1)

            vi.advanceTimersByTime(DEFAULT_TERMINAL_OUTPUT_FLUSH_MS - 1)
            expect(flushed).toEqual([])

            vi.advanceTimersByTime(1)
            expect(flushed).toEqual(['hello dugong!'])
        } finally {
            setTimeoutSpy.mockRestore()
        }
    })

    it('flushes immediately when buffered UTF-8 bytes reach 64KB', () => {
        const flushed: string[] = []
        const batcher = createTerminalOutputBatcher((data) => flushed.push(data))

        const asciiHalf = 'a'.repeat(DEFAULT_TERMINAL_OUTPUT_MAX_BYTES / 2)
        batcher.push(asciiHalf)
        expect(flushed).toEqual([])

        batcher.push(asciiHalf)
        expect(flushed).toEqual([asciiHalf + asciiHalf])

        // Multi-byte UTF-8 characters (3 bytes each) cross 64KB bytes well before 64K code units.
        const cjkChunk = '中'.repeat(Math.ceil(DEFAULT_TERMINAL_OUTPUT_MAX_BYTES / 3))
        batcher.push(cjkChunk)
        expect(flushed).toHaveLength(2)
        expect(flushed[1]).toBe(cjkChunk)
    })

    it('flushes immediately when chunk count reaches 64', () => {
        const flushed: string[] = []
        const batcher = createTerminalOutputBatcher((data) => flushed.push(data))

        for (let i = 0; i < DEFAULT_TERMINAL_OUTPUT_MAX_CHUNKS - 1; i += 1) {
            batcher.push('x')
        }
        expect(flushed).toEqual([])

        batcher.push('y')
        expect(flushed).toEqual(['x'.repeat(DEFAULT_TERMINAL_OUTPUT_MAX_CHUNKS - 1) + 'y'])
    })

    it('drains pending data on explicit flush and prevents duplicate timer flush', () => {
        const flushed: string[] = []
        const batcher = createTerminalOutputBatcher((data) => flushed.push(data))

        batcher.push('final error line\n')
        batcher.flush()

        expect(flushed).toEqual(['final error line\n'])

        vi.advanceTimersByTime(DEFAULT_TERMINAL_OUTPUT_FLUSH_MS * 2)
        expect(flushed).toEqual(['final error line\n'])
    })

    it('clears pending data without disabling future pushes and cancels everything on dispose', () => {
        const flushed: string[] = []
        const batcher = createTerminalOutputBatcher((data) => flushed.push(data))

        batcher.push('superseded')
        batcher.clear()
        vi.advanceTimersByTime(DEFAULT_TERMINAL_OUTPUT_FLUSH_MS)
        expect(flushed).toEqual([])

        batcher.push('still-active')
        vi.advanceTimersByTime(DEFAULT_TERMINAL_OUTPUT_FLUSH_MS)
        expect(flushed).toEqual(['still-active'])

        batcher.push('dropped')
        batcher.dispose()
        batcher.push('after-dispose')
        vi.advanceTimersByTime(DEFAULT_TERMINAL_OUTPUT_FLUSH_MS * 2)
        expect(flushed).toEqual(['still-active'])
    })
})
