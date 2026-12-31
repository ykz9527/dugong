import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import {
    AssistantProposalActionSchema,
    AssistantProposalExecutionResultSchema,
    type AssistantProposal,
    type AssistantProposalAction,
    type AssistantProposalExecutionResult,
    type AssistantProposalKind,
    type AssistantProposalSeverity,
    type AssistantProposalStatus
} from '@hapi/protocol'
import { safeJsonParse } from './json'

/**
 * Proactive assistant proposals and per-user daily wake budget state (schema v58).
 * Shared verbatim between `createSchema` (fresh DBs) and `migrateFromV57ToV58`
 * (upgrades) so the two paths cannot drift.
 */
export const ASSISTANT_PROPOSALS_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS assistant_proposals (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        workspace_user_id TEXT NOT NULL REFERENCES workspace_users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        rationale TEXT NOT NULL,
        action_json TEXT NOT NULL,
        dedupe_key TEXT,
        status TEXT NOT NULL,
        decision_note TEXT,
        execution_result_json TEXT,
        source_trigger TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        decided_at INTEGER,
        expires_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_assistant_proposals_user_status
        ON assistant_proposals(namespace, workspace_user_id, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_assistant_proposals_dedupe
        ON assistant_proposals(namespace, workspace_user_id, dedupe_key, created_at DESC)
        WHERE dedupe_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_assistant_proposals_expires
        ON assistant_proposals(status, expires_at)
        WHERE status = 'open' AND expires_at IS NOT NULL;

    CREATE TABLE IF NOT EXISTS assistant_proactive_state (
        namespace TEXT NOT NULL,
        workspace_user_id TEXT NOT NULL REFERENCES workspace_users(id) ON DELETE CASCADE,
        day_key TEXT NOT NULL,
        wakes_today INTEGER NOT NULL DEFAULT 0,
        last_event_wake_at INTEGER,
        last_heartbeat_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (namespace, workspace_user_id)
    );
`

export const DEFAULT_PROPOSAL_TTL_MS = 24 * 60 * 60_000
export const DEFAULT_PROPOSAL_REJECT_COOLDOWN_MS = 24 * 60 * 60_000

export type StoredAssistantProposal = AssistantProposal

export type StoredAssistantProactiveState = {
    namespace: string
    workspaceUserId: string
    dayKey: string
    wakesToday: number
    lastEventWakeAt: number | null
    lastHeartbeatAt: number | null
    updatedAt: number
}

export type CreateAssistantProposalInput = {
    namespace: string
    workspaceUserId: string
    kind: AssistantProposalKind
    severity: AssistantProposalSeverity
    title: string
    summary: string
    rationale: string
    action: AssistantProposalAction
    dedupeKey?: string | null
    sourceTrigger?: string | null
    /** Explicit null disables expiry; omitted defaults to `now + DEFAULT_PROPOSAL_TTL_MS`. */
    expiresAt?: number | null
    rejectCooldownMs?: number
    now?: number
}

export type CreateAssistantProposalResult = {
    proposal: StoredAssistantProposal
    created: boolean
    deduped: boolean
    dedupeReason?: 'open' | 'rejected'
}

export type ListAssistantProposalsOptions = {
    status?: AssistantProposalStatus | 'all'
    limit?: number
    now?: number
}

export type TryConsumeWakeResult = {
    allowed: boolean
    state: StoredAssistantProactiveState
}

type DbProposalRow = {
    id: string
    namespace: string
    workspace_user_id: string
    kind: string
    severity: string
    title: string
    summary: string
    rationale: string
    action_json: string
    dedupe_key: string | null
    status: string
    decision_note: string | null
    execution_result_json: string | null
    source_trigger: string | null
    created_at: number
    updated_at: number
    decided_at: number | null
    expires_at: number | null
}

type DbProactiveStateRow = {
    namespace: string
    workspace_user_id: string
    day_key: string
    wakes_today: number
    last_event_wake_at: number | null
    last_heartbeat_at: number | null
    updated_at: number
}

/** Local YYYY-MM-DD key used to bucket daily proactive assistant wakes. */
export function formatAssistantProactiveDayKey(ts = Date.now()): string {
    const d = new Date(ts)
    const year = d.getFullYear()
    const month = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
}

function parseAction(json: string): AssistantProposalAction {
    const parsed = AssistantProposalActionSchema.safeParse(safeJsonParse(json))
    if (parsed.success) return parsed.data
    return { type: 'custom', instruction: '(invalid stored action)' }
}

function parseExecutionResult(json: string | null): AssistantProposalExecutionResult | null {
    if (!json) return null
    const parsed = AssistantProposalExecutionResultSchema.safeParse(safeJsonParse(json))
    return parsed.success ? parsed.data : null
}

function toStoredProposal(row: DbProposalRow): StoredAssistantProposal {
    return {
        id: row.id,
        namespace: row.namespace,
        workspaceUserId: row.workspace_user_id,
        kind: row.kind as AssistantProposalKind,
        severity: row.severity as AssistantProposalSeverity,
        title: row.title,
        summary: row.summary,
        rationale: row.rationale,
        action: parseAction(row.action_json),
        dedupeKey: row.dedupe_key,
        status: row.status as AssistantProposalStatus,
        decisionNote: row.decision_note,
        executionResult: parseExecutionResult(row.execution_result_json),
        sourceTrigger: row.source_trigger,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        decidedAt: row.decided_at,
        expiresAt: row.expires_at
    }
}

function toStoredProactiveState(row: DbProactiveStateRow): StoredAssistantProactiveState {
    return {
        namespace: row.namespace,
        workspaceUserId: row.workspace_user_id,
        dayKey: row.day_key,
        wakesToday: row.wakes_today,
        lastEventWakeAt: row.last_event_wake_at,
        lastHeartbeatAt: row.last_heartbeat_at,
        updatedAt: row.updated_at
    }
}

export class AssistantProposalStore {
    private readonly db: Database

    constructor(db: Database) {
        this.db = db
    }

    /**
     * Create a pre-execution proposal. When `dedupeKey` is supplied, returns
     * the existing row without inserting if an unexpired `open` proposal or a
     * recently `rejected` proposal (within `rejectCooldownMs`) already exists.
     */
    create(input: CreateAssistantProposalInput): CreateAssistantProposalResult {
        const now = input.now ?? Date.now()
        const dedupeKey = input.dedupeKey?.trim() || null
        const rejectCooldownMs = input.rejectCooldownMs ?? DEFAULT_PROPOSAL_REJECT_COOLDOWN_MS
        const expiresAt = input.expiresAt === undefined
            ? now + DEFAULT_PROPOSAL_TTL_MS
            : input.expiresAt

        return this.db.transaction(() => {
            this.expireStale(now)

            if (dedupeKey) {
                const openRow = this.db.prepare(
                    `SELECT * FROM assistant_proposals
                     WHERE namespace = ? AND workspace_user_id = ? AND dedupe_key = ?
                       AND status = 'open' AND (expires_at IS NULL OR expires_at > ?)
                     ORDER BY created_at DESC LIMIT 1`
                ).get(input.namespace, input.workspaceUserId, dedupeKey, now) as DbProposalRow | null
                if (openRow) {
                    return {
                        proposal: toStoredProposal(openRow),
                        created: false,
                        deduped: true,
                        dedupeReason: 'open' as const
                    }
                }

                if (rejectCooldownMs > 0) {
                    const cutoff = now - rejectCooldownMs
                    const rejectedRow = this.db.prepare(
                        `SELECT * FROM assistant_proposals
                         WHERE namespace = ? AND workspace_user_id = ? AND dedupe_key = ?
                           AND status = 'rejected' AND COALESCE(decided_at, updated_at) > ?
                         ORDER BY COALESCE(decided_at, updated_at) DESC LIMIT 1`
                    ).get(input.namespace, input.workspaceUserId, dedupeKey, cutoff) as DbProposalRow | null
                    if (rejectedRow) {
                        return {
                            proposal: toStoredProposal(rejectedRow),
                            created: false,
                            deduped: true,
                            dedupeReason: 'rejected' as const
                        }
                    }
                }
            }

            const id = randomUUID()
            this.db.prepare(
                `INSERT INTO assistant_proposals (
                    id, namespace, workspace_user_id, kind, severity, title, summary, rationale,
                    action_json, dedupe_key, status, decision_note, execution_result_json,
                    source_trigger, created_at, updated_at, decided_at, expires_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, ?, ?, ?, NULL, ?)`
            ).run(
                id,
                input.namespace,
                input.workspaceUserId,
                input.kind,
                input.severity,
                input.title,
                input.summary,
                input.rationale,
                JSON.stringify(input.action),
                dedupeKey,
                input.sourceTrigger?.trim() || null,
                now,
                now,
                expiresAt
            )

            const inserted = this.get(id, input.namespace) as StoredAssistantProposal
            return {
                proposal: inserted,
                created: true,
                deduped: false
            }
        })()
    }

    get(id: string, namespace: string): StoredAssistantProposal | null {
        const row = this.db.prepare(
            'SELECT * FROM assistant_proposals WHERE id = ? AND namespace = ?'
        ).get(id, namespace) as DbProposalRow | null
        return row ? toStoredProposal(row) : null
    }

    listByUser(
        namespace: string,
        workspaceUserId: string,
        options?: ListAssistantProposalsOptions
    ): StoredAssistantProposal[] {
        const now = options?.now ?? Date.now()
        this.expireStale(now)
        const limit = Math.min(200, Math.max(1, options?.limit ?? 50))
        const status = options?.status && options.status !== 'all' ? options.status : null

        const rows = status
            ? this.db.prepare(
                `SELECT * FROM assistant_proposals
                 WHERE namespace = ? AND workspace_user_id = ? AND status = ?
                 ORDER BY CASE severity WHEN 'urgent' THEN 0 WHEN 'attention' THEN 1 ELSE 2 END,
                          created_at DESC
                 LIMIT ?`
            ).all(namespace, workspaceUserId, status, limit) as DbProposalRow[]
            : this.db.prepare(
                `SELECT * FROM assistant_proposals
                 WHERE namespace = ? AND workspace_user_id = ?
                 ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END,
                          CASE status WHEN 'open' THEN CASE severity WHEN 'urgent' THEN 0 WHEN 'attention' THEN 1 ELSE 2 END ELSE 3 END,
                          COALESCE(decided_at, created_at) DESC,
                          created_at DESC
                 LIMIT ?`
            ).all(namespace, workspaceUserId, limit) as DbProposalRow[]
        return rows.map(toStoredProposal)
    }

    /**
     * Atomically transition an unexpired `open` proposal to `approved` or `rejected`.
     * Returns null if it was already decided, expired, or not found.
     */
    updateDecision(
        id: string,
        namespace: string,
        decision: 'approved' | 'rejected',
        options?: { decisionNote?: string | null; now?: number }
    ): StoredAssistantProposal | null {
        const now = options?.now ?? Date.now()
        const note = options?.decisionNote?.trim() || null
        return this.db.transaction(() => {
            this.expireStale(now)
            const result = this.db.prepare(
                `UPDATE assistant_proposals
                 SET status = ?, decision_note = COALESCE(?, decision_note), decided_at = ?, updated_at = ?
                 WHERE id = ? AND namespace = ? AND status = 'open'
                   AND (expires_at IS NULL OR expires_at > ?)`
            ).run(decision, note, now, now, id, namespace, now)
            if (result.changes === 0) return null
            return this.get(id, namespace)
        })()
    }

    markExecuted(
        id: string,
        namespace: string,
        result: AssistantProposalExecutionResult,
        now = Date.now()
    ): StoredAssistantProposal | null {
        const updated = this.db.prepare(
            `UPDATE assistant_proposals
             SET status = 'executed', execution_result_json = ?, updated_at = ?
             WHERE id = ? AND namespace = ? AND status = 'approved'`
        ).run(JSON.stringify(result), now, id, namespace)
        return updated.changes > 0 ? this.get(id, namespace) : null
    }

    markFailed(
        id: string,
        namespace: string,
        result: AssistantProposalExecutionResult,
        now = Date.now()
    ): StoredAssistantProposal | null {
        const updated = this.db.prepare(
            `UPDATE assistant_proposals
             SET status = 'failed', execution_result_json = ?, updated_at = ?
             WHERE id = ? AND namespace = ? AND status = 'approved'`
        ).run(JSON.stringify(result), now, id, namespace)
        return updated.changes > 0 ? this.get(id, namespace) : null
    }

    expireStale(now = Date.now()): number {
        const result = this.db.prepare(
            `UPDATE assistant_proposals
             SET status = 'expired', updated_at = ?
             WHERE status = 'open' AND expires_at IS NOT NULL AND expires_at <= ?`
        ).run(now, now)
        return result.changes
    }

    // ---- Proactive daily wake quota state ---------------------------------

    getProactiveState(namespace: string, workspaceUserId: string): StoredAssistantProactiveState | null {
        const row = this.db.prepare(
            'SELECT * FROM assistant_proactive_state WHERE namespace = ? AND workspace_user_id = ?'
        ).get(namespace, workspaceUserId) as DbProactiveStateRow | null
        return row ? toStoredProactiveState(row) : null
    }

    /**
     * Atomically check and consume one daily proactive wake slot for
     * `(namespace, workspaceUserId)`. Rolls over automatically when `dayKey` changes.
     */
    tryConsumeWake(
        namespace: string,
        workspaceUserId: string,
        cap: number,
        dayKey: string,
        kind: 'event' | 'heartbeat',
        now = Date.now()
    ): TryConsumeWakeResult {
        return this.db.transaction(() => {
            const existing = this.getProactiveState(namespace, workspaceUserId)
            const currentWakes = existing && existing.dayKey === dayKey ? existing.wakesToday : 0
            if (cap <= 0 || currentWakes >= cap) {
                const state: StoredAssistantProactiveState = existing && existing.dayKey === dayKey
                    ? existing
                    : {
                        namespace,
                        workspaceUserId,
                        dayKey,
                        wakesToday: currentWakes,
                        lastEventWakeAt: existing?.lastEventWakeAt ?? null,
                        lastHeartbeatAt: existing?.lastHeartbeatAt ?? null,
                        updatedAt: existing?.updatedAt ?? now
                    }
                return { allowed: false, state }
            }

            const nextWakes = currentWakes + 1
            const nextEventWakeAt = kind === 'event' ? now : (existing?.lastEventWakeAt ?? null)
            const nextHeartbeatAt = kind === 'heartbeat' ? now : (existing?.lastHeartbeatAt ?? null)

            this.db.prepare(
                `INSERT INTO assistant_proactive_state (
                    namespace, workspace_user_id, day_key, wakes_today,
                    last_event_wake_at, last_heartbeat_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(namespace, workspace_user_id) DO UPDATE SET
                    day_key = excluded.day_key,
                    wakes_today = excluded.wakes_today,
                    last_event_wake_at = excluded.last_event_wake_at,
                    last_heartbeat_at = excluded.last_heartbeat_at,
                    updated_at = excluded.updated_at`
            ).run(namespace, workspaceUserId, dayKey, nextWakes, nextEventWakeAt, nextHeartbeatAt, now)

            const saved = this.getProactiveState(namespace, workspaceUserId) as StoredAssistantProactiveState
            return { allowed: true, state: saved }
        })()
    }
}
