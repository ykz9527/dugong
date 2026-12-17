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

describe('schema migration v38 to v39', () => {
    it('adds the feedback table, keeps tasks, and drops a card\'s feedback with the card', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v39-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        const seeded = new Store(dbPath)
        const task = seeded.tasks.create({ namespace: 'default', title: 't', prompt: 'p', workdir: '/repo', machineId: 'm', spawn: { flavor: 'codex' } })
        seeded.close()
        const legacy = new Database(dbPath)
        legacy.exec('DROP TABLE task_feedback; PRAGMA user_version = 38')
        legacy.close()

        const store = new Store(dbPath)
        const db = (store as unknown as { db: Database }).db
        expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(44)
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
})
