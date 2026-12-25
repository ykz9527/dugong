import { TerminalOpenPayloadSchema } from '@hapi/protocol'
import { z } from 'zod'
import type { TerminalRegistry, TerminalRegistryEntry } from '../terminalRegistry'
import type { SocketServer, SocketWithData } from '../socketTypes'
import { getAgentTerminalReplay } from '../agentTerminalBuffer'
import { getUserTerminalBuffer } from '../userTerminalBuffer'

const terminalCreateSchema = TerminalOpenPayloadSchema

const terminalWriteSchema = z.object({
    terminalId: z.string().min(1),
    data: z.string()
})

const terminalResizeSchema = z.object({
    terminalId: z.string().min(1),
    cols: z.number().int().positive(),
    rows: z.number().int().positive()
})

const terminalCloseSchema = z.object({
    terminalId: z.string().min(1)
})

export type TerminalHandlersDeps = {
    io: SocketServer
    getSession: (sessionId: string) => { active: boolean; namespace: string } | null
    canAccessSession?: (socket: SocketWithData, sessionId: string) => boolean
    terminalRegistry: TerminalRegistry
    maxTerminalsPerSocket: number
    maxTerminalsPerSession: number
    /** Wait before sending a SIGWINCH resize nudge when reattaching with no buffer. 0 disables. */
    repaintNudgeDelayMs?: number
    /** Delay between nudged size and restoring the requested size. */
    repaintRestoreDelayMs?: number
}

const DEFAULT_REPAINT_NUDGE_DELAY_MS = 250
const DEFAULT_REPAINT_RESTORE_DELAY_MS = 50

type PendingRepaintNudge = {
    cols: number
    rows: number
    baselineOutputCount: number
    nudgeTimer: ReturnType<typeof setTimeout> | null
    restoreTimer: ReturnType<typeof setTimeout> | null
}

export function registerTerminalHandlers(socket: SocketWithData, deps: TerminalHandlersDeps): void {
    const {
        io,
        getSession,
        terminalRegistry,
        maxTerminalsPerSocket,
        maxTerminalsPerSession,
        repaintNudgeDelayMs = DEFAULT_REPAINT_NUDGE_DELAY_MS,
        repaintRestoreDelayMs = DEFAULT_REPAINT_RESTORE_DELAY_MS
    } = deps
    const cliNamespace = io.of('/cli')
    const namespace = typeof socket.data.namespace === 'string' ? socket.data.namespace : null
    const pendingRepaints = new Map<string, PendingRepaintNudge>()

    const cancelPendingRepaint = (terminalId: string, cancelRestore = true): void => {
        const pending = pendingRepaints.get(terminalId)
        if (!pending) {
            return
        }
        if (pending.nudgeTimer) {
            clearTimeout(pending.nudgeTimer)
            pending.nudgeTimer = null
        }
        if (cancelRestore && pending.restoreTimer) {
            clearTimeout(pending.restoreTimer)
            pending.restoreTimer = null
        }
        if (!pending.nudgeTimer && !pending.restoreTimer) {
            pendingRepaints.delete(terminalId)
        }
    }

    const scheduleRepaintIfSilent = (
        entry: TerminalRegistryEntry,
        cols: number,
        rows: number
    ): void => {
        cancelPendingRepaint(entry.terminalId, true)
        if (repaintNudgeDelayMs <= 0) {
            return
        }
        const pending: PendingRepaintNudge = {
            cols,
            rows,
            baselineOutputCount: entry.outputCount,
            nudgeTimer: null,
            restoreTimer: null
        }
        pending.nudgeTimer = setTimeout(() => {
            pending.nudgeTimer = null
            const current = terminalRegistry.get(entry.terminalId)
            if (!current || current !== entry || current.outputCount > pending.baselineOutputCount) {
                pendingRepaints.delete(entry.terminalId)
                return
            }
            const cliSocket = cliNamespace.sockets.get(current.cliSocketId)
            if (!cliSocket || cliSocket.data.namespace !== namespace) {
                pendingRepaints.delete(entry.terminalId)
                return
            }
            // A pre-replay CLI (started before CLI scrollback buffering) or an
            // empty-buffer shell hits an unchanged resize on reattach, which is
            // a kernel TIOCSWINSZ no-op. Nudging rows by 1 delivers SIGWINCH so
            // interactive shells/TUIs repaint their prompt instead of staying blank.
            const nudgedRows = rows > 1 ? rows - 1 : rows + 1
            cliSocket.emit('terminal:resize', {
                sessionId: current.sessionId,
                terminalId: current.terminalId,
                cols,
                rows: nudgedRows
            })
            pending.restoreTimer = setTimeout(() => {
                pending.restoreTimer = null
                pendingRepaints.delete(entry.terminalId)
                const latest = terminalRegistry.get(entry.terminalId)
                if (!latest || latest !== entry) {
                    return
                }
                const latestCli = cliNamespace.sockets.get(latest.cliSocketId)
                if (!latestCli || latestCli.data.namespace !== namespace) {
                    return
                }
                latestCli.emit('terminal:resize', {
                    sessionId: latest.sessionId,
                    terminalId: latest.terminalId,
                    cols,
                    rows
                })
            }, repaintRestoreDelayMs)
            pending.restoreTimer.unref?.()
        }, repaintNudgeDelayMs)
        pending.nudgeTimer.unref?.()
        pendingRepaints.set(entry.terminalId, pending)
    }

    const emitTerminalError = (terminalId: string, message: string) => {
        socket.emit('terminal:error', { terminalId, message })
    }

    const resolveEntryForSocket = (terminalId: string): TerminalRegistryEntry | null => {
        const entry = terminalRegistry.get(terminalId)
        if (!entry || entry.socketId !== socket.id) {
            return null
        }
        return entry
    }

    const resolveCliSocket = (entry: TerminalRegistryEntry, reportError: boolean): SocketWithData | null => {
        const cliSocket = cliNamespace.sockets.get(entry.cliSocketId)
        if (!cliSocket || cliSocket.data.namespace !== namespace) {
            terminalRegistry.remove(entry.terminalId)
            if (reportError) {
                emitTerminalError(entry.terminalId, 'CLI disconnected.')
            }
            return null
        }
        return cliSocket
    }

    const emitCloseToCli = (entry: TerminalRegistryEntry): void => {
        const cliSocket = cliNamespace.sockets.get(entry.cliSocketId)
        if (!cliSocket || cliSocket.data.namespace !== namespace) {
            return
        }
        cliSocket.emit('terminal:close', {
            sessionId: entry.sessionId,
            terminalId: entry.terminalId
        })
    }

    const pickCliSocketId = (sessionId: string): string | null => {
        const room = cliNamespace.adapter.rooms.get(`session:${sessionId}`)
        if (!room || room.size === 0) {
            return null
        }
        for (const socketId of room) {
            const cliSocket = cliNamespace.sockets.get(socketId)
            if (cliSocket && cliSocket.data.namespace === namespace) {
                return cliSocket.id
            }
        }
        return null
    }

    socket.on('terminal:create', (data: unknown) => {
        const parsed = terminalCreateSchema.safeParse(data)
        if (!parsed.success) {
            return
        }

        const { sessionId, terminalId, cols, rows } = parsed.data
        const session = getSession(sessionId)
        if (!namespace || !session || session.namespace !== namespace || !session.active) {
            emitTerminalError(terminalId, 'Session is inactive or unavailable.')
            return
        }
        if (deps.canAccessSession && !deps.canAccessSession(socket, sessionId)) {
            emitTerminalError(terminalId, 'Session access denied.')
            return
        }

        const existingEntry = terminalRegistry.get(terminalId)
        const isReconnect = existingEntry?.sessionId === sessionId
        const shouldReplayBuffer = existingEntry?.socketId !== socket.id

        if (!isReconnect && terminalRegistry.countForSocket(socket.id) >= maxTerminalsPerSocket) {
            emitTerminalError(terminalId, `Too many terminals open (max ${maxTerminalsPerSocket}).`)
            return
        }

        if (!isReconnect && terminalRegistry.countForSession(sessionId) >= maxTerminalsPerSession) {
            emitTerminalError(terminalId, `Too many terminals open for this session (max ${maxTerminalsPerSession}).`)
            return
        }

        const cliSocketId = pickCliSocketId(sessionId)
        if (!cliSocketId) {
            emitTerminalError(terminalId, 'CLI is not connected for this session.')
            return
        }

        const entry = terminalRegistry.register(terminalId, sessionId, socket.id, cliSocketId)
        if (!entry) {
            emitTerminalError(terminalId, 'Terminal ID is already in use.')
            return
        }

        const cliSocket = cliNamespace.sockets.get(cliSocketId)
        if (!cliSocket) {
            terminalRegistry.remove(terminalId)
            emitTerminalError(terminalId, 'CLI is not connected for this session.')
            return
        }

        // A web tab keeps one shell id per session, so a second live socket
        // with the same id (a duplicated tab) takes the shell over. Tell the
        // one it took over from instead of letting its terminal go silent.
        if (isReconnect && existingEntry && existingEntry.socketId !== socket.id) {
            io.of('/terminal').sockets.get(existingEntry.socketId)?.emit('terminal:error', {
                terminalId,
                message: 'Terminal opened in another window.'
            })
        }

        socket.join(`session:${sessionId}`)

        const buffered = getUserTerminalBuffer(sessionId, terminalId)
        // Skip CLI-side scrollback replay when the hub already has scrollback
        // to replay or the same socket is repeating terminal:create (no replay
        // wanted). When the hub restarted and lost its in-memory buffer while
        // the CLI shell stayed alive, omitting skipReplay lets the CLI replay
        // its local scrollback so the reattached terminal never stays blank.
        const skipReplay = Boolean(buffered) || !shouldReplayBuffer

        cliSocket.emit('terminal:open', {
            sessionId,
            terminalId,
            cols,
            rows,
            ...(skipReplay ? { skipReplay: true } : {})
        })
        terminalRegistry.markActivity(terminalId)

        // Replay buffered output so the terminal shows scrollback immediately
        // instead of staying black until the next output from CLI.
        // The buffer is never explicitly cleared here: it persists so a client
        // whose socket reconnects with the same terminalId still sees the
        // accumulated output. It is bounded to 256KB per terminal.
        if (buffered && shouldReplayBuffer) {
            cancelPendingRepaint(terminalId, true)
            socket.emit('terminal:output', { terminalId, data: buffered })
        } else if (!buffered && shouldReplayBuffer) {
            scheduleRepaintIfSilent(entry, cols, rows)
        }
    })

    socket.on('terminal:write', (data: unknown) => {
        const parsed = terminalWriteSchema.safeParse(data)
        if (!parsed.success) {
            return
        }

        const { terminalId, data: payload } = parsed.data
        const entry = resolveEntryForSocket(terminalId)
        if (!entry) {
            return
        }

        cancelPendingRepaint(terminalId, false)
        const cliSocket = resolveCliSocket(entry, true)
        if (!cliSocket) {
            return
        }
        cliSocket.emit('terminal:write', {
            sessionId: entry.sessionId,
            terminalId,
            data: payload
        })
        terminalRegistry.markActivity(terminalId)
    })

    socket.on('terminal:resize', (data: unknown) => {
        const parsed = terminalResizeSchema.safeParse(data)
        if (!parsed.success) {
            return
        }

        const { terminalId, cols, rows } = parsed.data
        const entry = resolveEntryForSocket(terminalId)
        if (!entry) {
            return
        }

        const pendingRepaint = pendingRepaints.get(terminalId)
        // A same-size resize before the nudge fires (e.g. font load re-fit) is
        // a TIOCSWINSZ no-op and must not suppress the pending SIGWINCH nudge.
        const isSameSizeNoopBeforeNudge = Boolean(
            pendingRepaint
            && pendingRepaint.nudgeTimer !== null
            && pendingRepaint.cols === cols
            && pendingRepaint.rows === rows
        )
        if (!isSameSizeNoopBeforeNudge) {
            cancelPendingRepaint(terminalId, true)
        }
        const cliSocket = resolveCliSocket(entry, true)
        if (!cliSocket) {
            return
        }
        cliSocket.emit('terminal:resize', {
            sessionId: entry.sessionId,
            terminalId,
            cols,
            rows
        })
        terminalRegistry.markActivity(terminalId)
    })

    socket.on('terminal:close', (data: unknown) => {
        const parsed = terminalCloseSchema.safeParse(data)
        if (!parsed.success) {
            return
        }

        const { terminalId } = parsed.data
        const entry = resolveEntryForSocket(terminalId)
        if (!entry) {
            return
        }

        cancelPendingRepaint(terminalId, true)
        terminalRegistry.remove(terminalId)
        emitCloseToCli(entry)
    })

    /** Returns false when no CLI socket owns this session in the caller's namespace. */
    const emitToCliForSession = (sessionId: string, event: 'agent-terminal:resize' | 'agent-terminal:refresh' | 'agent-terminal:idle' | 'agent-terminal:input', payload: Record<string, unknown>): boolean => {
        const cliSocketId = pickCliSocketId(sessionId)
        if (!cliSocketId) return false
        const cliSocket = cliNamespace.sockets.get(cliSocketId)
        if (!cliSocket || cliSocket.data.namespace !== namespace) return false
        cliSocket.emit(event, payload as never)
        return true
    }

    // Sessions this socket is viewing the agent terminal for. When the last
    // viewer of a session leaves (this socket unsubscribes or disconnects and the
    // room empties), tell the CLI to stop streaming that PTY.
    //
    // Agent-terminal viewers get their OWN room, distinct from the user-terminal's
    // `session:${id}` room: the streaming-teardown count must reflect agent-terminal
    // viewers only, otherwise a user-terminal viewer in `session:${id}` would keep
    // the agent PTY streaming forever after every agent-terminal viewer has left.
    const agentTerminalRoom = (sessionId: string): string => `agent-session:${sessionId}`
    const subscribedAgentSessions = new Set<string>()
    // A valid token for one namespace must not be able to act on (subscribe to,
    // replay, or drive) a session in another namespace. Same shape as the
    // terminal:create guard (terminal.ts:95). Callers drop silently rather than
    // emitting an error: surfacing "session inactive/unavailable" to an
    // unauthorized caller would leak existence, and the only honest-client
    // rejection path (a session that just went inactive) unmounts the terminal
    // view anyway via canViewAgentTerminal, so there is no live viewer to inform.
    const isAuthorizedSession = (sessionId: string): boolean => {
        const session = getSession(sessionId)
        if (!namespace || !session || session.namespace !== namespace || !session.active) {
            return false
        }
        if (deps.canAccessSession && !deps.canAccessSession(socket, sessionId)) {
            return false
        }
        return true
    }
    const tellCliIfNoViewers = (sessionId: string): void => {
        const size = socket.nsp.adapter.rooms.get(agentTerminalRoom(sessionId))?.size ?? 0
        if (size === 0) {
            emitToCliForSession(sessionId, 'agent-terminal:idle', { sessionId })
        }
    }

    socket.on('agent-terminal:subscribe', (data: unknown) => {
        const parsed = z.object({ sessionId: z.string().min(1) }).safeParse(data)
        if (!parsed.success) {
            return
        }
        const { sessionId } = parsed.data
        if (!isAuthorizedSession(sessionId)) {
            return
        }
        socket.join(agentTerminalRoom(sessionId))
        subscribedAgentSessions.add(sessionId)
        // Full-screen TUIs (agy's bubbletea alt-screen, claude's ink) can't always
        // be reconstructed from a byte-ring replay (truncated alt-screen enter,
        // stale alt-screen-exit from a prior spawn). Ask the CLI to repaint the
        // current screen so a freshly (re)subscribed viewer never sees black.
        const askedCliToRepaint = emitToCliForSession(sessionId, 'agent-terminal:refresh', { sessionId })
        // That repaint is rebroadcast through this same room, so emitting the
        // buffered copy as well would push the whole screen into the ring twice
        // on every toggle. Fall back to the buffer only when no CLI can repaint.
        // terminalId must match the web client's filter ('agent'), not a
        // synthetic id, otherwise the replayed data is silently dropped.
        if (!askedCliToRepaint) {
            const buffered = getAgentTerminalReplay(sessionId)
            if (buffered) {
                socket.emit('agent-terminal:output', { sessionId, terminalId: 'agent', data: buffered })
            }
        }
    })

    socket.on('agent-terminal:unsubscribe', (data: unknown) => {
        const parsed = z.object({ sessionId: z.string().min(1) }).safeParse(data)
        if (!parsed.success) {
            return
        }
        const { sessionId } = parsed.data
        socket.leave(agentTerminalRoom(sessionId))
        subscribedAgentSessions.delete(sessionId)
        tellCliIfNoViewers(sessionId)
    })

    socket.on('agent-terminal:resize', (data: unknown) => {
        const parsed = z.object({
            sessionId: z.string().min(1),
            cols: z.number().int().positive(),
            rows: z.number().int().positive()
        }).safeParse(data)
        if (!parsed.success) {
            return
        }
        const { sessionId, cols, rows } = parsed.data
        if (!isAuthorizedSession(sessionId)) {
            return
        }
        emitToCliForSession(sessionId, 'agent-terminal:resize', { sessionId, cols, rows })
    })

    // Raw keystroke(s) from a viewer → relay to the CLI to write into the agent
    // PTY. Same authorization guard as resize: only an authorized viewer of an
    // active session in this namespace may drive its TUI.
    socket.on('agent-terminal:input', (data: unknown) => {
        const parsed = z.object({
            sessionId: z.string().min(1),
            data: z.string().min(1)
        }).safeParse(data)
        if (!parsed.success) {
            return
        }
        const { sessionId, data: keys } = parsed.data
        if (!isAuthorizedSession(sessionId)) {
            return
        }
        emitToCliForSession(sessionId, 'agent-terminal:input', { sessionId, data: keys })
    })

    socket.on('disconnect', () => {
        for (const terminalId of Array.from(pendingRepaints.keys())) {
            cancelPendingRepaint(terminalId, true)
        }
        // Socket.IO reconnects with a new socket id. Keep the PTY and its
        // scrollback alive until the normal idle timeout; terminal:create with
        // the same terminal id will rebind it to the replacement socket.
        terminalRegistry.detachBySocket(socket.id)
        // On disconnect the socket has already left its rooms, so the room size
        // now reflects the remaining viewers — tell the CLI to stop streaming any
        // agent terminal this socket was the last viewer of.
        for (const sessionId of subscribedAgentSessions) {
            tellCliIfNoViewers(sessionId)
        }
    })
}
