import { Database } from 'bun:sqlite'
import { describe, expect, it, spyOn } from 'bun:test'
import { Store } from '../store'
import { logUnhandledRejection } from '../startHub'
import { RpcTargetMissingError } from '../sync/rpcGateway'
import { extractDryRunErrorLines, sanitizeDryRunDatabase } from './run'

describe('dry-run error line detection', () => {
    it('ignores expected offline-runner RpcTargetMissingError dumps in minified and dev Bun logs', () => {
        const minifiedDump = [
            'dugong hub starting...',
            '[Hub] Dry-run mode enabled: skipping external pollers and outbound wake timers',
            '[TaskOrchestrator] Failed to stop session s-1 2320 | ... class T1 extends Error{constructor(A,B){super(B==="handler-not-registered"?`RPC handler not registered: ${A}`:`RPC socket disconnected: ${A}`);this.name="RpcTargetMissingError";this.code=B;this.method=A}}',
            '                                                                                                                                                                                                                                                                                                 ^',
            'RpcTargetMissingError: RPC handler not registered: machine-1:stop-session',
            '      code: "handler-not-registered",',
            '    method: "machine-1:stop-session",',
            '',
            '      at rpcCall (/$bunfs/root/dugong:2320:1234)',
            '      at errorHandler (/$bunfs/root/dugong:2320:1500)',
            '',
            '108 |         super(reason === "handler-not-registered" ? `RPC handler not registered: ${method}` : `RPC socket disconnected: ${method}`)',
            '              ^',
            'RpcTargetMissingError: RPC socket disconnected: sess-2:abort',
            '      code: "socket-disconnected",',
            '    method: "sess-2:abort"',
            '      at new RpcTargetMissingError (/srv/dugong/hub/src/sync/rpcGateway.ts:108:9)',
            '[TaskOrchestrator] Stop session s-1 skipped (runner offline: handler-not-registered, machine-1:stop-session)',
            '[hub] Unhandled offline RPC (socket-disconnected): sess-2:abort',
            '[TaskPrSync] deliver to task-1 skipped (target offline: handler-not-registered, machine-1:spawn)'
        ].join('\n')

        expect(extractDryRunErrorLines(minifiedDump)).toEqual([])
    })

    it('still catches real runtime, SQLite, migration, and unhandled rejection errors even alongside RpcTargetMissingError', () => {
        const mixedLog = [
            '[TaskOrchestrator] Failed to stop session s-1 2320 | ... class T1 extends Error{this.name="RpcTargetMissingError"}',
            '                                                              ^',
            'RpcTargetMissingError: RPC handler not registered: m1:stop-session',
            '      at rpcCall (/$bunfs/root/dugong:2320:1234)',
            '',
            '[hub] Unhandled promise rejection: Error: database migration v58 failed',
            'SQLiteError: no such column: missing_col',
            'TypeError: undefined is not an object (evaluating "foo.bar")'
        ].join('\n')

        const found = extractDryRunErrorLines(mixedLog)
        expect(found).toEqual([
            '[hub] Unhandled promise rejection: Error: database migration v58 failed',
            'SQLiteError: no such column: missing_col',
            'TypeError: undefined is not an object (evaluating "foo.bar")'
        ])
    })

    it('does not let a minified line containing RpcTargetMissingError mask a real error thrown on that same line', () => {
        const sameMinifiedLine = [
            '2320 | ... class T1 extends Error{constructor(A,B){super(`RPC handler not registered: ${A}`);this.name="RpcTargetMissingError"}} function crash(){return bad.prop}',
            '                                                                                                                                                              ^',
            'TypeError: undefined is not an object (evaluating "bad.prop")',
            '      at crash (/$bunfs/root/dugong:2320:9999)'
        ].join('\n')

        const found = extractDryRunErrorLines(sameMinifiedLine)
        expect(found).toHaveLength(2)
        expect(found[0]).toContain('2320 |')
        expect(found[1]).toContain('TypeError: undefined is not an object')
    })
})

describe('sanitizeDryRunDatabase', () => {
    it('clears outbound and wake queues while keeping main production data intact', () => {
        const store = new Store(':memory:')
        const db = (store as unknown as { db: Database }).db

        const user = store.workspaceUsers.create({ namespace: 'default', name: 'Owner', paths: ['/repo'] })
        const leadTask = store.tasks.create({
            namespace: 'default',
            title: 'Goal lead',
            prompt: 'lead',
            workdir: '/repo',
            machineId: 'm1',
            isolation: 'simple',
            column: 'ready',
            spawn: { flavor: 'claude' }
        })
        const goal = store.taskGoals.create({
            namespace: 'default',
            workspaceUserId: user.id,
            title: 'Ship fix',
            machineId: 'm1',
            workdir: '/repo',
            spawn: { flavor: 'claude' },
            leadTaskId: leadTask.id
        })
        store.taskGoals.enqueueEvent(goal.id, 'pending wake event that should not fire during dry-run')
        store.taskGoals.addAsk(goal.id, { kind: 'ask', title: 'Keep me', detail: 'main ask' })
        store.push.addPushSubscription('default', { endpoint: 'https://push.example/sub', p256dh: 'p256', auth: 'auth' })
        const binding = store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: user.id,
            ilinkBotId: 'bot-1',
            ilinkUserId: 'wx-user-1',
            botToken: 'tok',
            baseUrl: 'https://ilink.example',
            cdnBaseUrl: 'https://cdn.example'
        })
        db.prepare(`
            INSERT INTO weixin_pending_alerts (id, binding_id, dedupe_key, title, body, created_at)
            VALUES ('a1', ?, 'k1', 'title', 'alert', 1)
        `).run(binding.id)
        db.prepare(`
            INSERT INTO weixin_active_turns (session_id, binding_id, after_seq, created_at)
            VALUES ('s1', ?, 0, 1)
        `).run(binding.id)
        store.deployRuns.enqueuePendingPull({
            url: 'https://github.com/ykz9527/dugong/pull/77',
            number: 77,
            mergeCommit: '7'.repeat(40)
        }, 1)

        const cleared = sanitizeDryRunDatabase(db)
        expect(cleared).toContain('task_goal_events')
        expect(cleared).toContain('push_subscriptions')
        expect(cleared).toContain('weixin_pending_alerts')
        expect(cleared).toContain('weixin_active_turns')
        expect(cleared).toContain('deploy_pending_pulls')

        // Transient wake/outbound queues are cleared.
        expect(store.taskGoals.goalIdsWithEvents()).toEqual([])
        expect((db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get() as { n: number }).n).toBe(0)
        expect((db.prepare('SELECT COUNT(*) AS n FROM weixin_pending_alerts').get() as { n: number }).n).toBe(0)
        expect((db.prepare('SELECT COUNT(*) AS n FROM weixin_active_turns').get() as { n: number }).n).toBe(0)
        expect(store.deployRuns.listPendingPulls()).toEqual([])

        // Main data remains untouched.
        expect(store.tasks.get(leadTask.id)?.title).toBe('Goal lead')
        expect(store.taskGoals.get(goal.id)?.title).toBe('Ship fix')
        expect(store.taskGoals.get(goal.id)?.asks).toHaveLength(1)
        expect(store.weixin.getById(binding.id)).not.toBeNull()
        store.close()
    })

    it('skips missing tables cleanly on minimal databases', () => {
        const db = new Database(':memory:')
        db.exec('CREATE TABLE task_goal_events (id INTEGER PRIMARY KEY, goal_id TEXT, text TEXT);')
        db.exec("INSERT INTO task_goal_events (goal_id, text) VALUES ('g1', 'wake');")
        expect(sanitizeDryRunDatabase(db)).toEqual(['task_goal_events'])
        expect((db.prepare('SELECT COUNT(*) AS n FROM task_goal_events').get() as { n: number }).n).toBe(0)
        db.close()
    })
})

describe('logUnhandledRejection', () => {
    it('downgrades RpcTargetMissingError to a single-line warning without dumping an error stack', () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => {})
        const error = spyOn(console, 'error').mockImplementation(() => {})
        try {
            logUnhandledRejection(new RpcTargetMissingError('m1:stop-session', 'handler-not-registered'))
            expect(error).not.toHaveBeenCalled()
            expect(warn).toHaveBeenCalledTimes(1)
            const line = String(warn.mock.calls[0]?.[0] ?? '')
            expect(line).toContain('handler-not-registered')
            expect(line).toContain('m1:stop-session')
            expect(extractDryRunErrorLines(line)).toEqual([])

            logUnhandledRejection(new Error('unexpected failure'))
            expect(error).toHaveBeenCalledTimes(1)
        } finally {
            warn.mockRestore()
            error.mockRestore()
        }
    })
})
