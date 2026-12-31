import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'

import {
    WORKSPACE_USER_PREFERENCES_MAX_BYTES,
    WorkspaceUserPreferencesSchema,
    mergeRecentWorkdirs,
    normalizeRecentWorkdirs,
    normalizeWorkspacePath,
    type UpdateWorkspaceUserPreferencesRequest,
    type WorkspaceUserPreferences
} from '@hapi/protocol'
import type { StoredWorkspaceUser } from './types'
import { safeJsonParse } from './json'

export const WORKSPACE_USER_PREFERENCES_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS workspace_user_preferences (
        workspace_user_id TEXT PRIMARY KEY REFERENCES workspace_users(id) ON DELETE CASCADE,
        namespace TEXT NOT NULL,
        data_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_user_preferences_namespace
        ON workspace_user_preferences(namespace);
`

export class WorkspaceUserPreferencesTooLargeError extends Error {
    constructor(maxBytes: number) {
        super(`Preferences payload exceeds maximum size of ${maxBytes} bytes`)
        this.name = 'WorkspaceUserPreferencesTooLargeError'
    }
}

export type StoredWorkspaceUserPreferences = {
    workspaceUserId: string
    preferences: WorkspaceUserPreferences
    updatedAt: number
}

/**
 * Workspace user storage (schema v28).
 *
 * One row per person sharing a namespace, holding the root directories that
 * mark their work as theirs. Namespace-scoped like everything else a route can
 * reach: two namespaces may both have an "Alice" and they are not the same
 * Alice.
 *
 * `paths` is a JSON array rather than a child table. It is read whole on every
 * request, written whole on every edit, and never joined against - a second
 * table would buy nothing but a join.
 */

type DbWorkspaceUserRow = {
    id: string
    namespace: string
    name: string
    paths: string
    created_at: number
    updated_at: number
}

function toStoredWorkspaceUser(row: DbWorkspaceUserRow): StoredWorkspaceUser {
    const parsed = safeJsonParse(row.paths)
    // A row whose paths no longer parse owns nothing rather than everything:
    // the failure mode of guessing wrong here is showing a person somebody
    // else's work, which is the one thing this feature exists to prevent.
    const paths = Array.isArray(parsed)
        ? parsed.filter((entry): entry is string => typeof entry === 'string')
        : []
    return {
        id: row.id,
        namespace: row.namespace,
        name: row.name,
        paths,
        createdAt: row.created_at,
        updatedAt: row.updated_at
    }
}

/** Drop blanks, normalize, de-duplicate. Order is the operator's, kept as-is. */
function sanitizeWorkspacePaths(paths: readonly string[]): string[] {
    const seen = new Set<string>()
    const result: string[] = []
    for (const raw of paths) {
        const normalized = normalizeWorkspacePath(raw)
        if (!normalized || seen.has(normalized)) continue
        seen.add(normalized)
        result.push(normalized)
    }
    return result
}

export function listWorkspaceUsers(db: Database, namespace: string): StoredWorkspaceUser[] {
    const rows = db.prepare(
        'SELECT * FROM workspace_users WHERE namespace = ? ORDER BY name COLLATE NOCASE ASC, created_at ASC'
    ).all(namespace) as DbWorkspaceUserRow[]
    return rows.map(toStoredWorkspaceUser)
}

export function listAllWorkspaceUsers(db: Database): StoredWorkspaceUser[] {
    const rows = db.prepare(
        'SELECT * FROM workspace_users ORDER BY namespace ASC, name COLLATE NOCASE ASC, created_at ASC'
    ).all() as DbWorkspaceUserRow[]
    return rows.map(toStoredWorkspaceUser)
}

export function getWorkspaceUser(db: Database, id: string, namespace: string): StoredWorkspaceUser | null {
    const row = db.prepare(
        'SELECT * FROM workspace_users WHERE id = ? AND namespace = ? LIMIT 1'
    ).get(id, namespace) as DbWorkspaceUserRow | undefined
    return row ? toStoredWorkspaceUser(row) : null
}

export function createWorkspaceUser(
    db: Database,
    input: { id?: string; namespace: string; name: string; paths: readonly string[] }
): StoredWorkspaceUser {
    const now = Date.now()
    const row: DbWorkspaceUserRow = {
        id: input.id ?? randomUUID(),
        namespace: input.namespace,
        name: input.name.trim(),
        paths: JSON.stringify(sanitizeWorkspacePaths(input.paths)),
        created_at: now,
        updated_at: now
    }
    db.prepare(`
        INSERT INTO workspace_users (id, namespace, name, paths, created_at, updated_at)
        VALUES (@id, @namespace, @name, @paths, @created_at, @updated_at)
    `).run(row)
    return toStoredWorkspaceUser(row)
}

export function updateWorkspaceUser(
    db: Database,
    id: string,
    namespace: string,
    patch: { name?: string; paths?: readonly string[] }
): StoredWorkspaceUser | null {
    const existing = getWorkspaceUser(db, id, namespace)
    if (!existing) return null

    const name = patch.name === undefined ? existing.name : patch.name.trim()
    const paths = patch.paths === undefined ? existing.paths : sanitizeWorkspacePaths(patch.paths)
    const updatedAt = Date.now()
    db.prepare(`
        UPDATE workspace_users
        SET name = @name, paths = @paths, updated_at = @updated_at
        WHERE id = @id AND namespace = @namespace
    `).run({ id, namespace, name, paths: JSON.stringify(paths), updated_at: updatedAt })

    return { ...existing, name, paths, updatedAt }
}

export function deleteWorkspaceUser(db: Database, id: string, namespace: string): boolean {
    const result = db.prepare(
        'DELETE FROM workspace_users WHERE id = ? AND namespace = ?'
    ).run(id, namespace)
    return result.changes > 0
}

type DbWorkspaceUserPreferencesRow = {
    workspace_user_id: string
    namespace: string
    data_json: string
    updated_at: number
}

function normalizePreferencesObject(raw: unknown): WorkspaceUserPreferences {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return {}
    }
    const parsed = WorkspaceUserPreferencesSchema.safeParse(raw)
    if (!parsed.success) {
        return {}
    }
    const data: WorkspaceUserPreferences = { ...parsed.data }
    if (data.recentWorkdirs !== undefined) {
        data.recentWorkdirs = normalizeRecentWorkdirs(data.recentWorkdirs)
    }
    if (data.acknowledgedFues !== undefined) {
        const seen = new Set<string>()
        const deduped: string[] = []
        for (const item of data.acknowledgedFues) {
            const trimmed = item.trim()
            if (!trimmed || seen.has(trimmed)) continue
            seen.add(trimmed)
            deduped.push(trimmed)
            if (deduped.length >= 200) break
        }
        data.acknowledgedFues = deduped
    }
    return data
}

export function getWorkspaceUserPreferences(
    db: Database,
    workspaceUserId: string,
    namespace: string
): StoredWorkspaceUserPreferences | null {
    const user = getWorkspaceUser(db, workspaceUserId, namespace)
    if (!user) return null

    const row = db.prepare(
        'SELECT workspace_user_id, namespace, data_json, updated_at FROM workspace_user_preferences WHERE workspace_user_id = ? AND namespace = ? LIMIT 1'
    ).get(workspaceUserId, namespace) as DbWorkspaceUserPreferencesRow | undefined

    if (!row) {
        return { workspaceUserId, preferences: {}, updatedAt: 0 }
    }

    return {
        workspaceUserId,
        preferences: normalizePreferencesObject(safeJsonParse(row.data_json)),
        updatedAt: row.updated_at
    }
}

export function patchWorkspaceUserPreferences(
    db: Database,
    workspaceUserId: string,
    namespace: string,
    patch: UpdateWorkspaceUserPreferencesRequest
): StoredWorkspaceUserPreferences | null {
    return db.transaction(() => {
        const existing = getWorkspaceUserPreferences(db, workspaceUserId, namespace)
        if (!existing) return null

        const merged: Record<string, unknown> = { ...existing.preferences }
        for (const [key, value] of Object.entries(patch)) {
            if (value === undefined) continue
            merged[key] = value
        }

        if (patch.recentWorkdirs !== undefined) {
            merged.recentWorkdirs = normalizeRecentWorkdirs(patch.recentWorkdirs)
        } else if (typeof patch.lastWorkdir === 'string' && patch.lastWorkdir.trim().length > 0) {
            merged.recentWorkdirs = mergeRecentWorkdirs(
                Array.isArray(merged.recentWorkdirs) ? (merged.recentWorkdirs as string[]) : undefined,
                patch.lastWorkdir
            )
        }

        const normalized = normalizePreferencesObject(merged)
        const serialized = JSON.stringify(normalized)
        if (Buffer.byteLength(serialized, 'utf8') > WORKSPACE_USER_PREFERENCES_MAX_BYTES) {
            throw new WorkspaceUserPreferencesTooLargeError(WORKSPACE_USER_PREFERENCES_MAX_BYTES)
        }

        const updatedAt = Date.now()
        db.prepare(`
            INSERT INTO workspace_user_preferences (workspace_user_id, namespace, data_json, updated_at)
            VALUES (@workspace_user_id, @namespace, @data_json, @updated_at)
            ON CONFLICT(workspace_user_id) DO UPDATE SET
                namespace = excluded.namespace,
                data_json = excluded.data_json,
                updated_at = excluded.updated_at
        `).run({
            workspace_user_id: workspaceUserId,
            namespace,
            data_json: serialized,
            updated_at: updatedAt
        })

        return {
            workspaceUserId,
            preferences: normalized,
            updatedAt
        }
    })()
}
