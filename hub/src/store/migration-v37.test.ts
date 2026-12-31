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

const V36_BUG_REPORTS = `
    CREATE TABLE bug_reports (
        id TEXT PRIMARY KEY, namespace TEXT NOT NULL, source_hub TEXT NOT NULL,
        reporter_id TEXT, reporter_name TEXT, text TEXT NOT NULL, status TEXT NOT NULL,
        session_id TEXT, task_id TEXT, screenshots TEXT NOT NULL, context TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE bug_report_events (
        id TEXT PRIMARY KEY, report_id TEXT NOT NULL REFERENCES bug_reports(id) ON DELETE CASCADE,
        at INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT, note TEXT, actor_name TEXT
    );
`

describe('schema migration v36 to v37', () => {
    it('keeps v36 reports and adds forwarding', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v37-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        new Store(dbPath).close()
        const legacy = new Database(dbPath)
        legacy.exec(`DROP TABLE bug_report_events; DROP TABLE bug_reports; ${V36_BUG_REPORTS}`)
        legacy.exec(`INSERT INTO bug_reports VALUES ('r-old', 'default', '37.1', NULL, NULL, 'old', 'fixing', NULL, NULL, '[]', NULL, 1, 1)`)
        legacy.exec('PRAGMA user_version = 36')
        legacy.close()

        const store = new Store(dbPath)
        const db = (store as unknown as { db: Database }).db
        expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
        expect(store.bugReports.get('r-old')).toMatchObject({ status: 'fixing', forwarding: null, centerId: null, originId: null, triage: null, signature: null, duplicateOf: null })
        // Already past triage: the queue leaves it alone.
        expect(store.bugReports.listUntriaged()).toEqual([])

        // Forwarding hub side.
        const local = store.bugReports.create({
            namespace: 'default', sourceHub: '37.2', reporterId: 'lr', reporterName: 'lr', text: 'x',
            sessionId: null, taskId: null, screenshots: [], context: null, forwarding: 'pending'
        }, 10)
        expect(store.bugReports.listPendingForward().map((r) => r.id)).toEqual([local.id])
        store.bugReports.markForwarded(local.id, 'center-1')
        expect(store.bugReports.listPendingForward()).toEqual([])
        expect(store.bugReports.listForwardedOpen().map((r) => r.centerId)).toEqual(['center-1'])

        const centerEvents = [
            { id: 'e-created', at: 11, kind: 'created' as const, status: 'received' as const, note: null, actorName: 'lr' },
            { id: 'e-fix', at: 12, kind: 'status' as const, status: 'fixing' as const, note: null, actorName: 'Kai' }
        ]
        expect(store.bugReports.mirrorCenter(local.id, 'fixing', centerEvents, 20).map((e) => e.id)).toEqual(['e-fix'])
        expect(store.bugReports.mirrorCenter(local.id, 'fixing', centerEvents, 30)).toEqual([])
        expect(store.bugReports.get(local.id)?.status).toBe('fixing')
        expect(store.bugReports.listEvents(local.id).map((e) => e.kind)).toEqual(['created', 'status'])

        // Center side: one row per (source hub, origin id).
        const intake = store.bugReports.create({
            namespace: 'default', sourceHub: '37.2', reporterId: null, reporterName: 'lr', text: 'x',
            sessionId: null, taskId: null, screenshots: [], context: null, originId: local.id
        }, 40)
        expect(store.bugReports.getByOrigin('37.2', local.id)?.id).toBe(intake.id)
        expect(() => store.bugReports.create({
            namespace: 'default', sourceHub: '37.2', reporterId: null, reporterName: 'lr', text: 'x',
            sessionId: null, taskId: null, screenshots: [], context: null, originId: local.id
        })).toThrow()
        expect(store.bugReports.getForwardedByIds([intake.id, local.id]).map((r) => r.id)).toEqual([intake.id])
        store.close()
    })
})
