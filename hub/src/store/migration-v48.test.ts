import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GardenerConfigExistsError, SCHEMA_VERSION, Store } from './index'

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('schema migration v47 to v48', () => {
    it('creates gardener_configs and gardener_reports, prevents duplicate workdir watches, and cascades on user delete', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v48-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        const seeded = new Store(dbPath)
        const alice = seeded.workspaceUsers.create({ namespace: 'default', name: 'alice', paths: ['/work/alice'] })
        seeded.close()

        const legacy = new Database(dbPath)
        legacy.exec('DROP TABLE gardener_reports; DROP TABLE gardener_configs; PRAGMA user_version = 47;')
        legacy.close()

        const store = new Store(dbPath)
        const db = (store as unknown as { db: Database }).db
        expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)

        const cfg = store.gardener.create({
            namespace: 'default',
            workspaceUserId: alice.id,
            name: 'app',
            workdir: '/work/alice/app',
            spawn: { flavor: 'agy' }
        })
        expect(() => store.gardener.create({
            namespace: 'default',
            workspaceUserId: alice.id,
            name: 'app-dup',
            workdir: '/work/alice/app',
            spawn: { flavor: 'agy' }
        })).toThrow(GardenerConfigExistsError)

        const report = store.gardener.insertReport({
            configId: cfg.id,
            namespace: 'default',
            workdir: cfg.workdir,
            status: 'ok',
            summary: 'Clean',
            totalFindings: 0,
            newFindings: 0,
            resolvedFindings: 0,
            checks: [],
            findings: []
        })
        expect(store.gardener.getLatestReport(cfg.id)?.id).toBe(report.id)

        store.workspaceUsers.delete(alice.id, 'default')
        expect(store.gardener.listForUser('default', alice.id)).toEqual([])
        expect(store.gardener.getLatestReport(cfg.id)).toBeNull()
        store.close()
    })
})
