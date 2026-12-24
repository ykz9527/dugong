import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import {
    TaskGoalDoneWhenSchema,
    TaskGoalStatusSchema,
    type TaskGoal,
    type TaskGoalDoneWhen,
    type TaskGoalStatus,
    type TaskGoalStep
} from '@hapi/protocol'

/**
 * Goals (schema v50, `docs/dugong-2.0/goals-design.md`). Membership lives in
 * `task_goal_steps`, not on `tasks`: a card belongs to at most one goal, and
 * deleting the card or the goal drops the step with it.
 */
export const TASK_GOAL_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS task_goals (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        workspace_user_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        pause_reason TEXT,
        pause_task_id TEXT,
        machine_id TEXT,
        workdir TEXT NOT NULL,
        spawn_config TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_goals_owner
        ON task_goals(namespace, workspace_user_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_task_goals_status
        ON task_goals(status);

    CREATE TABLE IF NOT EXISTS task_goal_steps (
        goal_id TEXT NOT NULL REFERENCES task_goals(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        done_when TEXT NOT NULL,
        started_at INTEGER,
        PRIMARY KEY (goal_id, task_id)
    );
    CREATE INDEX IF NOT EXISTS idx_task_goal_steps_goal
        ON task_goal_steps(goal_id, position);
`

type GoalRow = {
    id: string
    namespace: string
    workspace_user_id: string
    title: string
    status: string
    pause_reason: string | null
    pause_task_id: string | null
    machine_id: string | null
    workdir: string
    spawn_config: string
    created_at: number
    updated_at: number
}

type StepRow = {
    goal_id: string
    task_id: string
    position: number
    done_when: string
    started_at: number | null
}

export type StoredTaskGoal = TaskGoal & {
    /** The card whose failed start paused the goal; resume restarts it. */
    pauseTaskId: string | null
    spawn: unknown
}

function toStep(row: StepRow): TaskGoalStep {
    const doneWhen = TaskGoalDoneWhenSchema.safeParse(row.done_when)
    return {
        taskId: row.task_id,
        position: row.position,
        doneWhen: doneWhen.success ? doneWhen.data : 'manual',
        startedAt: row.started_at
    }
}

export class TaskGoalStore {
    constructor(private readonly db: Database) {}

    private toGoal(row: GoalRow): StoredTaskGoal {
        const status = TaskGoalStatusSchema.safeParse(row.status)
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
            pauseTaskId: row.pause_task_id,
            machineId: row.machine_id,
            workdir: row.workdir,
            spawn,
            steps: this.listSteps(row.id),
            createdAt: row.created_at,
            updatedAt: row.updated_at
        }
    }

    create(input: {
        namespace: string
        workspaceUserId: string
        title: string
        machineId: string | null
        workdir: string
        spawn: unknown
    }): StoredTaskGoal {
        const id = randomUUID()
        const now = Date.now()
        this.db.prepare(`
            INSERT INTO task_goals (id, namespace, workspace_user_id, title, status, machine_id, workdir, spawn_config, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)
        `).run(id, input.namespace, input.workspaceUserId, input.title, input.machineId, input.workdir, JSON.stringify(input.spawn ?? {}), now, now)
        const created = this.get(id)
        if (!created) throw new Error(`Failed to read back goal ${id}`)
        return created
    }

    get(id: string): StoredTaskGoal | null {
        const row = this.db.prepare('SELECT * FROM task_goals WHERE id = ?').get(id) as GoalRow | undefined
        return row ? this.toGoal(row) : null
    }

    getByNamespace(id: string, namespace: string): StoredTaskGoal | null {
        const goal = this.get(id)
        return goal && goal.namespace === namespace ? goal : null
    }

    list(namespace: string, workspaceUserId: string): StoredTaskGoal[] {
        const rows = this.db.prepare(
            'SELECT * FROM task_goals WHERE namespace = ? AND workspace_user_id = ? ORDER BY created_at DESC'
        ).all(namespace, workspaceUserId) as GoalRow[]
        return rows.map((row) => this.toGoal(row))
    }

    listByStatus(status: TaskGoalStatus): StoredTaskGoal[] {
        const rows = this.db.prepare('SELECT * FROM task_goals WHERE status = ?').all(status) as GoalRow[]
        return rows.map((row) => this.toGoal(row))
    }

    setTitle(id: string, title: string): void {
        this.db.prepare('UPDATE task_goals SET title = ?, updated_at = ? WHERE id = ?').run(title, Date.now(), id)
    }

    /**
     * Move a goal from one of `from` to `to`. Conditional, so two callers
     * racing the same transition (a click and the runner) settle on one.
     */
    transition(
        id: string,
        from: readonly TaskGoalStatus[],
        to: TaskGoalStatus,
        pause?: { reason: string | null; taskId: string | null }
    ): boolean {
        const placeholders = from.map(() => '?').join(', ')
        const result = this.db.prepare(`
            UPDATE task_goals
            SET status = ?, pause_reason = ?, pause_task_id = ?, updated_at = ?
            WHERE id = ? AND status IN (${placeholders})
        `).run(to, pause?.reason ?? null, pause?.taskId ?? null, Date.now(), id, ...from)
        return result.changes > 0
    }

    touch(id: string): void {
        this.db.prepare('UPDATE task_goals SET updated_at = ? WHERE id = ?').run(Date.now(), id)
    }

    delete(id: string): void {
        this.db.prepare('DELETE FROM task_goals WHERE id = ?').run(id)
    }

    listSteps(goalId: string): TaskGoalStep[] {
        const rows = this.db.prepare(
            'SELECT * FROM task_goal_steps WHERE goal_id = ? ORDER BY position ASC'
        ).all(goalId) as StepRow[]
        return rows.map(toStep)
    }

    goalIdForTask(taskId: string): string | null {
        const row = this.db.prepare('SELECT goal_id FROM task_goal_steps WHERE task_id = ?').get(taskId) as { goal_id: string } | undefined
        return row?.goal_id ?? null
    }

    /** Appends unless `position` is given. False when the card is already in a goal. */
    addStep(goalId: string, taskId: string, doneWhen: TaskGoalDoneWhen, startedAt: number | null = null): boolean {
        const result = this.db.prepare(`
            INSERT OR IGNORE INTO task_goal_steps (goal_id, task_id, position, done_when, started_at)
            VALUES (?, ?, (SELECT COALESCE(MAX(position), -1) + 1 FROM task_goal_steps WHERE goal_id = ?), ?, ?)
        `).run(goalId, taskId, goalId, doneWhen, startedAt)
        return result.changes > 0
    }

    removeStep(goalId: string, taskId: string): void {
        this.db.prepare('DELETE FROM task_goal_steps WHERE goal_id = ? AND task_id = ?').run(goalId, taskId)
    }

    /** Rewrites order and rules for the listed cards (all of the goal's cards). */
    setSteps(goalId: string, steps: ReadonlyArray<{ taskId: string; doneWhen: TaskGoalDoneWhen }>): void {
        const update = this.db.prepare('UPDATE task_goal_steps SET position = ?, done_when = ? WHERE goal_id = ? AND task_id = ?')
        this.db.transaction(() => {
            steps.forEach((step, index) => update.run(index, step.doneWhen, goalId, step.taskId))
        })()
    }

    /**
     * Claim a step for starting. Only the caller that flips `started_at`
     * from null may start the card: a second evaluation of the same event,
     * or a tick racing a click, finds the step taken and does nothing.
     */
    claimStart(goalId: string, taskId: string): boolean {
        const result = this.db.prepare(`
            UPDATE task_goal_steps SET started_at = ? WHERE goal_id = ? AND task_id = ? AND started_at IS NULL
        `).run(Date.now(), goalId, taskId)
        return result.changes > 0
    }

    /** Undo a claim so the step can be started again (resume after a failed start). */
    releaseStart(goalId: string, taskId: string): void {
        this.db.prepare('UPDATE task_goal_steps SET started_at = NULL WHERE goal_id = ? AND task_id = ?').run(goalId, taskId)
    }

    markStarted(goalId: string, taskId: string): void {
        this.db.prepare(`
            UPDATE task_goal_steps SET started_at = COALESCE(started_at, ?) WHERE goal_id = ? AND task_id = ?
        `).run(Date.now(), goalId, taskId)
    }

    /** Started steps of active goals, for the hub-wide limit. */
    listStartedTaskIdsOfActiveGoals(): string[] {
        const rows = this.db.prepare(`
            SELECT s.task_id FROM task_goal_steps s JOIN task_goals g ON g.id = s.goal_id
            WHERE s.started_at IS NOT NULL AND g.status IN ('active', 'paused')
        `).all() as Array<{ task_id: string }>
        return rows.map((row) => row.task_id)
    }
}
