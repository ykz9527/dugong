import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AssistantChannelBotAlreadyBoundError, SCHEMA_VERSION, Store } from './index'

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('schema migration v58 to v59', () => {
    it('creates assistant_channel_* tables idempotently, enforces bot uniqueness, redacts secrets, and cascades on user delete', () => {
        const dir = mkdtempSync(join(tmpdir(), 'dugong-migration-v59-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'dugong.db')

        const seeded = new Store(dbPath)
        const alice = seeded.workspaceUsers.create({
            namespace: 'default',
            name: 'Alice',
            paths: ['/workspace/demo-a']
        })
        const bob = seeded.workspaceUsers.create({
            namespace: 'default',
            name: 'Bob',
            paths: ['/workspace/demo-b']
        })
        seeded.close()

        // Simulate a v58 database before assistant_channel_* tables existed.
        const raw = new Database(dbPath)
        raw.exec(`
            DROP TABLE IF EXISTS assistant_channel_active_turns;
            DROP TABLE IF EXISTS assistant_channel_pending_alerts;
            DROP TABLE IF EXISTS assistant_channel_daily_quota;
            DROP TABLE IF EXISTS assistant_channel_alert_dedupe;
            DROP TABLE IF EXISTS assistant_channel_bindings;
            PRAGMA user_version = 58;
        `)
        raw.close()

        // First migration run: v58 -> v59.
        const migrated = new Store(dbPath)
        const feishu = migrated.assistantChannels.upsertBinding({
            namespace: 'default',
            workspaceUserId: alice.id,
            platform: 'feishu',
            botIdentity: 'feishu:cli_demo_001',
            botName: 'DemoBot',
            targetUserId: 'ou_alice_9999',
            credentials: {
                platform: 'feishu',
                appId: 'cli_demo_001',
                appSecret: 'super-secret-feishu-key',
                domain: 'feishu'
            }
        })
        expect(feishu.platform).toBe('feishu')
        expect(feishu.targetUserId).toBe('ou_alice_9999')

        // Safe summary must never expose raw secrets.
        const summary = migrated.assistantChannels.toSummary(feishu)
        expect(JSON.stringify(summary)).not.toContain('super-secret-feishu-key')
        expect(summary.windowState).toBe('active')
        expect(summary.meta.domain).toBe('feishu')

        // Another user cannot bind the same bot identity.
        expect(() => migrated.assistantChannels.upsertBinding({
            namespace: 'default',
            workspaceUserId: bob.id,
            platform: 'feishu',
            botIdentity: 'feishu:cli_demo_001',
            credentials: {
                platform: 'feishu',
                appId: 'cli_demo_001',
                appSecret: 'super-secret-feishu-key',
                domain: 'feishu'
            }
        })).toThrow(AssistantChannelBotAlreadyBoundError)

        // Same user can bind multiple platforms simultaneously.
        const qq = migrated.assistantChannels.upsertBinding({
            namespace: 'default',
            workspaceUserId: alice.id,
            platform: 'qq',
            botIdentity: 'official:prod:102030405',
            credentials: {
                platform: 'qq',
                mode: 'official',
                appId: '102030405',
                appSecret: 'qq-secret-value',
                sandbox: false
            }
        })
        expect(migrated.assistantChannels.listByWorkspaceUser('default', alice.id)).toHaveLength(2)

        migrated.assistantChannels.enqueuePendingAlert(feishu.id, {
            dedupeKey: 'task:t1:blocked',
            title: '[阻塞] Demo',
            body: 'Failed'
        })
        migrated.assistantChannels.upsertActiveTurn({
            sessionId: 'sess-1',
            bindingId: qq.id,
            afterSeq: 5,
            createdAt: 1_700_000_000_000
        })
        migrated.close()

        // Re-run migration idempotently.
        const rerun = new Database(dbPath)
        rerun.exec('PRAGMA user_version = 58;')
        rerun.close()

        const reopened = new Store(dbPath)
        expect(reopened.assistantChannels.listByWorkspaceUser('default', alice.id)).toHaveLength(2)
        expect(reopened.assistantChannels.countPendingAlerts(feishu.id)).toBe(1)
        expect(reopened.assistantChannels.listActiveTurns()).toHaveLength(1)

        // Cascade delete when workspace user is removed.
        reopened.workspaceUsers.delete(alice.id, 'default')
        expect(reopened.assistantChannels.listByWorkspaceUser('default', alice.id)).toEqual([])
        expect(reopened.assistantChannels.listActiveTurns()).toEqual([])
        reopened.close()

        const check = new Database(dbPath)
        expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
        check.close()
    })
})
