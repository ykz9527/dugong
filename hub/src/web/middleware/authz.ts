import { isOwnedByWorkspaceUser, type AuthUser } from '@hapi/protocol'
import type { Context } from 'hono'
import { GIT_HOST_OWNER_NAMESPACE } from '../../gitHost'
import type { Store, StoredTask } from '../../store'
import type { Session } from '../../sync/syncEngine'
import type { WebAppEnv } from './auth'

/** Returns the authenticated Better Auth user, or null in legacy/test JWT mode. */
export function getAuthUser(c: Context<WebAppEnv>): AuthUser | null {
    return c.get('authUser') ?? null
}

/**
 * Unified admin check:
 * - When Better Auth user is present: strictly `authUser.role === 'admin'`.
 * - In legacy/unit-test JWT mode (no Better Auth user): falls back to
 *   `namespace === 'default'` to preserve existing route tests.
 */
export function isHubAdmin(c: Context<WebAppEnv>): boolean {
    const authUser = getAuthUser(c)
    if (authUser) {
        return authUser.role === 'admin'
    }
    return c.get('namespace') === GIT_HOST_OWNER_NAMESPACE
}

/** Returns a 403 Response if the caller is not a hub admin; otherwise null. */
export function requireAdmin(
    c: Context<WebAppEnv>,
    errorMessage = 'Admin access is required'
): Response | null {
    if (!isHubAdmin(c)) {
        return c.json({ error: errorMessage }, 403)
    }
    return null
}

/** True when the caller is a logged-in non-admin member locked to their own workspace scope. */
export function isLockedMember(c: Context<WebAppEnv>): boolean {
    const authUser = getAuthUser(c)
    return authUser !== null && authUser.role !== 'admin'
}

/**
 * Resolve the effective workspaceUserId for a request:
 * - Admins / legacy callers may supply any `requestedId` (or omit it).
 * - Non-admin members are locked to their own `authUser.workspaceUserId`:
 *   if `strict` is true and they explicitly pass a different id, returns 403.
 */
export function resolveCallerWorkspaceUserId(
    c: Context<WebAppEnv>,
    requestedId: string | null | undefined,
    options?: { strict?: boolean }
): string | null | Response {
    const authUser = getAuthUser(c)
    const trimmed = requestedId?.trim() || null
    if (!authUser || authUser.role === 'admin') {
        return trimmed
    }
    if (options?.strict && trimmed && trimmed !== authUser.workspaceUserId) {
        return c.json({ error: 'Access denied' }, 403)
    }
    return authUser.workspaceUserId
}

/**
 * Return the workspace path roots a member is permitted to access, or `null`
 * if the caller is an admin / legacy JWT caller (unrestricted within namespace).
 */
export function getMemberAllowedRoots(c: Context<WebAppEnv>, store: Store): readonly string[] | null {
    const authUser = getAuthUser(c)
    if (!authUser || authUser.role === 'admin') {
        return null
    }
    const row = store.workspaceUsers.get(authUser.workspaceUserId, authUser.namespace)
    return row?.paths ?? []
}

/** Check whether a logged-in non-admin member is allowed to access `session`. */
export function isSessionVisibleToUser(
    session: Session,
    authUser: AuthUser | null,
    store: Store
): boolean {
    if (!authUser) {
        return true
    }
    if (session.namespace && session.namespace !== authUser.namespace) {
        return false
    }
    if (authUser.role === 'admin') {
        return true
    }
    const metadata = session.metadata
    if (metadata?.role === 'assistant') {
        return metadata.workspaceUserId === authUser.workspaceUserId
    }
    const row = store.workspaceUsers.get(authUser.workspaceUserId, authUser.namespace)
    const roots = row?.paths ?? []
    return isOwnedByWorkspaceUser(
        [metadata?.path, metadata?.worktree?.basePath, metadata?.worktree?.worktreePath],
        roots
    )
}

export function assertSessionAccess(
    c: Context<WebAppEnv>,
    store: Store | undefined,
    session: Session
): Response | null {
    const authUser = getAuthUser(c)
    if (!authUser || authUser.role === 'admin' || !store) {
        return null
    }
    if (!isSessionVisibleToUser(session, authUser, store)) {
        return c.json({ error: 'Session access denied' }, 403)
    }
    return null
}

/** Check whether a logged-in non-admin member is allowed to access `task`. */
export function isTaskVisibleToUser(
    task: Pick<StoredTask, 'workdir' | 'worktreePath'>,
    authUser: AuthUser | null,
    store: Store
): boolean {
    if (!authUser || authUser.role === 'admin') {
        return true
    }
    const row = store.workspaceUsers.get(authUser.workspaceUserId, authUser.namespace)
    const roots = row?.paths ?? []
    return isOwnedByWorkspaceUser([task.workdir, task.worktreePath], roots)
}

export function assertTaskAccess(
    c: Context<WebAppEnv>,
    store: Store,
    task: Pick<StoredTask, 'workdir' | 'worktreePath'>
): Response | null {
    const authUser = getAuthUser(c)
    if (!authUser || authUser.role === 'admin') {
        return null
    }
    if (!isTaskVisibleToUser(task, authUser, store)) {
        return c.json({ error: 'Task access denied' }, 403)
    }
    return null
}

/** Ensure a member cannot create tasks, spawn sessions, or browse directories outside their assigned roots. */
export function assertWorkdirAccess(
    c: Context<WebAppEnv>,
    store: Store,
    workdir: string | null | undefined
): Response | null {
    const roots = getMemberAllowedRoots(c, store)
    if (roots === null) {
        return null
    }
    if (!workdir || !isOwnedByWorkspaceUser([workdir], roots)) {
        return c.json({ error: 'Directory is outside your assigned workspace paths' }, 403)
    }
    return null
}
