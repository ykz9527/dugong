import type { MiddlewareHandler } from 'hono'
import { z } from 'zod'
import { jwtVerify } from 'jose'
import type { AuthUser } from '@hapi/protocol'
import type { DugongAuth } from '../../auth'
import { getOrCreateOwnerId } from '../../config/ownerId'
import type { Store } from '../../store'

export type WebAppEnv = {
    Variables: {
        userId: number
        namespace: string
        authUser: AuthUser | null
        authToken: string | null
        store?: Store
    }
}

const jwtPayloadSchema = z.object({
    uid: z.number(),
    ns: z.string()
})

const PUBLIC_API_PATHS = new Set([
    '/api/auth',
    '/api/auth/status',
    '/api/auth/login',
    '/api/auth/bootstrap/inspect',
    '/api/auth/bootstrap/complete',
    '/api/auth/activate',
    '/api/auth/activate/inspect',
    '/api/bind'
])

export function createAuthMiddleware(
    jwtSecret: Uint8Array,
    dugongAuth?: DugongAuth,
    store?: Store
): MiddlewareHandler<WebAppEnv> {
    return async (c, next) => {
        if (store) {
            c.set('store', store)
        }
        const path = c.req.path
        if (PUBLIC_API_PATHS.has(path)) {
            await next()
            return
        }

        const authorization = c.req.header('authorization')
        const tokenFromHeader = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : undefined
        const tokenFromQuery = path === '/api/events' ? c.req.query().token : undefined
        const token = tokenFromHeader ?? tokenFromQuery

        if (!token) {
            return c.json({ error: 'Missing authorization token' }, 401)
        }

        if (dugongAuth) {
            const authUser = await dugongAuth.verifySessionToken(token)
            if (authUser) {
                const ownerId = await getOrCreateOwnerId()
                c.set('userId', ownerId)
                c.set('namespace', authUser.namespace)
                c.set('authUser', authUser)
                c.set('authToken', token)
                await next()
                return
            }
        }

        try {
            const verified = await jwtVerify(token, jwtSecret, { algorithms: ['HS256'] })
            const parsed = jwtPayloadSchema.safeParse(verified.payload)
            if (!parsed.success) {
                return c.json({ error: 'Invalid token payload' }, 401)
            }
            // Once password-authenticated users are active in this namespace,
            // reject legacy shared-token HS256 JWTs for that namespace.
            if (dugongAuth?.hasActivatedUsers(parsed.data.ns)) {
                return c.json({ error: 'Invalid or expired session' }, 401)
            }

            c.set('userId', parsed.data.uid)
            c.set('namespace', parsed.data.ns)
            c.set('authUser', null)
            c.set('authToken', token)
            await next()
            return
        } catch {
            return c.json({ error: 'Invalid token' }, 401)
        }
    }
}
