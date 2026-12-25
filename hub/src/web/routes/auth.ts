import { Hono } from 'hono'
import { SignJWT } from 'jose'
import {
    AuthActivateRequestSchema,
    AuthBootstrapCompleteRequestSchema,
    AuthBootstrapInspectRequestSchema,
    AuthChangePasswordRequestSchema,
    AuthPasswordLoginRequestSchema,
    AuthRequestSchema,
    type AuthActivateInspectResponse,
    type AuthBootstrapInspectResponse,
    type AuthMeResponse,
    type AuthStatusResponse,
    type AuthUser
} from '@hapi/protocol'
import { AuthServiceError, type DugongAuth } from '../../auth'
import { GIT_HOST_OWNER_NAMESPACE } from '../../gitHost'
import { getConfiguration } from '../../configuration'
import { constantTimeEquals } from '../../utils/crypto'
import { parseAccessToken } from '../../utils/accessToken'
import { validateTelegramInitData } from '../telegramInitData'
import { getOrCreateOwnerId } from '../../config/ownerId'
import type { WebAppEnv } from '../middleware/auth'
import type { Store } from '../../store'

function toAuthPayload(token: string, user: AuthUser) {
    return {
        token,
        user: {
            id: user.id,
            username: user.username,
            name: user.name,
            firstName: user.name,
            role: user.role,
            pilot: user.pilot,
            namespace: user.namespace,
            workspaceUserId: user.workspaceUserId,
            mustChangePassword: user.mustChangePassword
        }
    }
}

function handleAuthError(c: import('hono').Context<WebAppEnv>, error: unknown): Response {
    if (error instanceof AuthServiceError) {
        return c.json({ error: error.message, code: error.code }, error.status)
    }
    const message = error instanceof Error ? error.message : 'Authentication failed'
    return c.json({ error: message }, 500)
}

function verifyBootstrapAccessToken(rawToken: string): { ok: true; namespace: string } | { ok: false } {
    const configuration = getConfiguration()
    const parsed = parseAccessToken(rawToken)
    if (!parsed || parsed.namespace !== GIT_HOST_OWNER_NAMESPACE || !constantTimeEquals(parsed.baseToken, configuration.cliApiToken)) {
        return { ok: false }
    }
    return { ok: true, namespace: parsed.namespace }
}

/** Public auth endpoints (mounted BEFORE auth middleware). */
export function createAuthRoutes(
    jwtSecret: Uint8Array,
    store: Store,
    dugongAuth?: DugongAuth
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/auth/status', (c) => {
        const configuration = getConfiguration()
        const response: AuthStatusResponse = {
            mode: dugongAuth?.hasActivatedAdmin() ? 'password' : 'setup',
            hasExistingWorkspaceUsers: dugongAuth?.hasExistingWorkspaceUsers() ?? false,
            telegramEnabled: configuration.telegramEnabled
        }
        c.header('Cache-Control', 'no-store')
        return c.json(response)
    })

    app.post('/auth/login', async (c) => {
        if (!dugongAuth) {
            return c.json({ error: 'Password authentication is not configured' }, 503)
        }
        const json = await c.req.json().catch(() => null)
        const parsed = AuthPasswordLoginRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid credentials payload' }, 400)
        }
        try {
            const session = await dugongAuth.signInWithUsername(parsed.data.username, parsed.data.password)
            c.header('Cache-Control', 'no-store')
            return c.json(toAuthPayload(session.token, session.user))
        } catch (error) {
            return handleAuthError(c, error)
        }
    })

    app.post('/auth/bootstrap/inspect', async (c) => {
        if (!dugongAuth) {
            return c.json({ error: 'Password authentication is not configured' }, 503)
        }
        if (dugongAuth.hasActivatedAdmin()) {
            return c.json({ error: 'Hub authentication is already initialized', code: 'already_initialized' }, 403)
        }
        const json = await c.req.json().catch(() => null)
        const parsed = AuthBootstrapInspectRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }
        const verified = verifyBootstrapAccessToken(parsed.data.accessToken)
        if (!verified.ok) {
            return c.json({ error: 'Invalid access token' }, 401)
        }
        const response: AuthBootstrapInspectResponse = {
            candidates: dugongAuth.listBootstrapCandidates(verified.namespace)
        }
        c.header('Cache-Control', 'no-store')
        return c.json(response)
    })

    app.post('/auth/bootstrap/complete', async (c) => {
        if (!dugongAuth) {
            return c.json({ error: 'Password authentication is not configured' }, 503)
        }
        if (dugongAuth.hasActivatedAdmin()) {
            return c.json({ error: 'Hub authentication is already initialized', code: 'already_initialized' }, 403)
        }
        const json = await c.req.json().catch(() => null)
        const parsed = AuthBootstrapCompleteRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid setup payload' }, 400)
        }
        const verified = verifyBootstrapAccessToken(parsed.data.accessToken)
        if (!verified.ok) {
            return c.json({ error: 'Invalid access token' }, 401)
        }
        try {
            const session = await dugongAuth.completeBootstrap({
                claimUserId: parsed.data.claimUserId,
                username: parsed.data.username,
                name: parsed.data.name,
                password: parsed.data.password,
                namespace: verified.namespace
            })
            c.header('Cache-Control', 'no-store')
            return c.json(toAuthPayload(session.token, session.user), 201)
        } catch (error) {
            return handleAuthError(c, error)
        }
    })

    app.get('/auth/activate/inspect', (c) => {
        if (!dugongAuth) {
            return c.json({ error: 'Password authentication is not configured' }, 503)
        }
        const token = c.req.query('token')?.trim() ?? ''
        const info = dugongAuth.inspectActivationToken(token)
        if (!info) {
            return c.json({ error: 'Activation link is invalid or has expired', code: 'invalid_activation_token' }, 404)
        }
        const response: AuthActivateInspectResponse = {
            username: info.username,
            name: info.name
        }
        c.header('Cache-Control', 'no-store')
        return c.json(response)
    })

    app.post('/auth/activate', async (c) => {
        if (!dugongAuth) {
            return c.json({ error: 'Password authentication is not configured' }, 503)
        }
        const json = await c.req.json().catch(() => null)
        const parsed = AuthActivateRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid activation payload' }, 400)
        }
        try {
            const session = await dugongAuth.redeemActivationToken(parsed.data.token, parsed.data.password)
            c.header('Cache-Control', 'no-store')
            return c.json(toAuthPayload(session.token, session.user))
        } catch (error) {
            return handleAuthError(c, error)
        }
    })

    app.post('/auth', async (c) => {
        const json = await c.req.json().catch(() => null)
        const parsed = AuthRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        // Username + password authentication via Better Auth
        if ('username' in parsed.data) {
            if (!dugongAuth) {
                return c.json({ error: 'Password authentication is not configured' }, 503)
            }
            try {
                const session = await dugongAuth.signInWithUsername(parsed.data.username, parsed.data.password)
                c.header('Cache-Control', 'no-store')
                return c.json(toAuthPayload(session.token, session.user))
            } catch (error) {
                return handleAuthError(c, error)
            }
        }

        // Access Token authentication (CLI_API_TOKEN) — disabled per-namespace once user accounts are active
        if ('accessToken' in parsed.data) {
            const configuration = getConfiguration()
            const parsedToken = parseAccessToken(parsed.data.accessToken)
            if (!parsedToken || !constantTimeEquals(parsedToken.baseToken, configuration.cliApiToken)) {
                return c.json({ error: 'Invalid access token' }, 401)
            }
            if (dugongAuth?.hasActivatedUsers(parsedToken.namespace)) {
                return c.json({
                    error: 'Password authentication is enabled. Sign in with username and password.',
                    code: 'password_auth_required'
                }, 403)
            }
            const userId = await getOrCreateOwnerId()
            const namespace = parsedToken.namespace
            const token = await new SignJWT({ uid: userId, ns: namespace })
                .setProtectedHeader({ alg: 'HS256' })
                .setIssuedAt()
                .setExpirationTime('4h')
                .sign(jwtSecret)

            return c.json({
                token,
                user: {
                    id: userId,
                    firstName: 'Web User'
                }
            })
        }

        // Telegram initData authentication
        const configuration = getConfiguration()
        if (!configuration.telegramEnabled || !configuration.telegramBotToken) {
            return c.json({ error: 'Telegram authentication is disabled. Configure TELEGRAM_BOT_TOKEN.' }, 503)
        }

        const result = validateTelegramInitData(parsed.data.initData, configuration.telegramBotToken)
        if (!result.ok) {
            return c.json({ error: result.error }, 401)
        }

        const telegramUserId = String(result.user.id)
        const storedUser = store.users.getUser('telegram', telegramUserId)
        if (!storedUser) {
            return c.json({ error: 'not_bound' }, 401)
        }

        if (dugongAuth && storedUser.userId) {
            try {
                const session = await dugongAuth.createSessionForUser(storedUser.userId)
                c.header('Cache-Control', 'no-store')
                return c.json(toAuthPayload(session.token, session.user))
            } catch (error) {
                return handleAuthError(c, error)
            }
        }

        if (dugongAuth?.hasActivatedUsers(storedUser.namespace)) {
            return c.json({ error: 'not_bound' }, 401)
        }

        const userId = await getOrCreateOwnerId()
        const token = await new SignJWT({ uid: userId, ns: storedUser.namespace })
            .setProtectedHeader({ alg: 'HS256' })
            .setIssuedAt()
            .setExpirationTime('4h')
            .sign(jwtSecret)

        return c.json({
            token,
            user: {
                id: userId,
                username: result.user.username,
                firstName: result.user.first_name,
                lastName: result.user.last_name
            }
        })
    })

    return app
}

/** Authenticated session routes (mounted AFTER auth middleware). */
export function createAuthSessionRoutes(dugongAuth?: DugongAuth): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/auth/me', (c) => {
        const authUser = c.get('authUser')
        if (!authUser) {
            return c.json({ error: 'No personal user session active', code: 'legacy_session' }, 404)
        }
        const response: AuthMeResponse = { user: authUser }
        c.header('Cache-Control', 'no-store')
        return c.json(response)
    })

    app.post('/auth/logout', async (c) => {
        const token = c.get('authToken')
        if (dugongAuth && token) {
            await dugongAuth.signOut(token)
        }
        return c.json({ ok: true })
    })

    app.post('/auth/change-password', async (c) => {
        if (!dugongAuth) {
            return c.json({ error: 'Password authentication is not configured' }, 503)
        }
        const authUser = c.get('authUser')
        const token = c.get('authToken')
        if (!authUser || !token) {
            return c.json({ error: 'Personal user session required' }, 403)
        }
        const json = await c.req.json().catch(() => null)
        const parsed = AuthChangePasswordRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid password payload' }, 400)
        }
        try {
            const updated = await dugongAuth.changePassword(
                authUser.id,
                token,
                parsed.data.currentPassword,
                parsed.data.newPassword
            )
            const response: AuthMeResponse = { user: updated }
            c.header('Cache-Control', 'no-store')
            return c.json(response)
        } catch (error) {
            return handleAuthError(c, error)
        }
    })

    return app
}
