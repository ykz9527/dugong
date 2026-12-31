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

describe('schema migration v46 to v47', () => {
    it('creates task_triggers and task_trigger_events, enforces dedup, and cascades on user delete', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v47-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        const seeded = new Store(dbPath)
        const alice = seeded.workspaceUsers.create({ namespace: 'default', name: 'alice', paths: ['/work/alice'] })
        seeded.close()

        const legacy = new Database(dbPath)
        legacy.exec('DROP TABLE task_trigger_events; DROP TABLE task_triggers; PRAGMA user_version = 46;')
        legacy.close()

        const store = new Store(dbPath)
        const db = (store as unknown as { db: Database }).db
        expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)

        const trigger = store.taskTriggers.create({
            namespace: 'default',
            workspaceUserId: alice.id,
            name: 'acme/app · #dugong',
            kind: 'github_issue_label',
            repoUrl: 'https://github.com/acme/app',
            repoSlug: 'acme/app',
            label: 'dugong',
            workdir: '/work/alice/app',
            spawn: { flavor: 'agy' }
        })

        expect(store.taskTriggers.listForUser('default', alice.id)).toHaveLength(1)

        const claimed = store.taskTriggers.claimEvent({
            triggerId: trigger.id,
            namespace: 'default',
            eventKey: 'issue:42',
            eventTitle: '#42 Fix login crash',
            eventUrl: 'https://github.com/acme/app/issues/42'
        })
        expect(claimed).not.toBeNull()
        // Same (trigger_id, event_key) cannot be claimed twice.
        const duplicate = store.taskTriggers.claimEvent({
            triggerId: trigger.id,
            namespace: 'default',
            eventKey: 'issue:42',
            eventTitle: '#42 Fix login crash'
        })
        expect(duplicate).toBeNull()

        store.taskTriggers.updateEvent(claimed!.id, { taskId: 'task-1', status: 'started' })
        const events = store.taskTriggers.listEventsForTriggers([trigger.id])
        expect(events).toHaveLength(1)
        expect(events[0]).toMatchObject({ taskId: 'task-1', status: 'started' })

        // Deleting the workspace user cascades triggers and events.
        store.workspaceUsers.delete(alice.id, 'default')
        expect(store.taskTriggers.listForUser('default', alice.id)).toEqual([])
        expect(store.taskTriggers.listEventsForTriggers([trigger.id])).toEqual([])
        store.close()
    })
})
