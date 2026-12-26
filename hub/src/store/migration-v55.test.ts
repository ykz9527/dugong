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

describe('schema migration v54 to v55', () => {
    it('adds isolation column to task_goals defaulting existing rows to worktree and preserving simple goals', () => {
        const dir = mkdtempSync(join(tmpdir(), 'dugong-migration-v55-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'dugong.db')

        const seeded = new Store(dbPath)
        const alice = seeded.workspaceUsers.create({ namespace: 'default', name: 'Alice', paths: ['/work/alice'] })
        const lead = seeded.tasks.create({
            namespace: 'default',
            title: 'Lead',
            prompt: 'p',
            workdir: '/work/alice/repo',
            isolation: 'simple',
            column: 'ready',
            spawn: { flavor: 'claude' }
        })
        seeded.close()

        // Simulate a v54 database where task_goals existed without the isolation column.
        const raw = new Database(dbPath)
        raw.exec(`
            PRAGMA foreign_keys = OFF;
            DROP TABLE task_goals;
            CREATE TABLE task_goals (
                id TEXT PRIMARY KEY,
                namespace TEXT NOT NULL,
                workspace_user_id TEXT NOT NULL,
                title TEXT NOT NULL,
                status TEXT NOT NULL,
                pause_reason TEXT,
                machine_id TEXT,
                workdir TEXT NOT NULL,
                spawn_config TEXT NOT NULL DEFAULT '{}',
                brief TEXT,
                brief_confirmed_at INTEGER,
                pending_brief TEXT,
                grant_level INTEGER NOT NULL DEFAULT 2,
                lead_task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
                lead_key TEXT NOT NULL,
                card_budget INTEGER NOT NULL DEFAULT 12,
                wake_day TEXT,
                wakes INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                done_at INTEGER
            );
            INSERT INTO task_goals (id, namespace, workspace_user_id, title, status, machine_id, workdir, spawn_config, lead_task_id, lead_key, created_at, updated_at)
            VALUES ('g-old', 'default', '${alice.id}', 'Legacy Goal', 'active', 'm1', '/work/alice/repo', '{"flavor":"claude"}', '${lead.id}', 'key', 100, 100);
            PRAGMA foreign_keys = ON;
            PRAGMA user_version = 54;
        `)
        raw.close()

        const migrated = new Store(dbPath)
        expect(migrated.taskGoals.get('g-old')?.isolation).toBe('worktree')

        const lead2 = migrated.tasks.create({
            namespace: 'default',
            title: 'Simple Lead',
            prompt: 'p',
            workdir: '/work/alice/slides',
            isolation: 'simple',
            column: 'ready',
            spawn: { flavor: 'agy', model: 'gemini-4-neon-xhigh', permissionMode: 'always-proceed' }
        })
        const simpleGoal = migrated.taskGoals.create({
            namespace: 'default',
            workspaceUserId: alice.id,
            title: 'Slides Goal',
            machineId: 'm1',
            workdir: '/work/alice/slides',
            isolation: 'simple',
            spawn: { flavor: 'agy', model: 'gemini-4-neon-xhigh', permissionMode: 'always-proceed' },
            leadTaskId: lead2.id
        })
        expect(simpleGoal.isolation).toBe('simple')
        expect(migrated.taskGoals.get(simpleGoal.id)?.isolation).toBe('simple')
        migrated.close()

        const check = new Database(dbPath)
        expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
        check.close()
    })
})
