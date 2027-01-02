import { Server as Engine } from '@socket.io/bun-engine'
import { Server, type DefaultEventsMap } from 'socket.io'
import { jwtVerify } from 'jose'
import { z } from 'zod'
import type { SessionEndReason } from '@hapi/protocol'
import type { BackgroundTaskCounts } from '@hapi/protocol/messages'
import type { SessionProgressReport } from '@hapi/protocol/schemas'
import type { DugongAuth } from '../auth'
import { getOrCreateOwnerId } from '../config/ownerId'
import type { Store } from '../store'
import { isSessionVisibleToUser } from '../web/middleware/authz'
import { getConfiguration } from '../configuration'
import { constantTimeEquals } from '../utils/crypto'
import { parseAccessToken } from '../utils/accessToken'
import { registerCliHandlers } from './handlers/cli'
import type { SessionChildExitedPayload } from './handlers/cli/machineHandlers'
import { registerTerminalHandlers } from './handlers/terminal'
import { RpcRegistry } from './rpcRegistry'
import { SOCKET_MAX_HTTP_BUFFER_SIZE } from './socketLimits'
import { isAllowedSocketOrigin } from './socketOrigin'
import type { SyncEvent } from '../sync/syncEngine'
import { TerminalRegistry } from './terminalRegistry'
import { clearUserTerminalBuffer } from './userTerminalBuffer'
import { guardSocketListeners } from './guardListeners'
import type { CliSocketWithData, SocketData, SocketServer } from './socketTypes'

const jwtPayloadSchema = z.object({
    uid: z.number(),
    ns: z.string()
})

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000
const DEFAULT_MAX_TERMINALS = 4

function resolveEnvNumber(name: string, fallback: number): number {
    const raw = process.env[name]
    if (!raw) {
        return fallback
    }
    const parsed = Number.parseInt(raw, 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export type SocketServerDeps = {
    store: Store
    jwtSecret: Uint8Array
    dugongAuth?: DugongAuth
    corsOrigins?: string[]
    getSession?: (sessionId: string) => { active: boolean; namespace: string; metadata?: unknown } | null
    onWebappEvent?: (event: SyncEvent) => void
    onSessionAlive?: (payload: { sid: string; time: number; thinking?: boolean; mode?: 'local' | 'remote' }) => void
    onSessionReady?: (payload: { sid: string; time: number }) => void
    onSessionEnd?: (payload: { sid: string; time: number; reason?: SessionEndReason }) => void
    onMachineAlive?: (payload: { machineId: string; time: number; health?: unknown }) => void
    onSessionChildExited?: (payload: SessionChildExitedPayload & { namespace: string }) => void
    onBackgroundTaskDelta?: (sessionId: string, delta: { started: number; completed: number }) => void
    onBackgroundTaskCount?: (sessionId: string, counts: BackgroundTaskCounts) => void
    onSessionActivity?: (sessionId: string, updatedAt: number) => void
    onSessionProgress?: (sessionId: string, report: SessionProgressReport) => void
    onSweepImmediateQueued?: (sessionId: string, now: number) => void
    onMessagesConsumed?: (sessionId: string) => void
}

export function createSocketServer(deps: SocketServerDeps): {
    io: SocketServer
    engine: Engine
    rpcRegistry: RpcRegistry
    terminalRegistry: TerminalRegistry
} {
    const configuration = getConfiguration()
    const corsOrigins = deps.corsOrigins ?? configuration.corsOrigins
    const allowAllOrigins = corsOrigins.includes('*')
    const corsOriginOption = allowAllOrigins ? '*' : corsOrigins
    const corsOptions = {
        origin: corsOriginOption,
        methods: ['GET', 'POST'],
        credentials: false
    }

    const io = new Server<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>({
        cors: corsOptions,
        maxHttpBufferSize: SOCKET_MAX_HTTP_BUFFER_SIZE
    })

    const engine = new Engine({
        path: '/socket.io/',
        cors: corsOptions,
        maxHttpBufferSize: SOCKET_MAX_HTTP_BUFFER_SIZE,
        allowRequest: async (req) => {
            if (isAllowedSocketOrigin(req.headers.get('origin'), req.headers, corsOrigins)) {
                return
            }
            throw 'Origin not allowed'
        }
    })
    io.bind(engine)

    const rpcRegistry = new RpcRegistry()
    const idleTimeoutMs = resolveEnvNumber('DUGONG_TERMINAL_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS)
    const maxTerminals = resolveEnvNumber('DUGONG_TERMINAL_MAX_TERMINALS', DEFAULT_MAX_TERMINALS)
    const maxTerminalsPerSocket = maxTerminals
    const maxTerminalsPerSession = maxTerminals
    const cliNs = io.of('/cli')
    const terminalNs = io.of('/terminal')
    const terminalRegistry = new TerminalRegistry({
        idleTimeoutMs,
        // Release the per-terminal scrollback buffer whenever a terminal is
        // genuinely removed (close / idle / CLI gone) so it
        // doesn't accumulate in the hub for the process's life. Reconnect
        // re-registers skip this (remove(id, false)) to keep their buffer.
        onRemove: (entry) => clearUserTerminalBuffer(entry.sessionId, entry.terminalId),
        onIdle: (entry) => {
            const terminalSocket = terminalNs.sockets.get(entry.socketId)
            terminalSocket?.emit('terminal:error', {
                terminalId: entry.terminalId,
                message: 'Terminal closed due to inactivity.'
            })
            const cliSocket = cliNs.sockets.get(entry.cliSocketId)
            cliSocket?.emit('terminal:close', {
                sessionId: entry.sessionId,
                terminalId: entry.terminalId
            })
        }
    })

    cliNs.use((socket, next) => {
        const auth = socket.handshake.auth as Record<string, unknown> | undefined
        const token = typeof auth?.token === 'string' ? auth.token : null
        const parsedToken = token ? parseAccessToken(token) : null
        if (!parsedToken || !constantTimeEquals(parsedToken.baseToken, configuration.cliApiToken)) {
            return next(new Error('Invalid token'))
        }
        socket.data.namespace = parsedToken.namespace
        next()
    })
    cliNs.on('connection', (socket) => {
        guardSocketListeners(socket, 'cli')
        registerCliHandlers(socket as CliSocketWithData, {
            io,
            store: deps.store,
            rpcRegistry,
            terminalRegistry,
            onSessionAlive: deps.onSessionAlive,
            onSessionReady: deps.onSessionReady,
            onSessionEnd: deps.onSessionEnd,
            onMachineAlive: deps.onMachineAlive,
            onSessionChildExited: deps.onSessionChildExited,
            onWebappEvent: deps.onWebappEvent,
            onBackgroundTaskDelta: deps.onBackgroundTaskDelta,
            onBackgroundTaskCount: deps.onBackgroundTaskCount,
            onSessionActivity: deps.onSessionActivity,
            onSessionProgress: deps.onSessionProgress,
            onSweepImmediateQueued: deps.onSweepImmediateQueued,
            onMessagesConsumed: deps.onMessagesConsumed
        })
    })

    terminalNs.use(async (socket, next) => {
        const auth = socket.handshake.auth as Record<string, unknown> | undefined
        const token = typeof auth?.token === 'string' ? auth.token : null
        if (!token) {
            return next(new Error('Missing token'))
        }

        if (deps.dugongAuth) {
            const authUser = await deps.dugongAuth.verifySessionToken(token)
            if (authUser) {
                socket.data.userId = await getOrCreateOwnerId()
                socket.data.namespace = authUser.namespace
                socket.data.authUser = authUser
                next()
                return
            }
        }

        try {
            const verified = await jwtVerify(token, deps.jwtSecret, { algorithms: ['HS256'] })
            const parsed = jwtPayloadSchema.safeParse(verified.payload)
            if (!parsed.success) {
                return next(new Error('Invalid token payload'))
            }
            if (deps.dugongAuth?.hasActivatedUsers(parsed.data.ns)) {
                return next(new Error('Invalid token'))
            }
            socket.data.userId = parsed.data.uid
            socket.data.namespace = parsed.data.ns
            socket.data.authUser = null
            next()
            return
        } catch {
            return next(new Error('Invalid token'))
        }
    })
    terminalNs.on('connection', (socket) => {
        guardSocketListeners(socket, 'terminal')
        registerTerminalHandlers(socket, {
            io,
            getSession: (sessionId) => {
                return deps.getSession?.(sessionId) ?? deps.store.sessions.getSession(sessionId)
            },
            canAccessSession: (sock, sessionId) => {
                const session = deps.getSession?.(sessionId) ?? deps.store.sessions.getSession(sessionId)
                if (!session) return false
                const authUser = sock.data.authUser ?? null
                if (authUser) {
                    if (session.namespace !== authUser.namespace) return false
                    if (authUser.role === 'admin') return true
                    return isSessionVisibleToUser(session as unknown as import('../sync/syncEngine').Session, authUser, deps.store)
                }
                return Boolean(sock.data.namespace && session.namespace === sock.data.namespace)
            },
            terminalRegistry,
            maxTerminalsPerSocket,
            maxTerminalsPerSession
        })
    })

    return { io, engine, rpcRegistry, terminalRegistry }
}
