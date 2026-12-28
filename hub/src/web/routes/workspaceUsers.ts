import {
    CreateWorkspaceUserRequestSchema,
    UpdateWorkspaceUserPreferencesRequestSchema,
    UpdateWorkspaceUserRequestSchema,
    isOwnedByWorkspaceUser,
    normalizeWorkspacePath,
    type WorkspaceUser,
    type WorkspaceUserListResponse,
    type WorkspaceUserPreferencesResponse,
    type WorkspaceUserResponse
} from '@hapi/protocol'
import { Hono, type Context } from 'hono'
import type { DugongAuth } from '../../auth'
import type { Pilot } from '../../pilot'
import {
    WorkspaceUserPreferencesTooLargeError,
    type Store,
    type StoredWorkspaceUser
} from '../../store'
import type { SyncEngine, SyncEvent } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { getAuthUser, requireAdmin } from '../middleware/authz'

/**
 * Workspace users: who works out of which directories.
 *
 * A view-scoping list, not an account system — there is no login here and no
 * password. Anyone already authenticated into the namespace may read and edit
 * the whole list, because the point is to let a shared hub say "these cards
 * are Kai's, those are Ming's", not to keep the two apart by force.
 */

function isForbiddenMemberSelfPath(rawPath: string): boolean {
    const trimmed = rawPath.trim()
    if (!trimmed) return true
    // Explicitly reject parent-directory traversal segments before normalization
    if (/(^|[\\/])\.\.([\\/]|$)/.test(trimmed)) return true
    const normalized = normalizeWorkspacePath(trimmed)
    if (!normalized) return true
    // Reject filesystem root (`/`), Windows drive roots (`C:`, `C:/`), and relative paths
    if (normalized === '/' || /^[a-zA-Z]:\/?$/.test(normalized)) {
        return true
    }
    return !normalized.startsWith('/') && !/^[a-zA-Z]:\//.test(normalized)
}

export function createWorkspaceUserRoutes(
    store: Store,
    pilot: Pilot,
    onDeleted?: (namespace: string, workspaceUserId: string) => void | Promise<void>,
    dugongAuth?: DugongAuth,
    getSyncEngine?: () => SyncEngine | null,
    publish?: (event: SyncEvent) => void
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    const checkPreferencesAccess = (c: Context<WebAppEnv>, targetId: string): Response | null => {
        const authUser = getAuthUser(c)
        if (authUser && authUser.role !== 'admin' && targetId !== authUser.workspaceUserId) {
            return c.json({ error: 'Only administrators can access other users\' preferences' }, 403)
        }
        return null
    }

    const toWorkspaceUser = (row: StoredWorkspaceUser): WorkspaceUser => ({
        id: row.id,
        namespace: row.namespace,
        name: row.name,
        paths: row.paths,
        pilot: pilot.includesUser(row),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt
    })

    app.get('/workspace-users', (c) => {
        const authUser = getAuthUser(c)
        const namespace = c.get('namespace')
        if (authUser && authUser.role !== 'admin') {
            const self = store.workspaceUsers.get(authUser.workspaceUserId, namespace)
            const response: WorkspaceUserListResponse = { workspaceUsers: self ? [toWorkspaceUser(self)] : [] }
            return c.json(response)
        }
        const rows = store.workspaceUsers.list(namespace)
        const response: WorkspaceUserListResponse = { workspaceUsers: rows.map(toWorkspaceUser) }
        return c.json(response)
    })

    app.post('/workspace-users', async (c) => {
        const denied = requireAdmin(c, 'Only administrators can create workspace users')
        if (denied) return denied

        const body = await c.req.json().catch(() => null)
        const parsed = CreateWorkspaceUserRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }

        const row = store.workspaceUsers.create({
            namespace: c.get('namespace'),
            name: parsed.data.name,
            paths: parsed.data.paths
        })
        dugongAuth?.ensureAuthUserForWorkspaceUser(row)
        const response: WorkspaceUserResponse = { workspaceUser: toWorkspaceUser(row) }
        return c.json(response, 201)
    })

    app.patch('/workspace-users/:id', async (c) => {
        const authUser = getAuthUser(c)
        const targetId = c.req.param('id') ?? ''
        const isMemberSelfEdit = Boolean(authUser && authUser.role !== 'admin')

        if (isMemberSelfEdit) {
            if (targetId !== authUser!.workspaceUserId) {
                return c.json({ error: 'Only administrators can update other users' }, 403)
            }
        } else {
            const denied = requireAdmin(c, 'Only administrators can update workspace users')
            if (denied) return denied
        }

        const body = await c.req.json().catch(() => null)
        const parsed = UpdateWorkspaceUserRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }

        if (isMemberSelfEdit && parsed.data.name !== undefined) {
            return c.json({ error: 'Only administrators can change account names' }, 403)
        }
        if (isMemberSelfEdit && parsed.data.paths?.some(isForbiddenMemberSelfPath)) {
            return c.json({ error: 'Workspace paths must be absolute subdirectories without ".." segments' }, 400)
        }
        if (isMemberSelfEdit && parsed.data.paths !== undefined) {
            const engine = getSyncEngine?.()
            const machines = engine?.getMachinesByNamespace(c.get('namespace')) ?? []
            // When every registered machine in the namespace declares workspaceRoots,
            // keep newly added member paths inside the union of those runner fences
            // while still allowing members to keep/remove paths already on their account.
            if (machines.length > 0 && machines.every((machine) => (machine.metadata?.workspaceRoots?.length ?? 0) > 0)) {
                const allowedMachineRoots = machines.flatMap((machine) => machine.metadata?.workspaceRoots ?? [])
                const existingPaths = new Set(
                    (store.workspaceUsers.get(targetId, c.get('namespace'))?.paths ?? []).map(normalizeWorkspacePath)
                )
                const outsideFence = parsed.data.paths.some((rawPath) => {
                    const normalized = normalizeWorkspacePath(rawPath)
                    return !existingPaths.has(normalized) && !isOwnedByWorkspaceUser([normalized], allowedMachineRoots)
                })
                if (outsideFence) {
                    return c.json({ error: 'Workspace paths must stay within configured machine workspace roots' }, 403)
                }
            }
        }

        const patch = isMemberSelfEdit
            ? { ...(parsed.data.paths !== undefined ? { paths: parsed.data.paths } : {}) }
            : parsed.data

        const row = store.workspaceUsers.update(
            targetId,
            c.get('namespace'),
            patch
        )
        if (!row) {
            return c.json({ error: 'Workspace user not found' }, 404)
        }
        dugongAuth?.ensureAuthUserForWorkspaceUser(row)
        const response: WorkspaceUserResponse = { workspaceUser: toWorkspaceUser(row) }
        return c.json(response)
    })

    app.delete('/workspace-users/:id', async (c) => {
        const denied = requireAdmin(c, 'Only administrators can delete workspace users')
        if (denied) return denied

        const targetId = c.req.param('id') ?? ''
        const namespace = c.get('namespace')
        await onDeleted?.(namespace, targetId)
        const removed = store.workspaceUsers.delete(targetId, namespace)
        if (!removed) {
            return c.json({ error: 'Workspace user not found' }, 404)
        }
        dugongAuth?.removeAuthUserIfPresent(targetId)
        return c.json({ ok: true })
    })

    app.get('/workspace-users/:id/preferences', (c) => {
        const targetId = c.req.param('id') ?? ''
        const denied = checkPreferencesAccess(c, targetId)
        if (denied) return denied

        const namespace = c.get('namespace')
        const record = store.workspaceUsers.getPreferences(targetId, namespace)
        if (!record) {
            return c.json({ error: 'Workspace user not found' }, 404)
        }

        const response: WorkspaceUserPreferencesResponse = {
            workspaceUserId: record.workspaceUserId,
            preferences: record.preferences,
            updatedAt: record.updatedAt
        }
        return c.json(response)
    })

    app.patch('/workspace-users/:id/preferences', async (c) => {
        const targetId = c.req.param('id') ?? ''
        const denied = checkPreferencesAccess(c, targetId)
        if (denied) return denied

        const body = await c.req.json().catch(() => null)
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return c.json({ error: 'Invalid preferences payload' }, 400)
        }
        const parsed = UpdateWorkspaceUserPreferencesRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }

        const namespace = c.get('namespace')
        try {
            const record = store.workspaceUsers.patchPreferences(targetId, namespace, parsed.data)
            if (!record) {
                return c.json({ error: 'Workspace user not found' }, 404)
            }

            publish?.({
                type: 'workspace-user-preferences-updated',
                namespace,
                workspaceUserId: targetId
            })

            const response: WorkspaceUserPreferencesResponse = {
                workspaceUserId: record.workspaceUserId,
                preferences: record.preferences,
                updatedAt: record.updatedAt
            }
            return c.json(response)
        } catch (error) {
            if (error instanceof WorkspaceUserPreferencesTooLargeError) {
                return c.json({ error: error.message }, 400)
            }
            throw error
        }
    })

    return app
}
