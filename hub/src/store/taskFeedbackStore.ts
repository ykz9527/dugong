import type { Database } from 'bun:sqlite'

/**
 * Which automatic feedback a card has already been sent (schema v39).
 *
 * One row per (card, key), the key naming what was reported and on which
 * commit: `ci:<sha>`, `conflict:<sha>`, `review:<sha>`. Kept in the database
 * rather than in memory so a hub restart does not tell an agent about the same
 * red build twice; a key is only written once the message was delivered.
 */
export const TASK_FEEDBACK_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS task_feedback (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, key)
    );
`

export type StoredTaskFeedback = {
    taskId: string
    key: string
    createdAt: number
}

export class TaskFeedbackStore {
    private readonly db: Database

    constructor(db: Database) {
        this.db = db
    }

    has(taskId: string, key: string): boolean {
        return Boolean(this.db.prepare('SELECT 1 FROM task_feedback WHERE task_id = ? AND key = ?').get(taskId, key))
    }

    record(taskId: string, key: string, now: number = Date.now()): void {
        this.db.prepare('INSERT OR IGNORE INTO task_feedback (task_id, key, created_at) VALUES (?, ?, ?)').run(taskId, key, now)
    }

    /** Keys starting with `prefix`, e.g. every red build since the last green one. */
    count(taskId: string, prefix: string): number {
        const row = this.db.prepare(
            "SELECT COUNT(*) AS n FROM task_feedback WHERE task_id = ? AND substr(key, 1, length(?)) = ?"
        ).get(taskId, prefix, prefix) as { n: number }
        return row.n
    }

    clear(taskId: string, prefix: string): void {
        this.db.prepare('DELETE FROM task_feedback WHERE task_id = ? AND substr(key, 1, length(?)) = ?').run(taskId, prefix, prefix)
    }

    /** Batch lookup of recorded feedback keys for a set of tasks. */
    listByTaskIds(taskIds: readonly string[], options?: { since?: number | null }): StoredTaskFeedback[] {
        if (taskIds.length === 0) return []
        const since = options?.since ?? null
        const results: StoredTaskFeedback[] = []
        const CHUNK = 400
        for (let i = 0; i < taskIds.length; i += CHUNK) {
            const slice = taskIds.slice(i, i + CHUNK)
            const placeholders = slice.map(() => '?').join(', ')
            const rows = since !== null
                ? this.db.prepare(`
                    SELECT task_id, key, created_at FROM task_feedback
                    WHERE task_id IN (${placeholders}) AND created_at >= ?
                    ORDER BY created_at DESC
                `).all(...slice, since) as Array<{ task_id: string; key: string; created_at: number }>
                : this.db.prepare(`
                    SELECT task_id, key, created_at FROM task_feedback
                    WHERE task_id IN (${placeholders})
                    ORDER BY created_at DESC
                `).all(...slice) as Array<{ task_id: string; key: string; created_at: number }>
            for (const row of rows) {
                results.push({ taskId: row.task_id, key: row.key, createdAt: row.created_at })
            }
        }
        return results
    }
}
