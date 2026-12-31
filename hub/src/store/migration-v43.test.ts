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

describe('schema migration v42 to v43', () => {
    it('adds versioned task_handoffs table, keeps existing cards, and cascades on task delete', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v43-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        const seeded = new Store(dbPath)
        const task = seeded.tasks.create({ namespace: 'default', title: 't', prompt: 'p', workdir: '/repo', machineId: 'm', spawn: { flavor: 'codex' } })
        seeded.close()

        const legacy = new Database(dbPath)
        legacy.exec('DROP TABLE task_handoffs; PRAGMA user_version = 42')
        legacy.close()

        const store = new Store(dbPath)
        const db = (store as unknown as { db: Database }).db
        expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
        expect(store.tasks.get(task.id)?.title).toBe('t')

        const v1 = store.taskHandoffs.create({
            taskId: task.id,
            headSha: 'abc1234',
            changes: ['Added feature'],
            checks: [{ text: 'Tests pass', status: 'pass' }],
            evidence: [{ kind: 'test', label: 'unit tests', passed: true }]
        })
        const v2 = store.taskHandoffs.create({
            taskId: task.id,
            headSha: 'def5678',
            changes: ['Added feature', 'Fixed edge case'],
            checks: [{ text: 'Tests pass', status: 'pass' }, { text: 'Need decision', status: 'question' }],
            evidence: []
        })
        expect(v1.version).toBe(1)
        expect(v2.version).toBe(2)
        expect(store.taskHandoffs.list(task.id).map((h) => h.version)).toEqual([2, 1])

        const decided = store.taskHandoffs.decide(v2.id, 'accepted')
        expect(decided?.decision).toBe('accepted')

        store.tasks.delete(task.id, 'default')
        expect(store.taskHandoffs.list(task.id)).toEqual([])
        store.close()
    })
})
