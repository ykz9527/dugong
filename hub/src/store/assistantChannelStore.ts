import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import {
    computeAssistantChannelWindowState,
    maskChannelIdentifier,
    maskWsUrl,
    normalizeAssistantChannelReportConfig,
    type AssistantChannelBindingStatus,
    type AssistantChannelBindingSummary,
    type AssistantChannelPlatform,
    type AssistantChannelReportConfig,
    type AssistantChannelSafeMeta,
    type FeishuDomain,
    type QqChannelMode
} from '@hapi/protocol'
import { safeJsonParse } from './json'
import { formatWeixinDayKey } from './weixinStore'

export const ASSISTANT_CHANNEL_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS assistant_channel_bindings (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        workspace_user_id TEXT NOT NULL REFERENCES workspace_users(id) ON DELETE CASCADE,
        platform TEXT NOT NULL,
        bot_identity TEXT NOT NULL,
        bot_name TEXT,
        target_user_id TEXT NOT NULL DEFAULT '',
        credentials_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        last_error TEXT,
        last_inbound_at INTEGER,
        last_outbound_at INTEGER,
        config_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(namespace, workspace_user_id, platform),
        UNIQUE(platform, bot_identity)
    );
    CREATE INDEX IF NOT EXISTS idx_assistant_channel_bindings_status
        ON assistant_channel_bindings(status);
    CREATE INDEX IF NOT EXISTS idx_assistant_channel_bindings_ns_user
        ON assistant_channel_bindings(namespace, workspace_user_id);

    CREATE TABLE IF NOT EXISTS assistant_channel_alert_dedupe (
        binding_id TEXT NOT NULL REFERENCES assistant_channel_bindings(id) ON DELETE CASCADE,
        dedupe_key TEXT NOT NULL,
        sent_at INTEGER NOT NULL,
        PRIMARY KEY (binding_id, dedupe_key)
    );

    CREATE TABLE IF NOT EXISTS assistant_channel_daily_quota (
        binding_id TEXT NOT NULL REFERENCES assistant_channel_bindings(id) ON DELETE CASCADE,
        day_key TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (binding_id, day_key)
    );

    CREATE TABLE IF NOT EXISTS assistant_channel_pending_alerts (
        id TEXT PRIMARY KEY,
        binding_id TEXT NOT NULL REFERENCES assistant_channel_bindings(id) ON DELETE CASCADE,
        dedupe_key TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(binding_id, dedupe_key)
    );
    CREATE INDEX IF NOT EXISTS idx_assistant_channel_pending_alerts_binding
        ON assistant_channel_pending_alerts(binding_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS assistant_channel_active_turns (
        session_id TEXT NOT NULL,
        binding_id TEXT NOT NULL REFERENCES assistant_channel_bindings(id) ON DELETE CASCADE,
        after_seq INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, binding_id)
    );
    CREATE INDEX IF NOT EXISTS idx_assistant_channel_active_turns_binding
        ON assistant_channel_active_turns(binding_id, created_at ASC);
`

export class AssistantChannelBotAlreadyBoundError extends Error {
    constructor(message = '该平台机器人已绑定给其他工作区用户，请先解绑后再试') {
        super(message)
        this.name = 'AssistantChannelBotAlreadyBoundError'
    }
}

export type FeishuChannelCredentials = {
    platform: 'feishu'
    appId: string
    appSecret: string
    domain: FeishuDomain
}

export type QqOfficialChannelCredentials = {
    platform: 'qq'
    mode: 'official'
    appId: string
    appSecret: string
    sandbox: boolean
}

export type QqOneBotChannelCredentials = {
    platform: 'qq'
    mode: 'onebot'
    wsUrl: string
    accessToken?: string
}

export type DingTalkChannelCredentials = {
    platform: 'dingtalk'
    appId: string
    appSecret: string
}

export type StoredChannelCredentials =
    | FeishuChannelCredentials
    | QqOfficialChannelCredentials
    | QqOneBotChannelCredentials
    | DingTalkChannelCredentials

export type StoredAssistantChannelBinding = {
    id: string
    namespace: string
    workspaceUserId: string
    platform: AssistantChannelPlatform
    botIdentity: string
    botName: string | null
    targetUserId: string
    credentials: StoredChannelCredentials
    status: AssistantChannelBindingStatus
    lastError: string | null
    lastInboundAt: number | null
    lastOutboundAt: number | null
    config: AssistantChannelReportConfig
    createdAt: number
    updatedAt: number
}

type StoredAssistantChannelPendingAlert = {
    id: string
    bindingId: string
    dedupeKey: string
    title: string
    body: string
    createdAt: number
}

type StoredAssistantChannelActiveTurn = {
    sessionId: string
    bindingId: string
    afterSeq: number
    createdAt: number
}

type DbChannelBindingRow = {
    id: string
    namespace: string
    workspace_user_id: string
    platform: string
    bot_identity: string
    bot_name: string | null
    target_user_id: string
    credentials_json: string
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

function toPlatform(raw: string): AssistantChannelPlatform {
    if (raw === 'feishu' || raw === 'qq' || raw === 'dingtalk') return raw
    return 'feishu'
}

function toStatus(raw: string): AssistantChannelBindingStatus {
    if (raw === 'active' || raw === 'expired' || raw === 'error' || raw === 'paused' || raw === 'disconnected') {
        return raw
    }
    return 'disconnected'
}

function parseCredentials(platform: AssistantChannelPlatform, rawJson: string): StoredChannelCredentials {
    const parsed = safeJsonParse(rawJson)
    const obj = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
    if (platform === 'feishu') {
        return {
            platform: 'feishu',
            appId: typeof obj.appId === 'string' ? obj.appId : '',
            appSecret: typeof obj.appSecret === 'string' ? obj.appSecret : '',
            domain: obj.domain === 'lark' ? 'lark' : 'feishu'
        }
    }
    if (platform === 'qq') {
        if (obj.mode === 'onebot') {
            return {
                platform: 'qq',
                mode: 'onebot',
                wsUrl: typeof obj.wsUrl === 'string' ? obj.wsUrl : '',
                ...(typeof obj.accessToken === 'string' && obj.accessToken ? { accessToken: obj.accessToken } : {})
            }
        }
        return {
            platform: 'qq',
            mode: 'official',
            appId: typeof obj.appId === 'string' ? obj.appId : '',
            appSecret: typeof obj.appSecret === 'string' ? obj.appSecret : '',
            sandbox: Boolean(obj.sandbox)
        }
    }
    return {
        platform: 'dingtalk',
        appId: typeof obj.appId === 'string' ? obj.appId : '',
        appSecret: typeof obj.appSecret === 'string' ? obj.appSecret : ''
    }
}

function toStoredBinding(row: DbChannelBindingRow): StoredAssistantChannelBinding {
    const platform = toPlatform(row.platform)
    return {
        id: row.id,
        namespace: row.namespace,
        workspaceUserId: row.workspace_user_id,
        platform,
        botIdentity: row.bot_identity,
        botName: row.bot_name,
        targetUserId: row.target_user_id ?? '',
        credentials: parseCredentials(platform, row.credentials_json),
        status: toStatus(row.status),
        lastError: row.last_error,
        lastInboundAt: row.last_inbound_at,
        lastOutboundAt: row.last_outbound_at,
        config: normalizeAssistantChannelReportConfig(safeJsonParse(row.config_json)),
        createdAt: row.created_at,
        updatedAt: row.updated_at
    }
}

function buildSafeMeta(creds: StoredChannelCredentials): AssistantChannelSafeMeta {
    if (creds.platform === 'feishu') {
        return { domain: creds.domain }
    }
    if (creds.platform === 'qq') {
        if (creds.mode === 'onebot') {
            return {
                mode: 'onebot' as QqChannelMode,
                wsUrlMasked: maskWsUrl(creds.wsUrl)
            }
        }
        return {
            mode: 'official' as QqChannelMode,
            sandbox: creds.sandbox
        }
    }
    return {}
}

function computeBotIdMasked(binding: StoredAssistantChannelBinding): string {
    const creds = binding.credentials
    if (creds.platform === 'qq' && creds.mode === 'onebot') {
        return maskWsUrl(creds.wsUrl)
    }
    if ('appId' in creds && creds.appId) {
        return maskChannelIdentifier(creds.appId)
    }
    return maskChannelIdentifier(binding.botIdentity)
}

type UpsertAssistantChannelBindingInput = {
    namespace: string
    workspaceUserId: string
    platform: AssistantChannelPlatform
    botIdentity: string
    botName?: string | null
    targetUserId?: string
    credentials: StoredChannelCredentials
}

export class AssistantChannelStore {
    constructor(private readonly db: Database) {}

    getById(id: string): StoredAssistantChannelBinding | null {
        const row = this.db.prepare('SELECT * FROM assistant_channel_bindings WHERE id = ? LIMIT 1')
            .get(id) as DbChannelBindingRow | undefined
        return row ? toStoredBinding(row) : null
    }

    getByWorkspaceUserAndPlatform(
        namespace: string,
        workspaceUserId: string,
        platform: AssistantChannelPlatform
    ): StoredAssistantChannelBinding | null {
        const row = this.db.prepare(
            'SELECT * FROM assistant_channel_bindings WHERE namespace = ? AND workspace_user_id = ? AND platform = ? LIMIT 1'
        ).get(namespace, workspaceUserId, platform) as DbChannelBindingRow | undefined
        return row ? toStoredBinding(row) : null
    }

    getByBotIdentity(platform: AssistantChannelPlatform, botIdentity: string): StoredAssistantChannelBinding | null {
        const row = this.db.prepare(
            'SELECT * FROM assistant_channel_bindings WHERE platform = ? AND bot_identity = ? LIMIT 1'
        ).get(platform, botIdentity) as DbChannelBindingRow | undefined
        return row ? toStoredBinding(row) : null
    }

    listByWorkspaceUser(namespace: string, workspaceUserId: string): StoredAssistantChannelBinding[] {
        const rows = this.db.prepare(
            'SELECT * FROM assistant_channel_bindings WHERE namespace = ? AND workspace_user_id = ? ORDER BY created_at ASC'
        ).all(namespace, workspaceUserId) as DbChannelBindingRow[]
        return rows.map(toStoredBinding)
    }

    listByNamespace(namespace: string): StoredAssistantChannelBinding[] {
        const rows = this.db.prepare(
            'SELECT * FROM assistant_channel_bindings WHERE namespace = ? ORDER BY created_at ASC'
        ).all(namespace) as DbChannelBindingRow[]
        return rows.map(toStoredBinding)
    }

    listActive(): StoredAssistantChannelBinding[] {
        const rows = this.db.prepare(
            "SELECT * FROM assistant_channel_bindings WHERE status = 'active' ORDER BY created_at ASC"
        ).all() as DbChannelBindingRow[]
        return rows.map(toStoredBinding)
    }

    upsertBinding(input: UpsertAssistantChannelBindingInput): StoredAssistantChannelBinding {
        return this.db.transaction(() => {
            const botOwner = this.getByBotIdentity(input.platform, input.botIdentity)
            if (
                botOwner
                && (botOwner.namespace !== input.namespace || botOwner.workspaceUserId !== input.workspaceUserId)
            ) {
                throw new AssistantChannelBotAlreadyBoundError()
            }

            const existing = this.getByWorkspaceUserAndPlatform(
                input.namespace,
                input.workspaceUserId,
                input.platform
            )
            const now = Date.now()
            const targetUserId = input.targetUserId?.trim() ?? ''

            if (existing) {
                const sameBot = existing.botIdentity === input.botIdentity
                const nextTargetUserId = targetUserId || (sameBot ? existing.targetUserId : '')
                this.db.prepare(`
                    UPDATE assistant_channel_bindings
                    SET bot_identity = @bot_identity,
                        bot_name = @bot_name,
                        target_user_id = @target_user_id,
                        credentials_json = @credentials_json,
                        status = 'active',
                        last_error = NULL,
                        updated_at = @updated_at
                    WHERE id = @id
                `).run({
                    id: existing.id,
                    bot_identity: input.botIdentity,
                    bot_name: input.botName ?? (sameBot ? existing.botName : null),
                    target_user_id: nextTargetUserId,
                    credentials_json: JSON.stringify(input.credentials),
                    updated_at: now
                })
                return this.getById(existing.id)!
            }

            const id = randomUUID()
            const config = normalizeAssistantChannelReportConfig({})
            this.db.prepare(`
                INSERT INTO assistant_channel_bindings (
                    id, namespace, workspace_user_id, platform, bot_identity, bot_name,
                    target_user_id, credentials_json, status, last_error,
                    last_inbound_at, last_outbound_at, config_json, created_at, updated_at
                ) VALUES (
                    @id, @namespace, @workspace_user_id, @platform, @bot_identity, @bot_name,
                    @target_user_id, @credentials_json, 'active', NULL,
                    NULL, NULL, @config_json, @created_at, @updated_at
                )
            `).run({
                id,
                namespace: input.namespace,
                workspace_user_id: input.workspaceUserId,
                platform: input.platform,
                bot_identity: input.botIdentity,
                bot_name: input.botName ?? null,
                target_user_id: targetUserId,
                credentials_json: JSON.stringify(input.credentials),
                config_json: JSON.stringify(config),
                created_at: now,
                updated_at: now
            })
            return this.getById(id)!
        })()
    }

    deleteByWorkspaceUserAndPlatform(
        namespace: string,
        workspaceUserId: string,
        platform: AssistantChannelPlatform
    ): boolean {
        const result = this.db.prepare(
            'DELETE FROM assistant_channel_bindings WHERE namespace = ? AND workspace_user_id = ? AND platform = ?'
        ).run(namespace, workspaceUserId, platform)
        return result.changes > 0
    }

    recordInbound(bindingId: string, now = Date.now()): StoredAssistantChannelBinding | null {
        this.db.prepare(`
            UPDATE assistant_channel_bindings
            SET last_inbound_at = ?,
                last_error = NULL,
                updated_at = ?
            WHERE id = ?
        `).run(now, now, bindingId)
        return this.getById(bindingId)
    }

    recordOutbound(bindingId: string, now = Date.now()): void {
        this.db.prepare(
            'UPDATE assistant_channel_bindings SET last_outbound_at = ?, updated_at = ? WHERE id = ?'
        ).run(now, now, bindingId)
    }

    /** Pin `target_user_id` on the first inbound DM if the user left it blank during setup. */
    setTargetUserIdIfEmpty(bindingId: string, targetUserId: string): StoredAssistantChannelBinding | null {
        const trimmed = targetUserId.trim()
        if (!trimmed) return this.getById(bindingId)
        this.db.prepare(
            "UPDATE assistant_channel_bindings SET target_user_id = ?, updated_at = ? WHERE id = ? AND (target_user_id = '' OR target_user_id IS NULL)"
        ).run(trimmed, Date.now(), bindingId)
        return this.getById(bindingId)
    }

    setBotName(bindingId: string, botName: string): void {
        const trimmed = botName.trim()
        if (!trimmed) return
        this.db.prepare(
            'UPDATE assistant_channel_bindings SET bot_name = ?, updated_at = ? WHERE id = ?'
        ).run(trimmed, Date.now(), bindingId)
    }

    setStatus(
        bindingId: string,
        status: AssistantChannelBindingStatus,
        lastError: string | null = null
    ): StoredAssistantChannelBinding | null {
        this.db.prepare(
            'UPDATE assistant_channel_bindings SET status = ?, last_error = ?, updated_at = ? WHERE id = ?'
        ).run(status, lastError, Date.now(), bindingId)
        return this.getById(bindingId)
    }

    updateConfig(
        namespace: string,
        workspaceUserId: string,
        platform: AssistantChannelPlatform,
        patch: Partial<AssistantChannelReportConfig>
    ): StoredAssistantChannelBinding | null {
        const existing = this.getByWorkspaceUserAndPlatform(namespace, workspaceUserId, platform)
        if (!existing) return null
        const merged = normalizeAssistantChannelReportConfig({ ...existing.config, ...patch })
        this.db.prepare(
            'UPDATE assistant_channel_bindings SET config_json = ?, updated_at = ? WHERE id = ?'
        ).run(JSON.stringify(merged), Date.now(), existing.id)
        return this.getById(existing.id)
    }

    // --- Dedupe, daily quota, offline pending alerts ---

    getLastAlertSentAt(bindingId: string, dedupeKey: string): number | null {
        const row = this.db.prepare(
            'SELECT sent_at FROM assistant_channel_alert_dedupe WHERE binding_id = ? AND dedupe_key = ? LIMIT 1'
        ).get(bindingId, dedupeKey) as { sent_at: number } | undefined
        return row?.sent_at ?? null
    }

    recordAlertSent(bindingId: string, dedupeKey: string, now = Date.now()): void {
        this.db.prepare(`
            INSERT INTO assistant_channel_alert_dedupe (binding_id, dedupe_key, sent_at)
            VALUES (?, ?, ?)
            ON CONFLICT(binding_id, dedupe_key) DO UPDATE SET sent_at = excluded.sent_at
        `).run(bindingId, dedupeKey, now)
        this.db.prepare(`
            DELETE FROM assistant_channel_alert_dedupe
            WHERE sent_at < ?
              AND NOT (substr(dedupe_key, 1, 6) = 'quota:' AND substr(dedupe_key, -5) = ':auth')
        `).run(now - DEDUPE_RETENTION_MS)
    }

    deleteAlertDedupe(bindingId: string, dedupeKey: string): number {
        const result = this.db.prepare(
            'DELETE FROM assistant_channel_alert_dedupe WHERE binding_id = ? AND dedupe_key = ?'
        ).run(bindingId, dedupeKey)
        return result.changes
    }

    getDailyProactiveCount(bindingId: string, dayKey: string): number {
        const row = this.db.prepare(
            'SELECT count FROM assistant_channel_daily_quota WHERE binding_id = ? AND day_key = ? LIMIT 1'
        ).get(bindingId, dayKey) as { count: number } | undefined
        return row?.count ?? 0
    }

    incrementDailyProactiveCount(bindingId: string, dayKey: string): number {
        this.db.prepare(`
            INSERT INTO assistant_channel_daily_quota (binding_id, day_key, count)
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
            INSERT INTO assistant_channel_pending_alerts (id, binding_id, dedupe_key, title, body, created_at)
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
        this.db.prepare(`
            DELETE FROM assistant_channel_pending_alerts
            WHERE binding_id = ?
              AND id NOT IN (
                  SELECT id FROM assistant_channel_pending_alerts
                  WHERE binding_id = ?
                  ORDER BY created_at DESC
                  LIMIT ?
              )
        `).run(bindingId, bindingId, MAX_PENDING_ALERTS_PER_BINDING)
    }

    listPendingAlerts(bindingId: string): StoredAssistantChannelPendingAlert[] {
        const rows = this.db.prepare(
            'SELECT * FROM assistant_channel_pending_alerts WHERE binding_id = ? ORDER BY created_at ASC'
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
            'SELECT COUNT(*) AS cnt FROM assistant_channel_pending_alerts WHERE binding_id = ?'
        ).get(bindingId) as { cnt: number } | undefined
        return row?.cnt ?? 0
    }

    deletePendingAlertsByIds(bindingId: string, ids: readonly string[]): number {
        if (ids.length === 0) return 0
        const placeholders = ids.map(() => '?').join(', ')
        const result = this.db.prepare(
            `DELETE FROM assistant_channel_pending_alerts WHERE binding_id = ? AND id IN (${placeholders})`
        ).run(bindingId, ...ids)
        return result.changes
    }

    deletePendingAlertsByDedupeKey(bindingId: string, dedupeKey: string): number {
        const result = this.db.prepare(
            'DELETE FROM assistant_channel_pending_alerts WHERE binding_id = ? AND dedupe_key = ?'
        ).run(bindingId, dedupeKey)
        return result.changes
    }

    deletePendingAlertsBySignInKey(bindingId: string, signInKey: string): number {
        const exact = `quota:${signInKey}`
        const prefix = `${exact}:`
        const result = this.db.prepare(`
            DELETE FROM assistant_channel_pending_alerts
            WHERE binding_id = ?
              AND (dedupe_key = ? OR substr(dedupe_key, 1, ?) = ?)
        `).run(bindingId, exact, prefix.length, prefix)
        return result.changes
    }

    // --- Persisted active assistant turns ---

    upsertActiveTurn(turn: StoredAssistantChannelActiveTurn): void {
        this.db.prepare(`
            INSERT INTO assistant_channel_active_turns (session_id, binding_id, after_seq, created_at)
            VALUES (@session_id, @binding_id, @after_seq, @created_at)
            ON CONFLICT(session_id, binding_id) DO UPDATE SET
                after_seq = excluded.after_seq,
                created_at = excluded.created_at
        `).run({
            session_id: turn.sessionId,
            binding_id: turn.bindingId,
            after_seq: turn.afterSeq,
            created_at: turn.createdAt
        })
    }

    listActiveTurns(): StoredAssistantChannelActiveTurn[] {
        const rows = this.db.prepare(
            'SELECT * FROM assistant_channel_active_turns ORDER BY created_at ASC'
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
        bindingId: string,
        match?: { afterSeq: number; createdAt: number }
    ): boolean {
        if (match) {
            const result = this.db.prepare(`
                DELETE FROM assistant_channel_active_turns
                WHERE session_id = ? AND binding_id = ? AND after_seq = ? AND created_at = ?
            `).run(sessionId, bindingId, match.afterSeq, match.createdAt)
            return result.changes > 0
        }
        const result = this.db.prepare(
            'DELETE FROM assistant_channel_active_turns WHERE session_id = ? AND binding_id = ?'
        ).run(sessionId, bindingId)
        return result.changes > 0
    }

    deleteActiveTurnsByBinding(bindingId: string): number {
        const result = this.db.prepare(
            'DELETE FROM assistant_channel_active_turns WHERE binding_id = ?'
        ).run(bindingId)
        return result.changes
    }

    deleteExpiredActiveTurns(cutoffCreatedAt: number): number {
        const result = this.db.prepare(
            'DELETE FROM assistant_channel_active_turns WHERE created_at <= ?'
        ).run(cutoffCreatedAt)
        return result.changes
    }

    /** Public safe summary for API responses; never exposes `appSecret` or `accessToken`. */
    toSummary(binding: StoredAssistantChannelBinding, now = Date.now()): AssistantChannelBindingSummary {
        const dayKey = formatWeixinDayKey(now, binding.config.timeZone)
        return {
            id: binding.id,
            namespace: binding.namespace,
            workspaceUserId: binding.workspaceUserId,
            platform: binding.platform,
            status: binding.status,
            botIdMasked: computeBotIdMasked(binding),
            userIdMasked: binding.targetUserId ? maskChannelIdentifier(binding.targetUserId) : '',
            botName: binding.botName,
            windowState: computeAssistantChannelWindowState(binding.targetUserId),
            meta: buildSafeMeta(binding.credentials),
            lastInboundAt: binding.lastInboundAt,
            lastOutboundAt: binding.lastOutboundAt,
            proactiveTodayCount: this.getDailyProactiveCount(binding.id, dayKey),
            pendingOfflineAlertsCount: this.countPendingAlerts(binding.id),
            lastError: binding.lastError,
            config: binding.config,
            createdAt: binding.createdAt,
            updatedAt: binding.updatedAt
        }
    }
}
