export const DEFAULT_TERMINAL_SCROLLBACK_MAX_LENGTH = 256 * 1024

const MAX_CSI_SKIP_LENGTH = 256
const MAX_OSC_SKIP_LENGTH = 16 * 1024
const QUEUE_COMPACT_THRESHOLD = 64

type AnsiState =
    | 'ground'
    | 'esc'
    | 'esc-intermediate'
    | 'csi'
    | 'osc'
    | 'osc-esc'
    | 'st-string'
    | 'st-string-esc'

type SkipAnsiState =
    | AnsiState
    | 'osc-pending-st'
    | 'st-string-pending-st'

type IncompleteAnsiResolution = {
    skip: number
    nextState: AnsiState
}

function isLowSurrogate(code: number): boolean {
    return code >= 0xdc00 && code <= 0xdfff
}

function advanceAnsiState(state: AnsiState, chunk: string, start: number, end: number): AnsiState {
    let i = start
    let current = state

    while (i < end) {
        if (current === 'ground') {
            const escIndex = chunk.indexOf('\x1b', i)
            if (escIndex === -1 || escIndex >= end) {
                return 'ground'
            }
            i = escIndex + 1
            current = 'esc'
            continue
        }

        const code = chunk.charCodeAt(i)
        if (current === 'esc') {
            if (code === 0x5b) {
                current = 'csi'
                i += 1
            } else if (code === 0x5d) {
                current = 'osc'
                i += 1
            } else if (code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) {
                current = 'st-string'
                i += 1
            } else if (code >= 0x20 && code <= 0x2f) {
                current = 'esc-intermediate'
                i += 1
            } else if (code === 0x1b) {
                current = 'esc'
                i += 1
            } else {
                current = 'ground'
                i += 1
            }
            continue
        }

        if (current === 'esc-intermediate') {
            if (code >= 0x20 && code <= 0x2f) {
                i += 1
            } else if (code === 0x1b) {
                current = 'esc'
                i += 1
            } else {
                current = 'ground'
                i += 1
            }
            continue
        }

        if (current === 'csi') {
            if (code >= 0x20 && code <= 0x3f) {
                i += 1
            } else if (code === 0x1b) {
                current = 'esc'
                i += 1
            } else {
                current = 'ground'
                i += 1
            }
            continue
        }

        if (current === 'osc') {
            if (code === 0x07 || code === 0x18 || code === 0x1a || code === 0x0a) {
                current = 'ground'
                i += 1
            } else if (code === 0x1b) {
                current = 'osc-esc'
                i += 1
            } else {
                i += 1
            }
            continue
        }

        if (current === 'osc-esc') {
            if (code === 0x5c) {
                current = 'ground'
                i += 1
            } else {
                current = 'esc'
            }
            continue
        }

        if (current === 'st-string') {
            if (code === 0x18 || code === 0x1a) {
                current = 'ground'
                i += 1
            } else if (code === 0x1b) {
                current = 'st-string-esc'
                i += 1
            } else {
                i += 1
            }
            continue
        }

        if (code === 0x5c) {
            current = 'ground'
            i += 1
        } else {
            current = 'esc'
        }
    }

    return current
}

function findIncompleteAnsiSkipLength(
    chunks: readonly string[],
    headIndex: number,
    initialState: AnsiState
): IncompleteAnsiResolution {
    if (initialState === 'ground') {
        return { skip: 0, nextState: 'ground' }
    }

    let state: SkipAnsiState = initialState
    let consumed = 0
    let csiBytes = 0
    let oscBytes = 0

    for (let chunkIndex = headIndex; chunkIndex < chunks.length; chunkIndex += 1) {
        const chunk = chunks[chunkIndex]!
        let offset = 0

        while (offset < chunk.length) {
            const code = chunk.charCodeAt(offset)

            if (state === 'esc') {
                if (code === 0x5b) {
                    state = 'csi'
                    consumed += 1
                    offset += 1
                } else if (code === 0x5d) {
                    state = 'osc'
                    consumed += 1
                    offset += 1
                } else if (code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) {
                    state = 'st-string'
                    consumed += 1
                    offset += 1
                } else if (code >= 0x20 && code <= 0x2f) {
                    state = 'esc-intermediate'
                    consumed += 1
                    csiBytes += 1
                    offset += 1
                } else if (code >= 0x30 && code <= 0x7e) {
                    return { skip: consumed + 1, nextState: 'ground' }
                } else {
                    return { skip: consumed, nextState: 'ground' }
                }
                continue
            }

            if (state === 'esc-intermediate') {
                if (code >= 0x20 && code <= 0x2f) {
                    consumed += 1
                    csiBytes += 1
                    if (csiBytes > MAX_CSI_SKIP_LENGTH) {
                        return { skip: 0, nextState: 'ground' }
                    }
                    offset += 1
                } else if (code >= 0x30 && code <= 0x7e) {
                    return { skip: consumed + 1, nextState: 'ground' }
                } else {
                    return { skip: consumed, nextState: 'ground' }
                }
                continue
            }

            if (state === 'csi') {
                if (code >= 0x20 && code <= 0x3f) {
                    consumed += 1
                    csiBytes += 1
                    if (csiBytes > MAX_CSI_SKIP_LENGTH) {
                        return { skip: 0, nextState: 'ground' }
                    }
                    offset += 1
                } else if ((code >= 0x40 && code <= 0x7e) || code === 0x18 || code === 0x1a) {
                    return { skip: consumed + 1, nextState: 'ground' }
                } else {
                    return { skip: consumed, nextState: 'ground' }
                }
                continue
            }

            if (state === 'osc-esc') {
                if (code === 0x5c) {
                    return { skip: consumed + 1, nextState: 'ground' }
                }
                state = 'esc'
                continue
            }

            if (state === 'osc-pending-st') {
                if (code === 0x5c) {
                    return { skip: consumed + 2, nextState: 'ground' }
                }
                // ESC started a new complete sequence inside the remaining buffer;
                // stop right before that ESC so the new sequence stays intact.
                return { skip: consumed, nextState: 'ground' }
            }

            if (state === 'osc') {
                if (code === 0x07 || code === 0x18 || code === 0x1a) {
                    return { skip: consumed + 1, nextState: 'ground' }
                }
                if (code === 0x1b) {
                    state = 'osc-pending-st'
                    offset += 1
                    continue
                }
                if (code === 0x0a) {
                    return { skip: 0, nextState: 'ground' }
                }
                consumed += 1
                oscBytes += 1
                if (oscBytes > MAX_OSC_SKIP_LENGTH) {
                    return { skip: 0, nextState: 'ground' }
                }
                offset += 1
                continue
            }

            if (state === 'st-string-esc') {
                if (code === 0x5c) {
                    return { skip: consumed + 1, nextState: 'ground' }
                }
                state = 'esc'
                continue
            }

            if (state === 'st-string-pending-st') {
                if (code === 0x5c) {
                    return { skip: consumed + 2, nextState: 'ground' }
                }
                return { skip: consumed, nextState: 'ground' }
            }

            // state === 'st-string'
            if (code === 0x18 || code === 0x1a) {
                return { skip: consumed + 1, nextState: 'ground' }
            }
            if (code === 0x1b) {
                state = 'st-string-pending-st'
                offset += 1
                continue
            }
            consumed += 1
            oscBytes += 1
            if (oscBytes > MAX_OSC_SKIP_LENGTH) {
                return { skip: 0, nextState: 'ground' }
            }
            offset += 1
        }
    }

    if (state === 'csi' || state === 'esc-intermediate') {
        return { skip: consumed, nextState: state }
    }
    return { skip: 0, nextState: initialState }
}

/**
 * Chunk-queued rolling scrollback buffer bounded by UTF-16 code unit length.
 *
 * Appends in O(1) without concatenating the full buffer on each incoming chunk,
 * joins lazily on replay read, and aligns front truncation to safe UTF-16
 * surrogate and ANSI escape boundaries.
 */
export class TerminalScrollbackBuffer {
    private readonly maxLength: number
    private chunks: string[] = []
    private headIndex = 0
    private totalLength = 0
    private headAnsiState: AnsiState = 'ground'

    constructor(maxLength: number = DEFAULT_TERMINAL_SCROLLBACK_MAX_LENGTH) {
        this.maxLength = Math.max(0, Math.floor(maxLength))
    }

    get length(): number {
        return this.totalLength
    }

    isEmpty(): boolean {
        return this.totalLength === 0
    }

    append(data: string): void {
        if (!data || this.maxLength === 0) {
            return
        }
        this.chunks.push(data)
        this.totalLength += data.length
        if (this.totalLength > this.maxLength) {
            this.trimToLimit()
        } else if (this.headAnsiState !== 'ground') {
            this.resolveHeadAnsi()
            this.dropLeadingLowSurrogates()
            this.compactIfNeeded()
        }
    }

    read(): string {
        if (this.totalLength === 0 || this.headIndex >= this.chunks.length) {
            return ''
        }
        const activeCount = this.chunks.length - this.headIndex
        if (activeCount === 1) {
            return this.chunks[this.headIndex]!
        }
        const joined = this.headIndex === 0
            ? this.chunks.join('')
            : this.chunks.slice(this.headIndex).join('')
        this.chunks = [joined]
        this.headIndex = 0
        return joined
    }

    clear(): void {
        this.chunks = []
        this.headIndex = 0
        this.totalLength = 0
        this.headAnsiState = 'ground'
    }

    private trimToLimit(): void {
        let excess = this.totalLength - this.maxLength
        let ansiState: AnsiState = this.headAnsiState

        while (excess > 0 && this.headIndex < this.chunks.length) {
            const head = this.chunks[this.headIndex]!
            if (head.length <= excess) {
                ansiState = advanceAnsiState(ansiState, head, 0, head.length)
                excess -= head.length
                this.totalLength -= head.length
                this.chunks[this.headIndex] = ''
                this.headIndex += 1
            } else {
                ansiState = advanceAnsiState(ansiState, head, 0, excess)
                this.chunks[this.headIndex] = head.slice(excess)
                this.totalLength -= excess
                excess = 0
            }
        }

        this.headAnsiState = ansiState
        this.resolveHeadAnsi()
        this.dropLeadingLowSurrogates()
        this.compactIfNeeded()
    }

    private resolveHeadAnsi(): void {
        if (this.headAnsiState === 'ground' || this.headIndex >= this.chunks.length) {
            return
        }
        const resolution = findIncompleteAnsiSkipLength(this.chunks, this.headIndex, this.headAnsiState)
        if (resolution.skip > 0) {
            this.dropFront(resolution.skip)
        }
        this.headAnsiState = resolution.nextState
    }

    private dropFront(count: number): void {
        let remaining = count
        while (remaining > 0 && this.headIndex < this.chunks.length) {
            const head = this.chunks[this.headIndex]!
            if (head.length <= remaining) {
                remaining -= head.length
                this.totalLength -= head.length
                this.chunks[this.headIndex] = ''
                this.headIndex += 1
            } else {
                this.chunks[this.headIndex] = head.slice(remaining)
                this.totalLength -= remaining
                remaining = 0
            }
        }
    }

    private dropLeadingLowSurrogates(): void {
        while (this.headIndex < this.chunks.length) {
            const head = this.chunks[this.headIndex]!
            let offset = 0
            while (offset < head.length && isLowSurrogate(head.charCodeAt(offset))) {
                offset += 1
            }
            if (offset === 0) {
                return
            }
            if (offset >= head.length) {
                this.totalLength -= head.length
                this.chunks[this.headIndex] = ''
                this.headIndex += 1
            } else {
                this.chunks[this.headIndex] = head.slice(offset)
                this.totalLength -= offset
                return
            }
        }
    }

    private compactIfNeeded(): void {
        if (this.headIndex >= this.chunks.length) {
            this.chunks = []
            this.headIndex = 0
            this.totalLength = 0
            return
        }
        if (this.headIndex >= QUEUE_COMPACT_THRESHOLD && this.headIndex * 2 >= this.chunks.length) {
            this.chunks = this.chunks.slice(this.headIndex)
            this.headIndex = 0
        }
    }
}
