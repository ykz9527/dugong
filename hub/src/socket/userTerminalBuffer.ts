// Per-terminal scrollback buffer for the user (remote) terminal output.
//
// A web client whose socket drops and reconnects re-subscribes with the SAME
// terminalId (held in a ref across transient reconnects), so we keep a rolling
// buffer per terminal to replay the current content immediately instead of
// showing a black screen until the next keystroke or output.
//
// The buffer is keyed by sessionId + terminalId (not sessionId alone): a session
// may have several independent terminals open at once (each a separate shell
// PTY, up to maxTerminalsPerSession), so keying by session alone would mix one
// shell's output into another and replay it into a terminal that never ran it.

import { TerminalScrollbackBuffer } from '@hapi/protocol'

const MAX_BUFFER_BYTES = 256 * 1024

const buffers = new Map<string, TerminalScrollbackBuffer>()

const keyFor = (sessionId: string, terminalId: string): string => `${sessionId}:${terminalId}`

export function appendUserTerminalOutput(sessionId: string, terminalId: string, data: string): void {
    if (!data) return
    const key = keyFor(sessionId, terminalId)
    let buffer = buffers.get(key)
    if (!buffer) {
        buffer = new TerminalScrollbackBuffer(MAX_BUFFER_BYTES)
        buffers.set(key, buffer)
    }
    buffer.append(data)
}

export function getUserTerminalBuffer(sessionId: string, terminalId: string): string {
    return buffers.get(keyFor(sessionId, terminalId))?.read() ?? ''
}

export function clearUserTerminalBuffer(sessionId: string, terminalId: string): void {
    buffers.delete(keyFor(sessionId, terminalId))
}
