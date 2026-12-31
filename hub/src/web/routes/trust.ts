import { Hono } from 'hono'
import { TrustWindowSchema } from '@hapi/protocol'
import type { Pilot } from '../../pilot'
import type { Store } from '../../store'
import { computeTrustSummary, TrustSessionTurnCache } from '../../trust/metrics'
import type { WebAppEnv } from '../middleware/auth'
import { resolveCallerWorkspaceUserId } from '../middleware/authz'

/**
 * dugong 2.0 F12 trust metrics route (`GET /api/trust/summary`).
 *
 * Available to all active workspace users, strictly scoped to their own
 * workspace paths and correction ledger.
 */
export function createTrustRoutes(options: {
    store: Store
    pilot: Pilot
    cache?: TrustSessionTurnCache
}): Hono<WebAppEnv> {
    const { store, pilot } = options
    const cache = options.cache ?? new TrustSessionTurnCache()
    const app = new Hono<WebAppEnv>()

    app.get('/trust/summary', async (c) => {
        const resolvedId = resolveCallerWorkspaceUserId(c, c.req.query('workspaceUser')?.trim(), { strict: true })
        if (resolvedId instanceof Response) return resolvedId
        const workspaceUserId = resolvedId
        if (!workspaceUserId) {
            return c.json({ error: 'workspaceUser query parameter is required' }, 400)
        }

        const rawWindow = c.req.query('window')?.trim() || '30d'
        const parsedWindow = TrustWindowSchema.safeParse(rawWindow)
        if (!parsedWindow.success) {
            return c.json({ error: 'Invalid window; expected 7d, 30d, or all' }, 400)
        }

        const namespace = c.get('namespace')
        const user = store.workspaceUsers.get(workspaceUserId, namespace)
        if (!user) {
            return c.json({ error: 'Workspace user not found' }, 404)
        }
        if (!pilot.includesUser(user)) {
            return c.json({ error: 'Workspace user is disabled' }, 403)
        }

        const summary = await computeTrustSummary(store, user, parsedWindow.data, { cache })
        return c.json(summary)
    })

    return app
}
