import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION, Store, WorkspaceUserPreferencesTooLargeError } from './index'

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('schema migration v55 to v56', () => {
    it('creates workspace_user_preferences idempotently without touching existing tables and cascades on user delete', () => {
        const dir = mkdtempSync(join(tmpdir(), 'dugong-migration-v56-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'dugong.db')

        const seeded = new Store(dbPath)
        const alice = seeded.workspaceUsers.create({ namespace: 'default', name: 'Alice', paths: ['/work/alice'] })
        const bob = seeded.workspaceUsers.create({ namespace: 'team-b', name: 'Bob', paths: ['/work/bob'] })
        seeded.close()

        // Simulate a v55 database (including an unrelated pre-existing table such as assistant_proactive_*).
        const raw = new Database(dbPath)
        raw.exec(`
            DROP TABLE IF EXISTS workspace_user_preferences;
            CREATE TABLE IF NOT EXISTS assistant_proactive_jobs (
                id TEXT PRIMARY KEY,
                payload TEXT NOT NULL
            );
            INSERT INTO assistant_proactive_jobs (id, payload) VALUES ('job-1', '{"keep":true}');
            PRAGMA user_version = 55;
        `)
        raw.close()

        // First migration run: v55 -> v56
        const migrated = new Store(dbPath)
        expect(migrated.workspaceUsers.get(alice.id, 'default')?.name).toBe('Alice')
        expect(migrated.workspaceUsers.getPreferences(alice.id, 'default')).toEqual({
            workspaceUserId: alice.id,
            preferences: {},
            updatedAt: 0
        })
        // Cross-namespace isolation at store level
        expect(migrated.workspaceUsers.getPreferences(alice.id, 'team-b')).toBeNull()
        expect(migrated.workspaceUsers.getPreferences(bob.id, 'default')).toBeNull()

        // Patch preferences: auto-merges lastWorkdir into recentWorkdirs, dedupes & caps at 6, preserves null & unknown extension keys.
        const patched1 = migrated.workspaceUsers.patchPreferences(alice.id, 'default', {
            lastWorkdir: '/work/alice/repo-a',
            lastFlavor: 'codex',
            lastGoalFlavor: 'agy',
            lastGoalModel: 'gemini-4-neon-xhigh',
            lastMachineId: null,
            consoleChartsHidden: true,
            acknowledgedFues: ['scratchlist', 'scratchlist', 'skill-repos'],
            futureFlag: 'preserved'
        })
        expect(patched1).not.toBeNull()
        expect(patched1?.preferences).toEqual({
            lastWorkdir: '/work/alice/repo-a',
            recentWorkdirs: ['/work/alice/repo-a'],
            lastFlavor: 'codex',
            lastGoalFlavor: 'agy',
            lastGoalModel: 'gemini-4-neon-xhigh',
            lastMachineId: null,
            consoleChartsHidden: true,
            acknowledgedFues: ['scratchlist', 'skill-repos'],
            futureFlag: 'preserved'
        })

        // Subsequent partial patch merges cleanly and caps recentWorkdirs at 6 deduplicated entries.
        const patched2 = migrated.workspaceUsers.patchPreferences(alice.id, 'default', {
            lastWorkdir: '/work/alice/repo-7',
            recentWorkdirs: [
                '/work/alice/repo-7',
                '/work/alice/repo-6/',
                '/work/alice/repo-6',
                '/work/alice/repo-5',
                '/work/alice/repo-4',
                '/work/alice/repo-3',
                '/work/alice/repo-2',
                '/work/alice/repo-1'
            ],
            lastMachineId: 'machine-1'
        })
        expect(patched2?.preferences.recentWorkdirs).toEqual([
            '/work/alice/repo-7',
            '/work/alice/repo-6/',
            '/work/alice/repo-5',
            '/work/alice/repo-4',
            '/work/alice/repo-3',
            '/work/alice/repo-2'
        ])
        expect(patched2?.preferences.lastMachineId).toBe('machine-1')
        expect(patched2?.preferences.lastFlavor).toBe('codex')
        expect(patched2?.preferences.consoleChartsHidden).toBe(true)
        expect((patched2?.preferences as Record<string, unknown>).futureFlag).toBe('preserved')

        // Oversized payload is rejected cleanly.
        expect(() => migrated.workspaceUsers.patchPreferences(alice.id, 'default', {
            hugeExtension: 'x'.repeat(40_000)
        })).toThrow(WorkspaceUserPreferencesTooLargeError)

        // Switching lastMachineId back to null (auto) persists null explicitly.
        const patchedAuto = migrated.workspaceUsers.patchPreferences(alice.id, 'default', {
            lastMachineId: null
        })
        expect(patchedAuto?.preferences.lastMachineId).toBeNull()

        migrated.close()

        // Verify idempotency: reset user_version back to 55 and reopen; existing data and unrelated tables remain intact.
        const rerun = new Database(dbPath)
        rerun.exec('PRAGMA user_version = 55;')
        rerun.close()

        const reopened = new Store(dbPath)
        expect(reopened.workspaceUsers.getPreferences(alice.id, 'default')?.preferences.lastWorkdir).toBe('/work/alice/repo-7')

        // Verify deleting workspace_user cascades to workspace_user_preferences.
        expect(reopened.workspaceUsers.delete(alice.id, 'default')).toBe(true)
        reopened.close()

        const check = new Database(dbPath)
        expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
        expect(check.prepare('SELECT COUNT(*) as count FROM workspace_user_preferences WHERE workspace_user_id = ?').get(alice.id)).toEqual({ count: 0 })
        expect(check.prepare('SELECT payload FROM assistant_proactive_jobs WHERE id = ?').get('job-1')).toEqual({ payload: '{"keep":true}' })
        check.close()
    })
})
