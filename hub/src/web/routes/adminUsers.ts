import { Hono, type Context } from 'hono'
import {
    AdminCreateUserRequestSchema,
    AdminResetPasswordRequestSchema,
    AdminUpdateUserRequestSchema,
    type AdminUserListResponse,
    type AdminUserMutationResponse
} from '@hapi/protocol'
import { AuthServiceError, type DugongAuth } from '../../auth'
import type { WebAppEnv } from '../middleware/auth'
import { getAuthUser, requireAdmin } from '../middleware/authz'

function handleServiceError(c: Context<WebAppEnv>, error: unknown): Response {
    if (error instanceof AuthServiceError) {
        return c.json({ error: error.message, code: error.code }, error.status)
    }
    const message = error instanceof Error ? error.message : 'User management operation failed'
    return c.json({ error: message }, 500)
}

/**
 * Admin-only user management routes (`/api/admin/users/*`).
 * Manages Better Auth accounts, roles (`admin`/`member`), pilot flags,
 * workspace directory roots, password resets / one-time activation links,
 * and immediate session revocation.
 */
export function createAdminUserRoutes(
    dugongAuth: DugongAuth,
    options?: {
        onSessionsRevoked?: (userId: string) => void
        onUserDeleted?: (namespace: string, userId: string) => void | Promise<void>
    }
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/admin/users', (c) => {
        const denied = requireAdmin(c, 'Only administrators can manage users')
        if (denied) return denied
        const response: AdminUserListResponse = {
            users: dugongAuth.listAdminUsers(c.get('namespace'))
        }
        c.header('Cache-Control', 'no-store')
        return c.json(response)
    })

    app.post('/admin/users', async (c) => {
        const denied = requireAdmin(c, 'Only administrators can create users')
        if (denied) return denied

        const body = await c.req.json().catch(() => null)
        const parsed = AdminCreateUserRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }

        try {
            const result = await dugongAuth.createAdminUser(parsed.data, c.get('namespace'))
            const response: AdminUserMutationResponse = result
            c.header('Cache-Control', 'no-store')
            return c.json(response, 201)
        } catch (error) {
            return handleServiceError(c, error)
        }
    })

    app.patch('/admin/users/:id', async (c) => {
        const denied = requireAdmin(c, 'Only administrators can edit users')
        if (denied) return denied

        const body = await c.req.json().catch(() => null)
        const parsed = AdminUpdateUserRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }

        const actorId = getAuthUser(c)?.id ?? ''
        try {
            const targetId = c.req.param('id') ?? ''
            const user = await dugongAuth.updateAdminUser(
                targetId,
                parsed.data,
                actorId,
                c.get('namespace')
            )
            if (parsed.data.banned === true) {
                options?.onSessionsRevoked?.(targetId)
            }
            const response: AdminUserMutationResponse = { user }
            c.header('Cache-Control', 'no-store')
            return c.json(response)
        } catch (error) {
            return handleServiceError(c, error)
        }
    })

    app.post('/admin/users/:id/reset-password', async (c) => {
        const denied = requireAdmin(c, 'Only administrators can reset passwords')
        if (denied) return denied

        const body = await c.req.json().catch(() => ({}))
        const parsed = AdminResetPasswordRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }

        try {
            const targetId = c.req.param('id') ?? ''
            const result = await dugongAuth.resetUserPassword(
                targetId,
                parsed.data,
                c.get('namespace')
            )
            options?.onSessionsRevoked?.(targetId)
            const response: AdminUserMutationResponse = result
            c.header('Cache-Control', 'no-store')
            return c.json(response)
        } catch (error) {
            return handleServiceError(c, error)
        }
    })

    app.post('/admin/users/:id/revoke-sessions', (c) => {
        const denied = requireAdmin(c, 'Only administrators can revoke sessions')
        if (denied) return denied

        const targetId = c.req.param('id') ?? ''
        const existing = dugongAuth.getAdminUser(targetId, c.get('namespace'))
        if (!existing) {
            return c.json({ error: 'User not found' }, 404)
        }
        const revoked = dugongAuth.revokeUserSessions(targetId)
        options?.onSessionsRevoked?.(targetId)
        return c.json({ ok: true, revoked })
    })

    app.delete('/admin/users/:id', async (c) => {
        const denied = requireAdmin(c, 'Only administrators can delete users')
        if (denied) return denied

        const actorId = getAuthUser(c)?.id ?? ''
        const targetId = c.req.param('id') ?? ''
        const namespace = c.get('namespace')
        try {
            const removed = dugongAuth.deleteAdminUser(
                targetId,
                actorId,
                namespace
            )
            if (!removed) {
                return c.json({ error: 'User not found' }, 404)
            }
            await options?.onUserDeleted?.(namespace, targetId)
            options?.onSessionsRevoked?.(targetId)
            return c.json({ ok: true })
        } catch (error) {
            return handleServiceError(c, error)
        }
    })

    return app
}
