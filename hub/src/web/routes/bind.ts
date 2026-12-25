import { Hono } from 'hono'
import { SignJWT } from 'jose'
import { z } from 'zod'
import { AuthServiceError, type DugongAuth } from '../../auth'
import { getConfiguration } from '../../configuration'
import { constantTimeEquals } from '../../utils/crypto'
import { parseAccessToken } from '../../utils/accessToken'
import { validateTelegramInitData } from '../telegramInitData'
import { getOrCreateOwnerId } from '../../config/ownerId'
import type { WebAppEnv } from '../middleware/auth'
import type { Store } from '../../store'

const bindBodySchema = z.union([
    z.object({
        initData: z.string(),
        username: z.string().trim().min(1).max(60),
        password: z.string().min(1).max(200)
    }),
    z.object({
        initData: z.string(),
        accessToken: z.string()
    })
])

export function createBindRoutes(
    jwtSecret: Uint8Array,
    store: Store,
    dugongAuth?: DugongAuth
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.post('/bind', async (c) => {
        const json = await c.req.json().catch(() => null)
        const parsed = bindBodySchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const configuration = getConfiguration()
        if (!configuration.telegramEnabled || !configuration.telegramBotToken) {
            return c.json({ error: 'Telegram authentication is disabled. Configure TELEGRAM_BOT_TOKEN.' }, 503)
        }

        const result = validateTelegramInitData(parsed.data.initData, configuration.telegramBotToken)
        if (!result.ok) {
            return c.json({ error: result.error }, 401)
        }

        const telegramUserId = String(result.user.id)

        // Personal account binding (username + password)
        if ('username' in parsed.data) {
            if (!dugongAuth) {
                return c.json({ error: 'Password authentication is not configured' }, 503)
            }
            try {
                const session = await dugongAuth.signInWithUsername(parsed.data.username, parsed.data.password)
                const existingUser = store.users.getUser('telegram', telegramUserId)
                if (existingUser && existingUser.userId && existingUser.userId !== session.user.id) {
                    return c.json({ error: 'already_bound' }, 409)
                }
                store.users.addUser('telegram', telegramUserId, session.user.namespace, session.user.id)
                return c.json({
                    token: session.token,
                    user: {
                        id: session.user.id,
                        username: session.user.username,
                        name: session.user.name,
                        firstName: session.user.name,
                        role: session.user.role,
                        pilot: session.user.pilot,
                        namespace: session.user.namespace,
                        workspaceUserId: session.user.workspaceUserId,
                        mustChangePassword: session.user.mustChangePassword
                    }
                })
            } catch (error) {
                if (error instanceof AuthServiceError) {
                    return c.json({ error: error.message, code: error.code }, error.status)
                }
                return c.json({ error: 'Binding failed' }, 500)
            }
        }

        // Legacy access token binding (disabled per-namespace once personal accounts are active)
        const parsedToken = parseAccessToken(parsed.data.accessToken)
        if (!parsedToken || !constantTimeEquals(parsedToken.baseToken, configuration.cliApiToken)) {
            return c.json({ error: 'Invalid access token' }, 401)
        }
        const namespace = parsedToken.namespace
        if (dugongAuth?.hasActivatedUsers(namespace)) {
            return c.json({
                error: 'Password authentication is enabled. Bind using your username and password.',
                code: 'password_auth_required'
            }, 403)
        }

        const existingUser = store.users.getUser('telegram', telegramUserId)
        if (existingUser && existingUser.namespace !== namespace) {
            return c.json({ error: 'already_bound' }, 409)
        }
        store.users.addUser('telegram', telegramUserId, namespace)

        const userId = await getOrCreateOwnerId()

        const token = await new SignJWT({ uid: userId, ns: namespace })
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
