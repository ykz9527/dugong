import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import {
    GARDENER_DEFAULT_CADENCE_DAYS,
    GardenerCheckSummarySchema,
    GardenerFindingSchema,
    TaskSpawnConfigSchema,
    type GardenerCheckSummary,
    type GardenerConfig,
    type GardenerFinding,
    type GardenerReport,
    type TaskSpawnConfig
} from '@hapi/protocol'

/**
 * Weekly Gardener watch configs and scan reports (schema v48, F11).
 *
 * - `gardener_configs`: per pilot workspace user, per watched repository workdir.
 * - `gardener_reports`: persisted hygiene scan snapshots with week-over-week
 *   delta counts and per-finding spawned cleanup card links.
 */
export const GARDENER_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS gardener_configs (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL DEFAULT 'default',
        workspace_user_id TEXT NOT NULL REFERENCES workspace_users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        workdir TEXT NOT NULL,
        machine_id TEXT,
        spawn TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        cadence_days INTEGER NOT NULL DEFAULT 7,
        auto_create_cards INTEGER NOT NULL DEFAULT 0,
        last_run_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(namespace, workspace_user_id, workdir)
    );
    CREATE INDEX IF NOT EXISTS idx_gardener_configs_user
        ON gardener_configs(namespace, workspace_user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS gardener_reports (
        id TEXT PRIMARY KEY,
        config_id TEXT NOT NULL REFERENCES gardener_configs(id) ON DELETE CASCADE,
        namespace TEXT NOT NULL DEFAULT 'default',
        workdir TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT NOT NULL,
        total_findings INTEGER NOT NULL DEFAULT 0,
        new_findings INTEGER NOT NULL DEFAULT 0,
        resolved_findings INTEGER NOT NULL DEFAULT 0,
        checks_json TEXT NOT NULL,
        findings_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_gardener_reports_config_created
        ON gardener_reports(config_id, created_at DESC);
`

type DbGardenerConfigRow = {
    id: string
    namespace: string
    workspace_user_id: string
    name: string
    workdir: string
    machine_id: string | null
    spawn: string
    enabled: number
    cadence_days: number
    auto_create_cards: number
    last_run_at: number | null
    last_error: string | null
    created_at: number
    updated_at: number
}

type DbGardenerReportRow = {
    id: string
    config_id: string
    namespace: string
    workdir: string
    status: string
    summary: string
    total_findings: number
    new_findings: number
    resolved_findings: number
    checks_json: string
    findings_json: string
    created_at: number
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

function parseChecks(raw: string): GardenerCheckSummary[] {
    try {
        const data = JSON.parse(raw)
        if (!Array.isArray(data)) return []
        const checks: GardenerCheckSummary[] = []
        for (const item of data) {
            const parsed = GardenerCheckSummarySchema.safeParse(item)
            if (parsed.success) checks.push(parsed.data)
        }
        return checks
    } catch {
        return []
    }
}

function parseFindings(raw: string): GardenerFinding[] {
    try {
        const data = JSON.parse(raw)
        if (!Array.isArray(data)) return []
        const findings: GardenerFinding[] = []
        for (const item of data) {
            const parsed = GardenerFindingSchema.safeParse(item)
            if (parsed.success) findings.push(parsed.data)
        }
        return findings
    } catch {
        return []
    }
}

function toConfig(row: DbGardenerConfigRow): GardenerConfig {
    return {
        id: row.id,
        namespace: row.namespace,
        workspaceUserId: row.workspace_user_id,
        name: row.name,
        workdir: row.workdir,
        machineId: row.machine_id,
        spawn: parseSpawn(row.spawn),
        enabled: row.enabled !== 0,
        cadenceDays: row.cadence_days,
        autoCreateCards: row.auto_create_cards !== 0,
        lastRunAt: row.last_run_at,
        lastError: row.last_error,
        createdAt: row.created_at,
        updatedAt: row.updated_at
    }
}

function toReport(row: DbGardenerReportRow): GardenerReport {
    return {
        id: row.id,
        configId: row.config_id,
        workdir: row.workdir,
        status: row.status === 'error' ? 'error' : 'ok',
        summary: row.summary,
        totalFindings: row.total_findings,
        newFindings: row.new_findings,
        resolvedFindings: row.resolved_findings,
        checks: parseChecks(row.checks_json),
        findings: parseFindings(row.findings_json),
        createdAt: row.created_at
    }
}

export class GardenerConfigExistsError extends Error {
    constructor(workdir: string) {
        super(`A gardener schedule already exists for ${workdir}`)
        this.name = 'GardenerConfigExistsError'
    }
}

export class GardenerStore {
    constructor(private readonly db: Database) {}

    listForUser(namespace: string, workspaceUserId: string): GardenerConfig[] {
        const rows = this.db.prepare(`
            SELECT * FROM gardener_configs
            WHERE namespace = ? AND workspace_user_id = ?
            ORDER BY created_at DESC, rowid DESC
        `).all(namespace, workspaceUserId) as DbGardenerConfigRow[]
        return rows.map(toConfig)
    }

    listAllEnabled(): GardenerConfig[] {
        const rows = this.db.prepare(`
            SELECT * FROM gardener_configs
            WHERE enabled = 1
            ORDER BY COALESCE(last_run_at, 0) ASC, created_at ASC
        `).all() as DbGardenerConfigRow[]
        return rows.map(toConfig)
    }

    get(id: string, namespace: string): GardenerConfig | null {
        const row = this.db.prepare(`
            SELECT * FROM gardener_configs
            WHERE id = ? AND namespace = ?
            LIMIT 1
        `).get(id, namespace) as DbGardenerConfigRow | undefined
        return row ? toConfig(row) : null
    }

    create(input: {
        namespace: string
        workspaceUserId: string
        name: string
        workdir: string
        machineId?: string | null
        spawn: TaskSpawnConfig
        enabled?: boolean
        cadenceDays?: number
        autoCreateCards?: boolean
        createdAt?: number
    }): GardenerConfig {
        const now = input.createdAt ?? Date.now()
        const row: DbGardenerConfigRow = {
            id: randomUUID(),
            namespace: input.namespace,
            workspace_user_id: input.workspaceUserId,
            name: input.name.trim(),
            workdir: input.workdir.trim(),
            machine_id: input.machineId?.trim() || null,
            spawn: JSON.stringify(input.spawn),
            enabled: input.enabled === false ? 0 : 1,
            cadence_days: input.cadenceDays ?? GARDENER_DEFAULT_CADENCE_DAYS,
            auto_create_cards: input.autoCreateCards ? 1 : 0,
            last_run_at: null,
            last_error: null,
            created_at: now,
            updated_at: now
        }
        try {
            this.db.prepare(`
                INSERT INTO gardener_configs (
                    id, namespace, workspace_user_id, name, workdir, machine_id, spawn,
                    enabled, cadence_days, auto_create_cards, last_run_at, last_error,
                    created_at, updated_at
                ) VALUES (
                    @id, @namespace, @workspace_user_id, @name, @workdir, @machine_id, @spawn,
                    @enabled, @cadence_days, @auto_create_cards, @last_run_at, @last_error,
                    @created_at, @updated_at
                )
            `).run(row)
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            if (message.includes('UNIQUE constraint failed')) {
                throw new GardenerConfigExistsError(row.workdir)
            }
            throw error
        }
        return toConfig(row)
    }

    update(
        id: string,
        namespace: string,
        patch: {
            name?: string
            machineId?: string | null
            spawn?: TaskSpawnConfig
            enabled?: boolean
            cadenceDays?: number
            autoCreateCards?: boolean
        }
    ): GardenerConfig | null {
        const existing = this.get(id, namespace)
        if (!existing) return null
        const next: DbGardenerConfigRow = {
            id: existing.id,
            namespace: existing.namespace,
            workspace_user_id: existing.workspaceUserId,
            name: patch.name !== undefined ? patch.name.trim() : existing.name,
            workdir: existing.workdir,
            machine_id: patch.machineId !== undefined ? (patch.machineId?.trim() || null) : existing.machineId,
            spawn: JSON.stringify(patch.spawn !== undefined ? patch.spawn : existing.spawn),
            enabled: (patch.enabled !== undefined ? patch.enabled : existing.enabled) ? 1 : 0,
            cadence_days: patch.cadenceDays !== undefined ? patch.cadenceDays : existing.cadenceDays,
            auto_create_cards: (patch.autoCreateCards !== undefined ? patch.autoCreateCards : existing.autoCreateCards) ? 1 : 0,
            last_run_at: existing.lastRunAt,
            last_error: existing.lastError,
            created_at: existing.createdAt,
            updated_at: Date.now()
        }
        this.db.prepare(`
            UPDATE gardener_configs SET
                name = @name,
                machine_id = @machine_id,
                spawn = @spawn,
                enabled = @enabled,
                cadence_days = @cadence_days,
                auto_create_cards = @auto_create_cards,
                updated_at = @updated_at
            WHERE id = @id AND namespace = @namespace
        `).run(next)
        return toConfig(next)
    }

    recordRunResult(
        id: string,
        namespace: string,
        result: { runAt: number; error: string | null }
    ): GardenerConfig | null {
        this.db.prepare(`
            UPDATE gardener_configs
            SET last_run_at = ?, last_error = ?, updated_at = ?
            WHERE id = ? AND namespace = ?
        `).run(result.runAt, result.error, result.runAt, id, namespace)
        return this.get(id, namespace)
    }

    delete(id: string, namespace: string): boolean {
        const res = this.db.prepare(`
            DELETE FROM gardener_configs WHERE id = ? AND namespace = ?
        `).run(id, namespace)
        return res.changes > 0
    }

    insertReport(input: {
        configId: string
        namespace: string
        workdir: string
        status: 'ok' | 'error'
        summary: string
        totalFindings: number
        newFindings: number
        resolvedFindings: number
        checks: readonly GardenerCheckSummary[]
        findings: readonly GardenerFinding[]
        createdAt?: number
    }): GardenerReport {
        const id = randomUUID()
        const createdAt = input.createdAt ?? Date.now()
        this.db.prepare(`
            INSERT INTO gardener_reports (
                id, config_id, namespace, workdir, status, summary,
                total_findings, new_findings, resolved_findings,
                checks_json, findings_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            id,
            input.configId,
            input.namespace,
            input.workdir,
            input.status,
            input.summary,
            input.totalFindings,
            input.newFindings,
            input.resolvedFindings,
            JSON.stringify(input.checks),
            JSON.stringify(input.findings),
            createdAt
        )
        return {
            id,
            configId: input.configId,
            workdir: input.workdir,
            status: input.status,
            summary: input.summary,
            totalFindings: input.totalFindings,
            newFindings: input.newFindings,
            resolvedFindings: input.resolvedFindings,
            checks: [...input.checks],
            findings: [...input.findings],
            createdAt
        }
    }

    getReport(reportId: string, namespace: string): GardenerReport | null {
        const row = this.db.prepare(`
            SELECT * FROM gardener_reports
            WHERE id = ? AND namespace = ?
            LIMIT 1
        `).get(reportId, namespace) as DbGardenerReportRow | undefined
        return row ? toReport(row) : null
    }

    getLatestReport(configId: string): GardenerReport | null {
        const row = this.db.prepare(`
            SELECT * FROM gardener_reports
            WHERE config_id = ?
            ORDER BY created_at DESC, rowid DESC
            LIMIT 1
        `).get(configId) as DbGardenerReportRow | undefined
        return row ? toReport(row) : null
    }

    listLatestReportsForConfigs(configIds: readonly string[]): GardenerReport[] {
        const reports: GardenerReport[] = []
        for (const configId of configIds) {
            const latest = this.getLatestReport(configId)
            if (latest) reports.push(latest)
        }
        return reports
    }

    updateReportFindings(reportId: string, namespace: string, findings: readonly GardenerFinding[]): GardenerReport | null {
        const res = this.db.prepare(`
            UPDATE gardener_reports
            SET findings_json = ?
            WHERE id = ? AND namespace = ?
        `).run(JSON.stringify(findings), reportId, namespace)
        if (res.changes === 0) return null
        return this.getReport(reportId, namespace)
    }
}
