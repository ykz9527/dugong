import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import type { CorrectionTarget } from '@hapi/protocol'

/**
 * Correction / lesson ledger (schema v46, F7 + F12).
 *
 * Records every applied lesson from `POST /api/corrections/apply` so pilot
 * users can track how many lessons landed in durable repo artifacts
 * (`lint`, `rule`, `skill`) vs personal/repo `memory`, and whether
 * spawned learning PR cards were merged.
 */
export const TASK_CORRECTION_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS task_corrections (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL DEFAULT 'default',
        workspace_user_id TEXT NOT NULL REFERENCES workspace_users(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        source_task_id TEXT,
        workdir TEXT,
        target TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        target_label TEXT,
        created_task_id TEXT,
        created_memory_id TEXT,
        created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_corrections_user_created
        ON task_corrections(namespace, workspace_user_id, created_at DESC);
`

export type StoredTaskCorrection = {
    id: string
    namespace: string
    workspaceUserId: string
    sessionId: string
    sourceTaskId: string | null
    workdir: string | null
    target: CorrectionTarget
    title: string
    description: string
    targetLabel: string | null
    createdTaskId: string | null
    createdMemoryId: string | null
    createdAt: number
}

type DbTaskCorrectionRow = {
    id: string
    namespace: string
    workspace_user_id: string
    session_id: string
    source_task_id: string | null
    workdir: string | null
    target: string
    title: string
    description: string
    target_label: string | null
    created_task_id: string | null
    created_memory_id: string | null
    created_at: number
}

function normalizeTarget(raw: string): CorrectionTarget {
    if (raw === 'lint' || raw === 'rule' || raw === 'skill' || raw === 'memory') {
        return raw
    }
    return 'memory'
}

function toStoredTaskCorrection(row: DbTaskCorrectionRow): StoredTaskCorrection {
    return {
        id: row.id,
        namespace: row.namespace,
        workspaceUserId: row.workspace_user_id,
        sessionId: row.session_id,
        sourceTaskId: row.source_task_id,
        workdir: row.workdir,
        target: normalizeTarget(row.target),
        title: row.title,
        description: row.description,
        targetLabel: row.target_label,
        createdTaskId: row.created_task_id,
        createdMemoryId: row.created_memory_id,
        createdAt: row.created_at
    }
}

export class TaskCorrectionStore {
    constructor(private readonly db: Database) {}

    record(input: {
        namespace: string
        workspaceUserId: string
        sessionId: string
        sourceTaskId?: string | null
        workdir?: string | null
        target: CorrectionTarget
        title: string
        description: string
        targetLabel?: string | null
        createdTaskId?: string | null
        createdMemoryId?: string | null
        createdAt?: number
    }): StoredTaskCorrection {
        const id = randomUUID()
        const createdAt = input.createdAt ?? Date.now()
        this.db.prepare(`
            INSERT INTO task_corrections (
                id, namespace, workspace_user_id, session_id, source_task_id, workdir,
                target, title, description, target_label, created_task_id, created_memory_id, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            id,
            input.namespace,
            input.workspaceUserId,
            input.sessionId,
            input.sourceTaskId ?? null,
            input.workdir ?? null,
            input.target,
            input.title,
            input.description,
            input.targetLabel ?? null,
            input.createdTaskId ?? null,
            input.createdMemoryId ?? null,
            createdAt
        )
        return {
            id,
            namespace: input.namespace,
            workspaceUserId: input.workspaceUserId,
            sessionId: input.sessionId,
            sourceTaskId: input.sourceTaskId ?? null,
            workdir: input.workdir ?? null,
            target: input.target,
            title: input.title,
            description: input.description,
            targetLabel: input.targetLabel ?? null,
            createdTaskId: input.createdTaskId ?? null,
            createdMemoryId: input.createdMemoryId ?? null,
            createdAt
        }
    }

    listForUser(
        namespace: string,
        workspaceUserId: string,
        options?: { since?: number | null; limit?: number }
    ): StoredTaskCorrection[] {
        const since = options?.since ?? null
        const limit = options?.limit
        if (limit !== undefined) {
            const rows = since !== null
                ? this.db.prepare(`
                    SELECT * FROM task_corrections
                    WHERE namespace = ? AND workspace_user_id = ? AND created_at >= ?
                    ORDER BY created_at DESC, rowid DESC
                    LIMIT ?
                `).all(namespace, workspaceUserId, since, limit) as DbTaskCorrectionRow[]
                : this.db.prepare(`
                    SELECT * FROM task_corrections
                    WHERE namespace = ? AND workspace_user_id = ?
                    ORDER BY created_at DESC, rowid DESC
                    LIMIT ?
                `).all(namespace, workspaceUserId, limit) as DbTaskCorrectionRow[]
            return rows.map(toStoredTaskCorrection)
        }
        const rows = since !== null
            ? this.db.prepare(`
                SELECT * FROM task_corrections
                WHERE namespace = ? AND workspace_user_id = ? AND created_at >= ?
                ORDER BY created_at DESC, rowid DESC
            `).all(namespace, workspaceUserId, since) as DbTaskCorrectionRow[]
            : this.db.prepare(`
                SELECT * FROM task_corrections
                WHERE namespace = ? AND workspace_user_id = ?
                ORDER BY created_at DESC, rowid DESC
            `).all(namespace, workspaceUserId) as DbTaskCorrectionRow[]
        return rows.map(toStoredTaskCorrection)
    }

    /** Task IDs spawned as background lesson/PR tasks (hidden from the main task sidebar). */
    listCreatedTaskIds(namespace: string): Set<string> {
        const rows = this.db.prepare(`
            SELECT created_task_id
            FROM task_corrections
            WHERE namespace = ? AND created_task_id IS NOT NULL
        `).all(namespace) as Array<{ created_task_id: string }>
        return new Set(rows.map((row) => row.created_task_id))
    }

    /** Remove ledger rows linked to a deleted memory (e.g. when undoing an auto-saved correction). */
    deleteByCreatedMemoryId(memoryId: string, namespace: string): boolean {
        const result = this.db.prepare(`
            DELETE FROM task_corrections
            WHERE namespace = ? AND created_memory_id = ?
        `).run(namespace, memoryId)
        return result.changes > 0
    }
}
