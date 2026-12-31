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

describe('schema migration v35 to v36', () => {
    it('adds the bug report tables and keeps a timeline per report', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v36-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        new Store(dbPath).close()
        const legacy = new Database(dbPath)
        legacy.exec('DROP TABLE bug_report_events; DROP TABLE bug_reports; PRAGMA user_version = 35;')
        legacy.close()

        const migrated = new Store(dbPath)
        const db = (migrated as unknown as { db: Database }).db
        expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)

        const report = migrated.bugReports.create({
            namespace: 'default',
            sourceHub: '37.1',
            reporterId: 'u-1',
            reporterName: 'lee',
            text: '发消息一直显示发送中',
            sessionId: 's-1',
            taskId: null,
            screenshots: [{ mimeType: 'image/png', size: 10 }],
            context: { client: { route: '/sessions/s-1' } }
        }, 1_000)
        expect(report.status).toBe('received')
        expect(migrated.bugReports.listByReporter('default', 'u-1').map((r) => r.id)).toEqual([report.id])
        expect(migrated.bugReports.listByReporter('default', null)).toEqual([])

        const moved = migrated.bugReports.addEvent(report.id, { status: 'fixing', note: '已定位', actorName: 'Kai' }, 2_000)
        expect(moved?.status).toBe('fixing')
        expect(moved?.updatedAt).toBe(2_000)
        expect(migrated.bugReports.listEvents(report.id).map((event) => event.kind)).toEqual(['created', 'status', 'note'])

        expect(migrated.bugReports.delete(report.id)).toBe(true)
        expect(migrated.bugReports.listEvents(report.id)).toEqual([])
        migrated.close()
    })
})
