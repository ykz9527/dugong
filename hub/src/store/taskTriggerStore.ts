import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import {
    TASK_TRIGGER_DEFAULT_POLL_SEC,
    TaskSpawnConfigSchema,
    type TaskSpawnConfig,
    type TaskTrigger,
    type TaskTriggerEventStatus,
    type TaskTriggerKind
} from '@hapi/protocol'

/**
 * External event polling triggers & event deduplication ledger (schema v47, F10).
 *
 * - `task_triggers` stores user-configured GitHub polling rules (per pilot workspace user).
 * - `task_trigger_events` enforces `UNIQUE(trigger_id, event_key)` so the same GitHub
 *   issue or failed workflow run can never spawn duplicate task cards across polls or
 *   hub restarts.
 */
export const TASK_TRIGGER_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS task_triggers (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL DEFAULT 'default',
        workspace_user_id TEXT NOT NULL REFERENCES workspace_users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        repo_url TEXT NOT NULL,
        repo_slug TEXT NOT NULL,
        label TEXT,
        branch TEXT,
        workdir TEXT NOT NULL,
        machine_id TEXT,
        base_ref TEXT,
        spawn TEXT NOT NULL,
        prompt_template TEXT,
        auto_start INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        poll_interval_sec INTEGER NOT NULL DEFAULT 120,
        last_polled_at INTEGER,
        last_triggered_at INTEGER,
        last_error TEXT,
        triggered_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_triggers_user
        ON task_triggers(namespace, workspace_user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_task_triggers_enabled
        ON task_triggers(enabled, last_polled_at);

    CREATE TABLE IF NOT EXISTS task_trigger_events (
        id TEXT PRIMARY KEY,
        trigger_id TEXT NOT NULL REFERENCES task_triggers(id) ON DELETE CASCADE,
        namespace TEXT NOT NULL DEFAULT 'default',
        event_key TEXT NOT NULL,
        event_title TEXT NOT NULL,
        event_url TEXT,
        task_id TEXT,
        status TEXT NOT NULL,
        error TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE(trigger_id, event_key)
    );
    CREATE INDEX IF NOT EXISTS idx_task_trigger_events_trigger_created
        ON task_trigger_events(trigger_id, created_at DESC);
`

export type StoredTaskTriggerEvent = {
    id: string
    triggerId: string
    namespace: string
    eventKey: string
    eventTitle: string
    eventUrl: string | null
    taskId: string | null
    status: TaskTriggerEventStatus
    error: string | null
    createdAt: number
}

type DbTaskTriggerRow = {
    id: string
    namespace: string
    workspace_user_id: string
    name: string
    kind: string
    repo_url: string
    repo_slug: string
    label: string | null
    branch: string | null
    workdir: string
    machine_id: string | null
    base_ref: string | null
    spawn: string
    prompt_template: string | null
    auto_start: number
    enabled: number
    poll_interval_sec: number
    last_polled_at: number | null
    last_triggered_at: number | null
    last_error: string | null
    triggered_count: number
    created_at: number
    updated_at: number
}

type DbTaskTriggerEventRow = {
    id: string
    trigger_id: string
    namespace: string
    event_key: string
    event_title: string
    event_url: string | null
    task_id: string | null
    status: string
    error: string | null
    created_at: number
}

function normalizeKind(raw: string): TaskTriggerKind {
    return raw === 'github_ci_failure' ? 'github_ci_failure' : 'github_issue_label'
}

function normalizeEventStatus(raw: string): TaskTriggerEventStatus {
    if (raw === 'started' || raw === 'start_failed') return raw
    return 'created'
}

function parseSpawn(raw: string): TaskSpawnConfig {
    try {
        const parsed = TaskSpawnConfigSchema.safeParse(JSON.parse(raw))
        if (parsed.success) return parsed.data
    } catch {
        // Fallback below
    }
    return { flavor: 'agy' }
}

function toTaskTrigger(row: DbTaskTriggerRow): TaskTrigger {
    return {
        id: row.id,
        namespace: row.namespace,
        workspaceUserId: row.workspace_user_id,
        name: row.name,
        kind: normalizeKind(row.kind),
        repoUrl: row.repo_url,
        repoSlug: row.repo_slug,
        label: row.label,
        branch: row.branch,
        workdir: row.workdir,
        machineId: row.machine_id,
        baseRef: row.base_ref,
        spawn: parseSpawn(row.spawn),
        promptTemplate: row.prompt_template,
        autoStart: row.auto_start !== 0,
        enabled: row.enabled !== 0,
        pollIntervalSec: row.poll_interval_sec,
        lastPolledAt: row.last_polled_at,
        lastTriggeredAt: row.last_triggered_at,
        lastError: row.last_error,
        triggeredCount: row.triggered_count,
        createdAt: row.created_at,
        updatedAt: row.updated_at
    }
}

function toStoredEvent(row: DbTaskTriggerEventRow): StoredTaskTriggerEvent {
    return {
        id: row.id,
        triggerId: row.trigger_id,
        namespace: row.namespace,
        eventKey: row.event_key,
        eventTitle: row.event_title,
        eventUrl: row.event_url,
        taskId: row.task_id,
        status: normalizeEventStatus(row.status),
        error: row.error,
        createdAt: row.created_at
    }
}

export class TaskTriggerStore {
    constructor(private readonly db: Database) {}

    listForUser(namespace: string, workspaceUserId: string): TaskTrigger[] {
        const rows = this.db.prepare(`
            SELECT * FROM task_triggers
            WHERE namespace = ? AND workspace_user_id = ?
            ORDER BY created_at DESC, rowid DESC
        `).all(namespace, workspaceUserId) as DbTaskTriggerRow[]
        return rows.map(toTaskTrigger)
    }

    listAllEnabled(namespace?: string): TaskTrigger[] {
        const rows = namespace
            ? this.db.prepare(`
                SELECT * FROM task_triggers
                WHERE enabled = 1 AND namespace = ?
                ORDER BY COALESCE(last_polled_at, 0) ASC, created_at ASC
            `).all(namespace) as DbTaskTriggerRow[]
            : this.db.prepare(`
                SELECT * FROM task_triggers
                WHERE enabled = 1
                ORDER BY COALESCE(last_polled_at, 0) ASC, created_at ASC
            `).all() as DbTaskTriggerRow[]
        return rows.map(toTaskTrigger)
    }

    get(id: string, namespace: string): TaskTrigger | null {
        const row = this.db.prepare(`
            SELECT * FROM task_triggers
            WHERE id = ? AND namespace = ?
            LIMIT 1
        `).get(id, namespace) as DbTaskTriggerRow | undefined
        return row ? toTaskTrigger(row) : null
    }

    create(input: {
        namespace: string
        workspaceUserId: string
        name: string
        kind: TaskTriggerKind
        repoUrl: string
        repoSlug: string
        label?: string | null
        branch?: string | null
        workdir: string
        machineId?: string | null
        baseRef?: string | null
        spawn: TaskSpawnConfig
        promptTemplate?: string | null
        autoStart?: boolean
        enabled?: boolean
        pollIntervalSec?: number
        createdAt?: number
    }): TaskTrigger {
        const now = input.createdAt ?? Date.now()
        const row: DbTaskTriggerRow = {
            id: randomUUID(),
            namespace: input.namespace,
            workspace_user_id: input.workspaceUserId,
            name: input.name.trim(),
            kind: input.kind,
            repo_url: input.repoUrl.trim(),
            repo_slug: input.repoSlug.trim(),
            label: input.label?.trim() || null,
            branch: input.branch?.trim() || null,
            workdir: input.workdir.trim(),
            machine_id: input.machineId?.trim() || null,
            base_ref: input.baseRef?.trim() || null,
            spawn: JSON.stringify(input.spawn),
            prompt_template: input.promptTemplate?.trim() || null,
            auto_start: input.autoStart ? 1 : 0,
            enabled: input.enabled === false ? 0 : 1,
            poll_interval_sec: input.pollIntervalSec ?? TASK_TRIGGER_DEFAULT_POLL_SEC,
            last_polled_at: null,
            last_triggered_at: null,
            last_error: null,
            triggered_count: 0,
            created_at: now,
            updated_at: now
        }
        this.db.prepare(`
            INSERT INTO task_triggers (
                id, namespace, workspace_user_id, name, kind, repo_url, repo_slug,
                label, branch, workdir, machine_id, base_ref, spawn, prompt_template,
                auto_start, enabled, poll_interval_sec, last_polled_at, last_triggered_at,
                last_error, triggered_count, created_at, updated_at
            ) VALUES (
                @id, @namespace, @workspace_user_id, @name, @kind, @repo_url, @repo_slug,
                @label, @branch, @workdir, @machine_id, @base_ref, @spawn, @prompt_template,
                @auto_start, @enabled, @poll_interval_sec, @last_polled_at, @last_triggered_at,
                @last_error, @triggered_count, @created_at, @updated_at
            )
        `).run(row)
        return toTaskTrigger(row)
    }

    update(
        id: string,
        namespace: string,
        patch: {
            name?: string
            repoUrl?: string
            repoSlug?: string
            label?: string | null
            branch?: string | null
            workdir?: string
            machineId?: string | null
            baseRef?: string | null
            spawn?: TaskSpawnConfig
            promptTemplate?: string | null
            autoStart?: boolean
            enabled?: boolean
            pollIntervalSec?: number
        }
    ): TaskTrigger | null {
        const existing = this.get(id, namespace)
        if (!existing) return null
        const next: DbTaskTriggerRow = {
            id: existing.id,
            namespace: existing.namespace,
            workspace_user_id: existing.workspaceUserId,
            name: patch.name !== undefined ? patch.name.trim() : existing.name,
            kind: existing.kind,
            repo_url: patch.repoUrl !== undefined ? patch.repoUrl.trim() : existing.repoUrl,
            repo_slug: patch.repoSlug !== undefined ? patch.repoSlug.trim() : existing.repoSlug,
            label: patch.label !== undefined ? (patch.label?.trim() || null) : existing.label,
            branch: patch.branch !== undefined ? (patch.branch?.trim() || null) : existing.branch,
            workdir: patch.workdir !== undefined ? patch.workdir.trim() : existing.workdir,
            machine_id: patch.machineId !== undefined ? (patch.machineId?.trim() || null) : existing.machineId,
            base_ref: patch.baseRef !== undefined ? (patch.baseRef?.trim() || null) : existing.baseRef,
            spawn: JSON.stringify(patch.spawn !== undefined ? patch.spawn : existing.spawn),
            prompt_template: patch.promptTemplate !== undefined ? (patch.promptTemplate?.trim() || null) : existing.promptTemplate,
            auto_start: (patch.autoStart !== undefined ? patch.autoStart : existing.autoStart) ? 1 : 0,
            enabled: (patch.enabled !== undefined ? patch.enabled : existing.enabled) ? 1 : 0,
            poll_interval_sec: patch.pollIntervalSec !== undefined ? patch.pollIntervalSec : existing.pollIntervalSec,
            last_polled_at: existing.lastPolledAt,
            last_triggered_at: existing.lastTriggeredAt,
            last_error: existing.lastError,
            triggered_count: existing.triggeredCount,
            created_at: existing.createdAt,
            updated_at: Date.now()
        }
        this.db.prepare(`
            UPDATE task_triggers SET
                name = @name,
                repo_url = @repo_url,
                repo_slug = @repo_slug,
                label = @label,
                branch = @branch,
                workdir = @workdir,
                machine_id = @machine_id,
                base_ref = @base_ref,
                spawn = @spawn,
                prompt_template = @prompt_template,
                auto_start = @auto_start,
                enabled = @enabled,
                poll_interval_sec = @poll_interval_sec,
                updated_at = @updated_at
            WHERE id = @id AND namespace = @namespace
        `).run(next)
        return toTaskTrigger(next)
    }

    recordPollResult(
        id: string,
        namespace: string,
        result: {
            polledAt: number
            error: string | null
            newTriggers?: number
        }
    ): TaskTrigger | null {
        const added = Math.max(0, result.newTriggers ?? 0)
        this.db.prepare(`
            UPDATE task_triggers SET
                last_polled_at = ?,
                last_error = ?,
                last_triggered_at = CASE WHEN ? > 0 THEN ? ELSE last_triggered_at END,
                triggered_count = triggered_count + ?,
                updated_at = ?
            WHERE id = ? AND namespace = ?
        `).run(
            result.polledAt,
            result.error,
            added,
            result.polledAt,
            added,
            result.polledAt,
            id,
            namespace
        )
        return this.get(id, namespace)
    }

    delete(id: string, namespace: string): boolean {
        const res = this.db.prepare(`
            DELETE FROM task_triggers WHERE id = ? AND namespace = ?
        `).run(id, namespace)
        return res.changes > 0
    }

    hasEvent(triggerId: string, eventKey: string): boolean {
        const row = this.db.prepare(`
            SELECT 1 FROM task_trigger_events
            WHERE trigger_id = ? AND event_key = ?
            LIMIT 1
        `).get(triggerId, eventKey)
        return row !== null && row !== undefined
    }

    /**
     * Atomically claim an event key for a trigger. Returns `null` when the
     * `(trigger_id, event_key)` pair has already been recorded.
     */
    claimEvent(input: {
        triggerId: string
        namespace: string
        eventKey: string
        eventTitle: string
        eventUrl?: string | null
        createdAt?: number
    }): StoredTaskTriggerEvent | null {
        const id = randomUUID()
        const createdAt = input.createdAt ?? Date.now()
        const res = this.db.prepare(`
            INSERT OR IGNORE INTO task_trigger_events (
                id, trigger_id, namespace, event_key, event_title, event_url,
                task_id, status, error, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, NULL, 'created', NULL, ?)
        `).run(
            id,
            input.triggerId,
            input.namespace,
            input.eventKey,
            input.eventTitle,
            input.eventUrl ?? null,
            createdAt
        )
        if (res.changes === 0) return null
        return {
            id,
            triggerId: input.triggerId,
            namespace: input.namespace,
            eventKey: input.eventKey,
            eventTitle: input.eventTitle,
            eventUrl: input.eventUrl ?? null,
            taskId: null,
            status: 'created',
            error: null,
            createdAt
        }
    }

    updateEvent(
        eventId: string,
        patch: {
            taskId?: string | null
            status?: TaskTriggerEventStatus
            error?: string | null
        }
    ): StoredTaskTriggerEvent | null {
        const current = this.db.prepare(`
            SELECT * FROM task_trigger_events WHERE id = ? LIMIT 1
        `).get(eventId) as DbTaskTriggerEventRow | undefined
        if (!current) return null
        const taskId = patch.taskId !== undefined ? patch.taskId : current.task_id
        const status = patch.status !== undefined ? patch.status : normalizeEventStatus(current.status)
        const error = patch.error !== undefined ? patch.error : current.error
        this.db.prepare(`
            UPDATE task_trigger_events
            SET task_id = ?, status = ?, error = ?
            WHERE id = ?
        `).run(taskId, status, error, eventId)
        return {
            ...toStoredEvent(current),
            taskId,
            status,
            error
        }
    }

    deleteEvent(eventId: string): void {
        this.db.prepare('DELETE FROM task_trigger_events WHERE id = ?').run(eventId)
    }

    listEventsForTriggers(triggerIds: readonly string[], limit = 50): StoredTaskTriggerEvent[] {
        if (triggerIds.length === 0) return []
        const placeholders = triggerIds.map(() => '?').join(', ')
        const rows = this.db.prepare(`
            SELECT * FROM task_trigger_events
            WHERE trigger_id IN (${placeholders})
            ORDER BY created_at DESC, rowid DESC
            LIMIT ?
        `).all(...triggerIds, limit) as DbTaskTriggerEventRow[]
        return rows.map(toStoredEvent)
    }
}
