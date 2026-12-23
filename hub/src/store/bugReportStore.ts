import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import {
    BugReportStatusSchema,
    type BugReportEvent,
    type BugReportForwarding,
    type BugReportStatus,
    type BugReportTriage
} from '@hapi/protocol'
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
 *
 * Forwarding (v37): on a hub that forwards to a center, `forwarding` is
 * `pending` until the center accepted the report, then `sent` with the
 * center's id in `center_id`. On the center, a forwarded report carries the
 * forwarding hub's id in `origin_id`; (source_hub, origin_id) is unique so a
 * retried delivery cannot file it twice.
 *
 * Triage (v38): `triage` is the JSON verdict, `signature` the error
 * fingerprint used to spot the same bug twice, `duplicate_of` the report
 * this one was folded into.
 *
 * Fix cards (v40): `fix_task_id` is the task card fixing the report, `fix`
 * the JSON bookkeeping around it (when it started, how many tries, the PR).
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
        updated_at INTEGER NOT NULL,
        origin_id TEXT,
        center_id TEXT,
        forwarding TEXT,
        triage TEXT,
        signature TEXT,
        duplicate_of TEXT,
        fix_task_id TEXT,
        fix TEXT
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

/** Indexes on the v37 columns; run after they exist. */
export const BUG_REPORT_FORWARDING_INDEX_SQL = `
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bug_reports_origin
        ON bug_reports(source_hub, origin_id) WHERE origin_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_bug_reports_forwarding
        ON bug_reports(forwarding) WHERE forwarding IS NOT NULL;
`

/** Indexes on the v38 columns; run after they exist. */
export const BUG_REPORT_TRIAGE_INDEX_SQL = `
    CREATE INDEX IF NOT EXISTS idx_bug_reports_signature
        ON bug_reports(signature, created_at) WHERE signature IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_bug_reports_duplicate_of
        ON bug_reports(duplicate_of) WHERE duplicate_of IS NOT NULL;
`

/** Index on the v40 columns; run after they exist. */
export const BUG_REPORT_FIX_INDEX_SQL = `
    CREATE INDEX IF NOT EXISTS idx_bug_reports_fix_task
        ON bug_reports(fix_task_id) WHERE fix_task_id IS NOT NULL;
`

/** A fix card's bookkeeping on its report. */
export type StoredBugFix = {
    taskId: string
    startedAt: number
    /** Times the card said it could not reproduce. */
    cannotReproduce: number
    /** Turns that ended without a report. */
    interrupted?: number
    pullRequestUrl: string | null
}

/** Statuses after which a report is not worth folding a new one into. */
const SETTLED = `('closed', 'not_ours', 'duplicate')`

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
    originId: string | null
    centerId: string | null
    forwarding: BugReportForwarding | null
    triage: BugReportTriage | null
    signature: string | null
    duplicateOf: string | null
    fix: StoredBugFix | null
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
    /** Center only: the report's id on the hub that forwarded it. */
    originId?: string | null
    /** Forwarding hub only: start as `pending`. */
    forwarding?: BugReportForwarding | null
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
    origin_id: string | null
    center_id: string | null
    forwarding: string | null
    triage: string | null
    signature: string | null
    duplicate_of: string | null
    fix_task_id: string | null
    fix: string | null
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

function toFix(taskId: string, raw: string | null): StoredBugFix {
    const parsed = (raw === null ? null : safeJsonParse(raw)) as Partial<StoredBugFix> | null
    return {
        taskId,
        startedAt: typeof parsed?.startedAt === 'number' ? parsed.startedAt : 0,
        cannotReproduce: typeof parsed?.cannotReproduce === 'number' ? parsed.cannotReproduce : 0,
        interrupted: typeof parsed?.interrupted === 'number' ? parsed.interrupted : 0,
        pullRequestUrl: typeof parsed?.pullRequestUrl === 'string' ? parsed.pullRequestUrl : null
    }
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
        updatedAt: row.updated_at,
        originId: row.origin_id,
        centerId: row.center_id,
        forwarding: row.forwarding === 'pending' || row.forwarding === 'sent' ? row.forwarding : null,
        triage: row.triage === null ? null : (safeJsonParse(row.triage) as BugReportTriage | null) ?? null,
        signature: row.signature,
        duplicateOf: row.duplicate_of,
        fix: row.fix_task_id === null ? null : toFix(row.fix_task_id, row.fix)
    }
}

function toEvent(row: DbBugReportEventRow): BugReportEvent {
    const kind = row.kind === 'status' || row.kind === 'note' || row.kind === 'reply' ? row.kind : 'created'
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
                    session_id, task_id, screenshots, context, created_at, updated_at,
                    origin_id, forwarding
                ) VALUES (?, ?, ?, ?, ?, ?, 'received', ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                id, input.namespace, input.sourceHub, input.reporterId, input.reporterName, input.text,
                input.sessionId, input.taskId, JSON.stringify(input.screenshots), JSON.stringify(input.context ?? null),
                now, now, input.originId ?? null, input.forwarding ?? null
            )
            this.insertEvent(id, now, 'created', 'received', null, input.reporterName)
        })()
        const created = this.get(id)
        if (!created) throw new Error('Bug report row is not readable')
        return created
    }

    getByOrigin(sourceHub: string, originId: string): StoredBugReport | null {
        const row = this.db.prepare('SELECT * FROM bug_reports WHERE source_hub = ? AND origin_id = ?')
            .get(sourceHub, originId) as DbBugReportRow | undefined
        return row ? toStoredBugReport(row) : null
    }

    get(id: string): StoredBugReport | null {
        const row = this.db.prepare('SELECT * FROM bug_reports WHERE id = ?').get(id) as DbBugReportRow | undefined
        return row ? toStoredBugReport(row) : null
    }

    /**
     * Newest first. `reporterId: null` lists reports filed here with nobody
     * selected; forwarded ones (no reporter id here either) belong to someone
     * on the other hub and are left out.
     */
    listByReporter(namespace: string, reporterId: string | null): StoredBugReport[] {
        const rows = reporterId === null
            ? this.db.prepare('SELECT * FROM bug_reports WHERE namespace = ? AND reporter_id IS NULL AND origin_id IS NULL ORDER BY created_at DESC LIMIT ?')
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

    /** Oldest first: what still has to reach the center. */
    listPendingForward(limit: number = 20): StoredBugReport[] {
        const rows = this.db.prepare(`SELECT * FROM bug_reports WHERE forwarding = 'pending' ORDER BY created_at ASC LIMIT ?`)
            .all(limit) as DbBugReportRow[]
        return rows.map(toStoredBugReport)
    }

    /** Forwarded reports whose status may still change on the center. */
    listForwardedOpen(limit: number = 200): StoredBugReport[] {
        const rows = this.db.prepare(`
            SELECT * FROM bug_reports
            WHERE forwarding = 'sent' AND center_id IS NOT NULL AND status != 'closed'
            ORDER BY updated_at DESC LIMIT ?
        `).all(limit) as DbBugReportRow[]
        return rows.map(toStoredBugReport)
    }

    markForwarded(id: string, centerId: string): void {
        this.db.prepare(`UPDATE bug_reports SET forwarding = 'sent', center_id = ? WHERE id = ?`).run(centerId, id)
    }

    /** Center only: reports a forwarding hub may ask about. */
    getForwardedByIds(ids: string[]): Array<StoredBugReport & { events: BugReportEvent[] }> {
        if (ids.length === 0) return []
        const placeholders = ids.map(() => '?').join(', ')
        const rows = this.db.prepare(`SELECT * FROM bug_reports WHERE origin_id IS NOT NULL AND id IN (${placeholders})`)
            .all(...ids) as DbBugReportRow[]
        return rows.map((row) => ({ ...toStoredBugReport(row), events: this.listEvents(row.id) }))
    }

    /**
     * Forwarding hub: copy the center's timeline in. Events keep the center's
     * ids, so mirroring the same list again adds nothing. Returns the events
     * that were new, oldest first.
     */
    mirrorCenter(reportId: string, status: BugReportStatus, events: BugReportEvent[], now: number = Date.now()): BugReportEvent[] {
        return this.db.transaction(() => {
            const current = this.get(reportId)
            if (!current) return []
            const added: BugReportEvent[] = []
            for (const event of events) {
                if (event.kind === 'created') continue
                const result = this.db.prepare(`
                    INSERT OR IGNORE INTO bug_report_events (id, report_id, at, kind, status, note, actor_name)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                `).run(event.id, reportId, event.at, event.kind, event.status, event.note, event.actorName)
                if (result.changes > 0) added.push(event)
            }
            if (status !== current.status || added.length > 0) {
                this.db.prepare('UPDATE bug_reports SET status = ?, updated_at = ? WHERE id = ?').run(status, now, reportId)
            }
            return added
        })()
    }

    /** Center: reports nobody has triaged yet, oldest first (resumed on start). */
    listUntriaged(limit: number = 50): StoredBugReport[] {
        const rows = this.db.prepare(`
            SELECT * FROM bug_reports
            WHERE forwarding IS NULL AND triage IS NULL AND status IN ('received', 'triaging')
            ORDER BY created_at ASC LIMIT ?
        `).all(limit) as DbBugReportRow[]
        return rows.map(toStoredBugReport)
    }

    /** The oldest unsettled report with this error signature since `since`. */
    findOpenBySignature(signature: string, excludeId: string, since: number): StoredBugReport | null {
        const row = this.db.prepare(`
            SELECT * FROM bug_reports
            WHERE signature = ? AND id != ? AND created_at >= ? AND duplicate_of IS NULL AND status NOT IN ${SETTLED}
            ORDER BY created_at ASC LIMIT 1
        `).get(signature, excludeId, since) as DbBugReportRow | undefined
        return row ? toStoredBugReport(row) : null
    }

    /** Unsettled, non-duplicate reports since `since`: what a new one might repeat. */
    listOpenSince(excludeId: string, since: number, limit: number = 30): StoredBugReport[] {
        const rows = this.db.prepare(`
            SELECT * FROM bug_reports
            WHERE id != ? AND created_at >= ? AND duplicate_of IS NULL AND forwarding IS NULL AND status NOT IN ${SETTLED}
            ORDER BY created_at DESC LIMIT ?
        `).all(excludeId, since, limit) as DbBugReportRow[]
        return rows.map(toStoredBugReport)
    }

    listDuplicatesOf(reportId: string): StoredBugReport[] {
        const rows = this.db.prepare('SELECT * FROM bug_reports WHERE duplicate_of = ? ORDER BY created_at ASC')
            .all(reportId) as DbBugReportRow[]
        return rows.map(toStoredBugReport)
    }

    setSignature(reportId: string, signature: string | null): void {
        this.db.prepare('UPDATE bug_reports SET signature = ? WHERE id = ?').run(signature, reportId)
    }

    /** Record a verdict (no timeline entry; the status change that follows makes one). */
    setTriage(reportId: string, triage: BugReportTriage): void {
        this.db.prepare('UPDATE bug_reports SET triage = ?, duplicate_of = ? WHERE id = ?')
            .run(JSON.stringify(triage), triage.duplicateOf, reportId)
    }

    /** Forget the verdict so triage runs again. */
    /** Record (or update) the fix card on a report. */
    setFix(reportId: string, fix: StoredBugFix): void {
        const { taskId, ...rest } = fix
        this.db.prepare('UPDATE bug_reports SET fix_task_id = ?, fix = ? WHERE id = ?').run(taskId, JSON.stringify(rest), reportId)
    }

    /** Detach a fix card when starting it failed immediately so an admin can retry. */
    clearFix(reportId: string): void {
        this.db.prepare('UPDATE bug_reports SET fix_task_id = NULL, fix = NULL WHERE id = ?').run(reportId)
    }

    getByFixTask(taskId: string): StoredBugReport | null {
        const row = this.db.prepare('SELECT * FROM bug_reports WHERE fix_task_id = ? ORDER BY created_at DESC LIMIT 1')
            .get(taskId) as DbBugReportRow | undefined
        return row ? toStoredBugReport(row) : null
    }

    /** Reports already marked deployed that still carry a fix task link (used to settle/archive stale fix cards). */
    listDeployedWithFix(): StoredBugReport[] {
        const rows = this.db.prepare(`
            SELECT * FROM bug_reports
            WHERE fix_task_id IS NOT NULL AND status = 'deployed'
            ORDER BY created_at ASC
        `).all() as DbBugReportRow[]
        return rows.map(toStoredBugReport)
    }

    /** Reports with a fix card started at or after `since`. */
    listFixesSince(since: number): StoredBugReport[] {
        const rows = this.db.prepare('SELECT * FROM bug_reports WHERE fix_task_id IS NOT NULL ORDER BY created_at ASC')
            .all() as DbBugReportRow[]
        return rows.map(toStoredBugReport).filter((report) => (report.fix?.startedAt ?? 0) >= since)
    }

    /** Triaged dugong bugs waiting for a fix card, oldest first. */
    listAwaitingFix(): StoredBugReport[] {
        const rows = this.db.prepare(`
            SELECT * FROM bug_reports
            WHERE status = 'queued' AND forwarding IS NULL AND fix_task_id IS NULL
            ORDER BY created_at ASC
        `).all() as DbBugReportRow[]
        return rows.map(toStoredBugReport)
    }

    /** Queued reports that still carry a stale fix task link (e.g. after retriage or interrupted start). */
    listQueuedWithFix(): StoredBugReport[] {
        const rows = this.db.prepare(`
            SELECT * FROM bug_reports
            WHERE status = 'queued' AND forwarding IS NULL AND fix_task_id IS NOT NULL
            ORDER BY created_at ASC
        `).all() as DbBugReportRow[]
        return rows.map(toStoredBugReport)
    }

    /** Reports whose fix card is still working on them. */
    listFixing(): StoredBugReport[] {
        const rows = this.db.prepare(`
            SELECT * FROM bug_reports
            WHERE fix_task_id IS NOT NULL AND status IN ('reproducing', 'fixing')
            ORDER BY created_at ASC
        `).all() as DbBugReportRow[]
        return rows.map(toStoredBugReport)
    }

    /** Handed to an admin after a fix card ran, before any pull request. */
    listNeedsHumanWithoutPull(): StoredBugReport[] {
        const rows = this.db.prepare(`
            SELECT * FROM bug_reports
            WHERE fix_task_id IS NOT NULL AND status = 'needs_human'
            ORDER BY created_at ASC
        `).all() as DbBugReportRow[]
        return rows.map(toStoredBugReport).filter((report) => !report.fix?.pullRequestUrl)
    }

    /** Fixed, with a pull request, waiting for the fix to be merged and deployed. */
    listAwaitingDeploy(): StoredBugReport[] {
        const rows = this.db.prepare(`
            SELECT * FROM bug_reports
            WHERE fix_task_id IS NOT NULL AND status = 'awaiting_deploy'
            ORDER BY created_at ASC
        `).all() as DbBugReportRow[]
        return rows.map(toStoredBugReport).filter((report) => report.fix?.pullRequestUrl)
    }

    clearTriage(reportId: string): void {
        this.db.prepare('UPDATE bug_reports SET triage = NULL, duplicate_of = NULL WHERE id = ?').run(reportId)
    }

    /** The reporter writing back. */
    addReply(reportId: string, text: string, actorName: string | null, now: number = Date.now(), eventId?: string): StoredBugReport | null {
        return this.db.transaction(() => {
            if (!this.get(reportId)) return null
            this.db.prepare('UPDATE bug_reports SET updated_at = ? WHERE id = ?').run(now, reportId)
            this.db.prepare(`
                INSERT OR IGNORE INTO bug_report_events (id, report_id, at, kind, status, note, actor_name)
                VALUES (?, ?, ?, 'reply', NULL, ?, ?)
            `).run(eventId ?? randomUUID(), reportId, now, text, actorName)
            return this.get(reportId)
        })()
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
