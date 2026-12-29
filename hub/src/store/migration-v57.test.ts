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

describe('schema migration v56 to v57', () => {
    it('creates deploy_pending_pulls idempotently and supports URL deduplication with latest mergeCommit across restarts', () => {
        const dir = mkdtempSync(join(tmpdir(), 'dugong-migration-v57-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'dugong.db')

        const seeded = new Store(dbPath)
        const existingRun = seeded.deployRuns.create({
            reportIds: [],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/10', number: 10, mergeCommit: 'a'.repeat(40) }]
        }, 100)
        seeded.close()

        // Simulate a v56 database before deploy_pending_pulls existed.
        const raw = new Database(dbPath)
        raw.exec(`
            DROP TABLE IF EXISTS deploy_pending_pulls;
            PRAGMA user_version = 56;
        `)
        raw.close()

        // First migration run: v56 -> v57.
        const migrated = new Store(dbPath)
        expect(migrated.deployRuns.get(existingRun.id)?.id).toBe(existingRun.id)
        expect(migrated.deployRuns.listPendingPulls()).toEqual([])

        // Enqueue multiple PRs and re-enqueue the first PR with a newer mergeCommit.
        migrated.deployRuns.enqueuePendingPull({
            url: 'https://github.com/ykz9527/dugong/pull/66',
            number: 66,
            mergeCommit: '1'.repeat(40),
            title: 'first title',
            taskTitle: 'Task 66',
            sessionId: 'sess-66'
        }, 1000)
        migrated.deployRuns.enqueuePendingPull({
            url: 'https://github.com/ykz9527/dugong/pull/67',
            number: 67,
            mergeCommit: '2'.repeat(40),
            title: 'second title'
        }, 1010)
        migrated.deployRuns.enqueuePendingPull({
            url: 'https://github.com/ykz9527/dugong/pull/66',
            number: 66,
            mergeCommit: '3'.repeat(40)
        }, 1020)

        expect(migrated.deployRuns.countPendingPulls()).toBe(2)
        expect(migrated.deployRuns.listPendingPulls()).toEqual([
            {
                url: 'https://github.com/ykz9527/dugong/pull/66',
                number: 66,
                mergeCommit: '3'.repeat(40),
                title: 'first title',
                taskTitle: 'Task 66',
                sessionId: 'sess-66'
            },
            {
                url: 'https://github.com/ykz9527/dugong/pull/67',
                number: 67,
                mergeCommit: '2'.repeat(40),
                title: 'second title'
            }
        ])
        migrated.close()

        // Verify idempotency & persistence across restart.
        const rerun = new Database(dbPath)
        rerun.exec('PRAGMA user_version = 56;')
        rerun.close()

        const reopened = new Store(dbPath)
        expect(reopened.deployRuns.listPendingPulls()).toHaveLength(2)

        // Matching removal refuses stale mergeCommit and deletes only exact (url, mergeCommit).
        expect(reopened.deployRuns.removePendingPullsMatching([
            { url: 'https://github.com/ykz9527/dugong/pull/66', mergeCommit: '1'.repeat(40) }
        ])).toBe(0)
        expect(reopened.deployRuns.removePendingPullsMatching([
            { url: 'https://github.com/ykz9527/dugong/pull/66', mergeCommit: '3'.repeat(40) }
        ])).toBe(1)
        expect(reopened.deployRuns.listPendingPulls().map((pull) => pull.number)).toEqual([67])
        reopened.close()

        const check = new Database(dbPath)
        expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
        check.close()
    })
})
