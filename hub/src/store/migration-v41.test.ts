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

describe('schema migration v40 to v41', () => {
    it('adds deploy runs and keeps the reports', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v41-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        const fresh = new Store(dbPath)
        const report = fresh.bugReports.create({
            namespace: 'default', sourceHub: '37.1', reporterId: 'lr', reporterName: 'lr', text: 'x',
            sessionId: null, taskId: null, screenshots: [], context: null
        }, 1)
        fresh.close()
        const legacy = new Database(dbPath)
        legacy.exec('DROP TABLE deploy_runs; PRAGMA user_version = 40')
        legacy.close()

        const store = new Store(dbPath)
        const db = (store as unknown as { db: Database }).db
        expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(47)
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
})
