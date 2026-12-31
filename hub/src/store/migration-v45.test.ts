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

describe('schema migration v44 to v45', () => {
    it('creates skill_repos table, preserves workspace users, and cascades personal repo deletion', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v45-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        const seeded = new Store(dbPath)
        const alice = seeded.workspaceUsers.create({ namespace: 'default', name: 'alice', paths: ['/work/alice'] })
        seeded.close()

        const legacy = new Database(dbPath)
        legacy.exec('DROP TABLE skill_repos; PRAGMA user_version = 44;')
        legacy.close()

        const store = new Store(dbPath)
        const db = (store as unknown as { db: Database }).db
        expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)

        const team = store.skillRepos.create({
            namespace: 'default',
            scope: 'team',
            workspaceUserId: null,
            name: 'team-pack',
            repoUrl: 'https://example.com/team.git',
            branch: 'main'
        })
        const personal = store.skillRepos.create({
            namespace: 'default',
            scope: 'user',
            workspaceUserId: alice.id,
            name: 'alice-pack',
            repoUrl: 'https://example.com/alice.git',
            branch: 'main'
        })

        expect(store.skillRepos.listForScope('default', [alice.id]).map((r) => r.id)).toEqual([personal.id, team.id])
        expect(store.skillRepos.listForScope('default', []).map((r) => r.id)).toEqual([team.id])

        // Deleting workspace user cascades personal skill repos while keeping team repos intact.
        store.workspaceUsers.delete(alice.id, 'default')
        expect(store.skillRepos.get(personal.id, 'default')).toBeNull()
        expect(store.skillRepos.get(team.id, 'default')?.id).toBe(team.id)
        store.close()
    })
})
