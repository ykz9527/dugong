import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION, Store } from './index'

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('schema migration v50 to v51', () => {
    it('replaces the step-list goal tables and keeps the cards', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v51-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        const seeded = new Store(dbPath)
        const task = seeded.tasks.create({ namespace: 'default', title: 'Card', prompt: 'Do it', workdir: '/w', spawn: {} })
        seeded.close()

        const raw = new Database(dbPath)
        raw.exec(`
            DROP TABLE task_goal_events; DROP TABLE task_goal_asks; DROP TABLE task_goal_cards; DROP TABLE task_goals;
            CREATE TABLE task_goals (id TEXT PRIMARY KEY, namespace TEXT NOT NULL, workspace_user_id TEXT NOT NULL, title TEXT NOT NULL,
                status TEXT NOT NULL, pause_reason TEXT, pause_task_id TEXT, machine_id TEXT, workdir TEXT NOT NULL,
                spawn_config TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
            CREATE TABLE task_goal_steps (goal_id TEXT NOT NULL, task_id TEXT NOT NULL UNIQUE, position INTEGER NOT NULL,
                done_when TEXT NOT NULL, started_at INTEGER, PRIMARY KEY (goal_id, task_id));
            INSERT INTO task_goals VALUES ('g', 'default', 'u', 'Old', 'draft', NULL, NULL, NULL, '/w', '{}', 1, 1);
            INSERT INTO task_goal_steps VALUES ('g', '${task.id}', 0, 'merged', NULL);
            PRAGMA user_version = 50;
        `)
        raw.close()

        const migrated = new Store(dbPath)
        expect(migrated.tasks.get(task.id)?.title).toBe('Card')
        expect(migrated.taskGoals.get('g')).toBeNull()
        const goal = migrated.taskGoals.create({
            namespace: 'default', workspaceUserId: 'u', title: 'Goal', machineId: null, workdir: '/w', spawn: {}, leadTaskId: task.id
        })
        expect(goal.status).toBe('aligning')
        expect(goal.grantLevel).toBe(2)
        migrated.close()

        const check = new Database(dbPath)
        const tables = (check.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'task_goal%'").all() as Array<{ name: string }>).map((row) => row.name).sort()
        expect(tables).toEqual(['task_goal_asks', 'task_goal_cards', 'task_goal_events', 'task_goals'])
        expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
        check.close()
    })
})
