import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import {
    TaskHandoffCheckSchema,
    TaskHandoffDecisionSchema,
    TaskHandoffEvidenceSchema,
    type TaskHandoff,
    type TaskHandoffCheck,
    type TaskHandoffDecision,
    type TaskHandoffEvidence,
    type TaskHandoffSummary
} from '@hapi/protocol'
import { z } from 'zod'

/**
 * dugong 2.0 handoff cards (schema v43): versioned per task, newest first.
 * Each submission increments `version` for that task so re-submissions after
 * rejection can be compared against the previous version.
 */
export const TASK_HANDOFF_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS task_handoffs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        head_sha TEXT,
        changes TEXT NOT NULL,
        checks TEXT NOT NULL,
        evidence TEXT NOT NULL,
        decision TEXT,
        decision_note TEXT,
        decided_at INTEGER,
        created_at INTEGER NOT NULL,
        UNIQUE (task_id, version)
    );
    CREATE INDEX IF NOT EXISTS idx_task_handoffs_task
        ON task_handoffs(task_id, version DESC);
`

type Row = {
    id: string
    task_id: string
    version: number
    head_sha: string | null
    changes: string
    checks: string
    evidence: string
    decision: string | null
    decision_note: string | null
    decided_at: number | null
    created_at: number
}

const ChangesSchema = z.array(z.string())
const ChecksSchema = z.array(TaskHandoffCheckSchema)
const EvidenceSchema = z.array(TaskHandoffEvidenceSchema)

function parseJson<T>(raw: string, schema: z.ZodType<T>, fallback: T): T {
    try {
        const parsed = schema.safeParse(JSON.parse(raw))
        return parsed.success ? parsed.data : fallback
    } catch {
        return fallback
    }
}

function fromRow(row: Row): TaskHandoff {
    const decision = row.decision ? TaskHandoffDecisionSchema.safeParse(row.decision) : null
    return {
        id: row.id,
        taskId: row.task_id,
        version: row.version,
        headSha: row.head_sha,
        changes: parseJson(row.changes, ChangesSchema, []),
        checks: parseJson(row.checks, ChecksSchema, []),
        evidence: parseJson(row.evidence, EvidenceSchema, []),
        decision: decision?.success ? decision.data : null,
        decisionNote: row.decision_note,
        decidedAt: row.decided_at,
        createdAt: row.created_at
    }
}

function summarizeHandoffChanges(changes: readonly string[]): string | null {
    const items = changes
        .map((item) => item.trim().replace(/\s+/g, ' '))
        .filter((item) => item.length > 0)
    if (items.length === 0) return null
    const joined = items.join(' · ')
    return joined.length <= 180 ? joined : `${joined.slice(0, 177).trimEnd()}...`
}

export function toTaskHandoffSummary(handoff: TaskHandoff): TaskHandoffSummary {
    const summary = summarizeHandoffChanges(handoff.changes)
    return {
        version: handoff.version,
        evidenceCount: handoff.evidence.length,
        questionCount: handoff.checks.filter((check) => check.status === 'question').length,
        decision: handoff.decision,
        ...(summary ? { summary } : {})
    }
}

export type CreateTaskHandoffInput = {
    id?: string
    taskId: string
    headSha?: string | null
    changes: string[]
    checks: TaskHandoffCheck[]
    evidence: TaskHandoffEvidence[]
    createdAt?: number
}

export class TaskHandoffStore {
    private readonly db: Database

    constructor(db: Database) {
        this.db = db
    }

    create(input: CreateTaskHandoffInput): TaskHandoff {
        const id = input.id ?? randomUUID()
        const now = input.createdAt ?? Date.now()
        return this.db.transaction(() => {
            // At most one handoff per task stays pending (`decision IS NULL`).
            // Submitting a newer version supersedes any earlier undecided draft
            // without touching already-decided (`accepted` / `rejected` / `merged`) history.
            this.db.prepare(`
                UPDATE task_handoffs
                SET decision = 'superseded', decided_at = ?
                WHERE task_id = ? AND decision IS NULL
            `).run(now, input.taskId)
            const latestRow = this.db.prepare(
                'SELECT COALESCE(MAX(version), 0) AS max_version FROM task_handoffs WHERE task_id = ?'
            ).get(input.taskId) as { max_version: number }
            const version = (latestRow?.max_version ?? 0) + 1
            this.db.prepare(`
                INSERT INTO task_handoffs
                    (id, task_id, version, head_sha, changes, checks, evidence, decision, decision_note, decided_at, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)
            `).run(
                id,
                input.taskId,
                version,
                input.headSha ?? null,
                JSON.stringify(input.changes),
                JSON.stringify(input.checks),
                JSON.stringify(input.evidence),
                now
            )
            return {
                id,
                taskId: input.taskId,
                version,
                headSha: input.headSha ?? null,
                changes: input.changes,
                checks: input.checks,
                evidence: input.evidence,
                decision: null,
                decisionNote: null,
                decidedAt: null,
                createdAt: now
            }
        })()
    }

    get(id: string): TaskHandoff | null {
        const row = this.db.prepare('SELECT * FROM task_handoffs WHERE id = ?').get(id) as Row | null
        return row ? fromRow(row) : null
    }

    /** Newest version first. */
    list(taskId: string): TaskHandoff[] {
        const rows = this.db.prepare(
            'SELECT * FROM task_handoffs WHERE task_id = ? ORDER BY version DESC'
        ).all(taskId) as Row[]
        return rows.map(fromRow)
    }

    latest(taskId: string): TaskHandoff | null {
        const row = this.db.prepare(
            'SELECT * FROM task_handoffs WHERE task_id = ? ORDER BY version DESC LIMIT 1'
        ).get(taskId) as Row | null
        return row ? fromRow(row) : null
    }

    /** Batch lookup of all handoffs for a set of tasks, optionally since `createdAt >= since`. */
    listByTaskIds(taskIds: readonly string[], options?: { since?: number | null }): TaskHandoff[] {
        if (taskIds.length === 0) return []
        const since = options?.since ?? null
        const results: TaskHandoff[] = []
        const CHUNK = 400
        for (let i = 0; i < taskIds.length; i += CHUNK) {
            const slice = taskIds.slice(i, i + CHUNK)
            const placeholders = slice.map(() => '?').join(', ')
            const rows = since !== null
                ? this.db.prepare(`
                    SELECT * FROM task_handoffs
                    WHERE task_id IN (${placeholders}) AND created_at >= ?
                    ORDER BY created_at DESC, version DESC
                `).all(...slice, since) as Row[]
                : this.db.prepare(`
                    SELECT * FROM task_handoffs
                    WHERE task_id IN (${placeholders})
                    ORDER BY created_at DESC, version DESC
                `).all(...slice) as Row[]
            for (const row of rows) {
                results.push(fromRow(row))
            }
        }
        return results
    }

    /** Batch lookup of latest handoff summary for task list hydration (no N+1). */
    latestSummaryByTaskIds(taskIds: readonly string[]): Map<string, TaskHandoffSummary> {
        const summaries = new Map<string, TaskHandoffSummary>()
        if (taskIds.length === 0) return summaries
        const placeholders = taskIds.map(() => '?').join(', ')
        const rows = this.db.prepare(`
            SELECT h.*
            FROM task_handoffs h
            INNER JOIN (
                SELECT task_id, MAX(version) AS max_version
                FROM task_handoffs
                WHERE task_id IN (${placeholders})
                GROUP BY task_id
            ) latest ON latest.task_id = h.task_id AND latest.max_version = h.version
        `).all(...taskIds) as Row[]
        for (const row of rows) {
            summaries.set(row.task_id, toTaskHandoffSummary(fromRow(row)))
        }
        return summaries
    }

    decide(
        id: string,
        decision: TaskHandoffDecision,
        note: string | null = null,
        decidedAt: number = Date.now()
    ): TaskHandoff | null {
        const result = decision === 'merged'
            ? this.db.prepare(`
                UPDATE task_handoffs
                SET decision = ?, decision_note = ?, decided_at = ?
                WHERE id = ? AND (decision IS NULL OR decision = 'accepted')
            `).run(decision, note, decidedAt, id)
            : this.db.prepare(`
                UPDATE task_handoffs
                SET decision = ?, decision_note = ?, decided_at = ?
                WHERE id = ? AND decision IS NULL
            `).run(decision, note, decidedAt, id)
        if (result.changes === 0) return null
        return this.get(id)
    }

    /**
     * Mark the task's pending (`decision IS NULL`) handoff(s) as `superseded`
     * when a newer human turn moves the conversation past it.
     *
     * Never overwrites already-decided (`accepted` / `rejected` / `merged` / `superseded`)
     * rows. When `messageAt` is given, skips pending handoffs created strictly
     * after that timestamp so replayed historical messages cannot invalidate a newer handoff.
     */
    supersedePending(
        taskId: string,
        options?: { note?: string | null; decidedAt?: number; messageAt?: number }
    ): TaskHandoff | null {
        return this.db.transaction(() => {
            const latest = this.latest(taskId)
            if (!latest || latest.decision !== null) return null
            if (options?.messageAt !== undefined && options.messageAt < latest.createdAt) {
                return null
            }
            const decidedAt = options?.decidedAt ?? Date.now()
            const note = options?.note ?? null
            const result = options?.messageAt !== undefined
                ? this.db.prepare(`
                    UPDATE task_handoffs
                    SET decision = 'superseded', decision_note = ?, decided_at = ?
                    WHERE task_id = ? AND decision IS NULL AND created_at <= ?
                `).run(note, decidedAt, taskId, options.messageAt)
                : this.db.prepare(`
                    UPDATE task_handoffs
                    SET decision = 'superseded', decision_note = ?, decided_at = ?
                    WHERE task_id = ? AND decision IS NULL
                `).run(note, decidedAt, taskId)
            if (result.changes === 0) return null
            return this.get(latest.id)
        })()
    }
}
