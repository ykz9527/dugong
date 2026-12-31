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

describe('schema migration v45 to v46', () => {
    it('creates task_corrections table, records lessons, and cascades on workspace user deletion', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v46-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        const seeded = new Store(dbPath)
        const alice = seeded.workspaceUsers.create({ namespace: 'default', name: 'alice', paths: ['/work/alice'] })
        seeded.close()

        const legacy = new Database(dbPath)
        legacy.exec('DROP TABLE task_corrections; PRAGMA user_version = 45;')
        legacy.close()

        const store = new Store(dbPath)
        const db = (store as unknown as { db: Database }).db
        expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)

        const first = store.taskCorrections.record({
            namespace: 'default',
            workspaceUserId: alice.id,
            sessionId: 'sess-1',
            sourceTaskId: 'task-1',
            workdir: '/work/alice/app',
            target: 'lint',
            title: 'No hardcoded colors',
            description: 'Ban hex colors in web components',
            targetLabel: 'rules/ast-grep',
            createdTaskId: 'task-rule-1',
            createdAt: 1_000
        })
        const second = store.taskCorrections.record({
            namespace: 'default',
            workspaceUserId: alice.id,
            sessionId: 'sess-1',
            workdir: '/work/alice/app',
            target: 'memory',
            title: 'Prefer short replies',
            description: 'Keep summaries concise',
            targetLabel: 'repo',
            createdMemoryId: 'mem-1',
            createdAt: 2_000
        })

        expect(store.taskCorrections.listForUser('default', alice.id).map((r) => r.id)).toEqual([second.id, first.id])
        expect(store.taskCorrections.listForUser('default', alice.id, { since: 1_500 }).map((r) => r.id)).toEqual([second.id])

        store.workspaceUsers.delete(alice.id, 'default')
        expect(store.taskCorrections.listForUser('default', alice.id)).toEqual([])
        store.close()
    })
})
