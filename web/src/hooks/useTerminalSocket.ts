import { useCallback, useEffect, useRef, useState } from 'react'
import { Manager, type Socket } from 'socket.io-client'

export const MAX_PENDING_TERMINAL_INPUT_BYTES = 64 * 1024

type TerminalConnectionState =
    | { status: 'idle' }
    | { status: 'connecting' }
    | { status: 'connected' }
    | { status: 'error'; error: string }

type UseTerminalSocketOptions = {
    baseUrl: string
    token: string
    sessionId: string
    terminalId: string
}

type TerminalReadyPayload = {
    terminalId: string
}

type TerminalOutputPayload = {
    terminalId: string
    data: string
}

type TerminalExitPayload = {
    terminalId: string
    code: number | null
    signal: string | null
}

type TerminalErrorPayload = {
    terminalId: string
    message: string
}

type PendingInputBuffer = {
    terminalId: string | null
    chunks: string[]
    bytes: number
    truncated: boolean
}

const MAX_PENDING_OUTPUT_CHARS = 256 * 1024
const CLI_RECONNECT_ERROR = 'CLI is not connected for this session.'
const SESSION_INACTIVE_ERROR = 'Session is inactive or unavailable.'
// Cover CLI's Socket.IO reconnectionDelayMax (5s + jitter) after hub restarts.
const CLI_RECONNECT_RETRY_DELAYS_MS = [500, 1000, 1500, 2000, 2500] as const

// Ctrl+C (\x03), Ctrl+Z (\x1a), Ctrl+\ (\x1c)
function findLastInterruptKeyIndex(data: string): number {
    for (let i = data.length - 1; i >= 0; i -= 1) {
        const code = data.charCodeAt(i)
        if (code === 0x03 || code === 0x1a || code === 0x1c) {
            return i
        }
    }
    return -1
}

function utf8ByteLength(data: string): number {
    let bytes = 0
    for (let i = 0; i < data.length; i += 1) {
        const code = data.charCodeAt(i)
        if (code < 0x80) {
            bytes += 1
        } else if (code < 0x800) {
            bytes += 2
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < data.length) {
            const next = data.charCodeAt(i + 1)
            if (next >= 0xdc00 && next <= 0xdfff) {
                bytes += 4
                i += 1
            } else {
                bytes += 3
            }
        } else {
            bytes += 3
        }
    }
    return bytes
}

function truncateUtf8Safe(data: string, maxBytes: number): { text: string; bytes: number } {
    if (maxBytes <= 0 || !data) {
        return { text: '', bytes: 0 }
    }
    if (data.length * 3 <= maxBytes) {
        return { text: data, bytes: utf8ByteLength(data) }
    }

    let bytes = 0
    let cut = 0
    while (cut < data.length) {
        const code = data.charCodeAt(cut)
        let charBytes: number
        let step = 1
        if (code < 0x80) {
            charBytes = 1
        } else if (code < 0x800) {
            charBytes = 2
        } else if (code >= 0xd800 && code <= 0xdbff && cut + 1 < data.length) {
            const next = data.charCodeAt(cut + 1)
            if (next >= 0xdc00 && next <= 0xdfff) {
                charBytes = 4
                step = 2
            } else {
                charBytes = 3
            }
        } else {
            charBytes = 3
        }
        if (bytes + charBytes > maxBytes) {
            break
        }
        bytes += charBytes
        cut += step
    }

    return {
        text: cut === data.length ? data : data.slice(0, cut),
        bytes
    }
}

export function useTerminalSocket(options: UseTerminalSocketOptions): {
    state: TerminalConnectionState
    connect: (cols: number, rows: number) => void
    write: (data: string) => void
    resize: (cols: number, rows: number) => void
    disconnect: () => void
    onOutput: (handler: (data: string) => void) => void
    onExit: (handler: (code: number | null, signal: string | null) => void) => void
} {
    const [state, setState] = useState<TerminalConnectionState>({ status: 'idle' })
    const statusRef = useRef<TerminalConnectionState['status']>('idle')
    const socketRef = useRef<Socket | null>(null)
    const outputHandlerRef = useRef<((data: string) => void) | null>(null)
    const pendingOutputRef = useRef<string>('')
    const exitHandlerRef = useRef<(code: number | null, signal: string | null) => void>(() => {})
    const cliRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const cliRetryAttemptRef = useRef(0)
    const hadConnectedRef = useRef(false)
    const sessionIdRef = useRef(options.sessionId)
    const terminalIdRef = useRef(options.terminalId)
    const tokenRef = useRef(options.token)
    const baseUrlRef = useRef(options.baseUrl)
    const lastSizeRef = useRef<{ cols: number; rows: number } | null>(null)
    const pendingInputRef = useRef<PendingInputBuffer>({
        terminalId: null,
        chunks: [],
        bytes: 0,
        truncated: false
    })

    const setConnectionState = useCallback((next: TerminalConnectionState) => {
        statusRef.current = next.status
        setState(next)
    }, [])

    const clearPendingInput = useCallback(() => {
        pendingInputRef.current = {
            terminalId: null,
            chunks: [],
            bytes: 0,
            truncated: false
        }
    }, [])

    const clearCliRetry = useCallback(() => {
        if (cliRetryTimerRef.current) {
            clearTimeout(cliRetryTimerRef.current)
            cliRetryTimerRef.current = null
        }
        cliRetryAttemptRef.current = 0
    }, [])

    const isCurrentTerminal = useCallback((terminalId: string) => terminalId === terminalIdRef.current, [])

    const enqueuePendingInput = useCallback((terminalId: string, data: string) => {
        if (!data) {
            return
        }
        const pending = pendingInputRef.current
        if (pending.terminalId !== terminalId) {
            pending.terminalId = terminalId
            pending.chunks = []
            pending.bytes = 0
            pending.truncated = false
        }

        let incoming = data
        if (pending.chunks.length > 0) {
            const interruptIndex = findLastInterruptKeyIndex(incoming)
            if (interruptIndex !== -1) {
                pending.chunks = []
                pending.bytes = 0
                pending.truncated = false
                incoming = incoming.slice(interruptIndex)
            }
        }

        if (pending.truncated) {
            return
        }

        const remainingBytes = MAX_PENDING_TERMINAL_INPUT_BYTES - pending.bytes
        if (remainingBytes <= 0) {
            pending.truncated = true
            return
        }

        const { text, bytes } = truncateUtf8Safe(incoming, remainingBytes)
        if (text.length < incoming.length) {
            pending.truncated = true
        }
        if (!text) {
            return
        }
        pending.chunks.push(text)
        pending.bytes += bytes
    }, [])

    const flushPendingInput = useCallback((socket: Socket, terminalId: string) => {
        const pending = pendingInputRef.current
        if (pending.chunks.length === 0) {
            pending.terminalId = null
            pending.bytes = 0
            pending.truncated = false
            return
        }
        if (pending.terminalId !== terminalId || !socket.connected || !isCurrentTerminal(terminalId)) {
            clearPendingInput()
            return
        }
        const queued = pending.chunks
        clearPendingInput()
        for (const chunk of queued) {
            if (!socket.connected || !isCurrentTerminal(terminalId)) {
                return
            }
            socket.emit('terminal:write', { terminalId, data: chunk })
        }
    }, [clearPendingInput, isCurrentTerminal])

    useEffect(() => {
        const terminalChanged =
            sessionIdRef.current !== options.sessionId ||
            terminalIdRef.current !== options.terminalId
        sessionIdRef.current = options.sessionId
        terminalIdRef.current = options.terminalId
        baseUrlRef.current = options.baseUrl
        if (terminalChanged) {
            clearPendingInput()
            pendingOutputRef.current = ''
            clearCliRetry()
            if (statusRef.current === 'connected' || statusRef.current === 'connecting') {
                setConnectionState({ status: 'idle' })
            }
        }
    }, [options.sessionId, options.terminalId, options.baseUrl, clearCliRetry, clearPendingInput, setConnectionState])

    useEffect(() => {
        tokenRef.current = options.token
        const socket = socketRef.current
        if (!socket) {
            return
        }
        if (!options.token) {
            clearPendingInput()
            if (socket.connected) {
                socket.disconnect()
            }
            return
        }
        socket.auth = { token: options.token }
        if (socket.connected) {
            clearPendingInput()
            socket.disconnect()
            socket.connect()
        }
    }, [options.token, clearPendingInput])

    useEffect(() => {
        return () => {
            clearCliRetry()
            clearPendingInput()
            pendingOutputRef.current = ''
            const socket = socketRef.current
            if (socket) {
                socket.removeAllListeners()
                socket.disconnect()
                socketRef.current = null
            }
            statusRef.current = 'idle'
        }
    }, [clearCliRetry, clearPendingInput])

    const emitCreate = useCallback((socket: Socket, size: { cols: number; rows: number }) => {
        socket.emit('terminal:create', {
            sessionId: sessionIdRef.current,
            terminalId: terminalIdRef.current,
            cols: size.cols,
            rows: size.rows
        })
    }, [])

    const setErrorState = useCallback((message: string) => {
        setConnectionState({ status: 'error', error: message })
    }, [setConnectionState])

    const connect = useCallback((cols: number, rows: number) => {
        clearCliRetry()
        lastSizeRef.current = { cols, rows }
        const token = tokenRef.current
        const sessionId = sessionIdRef.current
        const terminalId = terminalIdRef.current

        if (!token || !sessionId || !terminalId) {
            clearPendingInput()
            setErrorState('Missing terminal credentials.')
            return
        }

        if (pendingInputRef.current.terminalId !== terminalId) {
            clearPendingInput()
        }

        if (socketRef.current) {
            const socket = socketRef.current
            socket.auth = { token }
            setConnectionState({ status: 'connecting' })
            if (socket.connected) {
                emitCreate(socket, { cols, rows })
            } else {
                socket.connect()
            }
            return
        }

        const manager = new Manager(baseUrlRef.current, {
            path: '/socket.io/',
            reconnection: true,
            reconnectionAttempts: Infinity,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000,
            // Connect over WebSocket first so terminal traffic bypasses the
            // browser's 6-connection HTTP/1.1 per-origin pool (shared with SSE
            // event streams on LAN) and skips polling handshake round-trips;
            // tryAllTransports enables actual fallback to polling if WebSocket fails.
            transports: ['websocket', 'polling'],
            tryAllTransports: true,
            rememberUpgrade: true,
            autoConnect: false
        })
        const socket = manager.socket('/terminal', {
            auth: { token }
        })

        socketRef.current = socket
        setConnectionState({ status: 'connecting' })

        socket.on('connect', () => {
            clearCliRetry()
            const size = lastSizeRef.current ?? { cols, rows }
            setConnectionState({ status: 'connecting' })
            emitCreate(socket, size)
        })

        socket.on('terminal:ready', (payload: TerminalReadyPayload) => {
            if (!isCurrentTerminal(payload.terminalId)) {
                return
            }
            hadConnectedRef.current = true
            clearCliRetry()
            setConnectionState({ status: 'connected' })
            flushPendingInput(socket, payload.terminalId)
        })

        socket.on('terminal:output', (payload: TerminalOutputPayload) => {
            if (!isCurrentTerminal(payload.terminalId)) {
                return
            }
            const handler = outputHandlerRef.current
            if (handler) {
                handler(payload.data)
                return
            }
            const next = pendingOutputRef.current + payload.data
            pendingOutputRef.current = next.length > MAX_PENDING_OUTPUT_CHARS
                ? next.slice(next.length - MAX_PENDING_OUTPUT_CHARS)
                : next
        })

        socket.on('terminal:exit', (payload: TerminalExitPayload) => {
            if (!isCurrentTerminal(payload.terminalId)) {
                return
            }
            clearCliRetry()
            clearPendingInput()
            exitHandlerRef.current(payload.code, payload.signal)
            setErrorState('Terminal exited.')
        })

        socket.on('terminal:error', (payload: TerminalErrorPayload) => {
            if (!isCurrentTerminal(payload.terminalId)) {
                return
            }
            // After a hub restart the browser socket often reconnects a moment
            // before the session's CLI socket rejoins and marks the session
            // active again. Retry transient reconnect errors briefly before
            // surfacing a permanent error.
            const isTransientReconnectError = payload.message === CLI_RECONNECT_ERROR
                || (payload.message === SESSION_INACTIVE_ERROR && hadConnectedRef.current)
            if (
                isTransientReconnectError
                && socket.connected
                && cliRetryAttemptRef.current < CLI_RECONNECT_RETRY_DELAYS_MS.length
            ) {
                const delayMs = CLI_RECONNECT_RETRY_DELAYS_MS[cliRetryAttemptRef.current]
                cliRetryAttemptRef.current += 1
                if (cliRetryTimerRef.current) {
                    clearTimeout(cliRetryTimerRef.current)
                }
                setConnectionState({ status: 'connecting' })
                cliRetryTimerRef.current = setTimeout(() => {
                    cliRetryTimerRef.current = null
                    if (socketRef.current === socket && socket.connected) {
                        const size = lastSizeRef.current ?? { cols, rows }
                        emitCreate(socket, size)
                    }
                }, delayMs)
                return
            }
            clearCliRetry()
            clearPendingInput()
            setErrorState(payload.message)
        })

        socket.on('connect_error', (error) => {
            clearCliRetry()
            clearPendingInput()
            const message = error instanceof Error ? error.message : 'Connection error'
            setErrorState(message)
        })

        socket.on('disconnect', (reason) => {
            clearCliRetry()
            clearPendingInput()
            if (reason === 'io client disconnect') {
                setConnectionState({ status: 'idle' })
                return
            }
            setErrorState(`Disconnected: ${reason}`)
        })

        socket.connect()
    }, [clearCliRetry, clearPendingInput, emitCreate, flushPendingInput, isCurrentTerminal, setConnectionState, setErrorState])

    const write = useCallback((data: string) => {
        if (!data) {
            return
        }
        const socket = socketRef.current
        const terminalId = terminalIdRef.current
        if (!socket || !terminalId) {
            return
        }
        if (statusRef.current === 'connecting') {
            enqueuePendingInput(terminalId, data)
            return
        }
        if (statusRef.current !== 'connected' || !socket.connected) {
            return
        }
        socket.emit('terminal:write', { terminalId, data })
    }, [enqueuePendingInput])

    const resize = useCallback((cols: number, rows: number) => {
        lastSizeRef.current = { cols, rows }
        const socket = socketRef.current
        if (!socket || !socket.connected) {
            return
        }
        socket.emit('terminal:resize', { terminalId: terminalIdRef.current, cols, rows })
    }, [])

    const disconnect = useCallback(() => {
        clearCliRetry()
        clearPendingInput()
        hadConnectedRef.current = false
        pendingOutputRef.current = ''
        const socket = socketRef.current
        if (!socket) {
            setConnectionState({ status: 'idle' })
            return
        }
        socket.removeAllListeners()
        socket.disconnect()
        socketRef.current = null
        setConnectionState({ status: 'idle' })
    }, [clearCliRetry, clearPendingInput, setConnectionState])

    const onOutput = useCallback((handler: (data: string) => void) => {
        outputHandlerRef.current = handler
        if (pendingOutputRef.current) {
            const buffered = pendingOutputRef.current
            pendingOutputRef.current = ''
            handler(buffered)
        }
    }, [])

    const onExit = useCallback((handler: (code: number | null, signal: string | null) => void) => {
        exitHandlerRef.current = handler
    }, [])

    return {
        state,
        connect,
        write,
        resize,
        disconnect,
        onOutput,
        onExit
    }
}
