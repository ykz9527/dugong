import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import { betterAuth } from 'better-auth'
import { getMigrations } from 'better-auth/db/migration'
import { admin, bearer, username } from 'better-auth/plugins'
import {
    AUTH_PASSWORD_MIN_LENGTH,
    type AdminCreateUserRequest,
    type AdminResetPasswordRequest,
    type AdminUpdateUserRequest,
    type AdminUser,
    type AuthBootstrapCandidate,
    type AuthUser,
    type AuthUserRole
} from '@hapi/protocol'
import { GIT_HOST_OWNER_NAMESPACE } from '../gitHost'
import type { Store, StoredWorkspaceUser } from '../store'

export const DEFAULT_MIGRATED_PASSWORD = '123'
const ACTIVATION_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000
const ACTIVATION_IDENTIFIER_PREFIX = 'activate:'
const DEFAULT_SESSION_EXPIRES_SEC = 60 * 60 * 24 * 30 // 30 days
const DEFAULT_SESSION_UPDATE_AGE_SEC = 60 * 60 * 24 // 1 day

export class AuthServiceError extends Error {
    readonly status: 400 | 401 | 403 | 404 | 409
    readonly code: string

    constructor(status: 400 | 401 | 403 | 404 | 409, code: string, message: string) {
        super(message)
        this.name = 'AuthServiceError'
        this.status = status
        this.code = code
    }
}

type DbAuthUserRow = {
    id: string
    name: string
    email: string
    username: string | null
    displayUsername: string | null
    role: string | null
    banned: number | null
    namespace: string | null
    pilot: number | null
    mustChangePassword: number | null
    createdAt: string | number
    updatedAt: string | number
}

type DbAdminUserSummaryRow = DbAuthUserRow & {
    activated: number
    activeSessionsCount: number
}

type DbVerificationRow = {
    id: string
    identifier: string
    value: string
    expiresAt: string | number
}

function sha256Hex(raw: string): string {
    return createHash('sha256').update(raw).digest('hex')
}

function toEpochMs(value: string | number | Date | null | undefined): number {
    if (typeof value === 'number') return value
    if (value instanceof Date) return value.getTime()
    if (typeof value === 'string') {
        const parsed = Date.parse(value)
        if (Number.isFinite(parsed)) return parsed
    }
    return Date.now()
}

function normalizeRole(role: string | null | undefined): AuthUserRole {
    return role === 'admin' ? 'admin' : 'member'
}

export function normalizeUsername(raw: string): string {
    return raw.trim().toLowerCase()
}

function syntheticEmail(userId: string): string {
    return `${userId}@users.dugong.local`
}

/**
 * Derive a valid Better Auth username from an existing workspace user name.
 * Keeps ASCII identifiers intact (`kzz`, `lee`, `alice.chen`), falls back to
 * `user-<shortId>` for non-ASCII display names, and appends `-2`, `-3`, ... on
 * collision against `taken`.
 */
export function deriveUniqueUsername(name: string, id: string, taken: ReadonlySet<string>): string {
    const cleaned = name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^[-._]+|[-._]+$/g, '')
        .slice(0, 48)
    const base = cleaned.length >= 2 ? cleaned : `user-${id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase() || 'member'}`
    if (!taken.has(base)) return base
    for (let suffix = 2; suffix < 10_000; suffix += 1) {
        const candidate = `${base.slice(0, 54)}-${suffix}`
        if (!taken.has(candidate)) return candidate
    }
    return `user-${randomUUID().slice(0, 8)}`
}

function createBetterAuthInstance(options: {
    db: Database
    secret: string
    baseURL: string
}) {
    return betterAuth({
        database: options.db,
        secret: options.secret,
        baseURL: options.baseURL,
        basePath: '/api/auth/ba',
        trustedOrigins: ['*'],
        emailAndPassword: {
            enabled: true,
            minPasswordLength: AUTH_PASSWORD_MIN_LENGTH,
            maxPasswordLength: 200,
            autoSignIn: false
        },
        user: {
            modelName: 'auth_user',
            additionalFields: {
                namespace: {
                    type: 'string',
                    required: false,
                    defaultValue: 'default',
                    input: false
                },
                pilot: {
                    type: 'boolean',
                    required: false,
                    defaultValue: false,
                    input: false
                },
                mustChangePassword: {
                    type: 'boolean',
                    required: false,
                    defaultValue: false,
                    input: false
                }
            }
        },
        session: {
            modelName: 'auth_session',
            expiresIn: DEFAULT_SESSION_EXPIRES_SEC,
            updateAge: DEFAULT_SESSION_UPDATE_AGE_SEC
        },
        account: {
            modelName: 'auth_account'
        },
        verification: {
            modelName: 'auth_verification'
        },
        plugins: [
            username({
                minUsernameLength: 2,
                maxUsernameLength: 60,
                usernameValidator: (value) => /^[a-zA-Z0-9._-]+$/.test(value)
            }),
            admin({
                defaultRole: 'member',
                adminRoles: ['admin']
            }),
            bearer()
        ]
    })
}

export type DugongAuthOptions = {
    store: Store
    jwtSecret: Uint8Array
    baseURL?: string
}

export type DugongAuthInitOptions = {
    bugAdmins?: readonly string[] | null
    pilotUsers?: readonly string[]
}

export class DugongAuth {
    private readonly store: Store
    private readonly db: Database
    private readonly auth: ReturnType<typeof createBetterAuthInstance>
    private initialized = false

    constructor(options: DugongAuthOptions) {
        this.store = options.store
        this.db = options.store.database
        const secretHex = Buffer.from(options.jwtSecret).toString('hex')
        const secret = secretHex.length >= 32 ? secretHex : secretHex.padEnd(32, '0')
        this.auth = createBetterAuthInstance({
            db: this.db,
            secret,
            baseURL: options.baseURL ?? 'http://localhost:3006'
        })
    }

    /** Create/upgrade Better Auth tables and migrate legacy workspace_users rows idempotently. */
    async initialize(options: DugongAuthInitOptions = {}): Promise<void> {
        if (this.initialized) return
        const migrations = await getMigrations(this.auth.options)
        if (migrations.toBeCreated.length > 0 || migrations.toBeAdded.length > 0) {
            await migrations.runMigrations()
        }
        this.syncWorkspaceUsersToAuth(options)
        this.initialized = true
    }

    private hasAuthTables(): boolean {
        const row = this.db.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'auth_user' LIMIT 1"
        ).get() as { name?: string } | undefined
        return Boolean(row?.name)
    }

    /**
     * Ensure every existing `workspace_users` row has a 1:1 `auth_user` row
     * sharing the exact same `id`, so all 12+ foreign-keyed tables remain
     * intact across the upgrade.
     */
    syncWorkspaceUsersToAuth(options: DugongAuthInitOptions = {}): void {
        if (!this.hasAuthTables()) return
        const bugAdmins = options.bugAdmins ?? null
        const pilotUsers = options.pilotUsers ?? []

        const existingAuthRows = this.db.prepare('SELECT id, username FROM auth_user').all() as Array<{ id: string; username: string | null }>
        const existingAuthIds = new Set(existingAuthRows.map((row) => row.id))
        const takenUsernames = new Set(
            existingAuthRows
                .map((row) => row.username?.toLowerCase())
                .filter((value): value is string => Boolean(value))
        )

        const workspaceRows = this.db.prepare(
            'SELECT id, namespace, name, created_at, updated_at FROM workspace_users ORDER BY created_at ASC'
        ).all() as Array<{ id: string; namespace: string; name: string; created_at: number; updated_at: number }>

        const insertAuthUser = this.db.prepare(`
            INSERT INTO auth_user (
                id, name, email, emailVerified, image, createdAt, updatedAt,
                username, displayUsername, role, banned, banReason, banExpires,
                namespace, pilot, mustChangePassword
            ) VALUES (
                @id, @name, @email, 1, NULL, @createdAt, @updatedAt,
                @username, @displayUsername, @role, 0, NULL, NULL,
                @namespace, @pilot, 0
            )
        `)

        for (const ws of workspaceRows) {
            if (existingAuthIds.has(ws.id)) continue
            const uname = deriveUniqueUsername(ws.name, ws.id, takenUsernames)
            takenUsernames.add(uname)

            const isOwnerNs = ws.namespace === GIT_HOST_OWNER_NAMESPACE
            const isAdmin = isOwnerNs && Boolean(bugAdmins && (bugAdmins.includes(ws.id) || bugAdmins.includes(ws.name)))
            const isPilot = isOwnerNs && (pilotUsers.includes(ws.id) || pilotUsers.includes(ws.name))
            const createdIso = new Date(ws.created_at || Date.now()).toISOString()
            const updatedIso = new Date(ws.updated_at || Date.now()).toISOString()

            insertAuthUser.run({
                id: ws.id,
                name: ws.name,
                email: syntheticEmail(ws.id),
                createdAt: createdIso,
                updatedAt: updatedIso,
                username: uname,
                displayUsername: uname,
                role: isAdmin ? 'admin' : 'member',
                namespace: ws.namespace,
                pilot: isPilot ? 1 : 0
            })
            existingAuthIds.add(ws.id)
        }
    }

    /** True once at least one non-banned admin has a password credential set. */
    hasActivatedAdmin(): boolean {
        if (!this.hasAuthTables()) return false
        const row = this.db.prepare(`
            SELECT 1 AS ok
            FROM auth_user u
            INNER JOIN auth_account a ON a.userId = u.id AND a.providerId = 'credential' AND a.password IS NOT NULL
            WHERE COALESCE(u.banned, 0) = 0 AND u.role = 'admin'
            LIMIT 1
        `).get() as { ok: number } | undefined
        return Boolean(row?.ok)
    }

    /** True once any non-banned user has activated a password credential (optionally scoped to `namespace`). */
    hasActivatedUsers(namespace?: string): boolean {
        if (!this.hasAuthTables()) return false
        const row = namespace
            ? this.db.prepare(`
                SELECT 1 AS ok
                FROM auth_user u
                INNER JOIN auth_account a ON a.userId = u.id AND a.providerId = 'credential' AND a.password IS NOT NULL
                WHERE COALESCE(u.banned, 0) = 0 AND u.namespace = ?
                LIMIT 1
            `).get(namespace) as { ok: number } | undefined
            : this.db.prepare(`
                SELECT 1 AS ok
                FROM auth_user u
                INNER JOIN auth_account a ON a.userId = u.id AND a.providerId = 'credential' AND a.password IS NOT NULL
                WHERE COALESCE(u.banned, 0) = 0
                LIMIT 1
            `).get() as { ok: number } | undefined
        return Boolean(row?.ok)
    }

    hasExistingWorkspaceUsers(namespace = GIT_HOST_OWNER_NAMESPACE): boolean {
        const row = this.db.prepare(
            'SELECT 1 AS ok FROM workspace_users WHERE namespace = ? LIMIT 1'
        ).get(namespace) as { ok: number } | undefined
        return Boolean(row?.ok)
    }

    private toAuthUser(row: DbAuthUserRow): AuthUser {
        const uname = row.username ?? row.displayUsername ?? row.name
        return {
            id: row.id,
            username: uname,
            name: row.name,
            role: normalizeRole(row.role),
            pilot: Boolean(row.pilot),
            namespace: row.namespace || GIT_HOST_OWNER_NAMESPACE,
            workspaceUserId: row.id,
            mustChangePassword: Boolean(row.mustChangePassword)
        }
    }

    getUserById(userId: string): AuthUser | null {
        if (!this.hasAuthTables()) return null
        const row = this.db.prepare('SELECT * FROM auth_user WHERE id = ? LIMIT 1').get(userId) as DbAuthUserRow | undefined
        if (!row || row.banned) return null
        return this.toAuthUser(row)
    }

    /**
     * Database-backed active-account check for `hub/src/pilot.ts`.
     * Returns `false` for banned accounts, `true` for active accounts, and
     * `null` when no `auth_user` row exists yet.
     */
    isActiveUser(userId: string): boolean | null {
        if (!this.hasAuthTables()) return null
        const row = this.db.prepare(
            'SELECT banned FROM auth_user WHERE id = ? LIMIT 1'
        ).get(userId) as { banned: number | null } | undefined
        if (!row) return null
        return !row.banned
    }

    /**
     * Backward-compatible alias for `isActiveUser`: dugong 2.0 automation is
     * enabled by default for all active (non-banned) workspace accounts.
     */
    isPilotUser(userId: string): boolean | null {
        return this.isActiveUser(userId)
    }

    /** Active non-banned admin user IDs in the given namespace. */
    listActiveAdminUserIds(namespace = GIT_HOST_OWNER_NAMESPACE): string[] {
        if (!this.hasAuthTables()) return []
        const rows = this.db.prepare(`
            SELECT id FROM auth_user
            WHERE namespace = ? AND role = 'admin' AND COALESCE(banned, 0) = 0
        `).all(namespace) as Array<{ id: string }>
        return rows.map((row) => row.id)
    }

    /** Verify a Better Auth bearer session token against SQLite. */
    async verifySessionToken(token: string): Promise<AuthUser | null> {
        if (!this.hasAuthTables() || !token) return null
        try {
            const result = await this.auth.api.getSession({
                headers: new Headers({ authorization: `Bearer ${token}` })
            })
            if (!result?.user) return null
            const user = result.user as unknown as {
                id: string
                name: string
                username?: string | null
                displayUsername?: string | null
                role?: string | null
                banned?: boolean | null
                namespace?: string | null
                pilot?: boolean | null
                mustChangePassword?: boolean | null
            }
            if (user.banned) return null
            return {
                id: user.id,
                username: user.username ?? user.displayUsername ?? user.name,
                name: user.name,
                role: normalizeRole(user.role),
                pilot: Boolean(user.pilot),
                namespace: user.namespace || GIT_HOST_OWNER_NAMESPACE,
                workspaceUserId: user.id,
                mustChangePassword: Boolean(user.mustChangePassword)
            }
        } catch {
            return null
        }
    }

    async signInWithUsername(rawUsername: string, password: string): Promise<{ token: string; user: AuthUser }> {
        const normalized = normalizeUsername(rawUsername)
        let existing = this.db.prepare(
            'SELECT * FROM auth_user WHERE lower(username) = ? LIMIT 1'
        ).get(normalized) as DbAuthUserRow | undefined
        if (!existing && normalized.length > 0) {
            // Smooth fallback for legacy display names containing symbols (e.g. `lee'model` -> `lee-model`)
            const byName = this.db.prepare(
                'SELECT * FROM auth_user WHERE lower(trim(name)) = ? LIMIT 2'
            ).all(normalized) as DbAuthUserRow[]
            if (byName.length === 1) {
                existing = byName[0]
            }
        }
        if (existing?.banned) {
            throw new AuthServiceError(403, 'account_disabled', 'Account has been disabled by an administrator')
        }
        if (existing) {
            const hasCred = this.db.prepare(
                "SELECT 1 AS ok FROM auth_account WHERE userId = ? AND providerId = 'credential' AND password IS NOT NULL LIMIT 1"
            ).get(existing.id) as { ok: number } | undefined
            if (!hasCred) {
                throw new AuthServiceError(401, 'account_not_activated', 'Account is not activated yet. Ask an administrator for an activation link or initial password.')
            }
        }

        const loginUsername = existing?.username ? normalizeUsername(existing.username) : normalized
        const res = await this.auth.api.signInUsername({
            body: { username: loginUsername, password },
            asResponse: true
        })

        if (!res.ok) {
            const errBody = await res.json().catch(() => null) as { message?: string; code?: string } | null
            throw new AuthServiceError(401, errBody?.code ?? 'invalid_credentials', errBody?.message ?? 'Invalid username or password')
        }

        const body = await res.json().catch(() => null) as { token?: string; user?: { id?: string } } | null
        const token = res.headers.get('set-auth-token') ?? body?.token
        const userId = body?.user?.id ?? existing?.id
        if (!token || !userId) {
            throw new AuthServiceError(401, 'invalid_credentials', 'Authentication failed')
        }
        const authUser = this.getUserById(userId)
        if (!authUser) {
            throw new AuthServiceError(403, 'account_disabled', 'Account is unavailable')
        }
        return { token, user: authUser }
    }

    async signOut(token: string): Promise<void> {
        if (!this.hasAuthTables() || !token) return
        try {
            await this.auth.api.signOut({
                headers: new Headers({ authorization: `Bearer ${token}` })
            })
        } catch {
            // Best-effort direct cleanup if token is raw or signed (`<token>.<sig>`)
            const rawToken = token.includes('.') ? token.slice(0, token.indexOf('.')) : token
            this.db.prepare('DELETE FROM auth_session WHERE token = ? OR token = ?').run(token, rawToken)
        }
    }

    async changePassword(
        userId: string,
        bearerToken: string,
        currentPassword: string,
        newPassword: string
    ): Promise<AuthUser> {
        try {
            await this.auth.api.changePassword({
                body: {
                    currentPassword,
                    newPassword,
                    revokeOtherSessions: false
                },
                headers: new Headers({ authorization: `Bearer ${bearerToken}` })
            })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Current password is incorrect'
            throw new AuthServiceError(400, 'invalid_password', message)
        }

        this.db.prepare('UPDATE auth_user SET mustChangePassword = 0, updatedAt = ? WHERE id = ?')
            .run(new Date().toISOString(), userId)
        const updated = this.getUserById(userId)
        if (!updated) {
            throw new AuthServiceError(404, 'user_not_found', 'User not found')
        }
        return updated
    }

    async createSessionForUser(userId: string): Promise<{ token: string; user: AuthUser }> {
        const user = this.getUserById(userId)
        if (!user) {
            throw new AuthServiceError(403, 'account_disabled', 'Account is disabled or not found')
        }
        const ctx = await this.auth.$context
        const session = await ctx.internalAdapter.createSession(userId)
        if (!session?.token) {
            throw new Error('Failed to create Better Auth session')
        }
        return { token: session.token, user }
    }

    private async upsertCredentialPassword(userId: string, password: string): Promise<void> {
        const ctx = await this.auth.$context
        const hash = await ctx.password.hash(password)
        const nowIso = new Date().toISOString()
        const existing = this.db.prepare(
            "SELECT id FROM auth_account WHERE userId = ? AND providerId = 'credential' LIMIT 1"
        ).get(userId) as { id: string } | undefined

        if (existing) {
            this.db.prepare('UPDATE auth_account SET password = ?, updatedAt = ? WHERE id = ?')
                .run(hash, nowIso, existing.id)
        } else {
            this.db.prepare(`
                INSERT INTO auth_account (id, accountId, providerId, userId, password, createdAt, updatedAt)
                VALUES (?, ?, 'credential', ?, ?, ?, ?)
            `).run(randomUUID(), userId, userId, hash, nowIso, nowIso)
        }
    }

    /** Candidates available on the one-time setup screen (requires CLI_API_TOKEN gate). */
    listBootstrapCandidates(namespace = GIT_HOST_OWNER_NAMESPACE): AuthBootstrapCandidate[] {
        if (!this.hasAuthTables()) return []
        const workspaceById = new Map<string, StoredWorkspaceUser>(
            this.store.workspaceUsers.list(namespace).map((row) => [row.id, row])
        )
        const rows = this.db.prepare(`
            SELECT u.*
            FROM auth_user u
            WHERE u.namespace = ? AND COALESCE(u.banned, 0) = 0
            ORDER BY CASE WHEN u.role = 'admin' THEN 0 ELSE 1 END, lower(u.name) ASC
        `).all(namespace) as DbAuthUserRow[]

        return rows.map((row) => ({
            id: row.id,
            username: row.username ?? row.name,
            name: row.name,
            role: normalizeRole(row.role),
            pilot: Boolean(row.pilot),
            paths: workspaceById.get(row.id)?.paths ?? []
        }))
    }

    /** Complete initial admin bootstrap (permanently disabled once an admin is activated). */
    async completeBootstrap(input: {
        claimUserId?: string
        username: string
        name?: string
        password: string
        namespace?: string
    }): Promise<{ token: string; user: AuthUser }> {
        if (this.hasActivatedAdmin()) {
            throw new AuthServiceError(403, 'already_initialized', 'Hub authentication is already initialized')
        }

        const namespace = input.namespace ?? GIT_HOST_OWNER_NAMESPACE
        const normalizedUsername = normalizeUsername(input.username)
        const nowIso = new Date().toISOString()

        let targetId: string
        if (input.claimUserId) {
            const existing = this.db.prepare(
                'SELECT * FROM auth_user WHERE id = ? AND namespace = ? LIMIT 1'
            ).get(input.claimUserId, namespace) as DbAuthUserRow | undefined
            if (!existing) {
                throw new AuthServiceError(404, 'user_not_found', 'Selected user not found')
            }
            const conflict = this.db.prepare(
                'SELECT id FROM auth_user WHERE lower(username) = ? AND id != ? LIMIT 1'
            ).get(normalizedUsername, existing.id) as { id: string } | undefined
            if (conflict) {
                throw new AuthServiceError(409, 'username_taken', 'Username is already taken')
            }

            const finalName = input.name?.trim() || existing.name
            this.db.prepare(`
                UPDATE auth_user
                SET username = ?, displayUsername = ?, name = ?, role = 'admin', banned = 0, mustChangePassword = 0, updatedAt = ?
                WHERE id = ?
            `).run(normalizedUsername, normalizedUsername, finalName, nowIso, existing.id)
            this.store.workspaceUsers.update(existing.id, namespace, { name: finalName })
            targetId = existing.id
        } else {
            const conflict = this.db.prepare(
                'SELECT id FROM auth_user WHERE lower(username) = ? LIMIT 1'
            ).get(normalizedUsername) as { id: string } | undefined
            if (conflict) {
                throw new AuthServiceError(409, 'username_taken', 'Username is already taken')
            }

            const finalName = input.name?.trim() || normalizedUsername
            const ws = this.store.workspaceUsers.create({
                namespace,
                name: finalName,
                paths: []
            })
            this.db.prepare(`
                INSERT INTO auth_user (
                    id, name, email, emailVerified, image, createdAt, updatedAt,
                    username, displayUsername, role, banned, banReason, banExpires,
                    namespace, pilot, mustChangePassword
                ) VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, 'admin', 0, NULL, NULL, ?, 0, 0)
            `).run(ws.id, finalName, syntheticEmail(ws.id), nowIso, nowIso, normalizedUsername, normalizedUsername, namespace)
            targetId = ws.id
        }

        await this.upsertCredentialPassword(targetId, input.password)
        await this.activatePendingNamespaceUsers(namespace, targetId)
        return await this.createSessionForUser(targetId)
    }

    /**
     * Activate remaining unactivated legacy workspace users in the same namespace
     * with the default transition password (`123`) and `mustChangePassword = false`
     * so existing team members can sign in immediately without friction.
     */
    private async activatePendingNamespaceUsers(namespace: string, excludeUserId: string): Promise<void> {
        const pending = this.db.prepare(`
            SELECT u.id
            FROM auth_user u
            WHERE u.namespace = ?
              AND u.id != ?
              AND COALESCE(u.banned, 0) = 0
              AND NOT EXISTS (
                  SELECT 1 FROM auth_account a
                  WHERE a.userId = u.id AND a.providerId = 'credential' AND a.password IS NOT NULL
              )
        `).all(namespace, excludeUserId) as Array<{ id: string }>

        const nowIso = new Date().toISOString()
        for (const row of pending) {
            await this.upsertCredentialPassword(row.id, DEFAULT_MIGRATED_PASSWORD)
            this.db.prepare('UPDATE auth_user SET mustChangePassword = 0, updatedAt = ? WHERE id = ?')
                .run(nowIso, row.id)
        }
    }

    createActivationToken(userId: string, ttlMs = ACTIVATION_TOKEN_TTL_MS): { token: string; expiresAt: number } {
        const user = this.db.prepare('SELECT id, banned FROM auth_user WHERE id = ? LIMIT 1')
            .get(userId) as { id: string; banned: number | null } | undefined
        if (!user) {
            throw new AuthServiceError(404, 'user_not_found', 'User not found')
        }
        if (user.banned) {
            throw new AuthServiceError(400, 'account_disabled', 'Cannot generate activation link for a disabled account')
        }

        const rawToken = randomBytes(32).toString('base64url')
        const hashed = sha256Hex(rawToken)
        const now = Date.now()
        const expiresAt = now + ttlMs
        const identifier = `${ACTIVATION_IDENTIFIER_PREFIX}${userId}`

        this.db.prepare('DELETE FROM auth_verification WHERE identifier = ?').run(identifier)
        this.db.prepare(`
            INSERT INTO auth_verification (id, identifier, value, expiresAt, createdAt, updatedAt)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(randomUUID(), identifier, hashed, new Date(expiresAt).toISOString(), new Date(now).toISOString(), new Date(now).toISOString())

        return { token: rawToken, expiresAt }
    }

    inspectActivationToken(rawToken: string): { userId: string; username: string; name: string } | null {
        if (!this.hasAuthTables() || !rawToken.trim()) return null
        const hashed = sha256Hex(rawToken.trim())
        const row = this.db.prepare(
            "SELECT * FROM auth_verification WHERE value = ? AND identifier LIKE 'activate:%' LIMIT 1"
        ).get(hashed) as DbVerificationRow | undefined
        if (!row) return null
        if (toEpochMs(row.expiresAt) <= Date.now()) {
            this.db.prepare('DELETE FROM auth_verification WHERE id = ?').run(row.id)
            return null
        }
        const userId = row.identifier.slice(ACTIVATION_IDENTIFIER_PREFIX.length)
        const user = this.getUserById(userId)
        if (!user) return null
        return { userId: user.id, username: user.username, name: user.name }
    }

    async redeemActivationToken(rawToken: string, newPassword: string): Promise<{ token: string; user: AuthUser }> {
        const info = this.inspectActivationToken(rawToken)
        if (!info) {
            throw new AuthServiceError(400, 'invalid_activation_token', 'Activation link is invalid or has expired')
        }

        const hashed = sha256Hex(rawToken.trim())
        // Consume atomically first so the token cannot be replayed
        const consumed = this.db.prepare(
            "DELETE FROM auth_verification WHERE value = ? AND identifier = ?"
        ).run(hashed, `${ACTIVATION_IDENTIFIER_PREFIX}${info.userId}`)
        if (consumed.changes === 0) {
            throw new AuthServiceError(400, 'invalid_activation_token', 'Activation link is invalid or has expired')
        }

        await this.upsertCredentialPassword(info.userId, newPassword)
        this.db.prepare('UPDATE auth_user SET mustChangePassword = 0, updatedAt = ? WHERE id = ?')
            .run(new Date().toISOString(), info.userId)
        this.revokeUserSessions(info.userId)
        return await this.createSessionForUser(info.userId)
    }

    private toAdminUser(row: DbAdminUserSummaryRow, paths: string[]): AdminUser {
        return {
            id: row.id,
            username: row.username ?? row.displayUsername ?? row.name,
            name: row.name,
            role: normalizeRole(row.role),
            pilot: Boolean(row.pilot),
            banned: Boolean(row.banned),
            activated: Boolean(row.activated),
            mustChangePassword: Boolean(row.mustChangePassword),
            namespace: row.namespace || GIT_HOST_OWNER_NAMESPACE,
            paths,
            activeSessionsCount: Number(row.activeSessionsCount ?? 0),
            createdAt: toEpochMs(row.createdAt),
            updatedAt: toEpochMs(row.updatedAt)
        }
    }

    listAdminUsers(namespace = GIT_HOST_OWNER_NAMESPACE): AdminUser[] {
        if (!this.hasAuthTables()) return []
        const nowIso = new Date().toISOString()
        const wsMap = new Map(this.store.workspaceUsers.list(namespace).map((row) => [row.id, row]))
        const rows = this.db.prepare(`
            SELECT
                u.*,
                EXISTS(
                    SELECT 1 FROM auth_account a
                    WHERE a.userId = u.id AND a.providerId = 'credential' AND a.password IS NOT NULL
                ) AS activated,
                (
                    SELECT COUNT(*) FROM auth_session s
                    WHERE s.userId = u.id AND s.expiresAt > ?
                ) AS activeSessionsCount
            FROM auth_user u
            WHERE u.namespace = ?
            ORDER BY CASE WHEN u.role = 'admin' THEN 0 ELSE 1 END, lower(u.name) ASC
        `).all(nowIso, namespace) as DbAdminUserSummaryRow[]

        return rows.map((row) => this.toAdminUser(row, wsMap.get(row.id)?.paths ?? []))
    }

    getAdminUser(userId: string, namespace = GIT_HOST_OWNER_NAMESPACE): AdminUser | null {
        if (!this.hasAuthTables()) return null
        const nowIso = new Date().toISOString()
        const row = this.db.prepare(`
            SELECT
                u.*,
                EXISTS(
                    SELECT 1 FROM auth_account a
                    WHERE a.userId = u.id AND a.providerId = 'credential' AND a.password IS NOT NULL
                ) AS activated,
                (
                    SELECT COUNT(*) FROM auth_session s
                    WHERE s.userId = u.id AND s.expiresAt > ?
                ) AS activeSessionsCount
            FROM auth_user u
            WHERE u.id = ? AND u.namespace = ?
            LIMIT 1
        `).get(nowIso, userId, namespace) as DbAdminUserSummaryRow | undefined
        if (!row) return null
        const ws = this.store.workspaceUsers.get(userId, namespace)
        return this.toAdminUser(row, ws?.paths ?? [])
    }

    private countActiveActivatedAdmins(namespace: string, excludeUserId?: string): number {
        const row = excludeUserId
            ? this.db.prepare(`
                SELECT COUNT(*) AS count
                FROM auth_user u
                INNER JOIN auth_account a ON a.userId = u.id AND a.providerId = 'credential' AND a.password IS NOT NULL
                WHERE u.namespace = ? AND u.role = 'admin' AND COALESCE(u.banned, 0) = 0 AND u.id != ?
            `).get(namespace, excludeUserId) as { count: number }
            : this.db.prepare(`
                SELECT COUNT(*) AS count
                FROM auth_user u
                INNER JOIN auth_account a ON a.userId = u.id AND a.providerId = 'credential' AND a.password IS NOT NULL
                WHERE u.namespace = ? AND u.role = 'admin' AND COALESCE(u.banned, 0) = 0
            `).get(namespace) as { count: number }
        return row.count
    }

    async createAdminUser(
        input: AdminCreateUserRequest,
        namespace = GIT_HOST_OWNER_NAMESPACE
    ): Promise<{ user: AdminUser; activationToken?: string; activationExpiresAt?: number }> {
        const normalizedUsername = normalizeUsername(input.username)
        const conflict = this.db.prepare(
            'SELECT id FROM auth_user WHERE lower(username) = ? LIMIT 1'
        ).get(normalizedUsername) as { id: string } | undefined
        if (conflict) {
            throw new AuthServiceError(409, 'username_taken', 'Username is already taken')
        }

        const ws = this.store.workspaceUsers.create({
            namespace,
            name: input.name.trim(),
            paths: input.paths
        })
        const nowIso = new Date().toISOString()
        this.db.prepare(`
            INSERT INTO auth_user (
                id, name, email, emailVerified, image, createdAt, updatedAt,
                username, displayUsername, role, banned, banReason, banExpires,
                namespace, pilot, mustChangePassword
            ) VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?, ?)
        `).run(
            ws.id,
            ws.name,
            syntheticEmail(ws.id),
            nowIso,
            nowIso,
            normalizedUsername,
            normalizedUsername,
            input.role,
            namespace,
            input.pilot ? 1 : 0,
            input.password ? (input.mustChangePassword ? 1 : 0) : 0
        )

        if (input.password) {
            await this.upsertCredentialPassword(ws.id, input.password)
            const user = this.getAdminUser(ws.id, namespace)!
            return { user }
        }

        const activation = this.createActivationToken(ws.id)
        const user = this.getAdminUser(ws.id, namespace)!
        return {
            user,
            activationToken: activation.token,
            activationExpiresAt: activation.expiresAt
        }
    }

    async updateAdminUser(
        userId: string,
        patch: AdminUpdateUserRequest,
        actorUserId: string,
        namespace = GIT_HOST_OWNER_NAMESPACE
    ): Promise<AdminUser> {
        const existing = this.getAdminUser(userId, namespace)
        if (!existing) {
            throw new AuthServiceError(404, 'user_not_found', 'User not found')
        }

        const nextRole = patch.role ?? existing.role
        const nextBanned = patch.banned ?? existing.banned
        if (existing.role === 'admin' && (nextRole !== 'admin' || nextBanned)) {
            const otherActiveAdmins = this.countActiveActivatedAdmins(namespace, userId)
            if (otherActiveAdmins === 0) {
                throw new AuthServiceError(400, 'last_admin', 'Cannot demote or disable the last active administrator')
            }
            if (userId === actorUserId && nextBanned) {
                throw new AuthServiceError(400, 'cannot_ban_self', 'Cannot disable your own account')
            }
        }

        const nextUsername = patch.username !== undefined ? normalizeUsername(patch.username) : existing.username
        if (nextUsername !== existing.username) {
            const conflict = this.db.prepare(
                'SELECT id FROM auth_user WHERE lower(username) = ? AND id != ? LIMIT 1'
            ).get(nextUsername, userId) as { id: string } | undefined
            if (conflict) {
                throw new AuthServiceError(409, 'username_taken', 'Username is already taken')
            }
        }

        const nextName = patch.name !== undefined ? patch.name.trim() : existing.name
        const nextPilot = patch.pilot ?? existing.pilot
        const nextMustChange = patch.mustChangePassword ?? existing.mustChangePassword
        const nowIso = new Date().toISOString()

        this.db.prepare(`
            UPDATE auth_user
            SET username = ?, displayUsername = ?, name = ?, role = ?, pilot = ?, banned = ?, mustChangePassword = ?, updatedAt = ?
            WHERE id = ? AND namespace = ?
        `).run(
            nextUsername,
            nextUsername,
            nextName,
            nextRole,
            nextPilot ? 1 : 0,
            nextBanned ? 1 : 0,
            nextMustChange ? 1 : 0,
            nowIso,
            userId,
            namespace
        )

        if (patch.name !== undefined || patch.paths !== undefined) {
            const existingWs = this.store.workspaceUsers.get(userId, namespace)
            if (existingWs) {
                this.store.workspaceUsers.update(userId, namespace, {
                    ...(patch.name !== undefined ? { name: nextName } : {}),
                    ...(patch.paths !== undefined ? { paths: patch.paths } : {})
                })
            } else {
                this.store.workspaceUsers.create({
                    id: userId,
                    namespace,
                    name: nextName,
                    paths: patch.paths ?? []
                })
            }
        }

        if (nextBanned) {
            this.revokeUserSessions(userId)
        }

        return this.getAdminUser(userId, namespace)!
    }

    async resetUserPassword(
        userId: string,
        input: AdminResetPasswordRequest,
        namespace = GIT_HOST_OWNER_NAMESPACE
    ): Promise<{ user: AdminUser; activationToken?: string; activationExpiresAt?: number }> {
        const existing = this.getAdminUser(userId, namespace)
        if (!existing) {
            throw new AuthServiceError(404, 'user_not_found', 'User not found')
        }

        this.revokeUserSessions(userId)

        if (input.password) {
            await this.upsertCredentialPassword(userId, input.password)
            this.db.prepare('UPDATE auth_user SET mustChangePassword = ?, updatedAt = ? WHERE id = ?')
                .run(input.mustChangePassword ? 1 : 0, new Date().toISOString(), userId)
            return { user: this.getAdminUser(userId, namespace)! }
        }

        const activation = this.createActivationToken(userId)
        return {
            user: this.getAdminUser(userId, namespace)!,
            activationToken: activation.token,
            activationExpiresAt: activation.expiresAt
        }
    }

    revokeUserSessions(userId: string): number {
        if (!this.hasAuthTables()) return 0
        const result = this.db.prepare('DELETE FROM auth_session WHERE userId = ?').run(userId)
        return result.changes
    }

    deleteAdminUser(userId: string, actorUserId: string, namespace = GIT_HOST_OWNER_NAMESPACE): boolean {
        const existing = this.getAdminUser(userId, namespace)
        if (!existing) return false
        if (userId === actorUserId) {
            throw new AuthServiceError(400, 'cannot_delete_self', 'Cannot delete your own account')
        }
        if (existing.role === 'admin' && this.countActiveActivatedAdmins(namespace, userId) === 0) {
            throw new AuthServiceError(400, 'last_admin', 'Cannot delete the last active administrator')
        }

        this.db.transaction(() => {
            this.db.prepare('DELETE FROM auth_session WHERE userId = ?').run(userId)
            this.db.prepare('DELETE FROM auth_account WHERE userId = ?').run(userId)
            this.db.prepare('DELETE FROM auth_verification WHERE identifier = ?').run(`${ACTIVATION_IDENTIFIER_PREFIX}${userId}`)
            this.db.prepare('DELETE FROM auth_user WHERE id = ? AND namespace = ?').run(userId, namespace)
            this.store.workspaceUsers.delete(userId, namespace)
        })()
        return true
    }

    /** Ensure a newly created workspace user (from legacy workspace-users route) also has an auth_user row. */
    ensureAuthUserForWorkspaceUser(ws: StoredWorkspaceUser): void {
        if (!this.hasAuthTables()) return
        const existing = this.db.prepare('SELECT id FROM auth_user WHERE id = ? LIMIT 1').get(ws.id) as { id: string } | undefined
        if (existing) {
            this.db.prepare('UPDATE auth_user SET name = ?, updatedAt = ? WHERE id = ?')
                .run(ws.name, new Date().toISOString(), ws.id)
            return
        }
        const existingUsernames = new Set(
            (this.db.prepare('SELECT username FROM auth_user').all() as Array<{ username: string | null }>)
                .map((row) => row.username?.toLowerCase())
                .filter((value): value is string => Boolean(value))
        )
        const uname = deriveUniqueUsername(ws.name, ws.id, existingUsernames)
        const nowIso = new Date().toISOString()
        this.db.prepare(`
            INSERT INTO auth_user (
                id, name, email, emailVerified, image, createdAt, updatedAt,
                username, displayUsername, role, banned, banReason, banExpires,
                namespace, pilot, mustChangePassword
            ) VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, 'member', 0, NULL, NULL, ?, 0, 0)
        `).run(ws.id, ws.name, syntheticEmail(ws.id), nowIso, nowIso, uname, uname, ws.namespace)
    }

    removeAuthUserIfPresent(userId: string): void {
        if (!this.hasAuthTables()) return
        this.db.prepare('DELETE FROM auth_session WHERE userId = ?').run(userId)
        this.db.prepare('DELETE FROM auth_account WHERE userId = ?').run(userId)
        this.db.prepare('DELETE FROM auth_verification WHERE identifier = ?').run(`${ACTIVATION_IDENTIFIER_PREFIX}${userId}`)
        this.db.prepare('DELETE FROM auth_user WHERE id = ?').run(userId)
    }
}
