import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import {
    TaskGoalBriefSchema,
    TaskGoalGrantLevelSchema,
    TaskGoalStatusSchema,
    TASK_GOAL_CARD_BUDGET,
    DEFAULT_TASK_GOAL_GRANT,
    type TaskGoal,
    type TaskGoalAsk,
    type TaskGoalAskKind,
    type TaskGoalBrief,
    type TaskGoalGrantLevel,
    type TaskGoalStatus,
    type TaskIsolation
} from '@hapi/protocol'

/**
 * Goals (schema v51, `docs/dugong-2.0/goals-design.md`). A goal owns a lead
 * card (its conversation) and the cards that lead opened; deleting the lead
 * card deletes the goal.
 */
export const TASK_GOAL_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS task_goals (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        workspace_user_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        pause_reason TEXT,
        machine_id TEXT,
        workdir TEXT NOT NULL,
        isolation TEXT NOT NULL DEFAULT 'worktree',
        spawn_config TEXT NOT NULL DEFAULT '{}',
        brief TEXT,
        brief_confirmed_at INTEGER,
        pending_brief TEXT,
        grant_level INTEGER NOT NULL DEFAULT ${DEFAULT_TASK_GOAL_GRANT},
        lead_task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
        lead_key TEXT NOT NULL,
        card_budget INTEGER NOT NULL DEFAULT ${TASK_GOAL_CARD_BUDGET},
        wake_day TEXT,
        wakes INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        done_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_task_goals_owner
        ON task_goals(namespace, workspace_user_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS task_goal_cards (
        goal_id TEXT NOT NULL REFERENCES task_goals(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
        seen TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (goal_id, task_id)
    );

    CREATE TABLE IF NOT EXISTS task_goal_asks (
        id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL REFERENCES task_goals(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        task_id TEXT,
        run_id TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_task_goal_asks_open ON task_goal_asks(goal_id, resolved_at);

    CREATE TABLE IF NOT EXISTS task_goal_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        goal_id TEXT NOT NULL REFERENCES task_goals(id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL
    );
`

type GoalRow = {
    id: string
    namespace: string
    workspace_user_id: string
    title: string
    status: string
    pause_reason: string | null
    machine_id: string | null
    workdir: string
    isolation: string
    spawn_config: string
    brief: string | null
    brief_confirmed_at: number | null
    pending_brief: string | null
    grant_level: number
    lead_task_id: string
    card_budget: number
    wake_day: string | null
    wakes: number
    created_at: number
    updated_at: number
    done_at: number | null
}

type AskRow = {
    id: string
    goal_id: string
    kind: string
    title: string
    detail: string
    task_id: string | null
    run_id: string | null
    created_at: number
    resolved_at: number | null
}

export type StoredTaskGoal = TaskGoal & { spawn: unknown }

/** Local calendar day, for the daily wake count. */
export function goalWakeDay(now: number): string {
    const date = new Date(now)
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function parseBrief(raw: string | null): TaskGoalBrief | null {
    if (!raw) return null
    try {
        const parsed = TaskGoalBriefSchema.safeParse(JSON.parse(raw))
        return parsed.success ? parsed.data : null
    } catch {
        return null
    }
}

function toAsk(row: AskRow): TaskGoalAsk {
    return {
        id: row.id,
        kind: (['ask', 'merge', 'deploy'] as const).find((kind) => kind === row.kind) ?? 'ask',
        title: row.title,
        detail: row.detail,
        taskId: row.task_id,
        runId: row.run_id,
        createdAt: row.created_at
    }
}

export class TaskGoalStore {
    constructor(private readonly db: Database) {}

    private toGoal(row: GoalRow, now = Date.now()): StoredTaskGoal {
        const status = TaskGoalStatusSchema.safeParse(row.status)
        const grant = TaskGoalGrantLevelSchema.safeParse(row.grant_level)
        let spawn: unknown = {}
        try {
            spawn = JSON.parse(row.spawn_config)
        } catch {
            spawn = {}
        }
        return {
            id: row.id,
            namespace: row.namespace,
            workspaceUserId: row.workspace_user_id,
            title: row.title,
            status: status.success ? status.data : 'paused',
            pauseReason: row.pause_reason,
            machineId: row.machine_id,
            workdir: row.workdir,
            isolation: row.isolation === 'simple' ? 'simple' : 'worktree',
            spawn,
            brief: parseBrief(row.brief),
            briefConfirmedAt: row.brief_confirmed_at,
            pendingBrief: parseBrief(row.pending_brief),
            grantLevel: grant.success ? grant.data : 1,
            leadTaskId: row.lead_task_id,
            taskIds: this.listTaskIds(row.id),
            cardBudget: row.card_budget,
            wakesToday: row.wake_day === goalWakeDay(now) ? row.wakes : 0,
            asks: this.listOpenAsks(row.id),
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            doneAt: row.done_at
        }
    }

    create(input: {
        namespace: string
        workspaceUserId: string
        title: string
        machineId: string | null
        workdir: string
        isolation?: TaskIsolation
        spawn: unknown
        leadTaskId: string
    }): StoredTaskGoal {
        const id = randomUUID()
        const now = Date.now()
        const isolation: TaskIsolation = input.isolation === 'simple' ? 'simple' : 'worktree'
        this.db.prepare(`
            INSERT INTO task_goals (id, namespace, workspace_user_id, title, status, machine_id, workdir, isolation, spawn_config, lead_task_id, lead_key, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'aligning', ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, input.namespace, input.workspaceUserId, input.title, input.machineId, input.workdir, isolation, JSON.stringify(input.spawn ?? {}), input.leadTaskId, randomBytes(24).toString('hex'), now, now)
        const created = this.get(id)
        if (!created) throw new Error(`Failed to read back goal ${id}`)
        return created
    }

    /**
     * What the runner puts in the lead's env (`DUGONG_GOAL_LEAD`): the goal id
     * and a key only that process holds. The CLI token alone does not make a
     * session the lead; the lead's tools send this back on every call.
     */
    leadMarker(goalId: string): string | null {
        const row = this.db.prepare('SELECT lead_key FROM task_goals WHERE id = ?').get(goalId) as { lead_key: string } | undefined
        return row ? `${goalId}:${row.lead_key}` : null
    }

    leadMarkerMatches(goalId: string, marker: string): boolean {
        const expected = this.leadMarker(goalId)
        if (!expected) return false
        const a = Buffer.from(expected)
        const b = Buffer.from(marker)
        return a.length === b.length && timingSafeEqual(a, b)
    }

    get(id: string): StoredTaskGoal | null {
        const row = this.db.prepare('SELECT * FROM task_goals WHERE id = ?').get(id) as GoalRow | undefined
        return row ? this.toGoal(row) : null
    }

    getByNamespace(id: string, namespace: string): StoredTaskGoal | null {
        const goal = this.get(id)
        return goal && goal.namespace === namespace ? goal : null
    }

    getByLeadTask(taskId: string): StoredTaskGoal | null {
        const row = this.db.prepare('SELECT * FROM task_goals WHERE lead_task_id = ?').get(taskId) as GoalRow | undefined
        return row ? this.toGoal(row) : null
    }

    /** Batch lookup of task ids that are goal lead conversations (for task list hydration, no N+1). */
    leadTaskIds(taskIds: readonly string[]): Set<string> {
        const result = new Set<string>()
        const unique = [...new Set(taskIds.filter((id) => id.length > 0))]
        if (unique.length === 0) return result
        const CHUNK = 400
        for (let i = 0; i < unique.length; i += CHUNK) {
            const slice = unique.slice(i, i + CHUNK)
            const placeholders = slice.map(() => '?').join(', ')
            const rows = this.db.prepare(
                `SELECT lead_task_id FROM task_goals WHERE lead_task_id IN (${placeholders})`
            ).all(...slice) as Array<{ lead_task_id: string }>
            for (const row of rows) {
                result.add(row.lead_task_id)
            }
        }
        return result
    }

    list(namespace: string, workspaceUserId: string): StoredTaskGoal[] {
        const rows = this.db.prepare(
            'SELECT * FROM task_goals WHERE namespace = ? AND workspace_user_id = ? ORDER BY created_at DESC'
        ).all(namespace, workspaceUserId) as GoalRow[]
        return rows.map((row) => this.toGoal(row))
    }

    listByStatus(statuses: readonly TaskGoalStatus[]): StoredTaskGoal[] {
        const placeholders = statuses.map(() => '?').join(', ')
        const rows = this.db.prepare(`SELECT * FROM task_goals WHERE status IN (${placeholders})`).all(...statuses) as GoalRow[]
        return rows.map((row) => this.toGoal(row))
    }

    /** Conditional, so a click and the hub racing the same move settle on one. */
    transition(id: string, from: readonly TaskGoalStatus[], to: TaskGoalStatus, pauseReason: string | null = null): boolean {
        const placeholders = from.map(() => '?').join(', ')
        const now = Date.now()
        const result = this.db.prepare(`
            UPDATE task_goals
            SET status = ?, pause_reason = ?, done_at = CASE WHEN ? = 'done' THEN ? ELSE NULL END, updated_at = ?
            WHERE id = ? AND status IN (${placeholders})
        `).run(to, pauseReason, to, now, now, id, ...from)
        return result.changes > 0
    }

    setBrief(id: string, brief: TaskGoalBrief): void {
        this.db.prepare('UPDATE task_goals SET brief = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(brief), Date.now(), id)
    }

    setPendingBrief(id: string, brief: TaskGoalBrief | null): void {
        this.db.prepare('UPDATE task_goals SET pending_brief = ?, updated_at = ? WHERE id = ?')
            .run(brief ? JSON.stringify(brief) : null, Date.now(), id)
    }

    /** The owner confirmed: the brief (or its pending rewrite) now holds. */
    confirmBrief(id: string, grantLevel: TaskGoalGrantLevel | null): void {
        const now = Date.now()
        this.db.prepare(`
            UPDATE task_goals
            SET brief = COALESCE(pending_brief, brief), pending_brief = NULL, brief_confirmed_at = ?,
                grant_level = COALESCE(?, grant_level), updated_at = ?
            WHERE id = ?
        `).run(now, grantLevel, now, id)
    }

    setGrant(id: string, grantLevel: TaskGoalGrantLevel): void {
        this.db.prepare('UPDATE task_goals SET grant_level = ?, updated_at = ? WHERE id = ?').run(grantLevel, Date.now(), id)
    }

    addBudget(id: string, cards: number): void {
        this.db.prepare('UPDATE task_goals SET card_budget = card_budget + ?, updated_at = ? WHERE id = ?').run(cards, Date.now(), id)
    }

    /** Count one wake for today; false (and nothing counted) when `limit` is reached. */
    takeWake(id: string, limit: number, now = Date.now()): boolean {
        const day = goalWakeDay(now)
        const result = this.db.prepare(`
            UPDATE task_goals
            SET wakes = CASE WHEN wake_day = ? THEN wakes + 1 ELSE 1 END, wake_day = ?
            WHERE id = ? AND (wake_day IS NOT ? OR wakes < ?)
        `).run(day, day, id, day, limit)
        return result.changes > 0
    }

    /** A wake that did not reach the lead does not count. */
    giveBackWake(id: string): void {
        this.db.prepare('UPDATE task_goals SET wakes = MAX(wakes - 1, 0) WHERE id = ?').run(id)
    }

    /** The owner pressed continue: a fresh day's allowance. */
    resetWakes(id: string): void {
        this.db.prepare('UPDATE task_goals SET wakes = 0 WHERE id = ?').run(id)
    }

    touch(id: string): void {
        this.db.prepare('UPDATE task_goals SET updated_at = ? WHERE id = ?').run(Date.now(), id)
    }

    listTaskIds(goalId: string): string[] {
        const rows = this.db.prepare(
            'SELECT task_id FROM task_goal_cards WHERE goal_id = ? ORDER BY created_at ASC, rowid ASC'
        ).all(goalId) as Array<{ task_id: string }>
        return rows.map((row) => row.task_id)
    }

    goalIdForTask(taskId: string): string | null {
        const row = this.db.prepare('SELECT goal_id FROM task_goal_cards WHERE task_id = ?').get(taskId) as { goal_id: string } | undefined
        return row?.goal_id ?? null
    }

    addCard(goalId: string, taskId: string): void {
        this.db.prepare('INSERT OR IGNORE INTO task_goal_cards (goal_id, task_id, created_at) VALUES (?, ?, ?)').run(goalId, taskId, Date.now())
    }

    removeCard(goalId: string, taskId: string): void {
        this.db.prepare('DELETE FROM task_goal_cards WHERE goal_id = ? AND task_id = ?').run(goalId, taskId)
    }

    /** What the hub last told the lead about a card; null before the first look. */
    getSeen(taskId: string): string | null {
        const row = this.db.prepare('SELECT seen FROM task_goal_cards WHERE task_id = ?').get(taskId) as { seen: string | null } | undefined
        return row?.seen ?? null
    }

    /** Swap in a new fingerprint; false when it was already this one (nothing new). */
    swapSeen(taskId: string, seen: string): boolean {
        const result = this.db.prepare('UPDATE task_goal_cards SET seen = ? WHERE task_id = ? AND seen IS NOT ?').run(seen, taskId, seen)
        return result.changes > 0
    }

    addAsk(goalId: string, input: { kind: TaskGoalAskKind; title: string; detail: string; taskId?: string | null; runId?: string | null }): TaskGoalAsk {
        // One open merge / deploy ask per card / run: the lead asking twice
        // must not leave two buttons that do the same thing.
        if (input.kind !== 'ask') {
            const existing = this.db.prepare(`
                SELECT * FROM task_goal_asks
                WHERE goal_id = ? AND kind = ? AND resolved_at IS NULL AND COALESCE(task_id, '') = ? AND COALESCE(run_id, '') = ?
            `).get(goalId, input.kind, input.taskId ?? '', input.runId ?? '') as AskRow | undefined
            if (existing) return toAsk(existing)
        }
        const id = randomUUID()
        const now = Date.now()
        this.db.prepare(`
            INSERT INTO task_goal_asks (id, goal_id, kind, title, detail, task_id, run_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, goalId, input.kind, input.title, input.detail, input.taskId ?? null, input.runId ?? null, now)
        this.touch(goalId)
        return toAsk(this.db.prepare('SELECT * FROM task_goal_asks WHERE id = ?').get(id) as AskRow)
    }

    getAsk(goalId: string, askId: string): TaskGoalAsk | null {
        const row = this.db.prepare('SELECT * FROM task_goal_asks WHERE id = ? AND goal_id = ? AND resolved_at IS NULL').get(askId, goalId) as AskRow | undefined
        return row ? toAsk(row) : null
    }

    /** Close an ask; false when someone closed it first. */
    resolveAsk(goalId: string, askId: string): boolean {
        const result = this.db.prepare('UPDATE task_goal_asks SET resolved_at = ? WHERE id = ? AND goal_id = ? AND resolved_at IS NULL')
            .run(Date.now(), askId, goalId)
        if (result.changes > 0) this.touch(goalId)
        return result.changes > 0
    }

    /** Questions are answered by talking to the lead: close them all when the owner does. */
    resolveQuestionAsks(goalId: string): number {
        const result = this.db.prepare(`UPDATE task_goal_asks SET resolved_at = ? WHERE goal_id = ? AND kind = 'ask' AND resolved_at IS NULL`)
            .run(Date.now(), goalId)
        if (result.changes > 0) this.touch(goalId)
        return result.changes
    }

    /** Close open deploy asks whose deploy runs have finished or no longer exist. */
    resolveDeployAsks(goalId: string, runIds: readonly string[]): number {
        const unique = [...new Set(runIds.filter((id) => id.length > 0))]
        if (unique.length === 0) return 0
        const placeholders = unique.map(() => '?').join(', ')
        const result = this.db.prepare(`
            UPDATE task_goal_asks
            SET resolved_at = ?
            WHERE goal_id = ? AND kind = 'deploy' AND resolved_at IS NULL AND run_id IN (${placeholders})
        `).run(Date.now(), goalId, ...unique)
        if (result.changes > 0) this.touch(goalId)
        return result.changes
    }

    resolveAllAsks(goalId: string): void {
        this.db.prepare('UPDATE task_goal_asks SET resolved_at = ? WHERE goal_id = ? AND resolved_at IS NULL').run(Date.now(), goalId)
    }

    listOpenAsks(goalId: string): TaskGoalAsk[] {
        const rows = this.db.prepare(
            'SELECT * FROM task_goal_asks WHERE goal_id = ? AND resolved_at IS NULL ORDER BY created_at ASC'
        ).all(goalId) as AskRow[]
        return rows.map(toAsk)
    }

    enqueueEvent(goalId: string, text: string): void {
        this.db.prepare('INSERT INTO task_goal_events (goal_id, text, created_at) VALUES (?, ?, ?)').run(goalId, text, Date.now())
    }

    listEvents(goalId: string): Array<{ id: number; text: string; createdAt: number }> {
        const rows = this.db.prepare('SELECT id, text, created_at FROM task_goal_events WHERE goal_id = ? ORDER BY id ASC')
            .all(goalId) as Array<{ id: number; text: string; created_at: number }>
        return rows.map((row) => ({ id: row.id, text: row.text, createdAt: row.created_at }))
    }

    goalIdsWithEvents(): string[] {
        const rows = this.db.prepare('SELECT DISTINCT goal_id FROM task_goal_events').all() as Array<{ goal_id: string }>
        return rows.map((row) => row.goal_id)
    }

    /** Drop delivered events, up to and including `lastId`. */
    dropEvents(goalId: string, lastId: number): void {
        this.db.prepare('DELETE FROM task_goal_events WHERE goal_id = ? AND id <= ?').run(goalId, lastId)
    }
}
