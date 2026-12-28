import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { SSEManager } from '../../sse/sseManager'
import type { Store } from '../../store'
import type { Session, SyncEngine, SyncEvent } from '../../sync/syncEngine'
import type { VisibilityState } from '../../visibility/visibilityTracker'
import type { VisibilityTracker } from '../../visibility/visibilityTracker'
import type { WebAppEnv } from '../middleware/auth'
import { getAuthUser, isSessionVisibleToUser, isTaskVisibleToUser } from '../middleware/authz'
import { compressSseResponse } from '../sseCompression'
import { requireSession } from './guards'

function parseOptionalId(value: string | undefined): string | null {
    if (!value) {
        return null
    }
    return value.trim() ? value : null
}

function parseBoolean(value: string | undefined): boolean {
    if (!value) {
        return false
    }
    return value === 'true' || value === '1'
}

function parseVisibility(value: string | undefined): VisibilityState {
    return value === 'visible' ? 'visible' : 'hidden'
}

const visibilitySchema = z.object({
    subscriptionId: z.string().min(1),
    visibility: z.enum(['visible', 'hidden'])
})

function isEventVisibleToMember(
    event: SyncEvent,
    authUser: NonNullable<ReturnType<typeof getAuthUser>>,
    store: Store,
    engine: SyncEngine | null
): boolean {
    if ('workspaceUserId' in event && typeof event.workspaceUserId === 'string') {
        return event.workspaceUserId === authUser.workspaceUserId
    }
    if (event.type === 'bug-reports-updated') {
        return !event.reporterId || event.reporterId === authUser.workspaceUserId
    }
    if (event.type === 'usage-muted-sign-ins-updated') {
        return false
    }
    if (event.type === 'task-updated') {
        const taskData = event.data as { workdir?: string; worktreePath?: string | null } | undefined
        if (taskData && typeof taskData.workdir === 'string') {
            return isTaskVisibleToUser(
                { workdir: taskData.workdir, worktreePath: taskData.worktreePath ?? null },
                authUser,
                store
            )
        }
        const stored = store.tasks.get(event.taskId)
        return stored ? isTaskVisibleToUser(stored, authUser, store) : false
    }
    if ('sessionId' in event && typeof event.sessionId === 'string') {
        const liveSession = engine?.getSession(event.sessionId)
        if (liveSession) {
            return isSessionVisibleToUser(liveSession, authUser, store)
        }
        const rawData = ('data' in event ? event.data : undefined) as Partial<Session> | undefined
        if (rawData && rawData.metadata) {
            return isSessionVisibleToUser(rawData as Session, authUser, store)
        }
        const stored = store.sessions.getSession(event.sessionId)
        if (stored) {
            return isSessionVisibleToUser(
                { ...stored, metadata: stored.metadata as Session['metadata'] } as unknown as Session,
                authUser,
                store
            )
        }
        return false
    }
    return true
}

export function createEventsRoutes(
    getSseManager: () => SSEManager | null,
    getSyncEngine: () => SyncEngine | null,
    getVisibilityTracker: () => VisibilityTracker | null
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/events', (c) => {
        const manager = getSseManager()
        if (!manager) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const query = c.req.query()
        const all = parseBoolean(query.all)
        const sessionId = parseOptionalId(query.sessionId)
        const machineId = parseOptionalId(query.machineId)
        const authUser = getAuthUser(c)
        const store = c.get('store')
        const requestedWorkspaceUserId = parseOptionalId(query.workspaceUserId)
        // Non-admin members are strictly locked to their own workspaceUserId
        // and cannot receive other users' private SSE events.
        const workspaceUserId = authUser && authUser.role !== 'admin'
            ? authUser.workspaceUserId
            : requestedWorkspaceUserId
        const canReceiveEvent = authUser && authUser.role !== 'admin' && store
            ? (event: SyncEvent) => isEventVisibleToMember(event, authUser, store, getSyncEngine())
            : undefined
        const omitMessageBodies = query.messages === 'none'
        const subscriptionId = randomUUID()
        const visibility = parseVisibility(query.visibility)
        // Native EventSource auto-reconnects keep the original URL and carry
        // the freshest cursor in the standard Last-Event-ID header; the query
        // parameter covers manually created reconnects (new EventSource with
        // a rebuilt URL). Header wins - it is never staler than the URL.
        const resumeFrom = parseOptionalId(c.req.header('Last-Event-ID'))
            ?? parseOptionalId(query.lastEventId)
        const namespace = c.get('namespace')
        let resolvedSessionId = sessionId

        if (sessionId || machineId) {
            const engine = getSyncEngine()
            if (!engine) {
                return c.json({ error: 'Not connected' }, 503)
            }
            if (sessionId) {
                const sessionResult = requireSession(c, engine, sessionId)
                if (sessionResult instanceof Response) {
                    return sessionResult
                }
                resolvedSessionId = sessionResult.sessionId
            }
            if (machineId) {
                const machine = engine.getMachine(machineId)
                if (!machine) {
                    return c.json({ error: 'Machine not found' }, 404)
                }
                if (machine.namespace !== namespace) {
                    return c.json({ error: 'Machine access denied' }, 403)
                }
            }
        }

        const response = streamSSE(c, async (stream) => {
            // Reconnects supply the last SSE id they saw; when the manager
            // still has everything after it, the missed events are replayed
            // here and the client skips its REST resync (`resume: 'ok'`).
            const { resume, replay } = manager.subscribe({
                id: subscriptionId,
                namespace,
                all,
                sessionId: resolvedSessionId,
                machineId,
                authUserId: authUser?.id ?? null,
                workspaceUserId,
                omitMessageBodies,
                visibility,
                resumeFrom,
                canReceiveEvent,
                send: (event, eventId) => stream.writeSSE({ data: JSON.stringify(event), id: eventId }),
                close: () => stream.abort(),
                sendHeartbeat: async () => {
                    await stream.writeSSE({
                        data: JSON.stringify({
                            type: 'heartbeat',
                            namespace,
                            data: {
                                timestamp: Date.now()
                            }
                        })
                    })
                }
            })

            try {
                // Verdict first, replay second, live traffic third: the client
                // decides whether to resync from the verdict, so it must never
                // see replayed or live events before it.
                await stream.writeSSE({
                    data: JSON.stringify({
                        type: 'connection-changed',
                        data: {
                            status: 'connected',
                            subscriptionId,
                            resume,
                            serverTime: Date.now()
                        }
                    })
                })

                for (const item of replay) {
                    await stream.writeSSE({ data: JSON.stringify(item.event), id: item.eventId })
                }
                await manager.drainPending(subscriptionId)

                // Progress is never replayed (it is stale by then): hand a
                // freshly opened session view the current state instead.
                const progress = resolvedSessionId ? getSyncEngine()?.getSessionProgress(resolvedSessionId) : null
                if (progress && resolvedSessionId) {
                    await stream.writeSSE({
                        data: JSON.stringify({
                            type: 'session-progress',
                            namespace,
                            sessionId: resolvedSessionId,
                            progress
                        })
                    })
                }

                await new Promise<void>((resolve) => {
                    const done = () => resolve()
                    if (stream.aborted || c.req.raw.signal.aborted) { done(); return }
                    c.req.raw.signal.addEventListener('abort', done, { once: true })
                    stream.onAbort(done)
                })
            } finally {
                manager.unsubscribe(subscriptionId)
            }
        })

        return compressSseResponse(response, c.req.header('Accept-Encoding'))
    })

    app.post('/visibility', async (c) => {
        const tracker = getVisibilityTracker()
        if (!tracker) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const json = await c.req.json().catch(() => null)
        const parsed = visibilitySchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const namespace = c.get('namespace')
        const updated = tracker.setVisibility(parsed.data.subscriptionId, namespace, parsed.data.visibility)
        if (!updated) {
            return c.json({ error: 'Subscription not found' }, 404)
        }

        return c.json({ ok: true })
    })

    return app
}
