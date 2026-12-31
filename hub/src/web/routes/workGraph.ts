import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import {
    WORK_GRAPH_MAX_BODY_BYTES,
    WorkGraphEventCreateSchema,
    WorkGraphEventLinkCreateSchema,
    principalMatchesAuthenticatedOwner,
    toHubDomainEventSummary,
    type WorkGraphEvent
} from '@hapi/protocol'
import type { Store } from '../../store'
import {
    WorkGraphNotFoundError,
    WorkGraphPrincipalError,
    WorkGraphValidationError
} from '../../store'
import type { WebAppEnv } from '../middleware/auth'
import {
    assertSessionAccess,
    getAuthUser,
    isLockedMember,
    isSessionVisibleToUser,
    resolveCallerWorkspaceUserId
} from '../middleware/authz'
import type { Session } from '../../sync/syncEngine'

const workGraphBodyLimit = bodyLimit({
    maxSize: WORK_GRAPH_MAX_BODY_BYTES,
    onError: (c) => c.json({ error: 'Request body too large' }, 413)
})

function parseEventTypesQuery(rawValues: string[] | undefined): string[] | undefined {
    if (!rawValues || rawValues.length === 0) return undefined
    const types = rawValues
        .flatMap((entry) => entry.split(','))
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
    return types.length > 0 ? Array.from(new Set(types)) : undefined
}

function assertWorkGraphEventAccess(
    c: Context<WebAppEnv>,
    store: Store,
    event: WorkGraphEvent
): Response | null {
    const authUser = getAuthUser(c)
    if (!authUser || authUser.role === 'admin') {
        return null
    }
    if (authUser.workspaceUserId && event.tags.includes(`user:${authUser.workspaceUserId}`)) {
        return null
    }
    if (event.relatedSessionId) {
        const session = store.sessions.getSession(event.relatedSessionId)
        if (
            session
            && session.namespace === event.namespace
            && isSessionVisibleToUser(session as unknown as Session, authUser, store)
        ) {
            return null
        }
    }
    return c.json({ error: 'Access denied' }, 403)
}

/**
 * HTTP surface for the dugong work-graph & domain event ledger.
 * Path is intentionally NOT `/api/events` — that route is the SSE stream.
 */
export function createWorkGraphRoutes(store: Store): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.post('/work-graph/events', workGraphBodyLimit, async (c) => {
        const json = await c.req.json().catch(() => null)
        const parsed = WorkGraphEventCreateSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const namespace = c.get('namespace')
        const userId = c.get('userId')
        if (!principalMatchesAuthenticatedOwner(parsed.data.principal, userId)) {
            return c.json({
                error: 'Principal must resolve to the authenticated hub owner'
            }, 403)
        }

        if (parsed.data.provenance === 'AGENT_NOTIFY_SUMMARY') {
            return c.json({ error: 'Reserved provenance' }, 400)
        }

        try {
            const result = store.workGraph.insertEvent(namespace, parsed.data)
            return c.json({
                event: result.event,
                inserted: result.inserted
            }, result.inserted ? 201 : 200)
        } catch (error) {
            if (error instanceof WorkGraphPrincipalError) {
                return c.json({ error: error.message, code: error.code }, 403)
            }
            if (error instanceof WorkGraphValidationError) {
                return c.json({ error: error.message, code: error.code }, 400)
            }
            throw error
        }
    })

    app.get('/work-graph/events', (c) => {
        const namespace = c.get('namespace')
        const limitRaw = c.req.query('limit')
        const limit = limitRaw !== undefined && limitRaw !== '' ? Number(limitRaw) : undefined
        // Integer only — fractional LIMIT (e.g. 1.5) is a SQLite error → 500.
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
            return c.json({ error: 'Invalid limit' }, 400)
        }

        const sinceTsRaw = c.req.query('sinceTs')
        const sinceTs = sinceTsRaw !== undefined && sinceTsRaw !== '' ? Number(sinceTsRaw) : undefined
        if (sinceTs !== undefined && (!Number.isInteger(sinceTs) || sinceTs < 0)) {
            return c.json({ error: 'Invalid sinceTs' }, 400)
        }

        const eventTypes = parseEventTypesQuery([
            ...(c.req.queries('types') ?? []),
            ...(c.req.queries('event_type') ?? [])
        ])

        const requestedWorkspaceUser = c.req.query('workspaceUser') ?? c.req.query('workspaceUserId')
        const resolvedWorkspaceUserId = resolveCallerWorkspaceUserId(c, requestedWorkspaceUser, { strict: true })
        if (resolvedWorkspaceUserId instanceof Response) {
            return resolvedWorkspaceUserId
        }
        const lockedMember = isLockedMember(c)
        const lockedWorkspaceUserId = lockedMember ? (resolvedWorkspaceUserId?.trim() || null) : null

        const relatedSessionId = c.req.query('related_session_id')
        if (relatedSessionId) {
            const relatedSession = store.sessions.getSession(relatedSessionId)
            const hasSessionInNamespace = Boolean(relatedSession && relatedSession.namespace === namespace)
            if (hasSessionInNamespace) {
                const denied = assertSessionAccess(c, store, relatedSession as unknown as Session)
                if (denied) return denied
            } else if (lockedMember && !lockedWorkspaceUserId) {
                return c.json({ error: 'Access denied' }, 403)
            }
            let events = store.workGraph.listByRelatedSession(namespace, relatedSessionId, { limit })
            if (lockedMember && !hasSessionInNamespace) {
                const ownerTag = `user:${lockedWorkspaceUserId}`
                events = events.filter((event) => event.tags.includes(ownerTag))
            }
            if (sinceTs !== undefined) {
                events = events.filter((event) => event.ts >= sinceTs)
            }
            if (eventTypes) {
                const typeSet = new Set(eventTypes)
                events = events.filter((event) => typeSet.has(event.eventType))
            }
            c.header('Cache-Control', 'no-store')
            return c.json({
                events,
                summaries: events.map(toHubDomainEventSummary)
            })
        }

        if (lockedMember && !lockedWorkspaceUserId) {
            return c.json({ error: 'Access denied' }, 403)
        }
        const effectiveTag = lockedMember
            ? `user:${lockedWorkspaceUserId}`
            : resolvedWorkspaceUserId
                ? `user:${resolvedWorkspaceUserId}`
                : undefined

        const events = store.workGraph.listRecentEvents(namespace, {
            sinceTs,
            eventTypes,
            tag: effectiveTag,
            limit,
            excludeExpired: true
        })
        c.header('Cache-Control', 'no-store')
        return c.json({
            events,
            summaries: events.map(toHubDomainEventSummary)
        })
    })

    app.get('/work-graph/events/:eventId', (c) => {
        const namespace = c.get('namespace')
        const eventId = c.req.param('eventId')
        const event = store.workGraph.getEvent(eventId, namespace)
        if (!event) {
            return c.json({ error: 'Event not found' }, 404)
        }
        const denied = assertWorkGraphEventAccess(c, store, event)
        if (denied) return denied
        c.header('Cache-Control', 'no-store')
        return c.json({ event })
    })

    app.post('/work-graph/event-links', workGraphBodyLimit, async (c) => {
        const json = await c.req.json().catch(() => null)
        const parsed = WorkGraphEventLinkCreateSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const namespace = c.get('namespace')
        try {
            const link = store.workGraph.insertLink(namespace, parsed.data)
            return c.json({ link }, 201)
        } catch (error) {
            if (error instanceof WorkGraphNotFoundError) {
                return c.json({ error: error.message, code: error.code }, 404)
            }
            throw error
        }
    })

    app.get('/work-graph/events/:eventId/links', (c) => {
        const namespace = c.get('namespace')
        const eventId = c.req.param('eventId')
        const event = store.workGraph.getEvent(eventId, namespace)
        if (!event) {
            return c.json({ error: 'Event not found' }, 404)
        }
        const denied = assertWorkGraphEventAccess(c, store, event)
        if (denied) return denied
        const links = store.workGraph.listLinksForEvent(namespace, eventId)
        c.header('Cache-Control', 'no-store')
        return c.json({ links })
    })

    return app
}
