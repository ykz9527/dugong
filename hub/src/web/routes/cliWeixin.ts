import {
    WeixinLoginStartRequestSchema,
    WeixinLoginVerifyRequestSchema,
    WeixinTestMessageRequestSchema,
    type WeixinBindingResponse
} from '@hapi/protocol'
import { Hono, type Context } from 'hono'
import type { Store } from '../../store'
import type { WeixinService } from '../../weixin/service'
import { cliAuth, type CliEnv } from './cli'

/**
 * CLI-plane endpoints backing `dugong weixin login | status | test | logout`.
 * Authenticated via `CLI_API_TOKEN[:namespace]`, strictly scoped to the token's
 * namespace and chosen workspace user.
 */

export function createCliWeixinRoutes(options: {
    store: Store
    getWeixinService: () => WeixinService | null
}): Hono<CliEnv> {
    const { store, getWeixinService } = options
    const app = new Hono<CliEnv>()
    app.use('*', cliAuth)

    const requireUser = (c: Context<CliEnv>, id: string | undefined) => {
        if (!id) return null
        return store.workspaceUsers.get(id, c.get('namespace'))
    }

    app.get('/weixin/users', (c) => {
        const namespace = c.get('namespace')
        const users = store.workspaceUsers.list(namespace).map((user) => {
            const binding = store.weixin.getByWorkspaceUser(namespace, user.id)
            return {
                id: user.id,
                name: user.name,
                paths: user.paths,
                weixinStatus: binding?.status ?? null
            }
        })
        return c.json({ namespace, users })
    })

    app.get('/weixin/binding', (c) => {
        const user = requireUser(c, c.req.query('workspaceUser'))
        if (!user) {
            return c.json({ error: 'Workspace user not found' }, 404)
        }
        const service = getWeixinService()
        const binding = service
            ? service.getBindingSummary(c.get('namespace'), user.id)
            : (() => {
                const stored = store.weixin.getByWorkspaceUser(c.get('namespace'), user.id)
                return stored ? store.weixin.toSummary(stored) : null
            })()
        const response: WeixinBindingResponse = { binding }
        c.header('Cache-Control', 'no-store')
        return c.json(response)
    })

    app.post('/weixin/login/start', async (c) => {
        const service = getWeixinService()
        if (!service) {
            return c.json({ error: 'Hub is still starting up' }, 503)
        }
        const body = await c.req.json().catch(() => null)
        const parsed = WeixinLoginStartRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const user = requireUser(c, parsed.data.workspaceUserId)
        if (!user) {
            return c.json({ error: 'Workspace user not found' }, 404)
        }
        try {
            const result = await service.startLogin(c.get('namespace'), user.id, { force: parsed.data.force })
            c.header('Cache-Control', 'no-store')
            return c.json(result)
        } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : 'Failed to start Weixin login' }, 502)
        }
    })

    app.get('/weixin/login/status', (c) => {
        const service = getWeixinService()
        if (!service) {
            return c.json({ error: 'Hub is still starting up' }, 503)
        }
        const user = requireUser(c, c.req.query('workspaceUser'))
        if (!user) {
            return c.json({ error: 'Workspace user not found' }, 404)
        }
        const sessionKey = c.req.query('sessionKey')?.trim() ?? ''
        if (!sessionKey) {
            return c.json({ error: 'sessionKey is required' }, 400)
        }
        const status = service.getLoginStatus(c.get('namespace'), user.id, sessionKey)
        if (!status) {
            return c.json({ error: 'Login session not found' }, 404)
        }
        c.header('Cache-Control', 'no-store')
        return c.json(status)
    })

    app.post('/weixin/login/verify', async (c) => {
        const service = getWeixinService()
        if (!service) {
            return c.json({ error: 'Hub is still starting up' }, 503)
        }
        const body = await c.req.json().catch(() => null)
        const parsed = WeixinLoginVerifyRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const user = requireUser(c, parsed.data.workspaceUserId)
        if (!user) {
            return c.json({ error: 'Workspace user not found' }, 404)
        }
        const result = service.submitVerifyCode(
            c.get('namespace'),
            user.id,
            parsed.data.sessionKey,
            parsed.data.verifyCode
        )
        if (!result.ok) {
            return c.json({ error: result.error }, 409)
        }
        return c.json(result.status)
    })

    app.post('/weixin/test', async (c) => {
        const service = getWeixinService()
        if (!service) {
            return c.json({ error: 'Hub is still starting up' }, 503)
        }
        const body = await c.req.json().catch(() => null)
        const parsed = WeixinTestMessageRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const user = requireUser(c, parsed.data.workspaceUserId)
        if (!user) {
            return c.json({ error: 'Workspace user not found' }, 404)
        }
        const result = await service.sendTestMessage(c.get('namespace'), user.id)
        return c.json(result, result.ok ? 200 : 409)
    })

    app.delete('/weixin/binding', async (c) => {
        const service = getWeixinService()
        if (!service) {
            return c.json({ error: 'Hub is still starting up' }, 503)
        }
        const user = requireUser(c, c.req.query('workspaceUser'))
        if (!user) {
            return c.json({ error: 'Workspace user not found' }, 404)
        }
        const removed = await service.unbind(c.get('namespace'), user.id)
        if (!removed) {
            return c.json({ error: 'Weixin binding not found' }, 404)
        }
        return c.json({ ok: true })
    })

    return app
}
