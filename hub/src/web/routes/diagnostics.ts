import { Hono } from 'hono'
import {
    createDisabledEventLoopSnapshot,
    type EventLoopProbe,
    type EventLoopSnapshot
} from '../../diagnostics/eventLoopProbe'
import type { WebAppEnv } from '../middleware/auth'
import { requireAdmin } from '../middleware/authz'

const OWNER_ONLY_ERROR = 'Event loop diagnostics are only available to the hub owner'

export function createDiagnosticsRoutes(
    getEventLoopProbe?: () => EventLoopProbe | null
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/diagnostics/event-loop', (c) => {
        const denied = requireAdmin(c, OWNER_ONLY_ERROR)
        if (denied) return denied

        const snapshot: EventLoopSnapshot = getEventLoopProbe?.()?.getSnapshot()
            ?? createDisabledEventLoopSnapshot()
        c.header('Cache-Control', 'no-store')
        return c.json(snapshot)
    })

    return app
}
