import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import {
    computeWeixinWindowState,
    maskWeixinIdentifier,
    normalizeWeixinReportConfig,
    type WeixinBindingStatus,
    type WeixinBindingSummary,
    type WeixinReportConfig
} from '@hapi/protocol'
import { safeJsonParse } from './json'

export const WEIXIN_ACTIVE_TURNS_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS weixin_active_turns (
        session_id TEXT PRIMARY KEY,
        binding_id TEXT NOT NULL REFERENCES weixin_bindings(id) ON DELETE CASCADE,
        after_seq INTEGER NOT NULL,
        created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_weixin_active_turns_binding
        ON weixin_active_turns(binding_id, created_at ASC);
`

export const WEIXIN_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS weixin_bindings (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        workspace_user_id TEXT NOT NULL REFERENCES workspace_users(id) ON DELETE CASCADE,
        ilink_bot_id TEXT NOT NULL UNIQUE,
        ilink_user_id TEXT NOT NULL,
        bot_token TEXT NOT NULL,
        base_url TEXT NOT NULL,
        cdn_base_url TEXT NOT NULL,
        get_updates_buf TEXT NOT NULL DEFAULT '',
        context_token TEXT,
        context_token_at INTEGER,
        status TEXT NOT NULL DEFAULT 'active',
        last_error TEXT,
        last_inbound_at INTEGER,
        last_outbound_at INTEGER,
        config_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(namespace, workspace_user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_weixin_bindings_status
        ON weixin_bindings(status);

    CREATE TABLE IF NOT EXISTS weixin_alert_dedupe (
        binding_id TEXT NOT NULL REFERENCES weixin_bindings(id) ON DELETE CASCADE,
        dedupe_key TEXT NOT NULL,
        sent_at INTEGER NOT NULL,
        PRIMARY KEY (binding_id, dedupe_key)
    );

    CREATE TABLE IF NOT EXISTS weixin_daily_quota (
        binding_id TEXT NOT NULL REFERENCES weixin_bindings(id) ON DELETE CASCADE,
        day_key TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (binding_id, day_key)
    );

    CREATE TABLE IF NOT EXISTS weixin_pending_alerts (
        id TEXT PRIMARY KEY,
        binding_id TEXT NOT NULL REFERENCES weixin_bindings(id) ON DELETE CASCADE,
        dedupe_key TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(binding_id, dedupe_key)
    );
    CREATE INDEX IF NOT EXISTS idx_weixin_pending_alerts_binding
        ON weixin_pending_alerts(binding_id, created_at ASC);
${WEIXIN_ACTIVE_TURNS_SCHEMA_SQL}
`

export class WeixinBotAlreadyBoundError extends Error {
    constructor(message = '该微信机器人已绑定给其他工作区用户，请先解绑后再试') {
        super(message)
        this.name = 'WeixinBotAlreadyBoundError'
    }
}

export type StoredWeixinBinding = {
    id: string
    namespace: string
    workspaceUserId: string
    ilinkBotId: string
    ilinkUserId: string
    botToken: string
    baseUrl: string
    cdnBaseUrl: string
    getUpdatesBuf: string
    contextToken: string | null
    contextTokenAt: number | null
    status: WeixinBindingStatus
    lastError: string | null
    lastInboundAt: number | null
    lastOutboundAt: number | null
    config: WeixinReportConfig
    createdAt: number
    updatedAt: number
}

export type StoredWeixinPendingAlert = {
    id: string
    bindingId: string
    dedupeKey: string
    title: string
    body: string
    createdAt: number
}

export type StoredWeixinActiveTurn = {
    sessionId: string
    bindingId: string
    afterSeq: number
    createdAt: number
}

type DbWeixinBindingRow = {
    id: string
    namespace: string
    workspace_user_id: string
    ilink_bot_id: string
    ilink_user_id: string
    bot_token: string
    base_url: string
    cdn_base_url: string
    get_updates_buf: string
    context_token: string | null
    context_token_at: number | null
    status: string
    last_error: string | null
    last_inbound_at: number | null
    last_outbound_at: number | null
    config_json: string
    created_at: number
    updated_at: number
}

type DbPendingAlertRow = {
    id: string
    binding_id: string
    dedupe_key: string
    title: string
    body: string
    created_at: number
}

type DbActiveTurnRow = {
    session_id: string
    binding_id: string
    after_seq: number
    created_at: number
}

const MAX_PENDING_ALERTS_PER_BINDING = 20
const DEDUPE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

function toStatus(raw: string): WeixinBindingStatus {
    if (raw === 'active' || raw === 'expired' || raw === 'paused' || raw === 'disconnected') {
        return raw
    }
    return 'disconnected'
}

function toStoredBinding(row: DbWeixinBindingRow): StoredWeixinBinding {
    return {
        id: row.id,
        namespace: row.namespace,
        workspaceUserId: row.workspace_user_id,
        ilinkBotId: row.ilink_bot_id,
        ilinkUserId: row.ilink_user_id,
        botToken: row.bot_token,
        baseUrl: row.base_url,
        cdnBaseUrl: row.cdn_base_url,
        getUpdatesBuf: row.get_updates_buf ?? '',
        contextToken: row.context_token,
        contextTokenAt: row.context_token_at,
        status: toStatus(row.status),
        lastError: row.last_error,
        lastInboundAt: row.last_inbound_at,
        lastOutboundAt: row.last_outbound_at,
        config: normalizeWeixinReportConfig(safeJsonParse(row.config_json)),
        createdAt: row.created_at,
        updatedAt: row.updated_at
    }
}

export function formatWeixinDayKey(now: number, timeZone: string): string {
    try {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).formatToParts(new Date(now))
        const y = parts.find((p) => p.type === 'year')?.value
        const m = parts.find((p) => p.type === 'month')?.value
        const d = parts.find((p) => p.type === 'day')?.value
        if (y && m && d) return `${y}-${m}-${d}`
    } catch {
        // Fall back to UTC date below.
    }
    return new Date(now).toISOString().slice(0, 10)
}

export type UpsertWeixinBindingInput = {
    namespace: string
    workspaceUserId: string
    ilinkBotId: string
    ilinkUserId: string
    botToken: string
    baseUrl: string
    cdnBaseUrl: string
}

export class WeixinStore {
    constructor(private readonly db: Database) {}

    getById(id: string): StoredWeixinBinding | null {
        const row = this.db.prepare('SELECT * FROM weixin_bindings WHERE id = ? LIMIT 1')
            .get(id) as DbWeixinBindingRow | undefined
        return row ? toStoredBinding(row) : null
    }

    getByWorkspaceUser(namespace: string, workspaceUserId: string): StoredWeixinBinding | null {
        const row = this.db.prepare(
            'SELECT * FROM weixin_bindings WHERE namespace = ? AND workspace_user_id = ? LIMIT 1'
        ).get(namespace, workspaceUserId) as DbWeixinBindingRow | undefined
        return row ? toStoredBinding(row) : null
    }

    getByBotId(ilinkBotId: string): StoredWeixinBinding | null {
        const row = this.db.prepare(
            'SELECT * FROM weixin_bindings WHERE ilink_bot_id = ? LIMIT 1'
        ).get(ilinkBotId) as DbWeixinBindingRow | undefined
        return row ? toStoredBinding(row) : null
    }

    listActive(): StoredWeixinBinding[] {
        const rows = this.db.prepare(
            "SELECT * FROM weixin_bindings WHERE status = 'active' ORDER BY created_at ASC"
        ).all() as DbWeixinBindingRow[]
        return rows.map(toStoredBinding)
    }

    listByNamespace(namespace: string): StoredWeixinBinding[] {
        const rows = this.db.prepare(
            'SELECT * FROM weixin_bindings WHERE namespace = ? ORDER BY created_at ASC'
        ).all(namespace) as DbWeixinBindingRow[]
        return rows.map(toStoredBinding)
    }

    /**
     * Save or rebind a user's Weixin channel.
     *
     * Guardrails:
     * - Refuses if `ilinkBotId` already belongs to a different `(namespace, workspaceUserId)`.
     * - Preserves the person's existing report config across reconnects.
     * - Resets `get_updates_buf` and `context_token` when switching to a brand-new bot id or user id.
     */
    upsertBinding(input: UpsertWeixinBindingInput): StoredWeixinBinding {
        return this.db.transaction(() => {
            const botOwner = this.getByBotId(input.ilinkBotId)
            if (
                botOwner
                && (botOwner.namespace !== input.namespace || botOwner.workspaceUserId !== input.workspaceUserId)
            ) {
                throw new WeixinBotAlreadyBoundError()
            }

            const existing = this.getByWorkspaceUser(input.namespace, input.workspaceUserId)
            const now = Date.now()
            if (existing) {
                const sameIdentity = existing.ilinkBotId === input.ilinkBotId && existing.ilinkUserId === input.ilinkUserId
                this.db.prepare(`
                    UPDATE weixin_bindings
                    SET ilink_bot_id = @ilink_bot_id,
                        ilink_user_id = @ilink_user_id,
                        bot_token = @bot_token,
                        base_url = @base_url,
                        cdn_base_url = @cdn_base_url,
                        get_updates_buf = @get_updates_buf,
                        context_token = @context_token,
                        context_token_at = @context_token_at,
                        status = 'active',
                        last_error = NULL,
                        updated_at = @updated_at
                    WHERE id = @id
                `).run({
                    id: existing.id,
                    ilink_bot_id: input.ilinkBotId,
                    ilink_user_id: input.ilinkUserId,
                    bot_token: input.botToken,
                    base_url: input.baseUrl,
                    cdn_base_url: input.cdnBaseUrl,
                    get_updates_buf: sameIdentity ? existing.getUpdatesBuf : '',
                    context_token: sameIdentity ? existing.contextToken : null,
                    context_token_at: sameIdentity ? existing.contextTokenAt : null,
                    updated_at: now
                })
                return this.getById(existing.id)!
            }

            const id = randomUUID()
            const config = normalizeWeixinReportConfig({})
            this.db.prepare(`
                INSERT INTO weixin_bindings (
                    id, namespace, workspace_user_id, ilink_bot_id, ilink_user_id,
                    bot_token, base_url, cdn_base_url, get_updates_buf,
                    context_token, context_token_at, status, last_error,
                    last_inbound_at, last_outbound_at, config_json, created_at, updated_at
                ) VALUES (
                    @id, @namespace, @workspace_user_id, @ilink_bot_id, @ilink_user_id,
                    @bot_token, @base_url, @cdn_base_url, '',
                    NULL, NULL, 'active', NULL,
                    NULL, NULL, @config_json, @created_at, @updated_at
                )
            `).run({
                id,
                namespace: input.namespace,
                workspace_user_id: input.workspaceUserId,
                ilink_bot_id: input.ilinkBotId,
                ilink_user_id: input.ilinkUserId,
                bot_token: input.botToken,
                base_url: input.baseUrl,
                cdn_base_url: input.cdnBaseUrl,
                config_json: JSON.stringify(config),
                created_at: now,
                updated_at: now
            })
            return this.getById(id)!
        })()
    }

    deleteByWorkspaceUser(namespace: string, workspaceUserId: string): boolean {
        const result = this.db.prepare(
            'DELETE FROM weixin_bindings WHERE namespace = ? AND workspace_user_id = ?'
        ).run(namespace, workspaceUserId)
        return result.changes > 0
    }

    updateUpdatesBuf(bindingId: string, getUpdatesBuf: string): void {
        this.db.prepare(
            'UPDATE weixin_bindings SET get_updates_buf = ?, updated_at = ? WHERE id = ?'
        ).run(getUpdatesBuf, Date.now(), bindingId)
    }

    recordInbound(bindingId: string, contextToken: string | undefined, now = Date.now()): StoredWeixinBinding | null {
        if (contextToken && contextToken.trim()) {
            this.db.prepare(`
                UPDATE weixin_bindings
                SET context_token = ?,
                    context_token_at = ?,
                    last_inbound_at = ?,
                    last_error = NULL,
                    updated_at = ?
                WHERE id = ?
            `).run(contextToken.trim(), now, now, now, bindingId)
        } else {
            this.db.prepare(`
                UPDATE weixin_bindings
                SET last_inbound_at = ?,
                    updated_at = ?
                WHERE id = ?
            `).run(now, now, bindingId)
        }
        return this.getById(bindingId)
    }

    recordOutbound(bindingId: string, now = Date.now()): void {
        this.db.prepare(
            'UPDATE weixin_bindings SET last_outbound_at = ?, updated_at = ? WHERE id = ?'
        ).run(now, now, bindingId)
    }

    /** Pin `ilink_user_id` on the first inbound message if QR confirm omitted it. */
    setIlinkUserIdIfEmpty(bindingId: string, ilinkUserId: string): StoredWeixinBinding | null {
        const trimmed = ilinkUserId.trim()
        if (!trimmed) return this.getById(bindingId)
        this.db.prepare(
            "UPDATE weixin_bindings SET ilink_user_id = ?, updated_at = ? WHERE id = ? AND (ilink_user_id = '' OR ilink_user_id IS NULL)"
        ).run(trimmed, Date.now(), bindingId)
        return this.getById(bindingId)
    }

    setStatus(bindingId: string, status: WeixinBindingStatus, lastError: string | null = null): StoredWeixinBinding | null {
        this.db.prepare(
            'UPDATE weixin_bindings SET status = ?, last_error = ?, updated_at = ? WHERE id = ?'
        ).run(status, lastError, Date.now(), bindingId)
        return this.getById(bindingId)
    }

    updateConfig(
        namespace: string,
        workspaceUserId: string,
        patch: Partial<WeixinReportConfig>
    ): StoredWeixinBinding | null {
        const existing = this.getByWorkspaceUser(namespace, workspaceUserId)
        if (!existing) return null
        const merged = normalizeWeixinReportConfig({ ...existing.config, ...patch })
        this.db.prepare(
            'UPDATE weixin_bindings SET config_json = ?, updated_at = ? WHERE id = ?'
        ).run(JSON.stringify(merged), Date.now(), existing.id)
        return this.getById(existing.id)
    }

    // --- Dedupe, daily quota, offline pending alerts ---

    getLastAlertSentAt(bindingId: string, dedupeKey: string): number | null {
        const row = this.db.prepare(
            'SELECT sent_at FROM weixin_alert_dedupe WHERE binding_id = ? AND dedupe_key = ? LIMIT 1'
        ).get(bindingId, dedupeKey) as { sent_at: number } | undefined
        return row?.sent_at ?? null
    }

    recordAlertSent(bindingId: string, dedupeKey: string, now = Date.now()): void {
        this.db.prepare(`
            INSERT INTO weixin_alert_dedupe (binding_id, dedupe_key, sent_at)
            VALUES (?, ?, ?)
            ON CONFLICT(binding_id, dedupe_key) DO UPDATE SET sent_at = excluded.sent_at
        `).run(bindingId, dedupeKey, now)
        this.db.prepare(`
            DELETE FROM weixin_alert_dedupe
            WHERE sent_at < ?
              AND NOT (substr(dedupe_key, 1, 6) = 'quota:' AND substr(dedupe_key, -5) = ':auth')
        `).run(now - DEDUPE_RETENTION_MS)
    }

    deleteAlertDedupe(bindingId: string, dedupeKey: string): number {
        const result = this.db.prepare(
            'DELETE FROM weixin_alert_dedupe WHERE binding_id = ? AND dedupe_key = ?'
        ).run(bindingId, dedupeKey)
        return result.changes
    }

    getDailyProactiveCount(bindingId: string, dayKey: string): number {
        const row = this.db.prepare(
            'SELECT count FROM weixin_daily_quota WHERE binding_id = ? AND day_key = ? LIMIT 1'
        ).get(bindingId, dayKey) as { count: number } | undefined
        return row?.count ?? 0
    }

    incrementDailyProactiveCount(bindingId: string, dayKey: string): number {
        this.db.prepare(`
            INSERT INTO weixin_daily_quota (binding_id, day_key, count)
            VALUES (?, ?, 1)
            ON CONFLICT(binding_id, day_key) DO UPDATE SET count = count + 1
        `).run(bindingId, dayKey)
        return this.getDailyProactiveCount(bindingId, dayKey)
    }

    enqueuePendingAlert(
        bindingId: string,
        alert: { dedupeKey: string; title: string; body: string },
        now = Date.now()
    ): void {
        this.db.prepare(`
            INSERT INTO weixin_pending_alerts (id, binding_id, dedupe_key, title, body, created_at)
            VALUES (@id, @binding_id, @dedupe_key, @title, @body, @created_at)
            ON CONFLICT(binding_id, dedupe_key) DO UPDATE SET
                title = excluded.title,
                body = excluded.body,
                created_at = excluded.created_at
        `).run({
            id: randomUUID(),
            binding_id: bindingId,
            dedupe_key: alert.dedupeKey,
            title: alert.title,
            body: alert.body,
            created_at: now
        })
        // Cap queue size per binding so offline bursts stay readable on wake.
        this.db.prepare(`
            DELETE FROM weixin_pending_alerts
            WHERE binding_id = ?
              AND id NOT IN (
                  SELECT id FROM weixin_pending_alerts
                  WHERE binding_id = ?
                  ORDER BY created_at DESC
                  LIMIT ?
              )
        `).run(bindingId, bindingId, MAX_PENDING_ALERTS_PER_BINDING)
    }

    listPendingAlerts(bindingId: string): StoredWeixinPendingAlert[] {
        const rows = this.db.prepare(
            'SELECT * FROM weixin_pending_alerts WHERE binding_id = ? ORDER BY created_at ASC'
        ).all(bindingId) as DbPendingAlertRow[]
        return rows.map((row) => ({
            id: row.id,
            bindingId: row.binding_id,
            dedupeKey: row.dedupe_key,
            title: row.title,
            body: row.body,
            createdAt: row.created_at
        }))
    }

    countPendingAlerts(bindingId: string): number {
        const row = this.db.prepare(
            'SELECT COUNT(*) AS cnt FROM weixin_pending_alerts WHERE binding_id = ?'
        ).get(bindingId) as { cnt: number } | undefined
        return row?.cnt ?? 0
    }

    clearPendingAlerts(bindingId: string): void {
        this.db.prepare('DELETE FROM weixin_pending_alerts WHERE binding_id = ?').run(bindingId)
    }

    deletePendingAlertsByIds(bindingId: string, ids: readonly string[]): number {
        if (ids.length === 0) return 0
        const placeholders = ids.map(() => '?').join(', ')
        const result = this.db.prepare(
            `DELETE FROM weixin_pending_alerts WHERE binding_id = ? AND id IN (${placeholders})`
        ).run(bindingId, ...ids)
        return result.changes
    }

    deletePendingAlertsByDedupeKey(bindingId: string, dedupeKey: string): number {
        const result = this.db.prepare(
            'DELETE FROM weixin_pending_alerts WHERE binding_id = ? AND dedupe_key = ?'
        ).run(bindingId, dedupeKey)
        return result.changes
    }

    deletePendingAlertsBySignInKey(bindingId: string, signInKey: string): number {
        const exact = `quota:${signInKey}`
        const prefix = `${exact}:`
        const result = this.db.prepare(`
            DELETE FROM weixin_pending_alerts
            WHERE binding_id = ?
              AND (dedupe_key = ? OR substr(dedupe_key, 1, ?) = ?)
        `).run(bindingId, exact, prefix.length, prefix)
        return result.changes
    }

    // --- Persisted active assistant turns (survive hub restarts) ---

    upsertActiveTurn(turn: StoredWeixinActiveTurn): void {
        this.db.prepare(`
            INSERT INTO weixin_active_turns (session_id, binding_id, after_seq, created_at)
            VALUES (@session_id, @binding_id, @after_seq, @created_at)
            ON CONFLICT(session_id) DO UPDATE SET
                binding_id = excluded.binding_id,
                after_seq = excluded.after_seq,
                created_at = excluded.created_at
        `).run({
            session_id: turn.sessionId,
            binding_id: turn.bindingId,
            after_seq: turn.afterSeq,
            created_at: turn.createdAt
        })
    }

    getActiveTurn(sessionId: string): StoredWeixinActiveTurn | null {
        const row = this.db.prepare(
            'SELECT * FROM weixin_active_turns WHERE session_id = ? LIMIT 1'
        ).get(sessionId) as DbActiveTurnRow | undefined
        return row
            ? {
                sessionId: row.session_id,
                bindingId: row.binding_id,
                afterSeq: row.after_seq,
                createdAt: row.created_at
            }
            : null
    }

    listActiveTurns(): StoredWeixinActiveTurn[] {
        const rows = this.db.prepare(
            'SELECT * FROM weixin_active_turns ORDER BY created_at ASC'
        ).all() as DbActiveTurnRow[]
        return rows.map((row) => ({
            sessionId: row.session_id,
            bindingId: row.binding_id,
            afterSeq: row.after_seq,
            createdAt: row.created_at
        }))
    }

    deleteActiveTurn(
        sessionId: string,
        match?: { bindingId: string; afterSeq: number; createdAt: number }
    ): boolean {
        if (match) {
            const result = this.db.prepare(`
                DELETE FROM weixin_active_turns
                WHERE session_id = ? AND binding_id = ? AND after_seq = ? AND created_at = ?
            `).run(sessionId, match.bindingId, match.afterSeq, match.createdAt)
            return result.changes > 0
        }
        const result = this.db.prepare(
            'DELETE FROM weixin_active_turns WHERE session_id = ?'
        ).run(sessionId)
        return result.changes > 0
    }

    deleteActiveTurnsByBinding(bindingId: string): number {
        const result = this.db.prepare(
            'DELETE FROM weixin_active_turns WHERE binding_id = ?'
        ).run(bindingId)
        return result.changes
    }

    deleteExpiredActiveTurns(cutoffCreatedAt: number): number {
        const result = this.db.prepare(
            'DELETE FROM weixin_active_turns WHERE created_at <= ?'
        ).run(cutoffCreatedAt)
        return result.changes
    }

    /** Public safe summary for API responses; never exposes `botToken` or `contextToken`. */
    toSummary(binding: StoredWeixinBinding, now = Date.now()): WeixinBindingSummary {
        const dayKey = formatWeixinDayKey(now, binding.config.timeZone)
        return {
            id: binding.id,
            namespace: binding.namespace,
            workspaceUserId: binding.workspaceUserId,
            status: binding.status,
            botIdMasked: maskWeixinIdentifier(binding.ilinkBotId),
            userIdMasked: maskWeixinIdentifier(binding.ilinkUserId),
            windowState: computeWeixinWindowState(binding.contextTokenAt, now),
            lastInboundAt: binding.lastInboundAt,
            lastOutboundAt: binding.lastOutboundAt,
            contextTokenAt: binding.contextTokenAt,
            proactiveTodayCount: this.getDailyProactiveCount(binding.id, dayKey),
            pendingOfflineAlertsCount: this.countPendingAlerts(binding.id),
            lastError: binding.lastError,
            config: binding.config,
            createdAt: binding.createdAt,
            updatedAt: binding.updatedAt
        }
    }
}
