import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { BugReportStatusSchema, type BugReportEvent, type BugReportStatus } from '@hapi/protocol'
import { safeJsonParse } from './json'

/**
 * Bug reports (schema v36), see `docs/dugong-2.0/bug-report-autofix-design.md`.
 *
 * The reporter is stored by id *and* name: a workspace user can be deleted,
 * and the report should still say who filed it. No FK to `workspace_users`
 * for the same reason. Screenshots live on disk (`<dataDir>/bug-reports/`);
 * the row only records how many there are and of what type.
 *
 * `context` is the JSON the web app and the hub attached at filing time. It
 * is written once and never updated.
 */
export const BUG_REPORT_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS bug_reports (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        source_hub TEXT NOT NULL,
        reporter_id TEXT,
        reporter_name TEXT,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        session_id TEXT,
        task_id TEXT,
        screenshots TEXT NOT NULL,
        context TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bug_reports_reporter
        ON bug_reports(namespace, reporter_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_bug_reports_created
        ON bug_reports(created_at);
    CREATE TABLE IF NOT EXISTS bug_report_events (
        id TEXT PRIMARY KEY,
        report_id TEXT NOT NULL REFERENCES bug_reports(id) ON DELETE CASCADE,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        status TEXT,
        note TEXT,
        actor_name TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_bug_report_events_report
        ON bug_report_events(report_id, at);
`

export type StoredBugReportScreenshot = { mimeType: string; size: number }

export type StoredBugReport = {
    id: string
    namespace: string
    sourceHub: string
    reporterId: string | null
    reporterName: string | null
    text: string
    status: BugReportStatus
    sessionId: string | null
    taskId: string | null
    screenshots: StoredBugReportScreenshot[]
    context: unknown | null
    createdAt: number
    updatedAt: number
}

export type NewBugReport = {
    namespace: string
    sourceHub: string
    reporterId: string | null
    reporterName: string | null
    text: string
    sessionId: string | null
    taskId: string | null
    screenshots: StoredBugReportScreenshot[]
    context: unknown
}

type DbBugReportRow = {
    id: string
    namespace: string
    source_hub: string
    reporter_id: string | null
    reporter_name: string | null
    text: string
    status: string
    session_id: string | null
    task_id: string | null
    screenshots: string
    context: string | null
    created_at: number
    updated_at: number
}

type DbBugReportEventRow = {
    id: string
    report_id: string
    at: number
    kind: string
    status: string | null
    note: string | null
    actor_name: string | null
}

function parseStatus(value: string | null): BugReportStatus | null {
    const parsed = BugReportStatusSchema.safeParse(value)
    return parsed.success ? parsed.data : null
}

function toScreenshots(raw: string): StoredBugReportScreenshot[] {
    const parsed = safeJsonParse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry): entry is StoredBugReportScreenshot =>
        typeof entry === 'object' && entry !== null
        && typeof (entry as StoredBugReportScreenshot).mimeType === 'string'
        && typeof (entry as StoredBugReportScreenshot).size === 'number')
}

function toStoredBugReport(row: DbBugReportRow): StoredBugReport {
    return {
        id: row.id,
        namespace: row.namespace,
        sourceHub: row.source_hub,
        reporterId: row.reporter_id,
        reporterName: row.reporter_name,
        text: row.text,
        // An unknown status (a later version wrote it) reads as received
        // rather than hiding the report.
        status: parseStatus(row.status) ?? 'received',
        sessionId: row.session_id,
        taskId: row.task_id,
        screenshots: toScreenshots(row.screenshots),
        context: row.context === null ? null : safeJsonParse(row.context) ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at
    }
}

function toEvent(row: DbBugReportEventRow): BugReportEvent {
    const kind = row.kind === 'status' || row.kind === 'note' ? row.kind : 'created'
    return {
        id: row.id,
        at: row.at,
        kind,
        status: parseStatus(row.status),
        note: row.note,
        actorName: row.actor_name
    }
}

const LIST_LIMIT = 200

export class BugReportStore {
    private readonly db: Database

    constructor(db: Database) {
        this.db = db
    }

    create(input: NewBugReport, now: number = Date.now()): StoredBugReport {
        const id = randomUUID()
        this.db.transaction(() => {
            this.db.prepare(`
                INSERT INTO bug_reports (
                    id, namespace, source_hub, reporter_id, reporter_name, text, status,
                    session_id, task_id, screenshots, context, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'received', ?, ?, ?, ?, ?, ?)
            `).run(
                id, input.namespace, input.sourceHub, input.reporterId, input.reporterName, input.text,
                input.sessionId, input.taskId, JSON.stringify(input.screenshots), JSON.stringify(input.context ?? null),
                now, now
            )
            this.insertEvent(id, now, 'created', 'received', null, input.reporterName)
        })()
        const created = this.get(id)
        if (!created) throw new Error('Bug report row is not readable')
        return created
    }

    get(id: string): StoredBugReport | null {
        const row = this.db.prepare('SELECT * FROM bug_reports WHERE id = ?').get(id) as DbBugReportRow | undefined
        return row ? toStoredBugReport(row) : null
    }

    /** Newest first. `reporterId: null` lists reports filed with nobody selected. */
    listByReporter(namespace: string, reporterId: string | null): StoredBugReport[] {
        const rows = reporterId === null
            ? this.db.prepare('SELECT * FROM bug_reports WHERE namespace = ? AND reporter_id IS NULL ORDER BY created_at DESC LIMIT ?')
                .all(namespace, LIST_LIMIT)
            : this.db.prepare('SELECT * FROM bug_reports WHERE namespace = ? AND reporter_id = ? ORDER BY created_at DESC LIMIT ?')
                .all(namespace, reporterId, LIST_LIMIT)
        return (rows as DbBugReportRow[]).map(toStoredBugReport)
    }

    /** Every report on this hub, every namespace: the admin view. */
    listAll(): StoredBugReport[] {
        const rows = this.db.prepare('SELECT * FROM bug_reports ORDER BY created_at DESC LIMIT ?').all(LIST_LIMIT)
        return (rows as DbBugReportRow[]).map(toStoredBugReport)
    }

    countSince(namespace: string, since: number): number {
        const row = this.db.prepare('SELECT COUNT(*) AS n FROM bug_reports WHERE namespace = ? AND created_at >= ?')
            .get(namespace, since) as { n: number }
        return row.n
    }

    listEvents(reportId: string): BugReportEvent[] {
        const rows = this.db.prepare('SELECT * FROM bug_report_events WHERE report_id = ? ORDER BY at ASC, rowid ASC')
            .all(reportId) as DbBugReportEventRow[]
        return rows.map(toEvent)
    }

    /** Status change and/or note, recorded as one timeline entry each. */
    addEvent(
        reportId: string,
        input: { status?: BugReportStatus; note?: string; actorName: string | null },
        now: number = Date.now()
    ): StoredBugReport | null {
        return this.db.transaction(() => {
            const current = this.get(reportId)
            if (!current) return null
            if (input.status !== undefined && input.status !== current.status) {
                this.db.prepare('UPDATE bug_reports SET status = ?, updated_at = ? WHERE id = ?').run(input.status, now, reportId)
                this.insertEvent(reportId, now, 'status', input.status, null, input.actorName)
            }
            if (input.note !== undefined) {
                this.db.prepare('UPDATE bug_reports SET updated_at = ? WHERE id = ?').run(now, reportId)
                this.insertEvent(reportId, now, 'note', null, input.note, input.actorName)
            }
            return this.get(reportId)
        })()
    }

    delete(id: string): boolean {
        return this.db.prepare('DELETE FROM bug_reports WHERE id = ?').run(id).changes > 0
    }

    private insertEvent(
        reportId: string,
        at: number,
        kind: BugReportEvent['kind'],
        status: BugReportStatus | null,
        note: string | null,
        actorName: string | null
    ): void {
        this.db.prepare(`
            INSERT INTO bug_report_events (id, report_id, at, kind, status, note, actor_name)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(randomUUID(), reportId, at, kind, status, note, actorName)
    }
}
