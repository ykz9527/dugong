import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION, Store } from './index'

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('schema migration v43 to v44', () => {
    it('adds tasks.progress column, keeps existing cards, and clears progress on new run or move to done', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v44-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        const seeded = new Store(dbPath)
        const task = seeded.tasks.create({ namespace: 'default', title: 't', prompt: 'p', workdir: '/repo', machineId: 'm', spawn: { flavor: 'codex' } })
        seeded.close()

        const legacy = new Database(dbPath)
        legacy.exec('ALTER TABLE tasks DROP COLUMN progress; PRAGMA user_version = 43;')
        legacy.close()

        const store = new Store(dbPath)
        const db = (store as unknown as { db: Database }).db
        expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
        expect(store.tasks.get(task.id)?.progress).toBeNull()

        const reported = { text: 'Writing tests', percent: 60, updatedAt: 1_700_000_000_000 }
        const withProgress = store.tasks.setProgress(task.id, 'default', reported)
        expect(withProgress?.progress).toEqual(reported)

        const started = store.tasks.startRun({ taskId: task.id, namespace: 'default', origin: 'user', column: 'running' })
        expect(started.outcome).toBe('started')
        if (started.outcome === 'started') {
            expect(started.task.progress).toBeNull()
            store.tasks.finishRun(started.run.id, { status: 'succeeded', column: 'review' })
        }

        store.tasks.setProgress(task.id, 'default', reported)
        const done = store.tasks.move(task.id, 'default', 'done')
        expect(done?.progress).toBeNull()
        store.close()
    })
})
