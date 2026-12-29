import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import {
    DEPLOY_RUN_STATUSES,
    type DeployPull,
    type DeployRun,
    type DeployRunStatus,
    type DeployScope,
    type DeployStep
} from '@hapi/protocol'
import { safeJsonParse } from './json'

/**
 * Deploy runs (schema v41, design §4.3). Written by two processes: the hub
 * creates a run and flips it between phases; the deploy process (its own
 * systemd unit, so it survives the hub restart it causes) records every step.
 *
 * `notified_status` is the last status the hub acted on (pushed admins,
 * moved reports), so a hub that restarts mid-deploy picks up where it was.
 */
export const DEPLOY_RUN_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS deploy_runs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        report_ids TEXT NOT NULL,
        pulls TEXT NOT NULL,
        commit_sha TEXT,
        base_commit TEXT,
        scope TEXT,
        steps TEXT NOT NULL,
        artifact TEXT,
        error TEXT,
        notified_status TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_deploy_runs_created ON deploy_runs(created_at);
`

/**
 * Durable queue of merged PRs waiting for the deploy channel to become idle
 * (schema v57). Keyed by PR URL so repeated merges/retries deduplicate and
 * retain the latest `merge_commit`.
 */
export const DEPLOY_PENDING_PULLS_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS deploy_pending_pulls (
        url TEXT PRIMARY KEY,
        number INTEGER NOT NULL,
        merge_commit TEXT NOT NULL,
        title TEXT,
        task_title TEXT,
        session_id TEXT,
        enqueued_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_deploy_pending_pulls_enqueued ON deploy_pending_pulls(enqueued_at);
`

/** The binary the checks built, kept for the deploy phase. */
export type DeployArtifact = { path: string; sha256: string; buildDir: string }

export type StoredDeployRun = DeployRun & {
    artifact: DeployArtifact | null
    notifiedStatus: DeployRunStatus | null
}

type DbDeployRunRow = {
    id: string
    status: string
    report_ids: string
    pulls: string
    commit_sha: string | null
    base_commit: string | null
    scope: string | null
    steps: string
    artifact: string | null
    error: string | null
    notified_status: string | null
    created_at: number
    updated_at: number
}

function parseStatus(value: string | null): DeployRunStatus | null {
    return (DEPLOY_RUN_STATUSES as readonly string[]).includes(value ?? '') ? value as DeployRunStatus : null
}

function toStored(row: DbDeployRunRow): StoredDeployRun {
    const reportIds = safeJsonParse(row.report_ids)
    const pulls = safeJsonParse(row.pulls)
    const steps = safeJsonParse(row.steps)
    const artifact = safeJsonParse(row.artifact)
    return {
        id: row.id,
        status: parseStatus(row.status) ?? 'failed',
        reportIds: Array.isArray(reportIds) ? reportIds.filter((id): id is string => typeof id === 'string') : [],
        pulls: Array.isArray(pulls) ? pulls as DeployPull[] : [],
        commit: row.commit_sha,
        baseCommit: row.base_commit,
        scope: row.scope === 'web' || row.scope === 'hub' || row.scope === 'cli' ? row.scope : null,
        steps: Array.isArray(steps) ? steps as DeployStep[] : [],
        artifact: artifact && typeof artifact === 'object' ? artifact as DeployArtifact : null,
        error: row.error,
        notifiedStatus: parseStatus(row.notified_status),
        createdAt: row.created_at,
        updatedAt: row.updated_at
    }
}

export function toDeployRun(run: StoredDeployRun): DeployRun {
    const { artifact: _artifact, notifiedStatus: _notified, ...rest } = run
    return rest
}

export class DeployRunStore {
    constructor(private readonly db: Database) {}

    create(input: { reportIds: string[]; pulls: DeployPull[] }, now: number = Date.now()): StoredDeployRun {
        const id = randomUUID()
        this.db.prepare(`
            INSERT INTO deploy_runs (id, status, report_ids, pulls, steps, created_at, updated_at)
            VALUES (?, 'checking', ?, ?, '[]', ?, ?)
        `).run(id, JSON.stringify(input.reportIds), JSON.stringify(input.pulls), now, now)
        return this.get(id) as StoredDeployRun
    }

    get(id: string): StoredDeployRun | null {
        const row = this.db.prepare('SELECT * FROM deploy_runs WHERE id = ?').get(id) as DbDeployRunRow | null
        return row ? toStored(row) : null
    }

    listRecent(limit: number = 20): StoredDeployRun[] {
        const rows = this.db.prepare('SELECT * FROM deploy_runs ORDER BY created_at DESC LIMIT ?').all(limit) as DbDeployRunRow[]
        return rows.map(toStored)
    }

    /** Runs whose status the hub has not acted on yet. */
    listUnnotified(): StoredDeployRun[] {
        const rows = this.db.prepare(`
            SELECT * FROM deploy_runs
            WHERE notified_status IS NULL OR notified_status != status
            ORDER BY created_at ASC
        `).all() as DbDeployRunRow[]
        return rows.map(toStored)
    }

    /** Every report any run ever covered: those are not picked up again by themselves. */
    reportIdsInRuns(): Set<string> {
        const rows = this.db.prepare('SELECT report_ids FROM deploy_runs').all() as Array<{ report_ids: string }>
        const ids = new Set<string>()
        for (const row of rows) {
            const parsed = safeJsonParse(row.report_ids)
            if (Array.isArray(parsed)) for (const id of parsed) if (typeof id === 'string') ids.add(id)
        }
        return ids
    }

    /** The commit the last finished deploy put live. */
    lastDeployedCommit(): string | null {
        const row = this.db.prepare(`
            SELECT commit_sha FROM deploy_runs WHERE status = 'done' AND commit_sha IS NOT NULL
            ORDER BY updated_at DESC LIMIT 1
        `).get() as { commit_sha: string } | null
        return row?.commit_sha ?? null
    }

    /** Compare-and-set, so the hub and the deploy process cannot both move a run. Sets (or clears) the error. */
    transition(id: string, from: readonly DeployRunStatus[], to: DeployRunStatus, error: string | null = null, now: number = Date.now()): boolean {
        const placeholders = from.map(() => '?').join(', ')
        const result = this.db.prepare(`
            UPDATE deploy_runs SET status = ?, error = ?, updated_at = ?
            WHERE id = ? AND status IN (${placeholders})
        `).run(to, error, now, id, ...from)
        return result.changes > 0
    }

    update(id: string, patch: { commit?: string; baseCommit?: string; scope?: DeployScope; artifact?: DeployArtifact | null }, now: number = Date.now()): void {
        const run = this.get(id)
        if (!run) return
        this.db.prepare(`
            UPDATE deploy_runs SET commit_sha = ?, base_commit = ?, scope = ?, artifact = ?, updated_at = ? WHERE id = ?
        `).run(
            patch.commit ?? run.commit,
            patch.baseCommit ?? run.baseCommit,
            patch.scope ?? run.scope,
            patch.artifact === undefined ? (run.artifact ? JSON.stringify(run.artifact) : null) : (patch.artifact ? JSON.stringify(patch.artifact) : null),
            now,
            id
        )
    }

    setSteps(id: string, steps: DeployStep[], now: number = Date.now()): void {
        this.db.prepare('UPDATE deploy_runs SET steps = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(steps), now, id)
    }

    markNotified(id: string, status: DeployRunStatus): void {
        this.db.prepare('UPDATE deploy_runs SET notified_status = ? WHERE id = ?').run(status, id)
    }

    /** Durably enqueue a merged PR while another deploy run is busy (deduped by PR URL, retaining latest mergeCommit). */
    enqueuePendingPull(pull: DeployPull, now: number = Date.now()): void {
        this.db.prepare(`
            INSERT INTO deploy_pending_pulls (url, number, merge_commit, title, task_title, session_id, enqueued_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(url) DO UPDATE SET
                number = excluded.number,
                merge_commit = excluded.merge_commit,
                title = COALESCE(excluded.title, deploy_pending_pulls.title),
                task_title = COALESCE(excluded.task_title, deploy_pending_pulls.task_title),
                session_id = COALESCE(excluded.session_id, deploy_pending_pulls.session_id),
                updated_at = excluded.updated_at
        `).run(
            pull.url,
            pull.number,
            pull.mergeCommit,
            pull.title ?? null,
            pull.taskTitle ?? null,
            pull.sessionId ?? null,
            now,
            now
        )
    }

    /** Pending merged PRs waiting for the next deploy check run, in FIFO order. */
    listPendingPulls(): DeployPull[] {
        const rows = this.db.prepare(`
            SELECT url, number, merge_commit, title, task_title, session_id
            FROM deploy_pending_pulls
            ORDER BY enqueued_at ASC, url ASC
        `).all() as Array<{
            url: string
            number: number
            merge_commit: string
            title: string | null
            task_title: string | null
            session_id: string | null
        }>
        return rows.map((row) => ({
            url: row.url,
            number: row.number,
            mergeCommit: row.merge_commit,
            ...(row.title !== null ? { title: row.title } : {}),
            ...(row.task_title !== null ? { taskTitle: row.task_title } : {}),
            ...(row.session_id !== null ? { sessionId: row.session_id } : {})
        }))
    }

    countPendingPulls(): number {
        const row = this.db.prepare('SELECT COUNT(*) AS count FROM deploy_pending_pulls').get() as { count: number } | null
        return row?.count ?? 0
    }

    /** Remove pending entries only when both `url` and `mergeCommit` still match (safe against concurrent re-enqueue). */
    removePendingPullsMatching(entries: ReadonlyArray<Pick<DeployPull, 'url' | 'mergeCommit'>>): number {
        if (entries.length === 0) return 0
        const stmt = this.db.prepare('DELETE FROM deploy_pending_pulls WHERE url = ? AND merge_commit = ?')
        return this.db.transaction(() => {
            let removed = 0
            for (const entry of entries) {
                removed += stmt.run(entry.url, entry.mergeCommit).changes
            }
            return removed
        })()
    }
}
