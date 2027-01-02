import {
    AssistantChannelPlatformSchema,
    AssistantChannelTestMessageRequestSchema,
    BindAssistantChannelRequestSchema,
    UpdateAssistantChannelConfigRequestSchema,
    type AssistantChannelBindingResponse,
    type AssistantChannelBindingsResponse
} from '@hapi/protocol'
import { Hono, type Context } from 'hono'
import { AssistantChannelBotAlreadyBoundError, type Store } from '../../store'
import type { AssistantChannelService } from '../../channels/service'
import { ChannelAuthError } from '../../channels/types'
import type { WebAppEnv } from '../middleware/auth'
import { resolveCallerWorkspaceUserId } from '../middleware/authz'

/**
 * Web-plane endpoints for binding and configuring multi-platform personal
 * assistant channels (Feishu/Lark, QQ, DingTalk).
 *
 * All reads and mutations are strictly scoped to `(namespace, workspaceUserId)`.
 * Secret tokens (`appSecret`, `accessToken`) are never returned.
 */

export function createAssistantChannelRoutes(options: {
    store: Store
    getAssistantChannelService: () => AssistantChannelService | null
}): Hono<WebAppEnv> {
    const { store, getAssistantChannelService } = options
    const app = new Hono<WebAppEnv>()

    const requireUser = (c: Context<WebAppEnv>, id: string | undefined) => {
        const resolvedId = resolveCallerWorkspaceUserId(c, id, { strict: true })
        if (resolvedId instanceof Response) return resolvedId
        if (!resolvedId) return null
        return store.workspaceUsers.get(resolvedId, c.get('namespace'))
    }

    app.get('/assistant-channels/bindings', (c) => {
        const user = requireUser(c, c.req.query('workspaceUser'))
        if (user instanceof Response) return user
        if (!user) {
            return c.json({ error: 'Workspace user not found' }, 404)
        }
        const service = getAssistantChannelService()
        const bindings = service
            ? service.listBindingSummaries(c.get('namespace'), user.id)
            : store.assistantChannels
                .listByWorkspaceUser(c.get('namespace'), user.id)
                .map((b) => store.assistantChannels.toSummary(b))
        const response: AssistantChannelBindingsResponse = { bindings }
        c.header('Cache-Control', 'no-store')
        return c.json(response)
    })

    app.post('/assistant-channels/bind', async (c) => {
        const service = getAssistantChannelService()
        if (!service) {
            return c.json({ error: 'Hub is still starting up' }, 503)
        }
        const body = await c.req.json().catch(() => null)
        const parsed = BindAssistantChannelRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const user = requireUser(c, parsed.data.workspaceUserId)
        if (user instanceof Response) return user
        if (!user) {
            return c.json({ error: 'Workspace user not found' }, 404)
        }
        try {
            const binding = await service.bind(c.get('namespace'), parsed.data)
            const response: AssistantChannelBindingResponse = { binding }
            c.header('Cache-Control', 'no-store')
            return c.json(response)
        } catch (error) {
            if (error instanceof AssistantChannelBotAlreadyBoundError) {
                return c.json({ error: error.message }, 409)
            }
            if (error instanceof ChannelAuthError) {
                return c.json({ error: error.message }, 400)
            }
            return c.json({ error: error instanceof Error ? error.message : 'Failed to bind channel' }, 502)
        }
    })

    app.patch('/assistant-channels/config', async (c) => {
        const service = getAssistantChannelService()
        if (!service) {
            return c.json({ error: 'Hub is still starting up' }, 503)
        }
        const body = await c.req.json().catch(() => null)
        const parsed = UpdateAssistantChannelConfigRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const user = requireUser(c, parsed.data.workspaceUserId)
        if (user instanceof Response) return user
        if (!user) {
            return c.json({ error: 'Workspace user not found' }, 404)
        }
        const { workspaceUserId: _u, platform, ...patch } = parsed.data
        const updated = service.updateConfig(c.get('namespace'), user.id, platform, patch)
        if (!updated) {
            return c.json({ error: 'Channel binding not found' }, 404)
        }
        const response: AssistantChannelBindingResponse = { binding: updated }
        return c.json(response)
    })

    app.post('/assistant-channels/test', async (c) => {
        const service = getAssistantChannelService()
        if (!service) {
            return c.json({ error: 'Hub is still starting up' }, 503)
        }
        const body = await c.req.json().catch(() => null)
        const parsed = AssistantChannelTestMessageRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const user = requireUser(c, parsed.data.workspaceUserId)
        if (user instanceof Response) return user
        if (!user) {
            return c.json({ error: 'Workspace user not found' }, 404)
        }
        const result = await service.sendTestMessage(c.get('namespace'), user.id, parsed.data.platform)
        return c.json(result, result.ok ? 200 : 409)
    })

    app.delete('/assistant-channels/binding', async (c) => {
        const service = getAssistantChannelService()
        if (!service) {
            return c.json({ error: 'Hub is still starting up' }, 503)
        }
        const user = requireUser(c, c.req.query('workspaceUser'))
        if (user instanceof Response) return user
        if (!user) {
            return c.json({ error: 'Workspace user not found' }, 404)
        }
        const parsedPlatform = AssistantChannelPlatformSchema.safeParse(c.req.query('platform'))
        if (!parsedPlatform.success) {
            return c.json({ error: 'Invalid platform' }, 400)
        }
        const removed = await service.unbind(c.get('namespace'), user.id, parsedPlatform.data)
        if (!removed) {
            return c.json({ error: 'Channel binding not found' }, 404)
        }
        return c.json({ ok: true })
    })

    return app
}
