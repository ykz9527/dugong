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
}
