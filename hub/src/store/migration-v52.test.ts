import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION, Store, WeixinBotAlreadyBoundError } from './index'

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('schema migration v51 to v52', () => {
    it('adds Weixin binding tables, prevents cross-user hijacking, and cascades on user delete', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v52-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        const seeded = new Store(dbPath)
        const alice = seeded.workspaceUsers.create({ namespace: 'default', name: 'Alice', paths: ['/work/alice'] })
        const bob = seeded.workspaceUsers.create({ namespace: 'default', name: 'Bob', paths: ['/work/bob'] })
        seeded.close()

        const raw = new Database(dbPath)
        raw.exec(`
            DROP TABLE IF EXISTS weixin_active_turns;
            DROP TABLE weixin_pending_alerts;
            DROP TABLE weixin_daily_quota;
            DROP TABLE weixin_alert_dedupe;
            DROP TABLE weixin_bindings;
            PRAGMA user_version = 51;
        `)
        raw.close()

        const migrated = new Store(dbPath)
        const binding = migrated.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: alice.id,
            ilinkBotId: 'abcd1234@im.bot',
            ilinkUserId: 'wxuser9999@im.wechat',
            botToken: 'secret-bot-token',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })
        expect(binding.status).toBe('active')
        expect(binding.config.alertsEnabled).toBe(true)

        // Same bot id cannot be bound to another workspace user.
        expect(() => migrated.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: bob.id,
            ilinkBotId: 'abcd1234@im.bot',
            ilinkUserId: 'wxuser9999@im.wechat',
            botToken: 'another-token',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })).toThrow(WeixinBotAlreadyBoundError)

        // Public summary never leaks secret tokens.
        const summary = migrated.weixin.toSummary(binding)
        expect(summary.botIdMasked).toBe('***1234@im.bot')
        expect(summary.userIdMasked).toBe('***9999@im.wechat')
        expect(summary.windowState).toBe('unactivated')
        expect(JSON.stringify(summary)).not.toContain('secret-bot-token')

        migrated.weixin.enqueuePendingAlert(binding.id, {
            dedupeKey: 'task:1:blocked',
            title: 'Blocked',
            body: 'Task failed'
        })
        expect(migrated.weixin.countPendingAlerts(binding.id)).toBe(1)

        // Deleting workspace user cascades Weixin binding and alert state.
        expect(migrated.workspaceUsers.delete(alice.id, 'default')).toBe(true)
        expect(migrated.weixin.getByWorkspaceUser('default', alice.id)).toBeNull()
        expect(migrated.weixin.countPendingAlerts(binding.id)).toBe(0)
        migrated.close()

        const check = new Database(dbPath)
        expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
        check.close()
    })
})
