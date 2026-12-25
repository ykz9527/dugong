import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION, Store } from './index'

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('schema migration v53 to v54', () => {
    it('adds weixin_active_turns table, supports upsert/match-delete/expiry, and cascades on user delete', () => {
        const dir = mkdtempSync(join(tmpdir(), 'dugong-migration-v54-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'dugong.db')

        const seeded = new Store(dbPath)
        const alice = seeded.workspaceUsers.create({ namespace: 'default', name: 'Alice', paths: ['/work/alice'] })
        const binding = seeded.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: alice.id,
            ilinkBotId: 'bot54@im.bot',
            ilinkUserId: 'alice54@im.wechat',
            botToken: 'tok-v54-secret',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })
        seeded.close()

        const raw = new Database(dbPath)
        raw.exec(`
            DROP TABLE weixin_active_turns;
            PRAGMA user_version = 53;
        `)
        raw.close()

        const migrated = new Store(dbPath)
        migrated.weixin.upsertActiveTurn({
            sessionId: 'sess-1',
            bindingId: binding.id,
            afterSeq: 12,
            createdAt: 1000
        })
        expect(migrated.weixin.getActiveTurn('sess-1')).toEqual({
            sessionId: 'sess-1',
            bindingId: binding.id,
            afterSeq: 12,
            createdAt: 1000
        })

        // Matched delete refuses stale metadata and succeeds on exact match.
        expect(migrated.weixin.deleteActiveTurn('sess-1', { bindingId: binding.id, afterSeq: 99, createdAt: 1000 })).toBe(false)
        expect(migrated.weixin.deleteActiveTurn('sess-1', { bindingId: binding.id, afterSeq: 12, createdAt: 1000 })).toBe(true)
        expect(migrated.weixin.getActiveTurn('sess-1')).toBeNull()

        // Upsert + expiry cleanup + cascade on workspace user delete.
        migrated.weixin.upsertActiveTurn({ sessionId: 'sess-old', bindingId: binding.id, afterSeq: 1, createdAt: 500 })
        migrated.weixin.upsertActiveTurn({ sessionId: 'sess-fresh', bindingId: binding.id, afterSeq: 2, createdAt: 2000 })
        expect(migrated.weixin.deleteExpiredActiveTurns(1000)).toBe(1)
        expect(migrated.weixin.listActiveTurns().map((t) => t.sessionId)).toEqual(['sess-fresh'])

        expect(migrated.workspaceUsers.delete(alice.id, 'default')).toBe(true)
        expect(migrated.weixin.listActiveTurns()).toEqual([])
        migrated.close()

        const check = new Database(dbPath)
        expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
        check.close()
    })
})
