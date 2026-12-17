import type { Database } from 'bun:sqlite'
import { TaskAutoReviewFindingSchema, type TaskAutoReview } from '@hapi/protocol'
import { z } from 'zod'

/**
 * Automatic reviews of pilot cards' PRs (schema v41), one per (card, head
 * commit): the primary key is what makes "the same commit is reviewed once"
 * hold across hub restarts.
 */
export const TASK_AUTO_REVIEW_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS task_auto_reviews (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        head_sha TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        model TEXT NOT NULL,
        outcome TEXT NOT NULL,
        summary TEXT,
        findings TEXT NOT NULL,
        error TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, head_sha)
    );
`

type Row = {
    task_id: string
    head_sha: string
    pr_number: number
    model: string
    outcome: string
    summary: string | null
    findings: string
    error: string | null
    created_at: number
}

const FindingsSchema = z.array(TaskAutoReviewFindingSchema)

function fromRow(row: Row): TaskAutoReview {
    let findings: TaskAutoReview['findings'] = []
    try {
        const parsed = FindingsSchema.safeParse(JSON.parse(row.findings))
        if (parsed.success) findings = parsed.data
    } catch {
        // Unreadable findings: show the review without them.
    }
    return {
        taskId: row.task_id,
        headSha: row.head_sha,
        prNumber: row.pr_number,
        model: row.model,
        outcome: row.outcome === 'failed' ? 'failed' : 'ok',
        summary: row.summary,
        findings,
        error: row.error,
        createdAt: row.created_at
    }
}

export class TaskAutoReviewStore {
    private readonly db: Database

    constructor(db: Database) {
        this.db = db
    }

    get(taskId: string, headSha: string): TaskAutoReview | null {
        const row = this.db.prepare('SELECT * FROM task_auto_reviews WHERE task_id = ? AND head_sha = ?').get(taskId, headSha) as Row | null
        return row ? fromRow(row) : null
    }

    /** Newest first. */
    list(taskId: string): TaskAutoReview[] {
        const rows = this.db.prepare('SELECT * FROM task_auto_reviews WHERE task_id = ? ORDER BY created_at DESC').all(taskId) as Row[]
        return rows.map(fromRow)
    }

    /** Batch lookup of all auto-reviews for a set of tasks, optionally since `createdAt >= since`. */
    listByTaskIds(taskIds: readonly string[], options?: { since?: number | null }): TaskAutoReview[] {
        if (taskIds.length === 0) return []
        const since = options?.since ?? null
        const results: TaskAutoReview[] = []
        const CHUNK = 400
        for (let i = 0; i < taskIds.length; i += CHUNK) {
            const slice = taskIds.slice(i, i + CHUNK)
            const placeholders = slice.map(() => '?').join(', ')
            const rows = since !== null
                ? this.db.prepare(`
                    SELECT * FROM task_auto_reviews
                    WHERE task_id IN (${placeholders}) AND created_at >= ?
                    ORDER BY created_at DESC
                `).all(...slice, since) as Row[]
                : this.db.prepare(`
                    SELECT * FROM task_auto_reviews
                    WHERE task_id IN (${placeholders})
                    ORDER BY created_at DESC
                `).all(...slice) as Row[]
            for (const row of rows) {
                results.push(fromRow(row))
            }
        }
        return results
    }

    /** Latest review per task id in a single query for task-list summary hydration. */
    latestByTaskIds(taskIds: readonly string[]): Map<string, TaskAutoReview> {
        const latest = new Map<string, TaskAutoReview>()
        if (taskIds.length === 0) return latest
        const placeholders = taskIds.map(() => '?').join(', ')
        const rows = this.db.prepare(`
            SELECT r.*
            FROM task_auto_reviews r
            WHERE r.task_id IN (${placeholders})
            ORDER BY r.created_at DESC
        `).all(...taskIds) as Row[]
        for (const row of rows) {
            if (!latest.has(row.task_id)) latest.set(row.task_id, fromRow(row))
        }
        return latest
    }

    /** First write wins: a review that raced another for the same commit is dropped. */
    record(review: TaskAutoReview): void {
        this.db.prepare(`
            INSERT OR IGNORE INTO task_auto_reviews
                (task_id, head_sha, pr_number, model, outcome, summary, findings, error, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            review.taskId,
            review.headSha,
            review.prNumber,
            review.model,
            review.outcome,
            review.summary,
            JSON.stringify(review.findings),
            review.error,
            review.createdAt
        )
    }
}
