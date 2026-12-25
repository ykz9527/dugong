import { Hono } from 'hono'
import type { DispatchInsightsResponse } from '@hapi/protocol/apiTypes'
import { matchesBugAdmin, readBugAdmins } from '../../bugReports/notify'
import { GIT_HOST_OWNER_NAMESPACE } from '../../gitHost'
import type { Store } from '../../store'
import { collectSessionInsights } from '../../sync/dispatchInsights'
import type { WebAppEnv } from '../middleware/auth'
import { getAuthUser } from '../middleware/authz'

/** Reading a month of every session takes about a second; the charts are days wide. */
const CACHE_MS = 5 * 60 * 1000
const CACHE_MAX_ENTRIES = 16

type Collected = { at: number; result: ReturnType<typeof collectSessionInsights> }

/**
 * `GET /insights`: the numbers behind the dispatch page's charts.
 *
 * Admins (`DUGONG_BUG_ADMINS`, as for bug reports) get everyone's sessions for
 * the usage section; a workspace user gets their own. Like every workspace
 * scope this is a lens, not a login.
 */
export function createInsightsRoutes(store: Store, admins: string[] | null = readBugAdmins()): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    const cache = new Map<string, Collected>()

    app.get('/insights', async (c) => {
        const namespace = c.get('namespace')
        const timeZone = c.req.query('timeZone') ?? 'UTC'
        try {
            new Intl.DateTimeFormat('en-US', { timeZone })
        } catch {
            return c.json({ error: 'Invalid timeZone' }, 400)
        }
        const authUser = getAuthUser(c)
        const requestedUserId = c.req.query('workspaceUser')
        const effectiveUserId = authUser && authUser.role !== 'admin'
            ? authUser.workspaceUserId
            : requestedUserId
        const user = effectiveUserId ? store.workspaceUsers.get(effectiveUserId, namespace) : null
        if (effectiveUserId && !user) {
            return c.json({ error: 'Workspace user not found', code: 'workspace_user_not_found' }, 404)
        }
        const isAdmin = authUser
            ? authUser.role === 'admin'
            : namespace === GIT_HOST_OWNER_NAMESPACE
                && (admins === null || (user !== null && matchesBugAdmin(user, admins)))

        const key = `${namespace} ${timeZone}`
        let collected = cache.get(key)
        if (!collected || Date.now() - collected.at > CACHE_MS) {
            const fresh: Collected = { at: Date.now(), result: collectSessionInsights(store, namespace, timeZone) }
            fresh.result.catch(() => { if (cache.get(key) === fresh) cache.delete(key) })
            if (cache.size >= CACHE_MAX_ENTRIES) cache.clear()
            cache.set(key, fresh)
            collected = fresh
        }
        const { days, sessions } = await collected.result
        const response: DispatchInsightsResponse = {
            days,
            sessions: isAdmin || !user ? sessions : sessions.filter((session) => session.ownerId === user.id),
            isAdmin,
            updatedAt: collected.at
        }
        c.header('Cache-Control', 'no-store')
        return c.json(response)
    })

    return app
}
