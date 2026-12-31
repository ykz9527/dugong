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

describe('schema migration v48 to v49', () => {
    it('moves non-archived ready conversation cards with a session to review once, leaving other ready cards untouched', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v49-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        const seeded = new Store(dbPath)
        const seedSession = (id: string) => {
            seeded.sessions.getOrCreateSession(
                id,
                { path: '/work/app', host: 'box' },
                null,
                'default',
                undefined,
                undefined,
                undefined,
                id
            )
        }
        seedSession('sess-conv')
        seedSession('sess-task')
        seedSession('sess-archived')

        const legacyConv = seeded.tasks.create({
            namespace: 'default',
            title: 'Legacy ready conversation',
            prompt: 'Continue work',
            workdir: '/work/app',
            column: 'ready',
            spawn: { flavor: 'claude', kind: 'conversation' }
        })
        const convRun = seeded.tasks.startRun({
            taskId: legacyConv.id,
            namespace: 'default',
            origin: 'user',
            sessionId: 'sess-conv',
            column: 'ready'
        })
        if (convRun.outcome === 'started') {
            seeded.tasks.finishRun(convRun.run.id, { status: 'succeeded', column: 'ready' })
        }

        const draftConv = seeded.tasks.create({
            namespace: 'default',
            title: 'Unstarted conversation draft',
            prompt: 'Not started yet',
            workdir: '/work/app',
            column: 'ready',
            spawn: { flavor: 'claude', kind: 'conversation' }
        })

        const regularTask = seeded.tasks.create({
            namespace: 'default',
            title: 'Regular parked task',
            prompt: 'Parked on purpose',
            workdir: '/work/app',
            column: 'ready',
            spawn: { flavor: 'claude', kind: 'task' }
        })
        const taskRun = seeded.tasks.startRun({
            taskId: regularTask.id,
            namespace: 'default',
            origin: 'user',
            sessionId: 'sess-task',
            column: 'ready'
        })
        if (taskRun.outcome === 'started') {
            seeded.tasks.finishRun(taskRun.run.id, { status: 'succeeded', column: 'ready' })
        }

        const archivedConv = seeded.tasks.create({
            namespace: 'default',
            title: 'Archived conversation',
            prompt: 'Old',
            workdir: '/work/app',
            column: 'ready',
            spawn: { flavor: 'claude', kind: 'conversation' }
        })
        const archivedRun = seeded.tasks.startRun({
            taskId: archivedConv.id,
            namespace: 'default',
            origin: 'user',
            sessionId: 'sess-archived',
            column: 'ready'
        })
        if (archivedRun.outcome === 'started') {
            seeded.tasks.finishRun(archivedRun.run.id, { status: 'succeeded', column: 'ready' })
        }
        seeded.tasks.archive(archivedConv.id, 'default')

        const corruptTask = seeded.tasks.create({
            namespace: 'default',
            title: 'Corrupt spawn JSON',
            prompt: 'Should not crash',
            workdir: '/work/app',
            column: 'ready',
            spawn: { flavor: 'claude' }
        })
        seeded.close()

        // Simulate a v48 database before upgrading to v49.
        const legacy = new Database(dbPath)
        legacy.prepare('UPDATE tasks SET spawn_config = ? WHERE id = ?').run('{not-valid-json', corruptTask.id)
        legacy.exec('PRAGMA user_version = 48;')
        legacy.close()

        const store = new Store(dbPath)
        const db = (store as unknown as { db: Database }).db
        expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)

        expect(store.tasks.get(legacyConv.id)?.column).toBe('review')
        expect(store.tasks.get(draftConv.id)?.column).toBe('ready')
        expect(store.tasks.get(regularTask.id)?.column).toBe('ready')
        expect(store.tasks.get(archivedConv.id)?.column).toBe('ready')
        expect((db.prepare('SELECT column_id FROM tasks WHERE id = ?').get(corruptTask.id) as { column_id: string }).column_id).toBe('ready')

        // Migration is strictly one-time: manually parking the conversation card
        // in `ready` afterwards survives a subsequent restart.
        store.tasks.move(legacyConv.id, 'default', 'ready')
        store.close()

        const reopened = new Store(dbPath)
        expect(reopened.tasks.get(legacyConv.id)?.column).toBe('ready')
        reopened.close()
    })
})
