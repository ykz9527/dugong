import { Hono } from 'hono'
import { BugfixProgressRequestSchema } from '@hapi/protocol'
import { GIT_HOST_OWNER_NAMESPACE } from '../../gitHost'
import type { BugFixService } from '../../bugReports/fixer'
import type { SyncEngine } from '../../sync/syncEngine'
import { cliAuth, type CliEnv } from './cli'

/**
 * `bug_report_progress`, called by the dugong CLI that drives a fix card
 * (outside its sandbox, with the CLI token). The session decides which
 * report moves; nothing in the body can point at another one.
 */
export function createCliBugfixRoutes(options: {
    getSyncEngine: () => SyncEngine | null
    getFixer: () => BugFixService | null
}): Hono<CliEnv> {
    const app = new Hono<CliEnv>()
    app.use('*', cliAuth)

    app.post('/bugfix/progress', async (c) => {
        const parsed = BugfixProgressRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const fixer = options.getFixer()
        const engine = options.getSyncEngine()
        if (!fixer || !engine) return c.json({ error: 'Bug fixing is not enabled on this hub' }, 503)
        const namespace = c.get('namespace')
        if (namespace !== GIT_HOST_OWNER_NAMESPACE || !engine.getSessionByNamespace(parsed.data.sessionId, namespace)) {
            return c.json({ error: 'This session is not fixing a bug report' }, 404)
        }
        const { sessionId, ...request } = parsed.data
        const outcome = await fixer.progress(sessionId, request)
        if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status)
        return c.json({ message: outcome.message })
    })

    /**
     * What the deploy process needs to pick a quiet moment and watch the
     * hub after a swap (design §4.3, §4.4). Owner namespace only.
     */
    app.get('/deploy/status', (c) => {
        const engine = options.getSyncEngine()
        if (!engine) return c.json({ error: 'Not ready' }, 503)
        if (c.get('namespace') !== GIT_HOST_OWNER_NAMESPACE) return c.json({ error: 'Not found' }, 404)
        return c.json({
            busySessions: engine.getSessions().filter((session) => session.active && session.thinking).length,
            machines: engine.getMachines().map((machine) => ({ id: machine.id, active: machine.active }))
        })
    })

    return app
}
