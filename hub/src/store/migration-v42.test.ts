import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from './index'

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('schema migration v41 to v42', () => {
    it('adds automatic reviews, one per commit, dropped with the card', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v42-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        const seeded = new Store(dbPath)
        const task = seeded.tasks.create({ namespace: 'default', title: 't', prompt: 'p', workdir: '/repo', machineId: 'm', spawn: { flavor: 'codex' } })
        seeded.close()
        const legacy = new Database(dbPath)
        legacy.exec('DROP TABLE task_auto_reviews; PRAGMA user_version = 41')
        legacy.close()

        const store = new Store(dbPath)
        const db = (store as unknown as { db: Database }).db
        expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(45)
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
