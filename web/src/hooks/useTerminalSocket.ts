import { useCallback, useEffect, useRef, useState } from 'react'
import { Manager, type Socket } from 'socket.io-client'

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

const MAX_PENDING_OUTPUT_CHARS = 256 * 1024
const CLI_RECONNECT_ERROR = 'CLI is not connected for this session.'
const SESSION_INACTIVE_ERROR = 'Session is inactive or unavailable.'
// Cover CLI's Socket.IO reconnectionDelayMax (5s + jitter) after hub restarts.
const CLI_RECONNECT_RETRY_DELAYS_MS = [500, 1000, 1500, 2000, 2500] as const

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

    const clearCliRetry = useCallback(() => {
        if (cliRetryTimerRef.current) {
            clearTimeout(cliRetryTimerRef.current)
            cliRetryTimerRef.current = null
        }
        cliRetryAttemptRef.current = 0
    }, [])

    useEffect(() => {
        sessionIdRef.current = options.sessionId
        terminalIdRef.current = options.terminalId
        baseUrlRef.current = options.baseUrl
    }, [options.sessionId, options.terminalId, options.baseUrl])

    useEffect(() => {
        tokenRef.current = options.token
        const socket = socketRef.current
        if (!socket) {
            return
        }
        if (!options.token) {
            if (socket.connected) {
                socket.disconnect()
            }
            return
        }
        socket.auth = { token: options.token }
        if (socket.connected) {
            socket.disconnect()
            socket.connect()
        }
    }, [options.token])

    const isCurrentTerminal = useCallback((terminalId: string) => terminalId === terminalIdRef.current, [])

    const emitCreate = useCallback((socket: Socket, size: { cols: number; rows: number }) => {
        socket.emit('terminal:create', {
            sessionId: sessionIdRef.current,
            terminalId: terminalIdRef.current,
            cols: size.cols,
            rows: size.rows
        })
    }, [])

    const setErrorState = useCallback((message: string) => {
        setState({ status: 'error', error: message })
    }, [])

    const connect = useCallback((cols: number, rows: number) => {
        clearCliRetry()
        lastSizeRef.current = { cols, rows }
        const token = tokenRef.current
        const sessionId = sessionIdRef.current
        const terminalId = terminalIdRef.current

        if (!token || !sessionId || !terminalId) {
            setErrorState('Missing terminal credentials.')
            return
        }

        if (socketRef.current) {
            const socket = socketRef.current
            socket.auth = { token }
            if (socket.connected) {
                emitCreate(socket, { cols, rows })
            } else {
                socket.connect()
            }
            setState({ status: 'connecting' })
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
        setState({ status: 'connecting' })

        socket.on('connect', () => {
            clearCliRetry()
            const size = lastSizeRef.current ?? { cols, rows }
            setState({ status: 'connecting' })
            emitCreate(socket, size)
        })

        socket.on('terminal:ready', (payload: TerminalReadyPayload) => {
            if (!isCurrentTerminal(payload.terminalId)) {
                return
            }
            hadConnectedRef.current = true
            clearCliRetry()
            setState({ status: 'connected' })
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
                setState({ status: 'connecting' })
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
            setErrorState(payload.message)
        })

        socket.on('connect_error', (error) => {
            clearCliRetry()
            const message = error instanceof Error ? error.message : 'Connection error'
            setErrorState(message)
        })

        socket.on('disconnect', (reason) => {
            clearCliRetry()
            if (reason === 'io client disconnect') {
                setState({ status: 'idle' })
                return
            }
            setErrorState(`Disconnected: ${reason}`)
        })

        socket.connect()
    }, [clearCliRetry, emitCreate, setErrorState, isCurrentTerminal])

    const write = useCallback((data: string) => {
        const socket = socketRef.current
        if (!socket || !socket.connected) {
            return
        }
        socket.emit('terminal:write', { terminalId: terminalIdRef.current, data })
    }, [])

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
        hadConnectedRef.current = false
        pendingOutputRef.current = ''
        const socket = socketRef.current
        if (!socket) {
            return
        }
        socket.removeAllListeners()
        socket.disconnect()
        socketRef.current = null
        setState({ status: 'idle' })
    }, [clearCliRetry])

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
