import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertSafeTestDatabasePathForTests, SCHEMA_VERSION, Store } from './index'

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

function makeDbPath(label: string): string {
    const dir = mkdtempSync(join(tmpdir(), `dugong-migration-${label}-`))
    tempDirs.push(dir)
    return join(dir, 'dugong.db')
}

function getUserVersion(store: Store): number {
    const db = (store as unknown as { db: Database }).db
    return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
}

function rewind(dbPath: string, sql: string): void {
    const legacy = new Database(dbPath)
    legacy.exec(sql)
    legacy.close()
}

describe('schema migrations (consolidated add-column / add-table suite)', () => {
    it('v21 -> v22: adds pinned and global_pinned columns with unpinned defaults', () => {
        const dbPath = makeDbPath('v22')
        new Store(dbPath).close()
        rewind(dbPath, 'ALTER TABLE sessions DROP COLUMN pinned; ALTER TABLE sessions DROP COLUMN global_pinned; PRAGMA user_version = 21;')

        const migrated = new Store(dbPath)
        expect(getUserVersion(migrated)).toBe(SCHEMA_VERSION)
        const session = migrated.sessions.getOrCreateSession('migration-pin', {}, null, 'default')
        expect(session.pinned).toBe(false)
        expect(session.globalPinned).toBe(false)
        migrated.close()
    })

    it('v22 -> v27: adds events, event_links, and messages.delivery_state', () => {
        const dbPath = makeDbPath('v23')
        new Store(dbPath).close()
        rewind(dbPath, 'DROP TABLE IF EXISTS event_links; DROP TABLE IF EXISTS events; PRAGMA user_version = 22;')

        const migrated = new Store(dbPath)
        const db = (migrated as unknown as { db: Database }).db
        const events = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'").get() as { name: string } | null
        const links = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'event_links'").get() as { name: string } | null
        expect(events?.name).toBe('events')
        expect(links?.name).toBe('event_links')
        const columns = db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>
        expect(columns.map((column) => column.name)).toContain('delivery_state')
        expect(getUserVersion(migrated)).toBe(SCHEMA_VERSION)
        migrated.close()
    })

    it('v33 -> v34: adds session_mode to existing schedules defaulting to fresh', () => {
        const dbPath = makeDbPath('v34')
        const seeded = new Store(dbPath)
        const task = seeded.tasks.create({ namespace: 'default', title: 'Nightly', prompt: 'Check.', workdir: '/repo', spawn: { flavor: 'claude' } })
        seeded.taskSchedules.upsert({
            taskId: task.id, namespace: 'default', cron: '0 9 * * *', tz: 'UTC',
            catchup: true, overlap: 'skip', sessionMode: 'continue', maxRunMs: 3_600_000, nextRunAt: 1_000
        })
        seeded.close()
        rewind(dbPath, 'ALTER TABLE task_schedules DROP COLUMN session_mode; PRAGMA user_version = 33;')

        const migrated = new Store(dbPath)
        expect(getUserVersion(migrated)).toBe(SCHEMA_VERSION)
        expect(migrated.taskSchedules.get(task.id)?.sessionMode).toBe('fresh')
        migrated.close()
    })

    it('v34 -> v35: adds assistant_machine_id to workspace_users defaulting to null', () => {
        const dbPath = makeDbPath('v35')
        const seeded = new Store(dbPath)
        const user = seeded.workspaceUsers.create({ namespace: 'default', name: 'Kai', paths: ['/work/kai'] })
        seeded.assistant.setAgent(user.id, 'default', 'codex')
        seeded.close()
        rewind(dbPath, 'ALTER TABLE workspace_users DROP COLUMN assistant_machine_id; PRAGMA user_version = 34;')

        const migrated = new Store(dbPath)
        expect(getUserVersion(migrated)).toBe(SCHEMA_VERSION)
        expect(migrated.assistant.getMachineId(user.id, 'default')).toBeNull()
        expect(migrated.assistant.getAgent(user.id, 'default')).toBe('codex')
        migrated.assistant.setMachineId(user.id, 'default', 'm-1')
        expect(migrated.assistant.getMachineId(user.id, 'default')).toBe('m-1')
        migrated.close()
    })

    it('v38 -> v39: adds task_feedback, preserves tasks, and cascades on card deletion', () => {
        const dbPath = makeDbPath('v39')
        const seeded = new Store(dbPath)
        const task = seeded.tasks.create({ namespace: 'default', title: 't', prompt: 'p', workdir: '/repo', machineId: 'm', spawn: { flavor: 'codex' } })
        seeded.close()
        rewind(dbPath, 'DROP TABLE task_feedback; PRAGMA user_version = 38;')

        const store = new Store(dbPath)
        expect(getUserVersion(store)).toBe(SCHEMA_VERSION)
        expect(store.tasks.get(task.id)?.title).toBe('t')

        store.taskFeedback.record(task.id, 'ci:abc')
        store.taskFeedback.record(task.id, 'ci:abc')
        store.taskFeedback.record(task.id, 'ci-limit')
        expect(store.taskFeedback.count(task.id, 'ci:')).toBe(1)
        store.taskFeedback.clear(task.id, 'ci')
        expect(store.taskFeedback.has(task.id, 'ci-limit')).toBe(false)

        store.taskFeedback.record(task.id, 'conflict:abc')
        store.tasks.delete(task.id, 'default')
        expect(store.taskFeedback.has(task.id, 'conflict:abc')).toBe(false)
        store.close()
    })

    it('v40 -> v41: adds deploy_runs and keeps existing bug reports', () => {
        const dbPath = makeDbPath('v41')
        const fresh = new Store(dbPath)
        const report = fresh.bugReports.create({
            namespace: 'default', sourceHub: '37.1', reporterId: 'user-a', reporterName: 'user-a', text: 'x',
            sessionId: null, taskId: null, screenshots: [], context: null
        }, 1)
        fresh.close()
        rewind(dbPath, 'DROP TABLE deploy_runs; PRAGMA user_version = 40;')

        const store = new Store(dbPath)
        expect(getUserVersion(store)).toBe(SCHEMA_VERSION)
        expect(store.bugReports.get(report.id)?.text).toBe('x')

        const run = store.deployRuns.create({ reportIds: [report.id], pulls: [{ url: 'u', number: 7, mergeCommit: 'c' }] }, 5)
        expect(store.deployRuns.transition(run.id, ['ready'], 'deploying')).toBe(false)
        expect(store.deployRuns.transition(run.id, ['checking'], 'ready', null, 6)).toBe(true)
        expect(store.deployRuns.listUnnotified().map((entry) => entry.id)).toEqual([run.id])
        store.deployRuns.markNotified(run.id, 'ready')
        expect(store.deployRuns.listUnnotified()).toEqual([])
        expect(store.deployRuns.reportIdsInRuns()).toEqual(new Set([report.id]))
        store.close()
    })

    it('v41 -> v42: adds task_auto_reviews keyed per commit and cascades on card deletion', () => {
        const dbPath = makeDbPath('v42')
        const seeded = new Store(dbPath)
        const task = seeded.tasks.create({ namespace: 'default', title: 't', prompt: 'p', workdir: '/repo', machineId: 'm', spawn: { flavor: 'codex' } })
        seeded.close()
        rewind(dbPath, 'DROP TABLE task_auto_reviews; PRAGMA user_version = 41;')

        const store = new Store(dbPath)
        expect(getUserVersion(store)).toBe(SCHEMA_VERSION)
        expect(store.tasks.get(task.id)?.title).toBe('t')

        const review = {
            taskId: task.id, headSha: 'abc', prNumber: 3, model: 'opus', outcome: 'ok' as const, summary: 's',
            findings: [{ severity: 'major' as const, file: 'a.ts', line: 4, title: 'Bug', detail: 'd' }], error: null, createdAt: 1
        }
        store.taskAutoReviews.record(review)
        store.taskAutoReviews.record({ ...review, summary: 'second', createdAt: 2 })
        expect(store.taskAutoReviews.get(task.id, 'abc')).toEqual(review)
        store.taskAutoReviews.record({ ...review, headSha: 'def', findings: [], createdAt: 3 })
        expect(store.taskAutoReviews.list(task.id).map((entry) => entry.headSha)).toEqual(['def', 'abc'])

        store.tasks.delete(task.id, 'default')
        expect(store.taskAutoReviews.list(task.id)).toEqual([])
        store.close()
    })
})

describe('Store test-runtime database path guard', () => {
    it('blocks protected user data directories and non-temp paths in test mode while allowing memory and tmpdir', () => {
        const testEnv: NodeJS.ProcessEnv = { NODE_ENV: 'test' }
        const fakeHome = '/home/user'
        const fakeTmp = '/tmp/dugong-test-root'

        expect(() => assertSafeTestDatabasePathForTests(':memory:', { env: testEnv, homeDir: fakeHome, tmpDir: fakeTmp })).not.toThrow()
        expect(() => assertSafeTestDatabasePathForTests('file::memory:?cache=shared', { env: testEnv, homeDir: fakeHome, tmpDir: fakeTmp })).not.toThrow()
        expect(() => assertSafeTestDatabasePathForTests('/tmp/dugong-test-root/case-1/dugong.db', { env: testEnv, homeDir: fakeHome, tmpDir: fakeTmp })).not.toThrow()

        for (const blocked of [
            '/home/user/.dugong/dugong.db',
            '/home/user/.dugong-local/dugong.db',
            '/home/user/.hapi/hapi.db',
            '/home/user/.pitwall-local/dugong.db'
        ]) {
            expect(() => assertSafeTestDatabasePathForTests(blocked, { env: testEnv, homeDir: fakeHome, tmpDir: fakeTmp }))
                .toThrow(/Refusing to open protected user SQLite database in test mode/)
        }

        expect(() => assertSafeTestDatabasePathForTests('/var/lib/dugong/dugong.db', { env: testEnv, homeDir: fakeHome, tmpDir: fakeTmp }))
            .toThrow(/Refusing to open non-temporary SQLite database in test mode/)

        // Production runtime (non-test env) is unaffected.
        expect(() => assertSafeTestDatabasePathForTests('/home/user/.dugong/dugong.db', { env: {}, homeDir: fakeHome, tmpDir: fakeTmp }))
            .not.toThrow()
    })
})
