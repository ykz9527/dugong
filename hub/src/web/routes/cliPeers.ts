import {
    MessagesQuerySchema,
    ResumeSessionRequestSchema,
    SendMessageRequestSchema,
    isOwnedByWorkspaceUser,
    isPermissionModeAllowedForFlavor,
    toSessionSummary,
    type AuthUser
} from '@hapi/protocol'
import { Hono, type Context } from 'hono'
import type { DugongAuth } from '../../auth'
import type { Store } from '../../store'
import type { Session, SyncEngine } from '../../sync/syncEngine'
import { isSessionVisibleToUser, isTaskVisibleToUser } from '../middleware/authz'
import { cliAuth, type CliEnv } from './cli'

/**
 * Optional caller session identifier sent by MCP tools (`list_peers`,
 * `inspect_peer`, `ping_peer`) and wrapped-session CLI invocations so the hub
 * can enforce Better Auth member isolation on CLI-plane peer routes.
 */
export const CLI_CALLER_SESSION_HEADER = 'x-dugong-caller-session-id'

type CliPeerCallerScope =
    | { mode: 'unrestricted' }
    | { mode: 'scoped'; callerSessionId: string; owners: AuthUser[] }
    | { mode: 'self-only'; callerSessionId: string }

function collectSessionCandidatePaths(
    store: Store,
    namespace: string,
    session: Session
): Array<string | null | undefined> {
    const metadata = session.metadata
    const paths: Array<string | null | undefined> = [
        metadata?.path,
        metadata?.worktree?.basePath,
        metadata?.worktree?.worktreePath
    ]
    const task = store.tasks.getOwnerBySession(session.id) ?? store.tasks.getBySession(session.id)
    if (task && task.namespace === namespace) {
        paths.push(task.workdir, task.worktreePath)
    }
    return paths
}

function resolveCallerPeerScope(
    c: Context<CliEnv>,
    engine: SyncEngine,
    store: Store,
    dugongAuth?: DugongAuth
): CliPeerCallerScope | Response {
    const namespace = c.get('namespace')
    const callerSessionId = c.req.header(CLI_CALLER_SESSION_HEADER)?.trim() || undefined

    // Namespaces without activated password users keep the legacy namespace-wide behavior.
    if (!dugongAuth?.hasActivatedUsers(namespace)) {
        if (callerSessionId) {
            const access = engine.resolveSessionAccess(callerSessionId, namespace)
            if (!access.ok && access.reason === 'access-denied') {
                return c.json({ error: 'Caller session access denied' }, 403)
            }
        }
        return { mode: 'unrestricted' }
    }

    // Host CLI operator invocations outside any wrapped session (e.g. `dugong ping-peer`,
    // `dugong inspect-peer`, `dugong doctor`) hold CLI_API_TOKEN directly with no caller session.
    if (!callerSessionId) {
        return { mode: 'unrestricted' }
    }

    const callerAccess = engine.resolveSessionAccess(callerSessionId, namespace)
    if (!callerAccess.ok) {
        return c.json({ error: 'Caller session access denied' }, 403)
    }
    const callerSession = callerAccess.session

    // 1. Personal assistant session: verify hub-assigned pointer (never trust self-reported metadata alone).
    if (callerSession.metadata?.role === 'assistant') {
        const wsUserId = callerSession.metadata.workspaceUserId
        if (!wsUserId || store.assistant.getSessionId(wsUserId, namespace) !== callerSession.id) {
            return c.json({ error: 'Caller assistant session is not verified' }, 403)
        }
        const authUser = dugongAuth.getUserById(wsUserId)
        if (!authUser || authUser.namespace !== namespace) {
            return c.json({ error: 'Caller account is unavailable' }, 403)
        }
        return authUser.role === 'admin'
            ? { mode: 'unrestricted' }
            : { mode: 'scoped', callerSessionId: callerSession.id, owners: [authUser] }
    }

    // 2. Goal lead session: hub-authoritative owner stored on `task_goals`.
    const callerTask = store.tasks.getOwnerBySession(callerSession.id) ?? store.tasks.getBySession(callerSession.id)
    const validCallerTask = callerTask && callerTask.namespace === namespace ? callerTask : null
    const callerGoal = validCallerTask ? store.taskGoals.getByLeadTask(validCallerTask.id) : null
    if (callerGoal && callerGoal.namespace === namespace) {
        const authUser = dugongAuth.getUserById(callerGoal.workspaceUserId)
        if (!authUser || authUser.namespace !== namespace) {
            return c.json({ error: 'Caller account is unavailable' }, 403)
        }
        return authUser.role === 'admin'
            ? { mode: 'unrestricted' }
            : { mode: 'scoped', callerSessionId: callerSession.id, owners: [authUser] }
    }

    // 3. Regular coding / task session: match owning workspace user(s) by path roots.
    const candidatePaths = collectSessionCandidatePaths(store, namespace, callerSession)
    const matchedWorkspaceUsers = store.workspaceUsers
        .list(namespace)
        .filter((wsUser) => isOwnedByWorkspaceUser(candidatePaths, wsUser.paths))

    if (matchedWorkspaceUsers.length === 0) {
        // Fail closed for unclaimed/orphaned directories (e.g. a member removed a path later).
        return { mode: 'self-only', callerSessionId: callerSession.id }
    }

    const owners: AuthUser[] = []
    for (const wsUser of matchedWorkspaceUsers) {
        const authUser = dugongAuth.getUserById(wsUser.id)
        if (!authUser || authUser.namespace !== namespace) {
            return c.json({ error: 'Caller account is unavailable' }, 403)
        }
        owners.push(authUser)
    }

    // Only grant unrestricted admin scope when every matching owner is an admin;
    // when a member shares a subdirectory with an admin (scheme B), intersect scopes
    // so the shared-directory session cannot escalate to admin visibility.
    if (owners.every((owner) => owner.role === 'admin')) {
        return { mode: 'unrestricted' }
    }
    return { mode: 'scoped', callerSessionId: callerSession.id, owners }
}

function isTargetVisibleToOwner(target: Session, owner: AuthUser, store: Store): boolean {
    if (isSessionVisibleToUser(target, owner, store)) {
        return true
    }
    if (target.metadata?.role === 'assistant') {
        return false
    }
    const ownerTask = store.tasks.getOwnerBySession(target.id)
    if (ownerTask && ownerTask.namespace === owner.namespace) {
        return isTaskVisibleToUser(ownerTask, owner, store)
    }
    return false
}

function isTargetSessionVisibleToCaller(
    target: Session,
    scope: CliPeerCallerScope,
    store: Store,
    options?: { allowSelf?: boolean }
): boolean {
    if (scope.mode === 'unrestricted') {
        return true
    }
    if (scope.mode === 'self-only') {
        return Boolean(options?.allowSelf && target.id === scope.callerSessionId)
    }
    return scope.owners.every((owner) => isTargetVisibleToOwner(target, owner, store))
}

function rejectArchivedTask(c: Context<CliEnv>, store: Store, sessionId: string): Response | null {
    const task = store.tasks.getOwnerBySession(sessionId)
    if (!task || task.archivedAt === null) {
        return null
    }
    return c.json({
        error: 'Task is archived; unarchive before continuing this conversation',
        code: 'task_archived',
        taskId: task.id
    }, 409)
}

/**
 * CLI-plane peer session routes (`/cli/peers/sessions*`).
 *
 * Authenticates via `CLI_API_TOKEN[:namespace]` (`cliAuth`) so MCP tools
 * (`list_peers`, `inspect_peer`, `ping_peer`), `dugong ping-peer` / `inspect-peer`,
 * `dugong doctor --inline-media`, and inline-media helper scripts work without
 * exchanging `CLI_API_TOKEN` for a Web JWT at `POST /api/auth`.
 *
 * When Better Auth password login is enabled for the namespace and the request
 * carries `X-Dugong-Caller-Session-Id`, enforces the calling session's Better
 * Auth member isolation boundary.
 */
export function createCliPeerRoutes(options: {
    getSyncEngine: () => SyncEngine | null
    store: Store
    dugongAuth?: DugongAuth
}): Hono<CliEnv> {
    const { getSyncEngine, store, dugongAuth } = options
    const app = new Hono<CliEnv>()
    app.use('*', cliAuth)

    const requireTargetSession = (
        c: Context<CliEnv>,
        engine: SyncEngine,
        scope: CliPeerCallerScope,
        opts?: { allowSelf?: boolean; requireActive?: boolean; rejectArchivedTask?: boolean }
    ): { sessionId: string; session: Session } | Response => {
        const namespace = c.get('namespace')
        const rawId = c.req.param('id') ?? ''
        const access = engine.resolveSessionAccess(rawId, namespace)
        if (!access.ok) {
            const status = access.reason === 'access-denied' ? 403 : 404
            const error = access.reason === 'access-denied' ? 'Session access denied' : 'Session not found'
            return c.json({ error }, status)
        }
        if (!isTargetSessionVisibleToCaller(access.session, scope, store, { allowSelf: opts?.allowSelf })) {
            return c.json({ error: 'Session access denied' }, 403)
        }
        if (opts?.rejectArchivedTask) {
            const archived = rejectArchivedTask(c, store, access.sessionId)
            if (archived) {
                return archived
            }
        }
        if (opts?.requireActive && !access.session.active) {
            return c.json({ error: 'Session is inactive', code: 'session_inactive' }, 409)
        }
        return { sessionId: access.sessionId, session: access.session }
    }

    app.get('/peers/sessions', (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const scope = resolveCallerPeerScope(c, engine, store, dugongAuth)
        if (scope instanceof Response) {
            return scope
        }

        const namespace = c.get('namespace')
        const limitRaw = c.req.query('limit')
        const parsedLimit = limitRaw === undefined ? null : Number(limitRaw)
        const limit = parsedLimit !== null && Number.isFinite(parsedLimit)
            ? Math.min(500, Math.max(1, Math.floor(parsedLimit)))
            : null
        const order = c.req.query('order')

        const hiddenCorrectionTaskIds = store.taskCorrections.listCreatedTaskIds(namespace)
        const hiddenCorrectionSessionIds = new Set<string>()
        for (const taskId of hiddenCorrectionTaskIds) {
            const task = store.tasks.getByNamespace(taskId, namespace)
            if (task?.currentSessionId) hiddenCorrectionSessionIds.add(task.currentSessionId)
        }

        const getPendingCount = (s: Session) => s.agentState?.requests ? Object.keys(s.agentState.requests).length : 0

        let sessionRecords = engine.getSessionsByNamespace(namespace)
            .filter((session) => session.metadata?.role !== 'assistant')
            .filter((session) => !hiddenCorrectionSessionIds.has(session.id))
            .filter((session) => isTargetSessionVisibleToCaller(session, scope, store))
            .sort((a, b) => {
                if (order === 'updatedAt') {
                    return b.updatedAt - a.updatedAt
                }
                if (Boolean(a.globalPinned) !== Boolean(b.globalPinned)) {
                    return a.globalPinned ? -1 : 1
                }
                if (Boolean(a.pinned) !== Boolean(b.pinned)) {
                    return a.pinned ? -1 : 1
                }
                if (a.active !== b.active) {
                    return a.active ? -1 : 1
                }
                const aPending = getPendingCount(a)
                const bPending = getPendingCount(b)
                if (a.active && aPending !== bPending) {
                    return bPending - aPending
                }
                return b.updatedAt - a.updatedAt
            })

        if (limit !== null) {
            sessionRecords = sessionRecords.slice(0, limit)
        }

        return c.json({ sessions: sessionRecords.map((session) => toSessionSummary(session)) })
    })

    app.get('/peers/sessions/:id', (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const scope = resolveCallerPeerScope(c, engine, store, dugongAuth)
        if (scope instanceof Response) {
            return scope
        }

        const target = requireTargetSession(c, engine, scope, { allowSelf: true })
        if (target instanceof Response) {
            return target
        }

        const ownerTask = store.tasks.getOwnerBySession(target.sessionId)
        return c.json({
            session: target.session,
            ...(ownerTask && ownerTask.archivedAt !== null ? { archivedTaskId: ownerTask.id } : {})
        })
    })

    app.get('/peers/sessions/:id/messages', (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const scope = resolveCallerPeerScope(c, engine, store, dugongAuth)
        if (scope instanceof Response) {
            return scope
        }

        const target = requireTargetSession(c, engine, scope)
        if (target instanceof Response) {
            return target
        }

        const parsed = MessagesQuerySchema.safeParse(c.req.query())
        if (!parsed.success) {
            return c.json({ error: 'Invalid query', issues: parsed.error.flatten() }, 400)
        }

        const limit = parsed.data.limit ?? 50
        const before = parsed.data.beforeAt !== undefined && parsed.data.beforeSeq !== undefined
            ? { at: parsed.data.beforeAt, seq: parsed.data.beforeSeq }
            : null
        const after = parsed.data.afterAt !== undefined && parsed.data.afterSeq !== undefined
            ? { at: parsed.data.afterAt, seq: parsed.data.afterSeq }
            : null
        const until = parsed.data.untilAt !== undefined && parsed.data.untilSeq !== undefined
            ? { at: parsed.data.untilAt, seq: parsed.data.untilSeq }
            : null

        return c.json(engine.getMessagesPage(target.sessionId, {
            limit,
            before,
            after,
            until,
            epoch: parsed.data.epoch ?? null
        }))
    })

    app.post('/peers/sessions/:id/resume', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const scope = resolveCallerPeerScope(c, engine, store, dugongAuth)
        if (scope instanceof Response) {
            return scope
        }

        const target = requireTargetSession(c, engine, scope, { rejectArchivedTask: true })
        if (target instanceof Response) {
            return target
        }

        const body = await c.req.json().catch(() => null)
        const parsed = body ? ResumeSessionRequestSchema.safeParse(body) : { success: true as const, data: {} }
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const { permissionMode } = parsed.data
        if (permissionMode !== undefined) {
            const flavor = target.session.metadata?.flavor ?? 'claude'
            if (!isPermissionModeAllowedForFlavor(permissionMode, flavor)) {
                return c.json({ error: 'Invalid permission mode for session flavor' }, 400)
            }
        }

        const result = await engine.resumeSession(
            target.sessionId,
            c.get('namespace'),
            permissionMode !== undefined ? { permissionMode } : undefined
        )
        if (result.type === 'error') {
            const status = result.code === 'no_machine_online' ? 503
                : result.code === 'access_denied' ? 403
                    : result.code === 'session_not_found' ? 404
                        : result.code === 'resume_unavailable' ? 409
                            : 500
            return c.json({ error: result.message, code: result.code }, status)
        }

        return c.json({ type: 'success', sessionId: result.sessionId })
    })

    app.post('/peers/sessions/:id/messages', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const scope = resolveCallerPeerScope(c, engine, store, dugongAuth)
        if (scope instanceof Response) {
            return scope
        }

        const target = requireTargetSession(c, engine, scope, { requireActive: true, rejectArchivedTask: true })
        if (target instanceof Response) {
            return target
        }

        const body = await c.req.json().catch(() => null)
        const parsed = SendMessageRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        if (!parsed.data.text && (!parsed.data.attachments || parsed.data.attachments.length === 0)) {
            return c.json({ error: 'Message requires text or attachments' }, 400)
        }

        await engine.sendMessage(target.sessionId, {
            text: parsed.data.text,
            localId: parsed.data.localId,
            attachments: parsed.data.attachments,
            sentFrom: 'webapp',
            scheduledAt: parsed.data.scheduledAt,
            deliveryMode: parsed.data.deliveryMode
        })
        return c.json({ ok: true })
    })

    return app
}
