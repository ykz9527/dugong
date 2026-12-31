export const DEFAULT_TERMINAL_OUTPUT_FLUSH_MS = 5
export const DEFAULT_TERMINAL_OUTPUT_MAX_BYTES = 64 * 1024
export const DEFAULT_TERMINAL_OUTPUT_MAX_CHUNKS = 64

export type TerminalOutputBatcherOptions = {
    flushMs?: number
    maxBytes?: number
    maxChunks?: number
}

export type TerminalOutputBatcher = {
    push: (data: string) => void
    flush: () => void
    clear: () => void
    dispose: () => void
}

export function createTerminalOutputBatcher(
    onFlush: (data: string) => void,
    options: TerminalOutputBatcherOptions = {}
): TerminalOutputBatcher {
    const flushMs = Math.max(0, options.flushMs ?? DEFAULT_TERMINAL_OUTPUT_FLUSH_MS)
    const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_TERMINAL_OUTPUT_MAX_BYTES)
    const maxChunks = Math.max(1, options.maxChunks ?? DEFAULT_TERMINAL_OUTPUT_MAX_CHUNKS)

    let chunks: string[] = []
    let pendingCodeUnits = 0
    let measuredChunks = 0
    let measuredBytes = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    let disposed = false

    const clearTimer = (): void => {
        if (!timer) {
            return
        }
        clearTimeout(timer)
        timer = null
    }

    const resetPending = (): void => {
        chunks = []
        pendingCodeUnits = 0
        measuredChunks = 0
        measuredBytes = 0
    }

    const flush = (): void => {
        clearTimer()
        if (chunks.length === 0) {
            return
        }
        const payload = chunks.length === 1 ? chunks[0]! : chunks.join('')
        resetPending()
        onFlush(payload)
    }

    return {
        push(data: string): void {
            if (disposed || !data) {
                return
            }
            chunks.push(data)
            pendingCodeUnits += data.length

            if (chunks.length >= maxChunks || pendingCodeUnits >= maxBytes) {
                flush()
                return
            }

            // A UTF-16 code unit encodes to at most 3 UTF-8 bytes, so skip exact byte
            // measurement until the upper bound can actually cross maxBytes.
            if (pendingCodeUnits * 3 >= maxBytes) {
                while (measuredChunks < chunks.length && measuredBytes < maxBytes) {
                    measuredBytes += Buffer.byteLength(chunks[measuredChunks++]!, 'utf8')
                }
                if (measuredBytes >= maxBytes) {
                    flush()
                    return
                }
            }

            if (!timer) {
                timer = setTimeout(flush, flushMs)
                timer.unref?.()
            }
        },
        flush,
        clear(): void {
            clearTimer()
            resetPending()
        },
        dispose(): void {
            disposed = true
            clearTimer()
            resetPending()
        }
    }
}
