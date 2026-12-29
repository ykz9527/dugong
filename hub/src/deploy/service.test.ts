import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TaskPullRequest } from '@hapi/protocol'
import type { PushPayload } from '../push/pushService'
import { Store, type StoredBugReport } from '../store'
import { DeployConfigSchema } from './config'
import { checkLiveBeforeSwap } from './run'
import { DeployService, type DeployPhase, type DeployServiceDeps } from './service'

const tempDirs: string[] = []
afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function awaitingDeploy(store: Store, text: string, taskId: string, at = 1): StoredBugReport {
    const report = store.bugReports.create({
        namespace: 'default', sourceHub: '37.1', reporterId: 'lr', reporterName: 'lr', text,
        sessionId: null, taskId: null, screenshots: [], context: null
    }, at)
    store.bugReports.setFix(report.id, { taskId, startedAt: at, cannotReproduce: 0, pullRequestUrl: `https://github.com/ykz9527/dugong/pull/${taskId}` })
    return store.bugReports.addEvent(report.id, { status: 'awaiting_deploy', actorName: '自动修复' }, at) as StoredBugReport
}

function pull(taskId: string, merged: boolean): TaskPullRequest {
    return {
        url: `https://github.com/ykz9527/dugong/pull/${taskId}`,
        number: Number(taskId),
        state: merged ? 'merged' : 'open',
        title: 'fix',
        headBranch: `bugfix-${taskId}`,
        baseBranch: 'main',
        isDraft: false,
        mergeable: null,
        checks: null,
        mergeCommitSha: merged ? `${taskId}`.padEnd(40, 'a') : null,
        checkedAt: 1
    }
}

function setup(overrides: Partial<DeployServiceDeps> = {}) {
    const store = new Store(':memory:')
    let now = 1_000_000
    const merged = new Set<string>()
    const launched: Array<{ runId: string; phase: DeployPhase; autoDeploy?: boolean; force?: boolean }> = []
    const pushes: PushPayload[] = []
    const sent: Array<{ taskId: string; text: string }> = []
    const cleaned: string[] = []
    const running = new Set<string>()
    const service = new DeployService({
        store,
        refreshPull: async (taskId) => pull(taskId, merged.has(taskId)),
        launch: async (runId, phase, options) => {
            launched.push({
                runId,
                phase,
                ...(options?.autoDeploy ? { autoDeploy: true } : {}),
                ...(options?.force ? { force: true } : {})
            })
            running.add(`${runId}-${phase}`)
            return { ok: true }
        },
        isRunning: async (runId, phase) => running.has(`${runId}-${phase}`),
        cleanup: async (run) => {
            cleaned.push(run.id)
        },
        onReportUpdated: () => {},
        notifyAdmins: async (payload) => {
            pushes.push(payload)
        },
        sendToTask: async (taskId, text) => {
            sent.push({ taskId, text })
        },
        now: () => now,
        ...overrides
    })
    return { store, service, merged, launched, pushes, sent, cleaned, running, advance: (ms: number) => { now += ms } }
}

describe('one-tap deploys', () => {
    it('checks merged fixes only, asks admins once the checks pass, and deploys on the tap', async () => {
        const { store, service, merged, launched, pushes } = setup()
        const first = awaitingDeploy(store, 'a', '11')
        awaitingDeploy(store, 'b', '12')

        expect(await service.discover(false)).toMatchObject({ ok: false, status: 409 })
        merged.add('11')
        const started = await service.discover(false)
        if (!started.ok) throw new Error(started.error)
        expect(started.run).toMatchObject({ status: 'checking', reportIds: [first.id], pulls: [{ number: 11, mergeCommit: '11'.padEnd(40, 'a') }] })
        expect(launched).toEqual([{ runId: started.run.id, phase: 'check' }])
        // One at a time.
        merged.add('12')
        expect(await service.discover(false)).toMatchObject({ ok: false, status: 409 })

        // The deploy process passes every gate.
        store.deployRuns.transition(started.run.id, ['checking'], 'ready')
        await service.sync()
        expect(pushes.map((push) => push.title)).toEqual(['部署 #11？'])
        await service.sync()
        expect(pushes).toHaveLength(1)

        expect(await service.confirm(started.run.id)).toMatchObject({ ok: true })
        expect(launched.at(-1)).toEqual({ runId: started.run.id, phase: 'deploy' })
        expect(await service.confirm(started.run.id)).toMatchObject({ ok: false, status: 409 })

        store.deployRuns.update(started.run.id, { scope: 'cli' })
        store.deployRuns.transition(started.run.id, ['deploying'], 'done')
        await service.sync()
        expect(store.bugReports.get(first.id)).toMatchObject({ status: 'deployed' })
        expect(store.bugReports.listEvents(first.id).at(-1)).toMatchObject({ note: '新开的会话生效，正在跑的会话重启后生效', actorName: '自动部署' })
        expect(pushes.at(-1)?.title).toBe('#11 已部署')
    })

    it('announces a deploy that went back to ready without touching anything', async () => {
        const { store, service, merged, pushes } = setup()
        awaitingDeploy(store, 'a', '11')
        merged.add('11')
        const started = await service.discover(false)
        if (!started.ok) throw new Error(started.error)
        store.deployRuns.transition(started.run.id, ['checking'], 'ready')
        await service.sync()
        await service.confirm(started.run.id)
        store.deployRuns.transition(started.run.id, ['deploying'], 'ready', '等了 30 分钟，还有 2 个会话在跑')
        await service.sync()
        expect(pushes.map((push) => push.title)).toEqual(['部署 #11？', '没部署 #11'])
        expect(pushes[1].body).toContain('等了 30 分钟')
    })

    it('sends a rolled-back fix back to its card and pauses automatic checks', async () => {
        const { store, service, merged, sent, pushes, advance } = setup()
        const report = awaitingDeploy(store, 'a', '11')
        merged.add('11')
        const started = await service.discover(false)
        if (!started.ok) throw new Error(started.error)
        store.deployRuns.transition(started.run.id, ['checking'], 'ready')
        await service.confirm(started.run.id)
        advance(60_000)
        store.deployRuns.transition(started.run.id, ['deploying'], 'rolled_back', '/health 连续 3 次不通')
        await service.sync()

        const moved = store.bugReports.get(report.id)
        expect(moved?.status).toBe('fixing')
        expect(moved?.fix?.startedAt).toBe(1_060_000)
        expect(sent).toHaveLength(1)
        expect(sent[0]).toMatchObject({ taskId: '11' })
        expect(sent[0].text).toContain('/health 连续 3 次不通')
        expect(pushes.at(-1)?.title).toBe('#11 已回滚')

        // Paused for automatic checks, not for an admin.
        awaitingDeploy(store, 'b', '12')
        merged.add('12')
        expect(await service.discover(false)).toMatchObject({ ok: false, status: 409 })
        expect(await service.discover(true)).toMatchObject({ ok: true })
    })

    it('does not pick up a report an admin declined, and cleans up its build', async () => {
        const { store, service, merged, cleaned } = setup()
        awaitingDeploy(store, 'a', '11')
        merged.add('11')
        const started = await service.discover(false)
        if (!started.ok) throw new Error(started.error)
        store.deployRuns.transition(started.run.id, ['checking'], 'ready')
        expect(await service.cancel(started.run.id)).toMatchObject({ ok: true, run: { status: 'cancelled' } })
        expect(cleaned).toEqual([started.run.id])

        expect(await service.discover(false)).toMatchObject({ ok: false, status: 409 })
        expect(await service.discover(true)).toMatchObject({ ok: true })
    })

    it('marks a run whose process died', async () => {
        const { store, service, merged, running, advance } = setup()
        awaitingDeploy(store, 'a', '11')
        merged.add('11')
        const started = await service.discover(false)
        if (!started.ok) throw new Error(started.error)
        running.clear()
        await service.sync()
        expect(store.deployRuns.get(started.run.id)?.status).toBe('checking')
        advance(3 * 60_000)
        await service.sync()
        expect(store.deployRuns.get(started.run.id)).toMatchObject({ status: 'failed', error: '检查进程意外结束' })
    })

    it('queues merged PRs behind a busy ready run without pushing a skipped alert, and still alerts on mismatched repos', async () => {
        const { store, service, pushes, launched } = setup({ repoSlug: 'github.com/ykz9527/dugong' })
        const existing = store.deployRuns.create({
            reportIds: [],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/36', number: 36, mergeCommit: 'a'.repeat(40) }]
        }, 1_000_000)
        store.deployRuns.transition(existing.id, ['checking'], 'ready')

        const queued = await service.startCheckForPull({
            url: 'https://github.com/ykz9527/dugong/pull/66',
            number: 66,
            mergeCommit: 'b'.repeat(40)
        })
        expect(queued).toMatchObject({
            ok: true,
            queued: true,
            pendingCount: 1,
            blockingRun: { id: existing.id, status: 'ready' }
        })
        if (!queued.ok || !queued.queued) throw new Error('expected queued result')
        expect(queued.message).toContain('#36')
        expect(queued.message).toContain('待确认部署')
        expect(queued.message).toContain('已加入待部署队列')
        expect(pushes).toHaveLength(0)
        expect(store.deployRuns.get(existing.id)?.status).toBe('ready')
        expect(store.deployRuns.listPendingPulls().map((p) => p.number)).toEqual([66])
        expect(service.list().pendingPulls?.map((p) => p.number)).toEqual([66])

        // Cancelling the blocking ready run automatically launches one check run for queued PRs.
        const cancelled = await service.cancel(existing.id)
        expect(cancelled.ok).toBe(true)
        expect(launched).toHaveLength(1)
        const nextRun = store.deployRuns.get(launched[0].runId)
        expect(nextRun?.status).toBe('checking')
        expect(nextRun?.pulls.map((p) => p.number)).toEqual([66])
        expect(store.deployRuns.listPendingPulls()).toEqual([])

        // An unrelated repo still notifies admins and returns 409 without queueing.
        const wrongRepo = await service.startCheckForPull({
            url: 'https://github.com/someone/other/pull/99',
            number: 99,
            mergeCommit: 'c'.repeat(40)
        })
        expect(wrongRepo).toEqual({
            ok: false,
            status: 409,
            error: '该 PR 不属于当前部署配置对应的仓库'
        })
        expect(pushes).toHaveLength(1)
        expect(pushes[0]).toMatchObject({
            title: '#99 已合并，未启动部署',
            data: { type: 'deploy', url: '/console/reports' }
        })
        expect(store.deployRuns.listPendingPulls()).toEqual([])
    })

    it('batches multiple PRs merged during watching into a single follow-up check run, deduplicating by PR URL', async () => {
        const { store, service, pushes, launched } = setup({ repoSlug: 'github.com/ykz9527/dugong' })
        const active = store.deployRuns.create({
            reportIds: [],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/100', number: 100, mergeCommit: '1'.repeat(40) }]
        }, 1_000_000)
        store.deployRuns.transition(active.id, ['checking'], 'watching')
        store.deployRuns.markNotified(active.id, 'watching')

        const q1 = await service.startCheckForPull({
            url: 'https://github.com/ykz9527/dugong/pull/101',
            number: 101,
            mergeCommit: '2'.repeat(40),
            title: 'PR 101'
        })
        const q2 = await service.startCheckForPull({
            url: 'https://github.com/ykz9527/dugong/pull/102',
            number: 102,
            mergeCommit: '3'.repeat(40),
            title: 'PR 102'
        })
        // Re-enqueue #101 with a newer mergeCommit: must deduplicate by URL and keep latest mergeCommit.
        const q1Updated = await service.startCheckForPull({
            url: 'https://github.com/ykz9527/dugong/pull/101',
            number: 101,
            mergeCommit: '4'.repeat(40)
        })

        expect(q1).toMatchObject({ ok: true, queued: true, pendingCount: 1 })
        expect(q2).toMatchObject({ ok: true, queued: true, pendingCount: 2 })
        expect(q1Updated).toMatchObject({ ok: true, queued: true, pendingCount: 2 })
        if (!q1.ok || !q1.queued) throw new Error('expected queued')
        expect(q1.message).toContain('上线观测中')
        expect(pushes).toHaveLength(0)
        expect(launched).toHaveLength(0)

        // Active run finishes watching -> done. One sync launches exactly ONE bundled check run.
        store.deployRuns.transition(active.id, ['watching'], 'done')
        await service.sync()

        expect(launched).toHaveLength(1)
        expect(launched[0].phase).toBe('check')
        const batched = store.deployRuns.get(launched[0].runId)
        expect(batched?.status).toBe('checking')
        expect(batched?.pulls).toEqual([
            { url: 'https://github.com/ykz9527/dugong/pull/101', number: 101, mergeCommit: '4'.repeat(40), title: 'PR 101' },
            { url: 'https://github.com/ykz9527/dugong/pull/102', number: 102, mergeCommit: '3'.repeat(40), title: 'PR 102' }
        ])
        expect(store.deployRuns.listPendingPulls()).toEqual([])
        // Only the completed deploy push should have been sent (no skipped-deploy spam).
        expect(pushes.map((p) => p.title)).toEqual(['#100 已部署'])
    })

    it('skips queued PRs already included in the live build when draining pending pulls', async () => {
        const liveSha = 'a'.repeat(40)
        const unshippedSha = 'b'.repeat(40)
        const { store, service, launched } = setup({
            repoSlug: 'github.com/ykz9527/dugong',
            isCommitLive: async (sha) => sha === liveSha
        })
        const active = store.deployRuns.create({
            reportIds: [],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/200', number: 200, mergeCommit: '0'.repeat(40) }]
        }, 1_000_000)
        store.deployRuns.transition(active.id, ['checking'], 'watching')
        store.deployRuns.markNotified(active.id, 'watching')

        await service.startCheckForPull({
            url: 'https://github.com/ykz9527/dugong/pull/201',
            number: 201,
            mergeCommit: liveSha
        })
        await service.startCheckForPull({
            url: 'https://github.com/ykz9527/dugong/pull/202',
            number: 202,
            mergeCommit: unshippedSha
        })

        store.deployRuns.transition(active.id, ['watching'], 'done')
        await service.sync()

        expect(launched).toHaveLength(1)
        const next = store.deployRuns.get(launched[0].runId)
        expect(next?.pulls.map((p) => p.number)).toEqual([202])
        expect(store.deployRuns.listPendingPulls()).toEqual([])

        // When every queued PR is already live, draining drops them without launching a run.
        store.deployRuns.transition(next!.id, ['checking'], 'watching')
        await service.startCheckForPull({
            url: 'https://github.com/ykz9527/dugong/pull/203',
            number: 203,
            mergeCommit: liveSha
        })
        store.deployRuns.transition(next!.id, ['watching'], 'done')
        await service.sync()

        expect(launched).toHaveLength(1)
        expect(store.deployRuns.listPendingPulls()).toEqual([])
    })

    it('persists queued PRs across hub restarts and drains them automatically once idle', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dugong-deploy-queue-restart-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'dugong.db')
        const launched: Array<{ runId: string; phase: DeployPhase }> = []

        const makeService = (store: Store) => new DeployService({
            store,
            repoSlug: 'github.com/ykz9527/dugong',
            refreshPull: async () => null,
            isCommitLive: async () => false,
            launch: async (runId, phase) => {
                launched.push({ runId, phase })
                return { ok: true }
            },
            isRunning: async () => true,
            cleanup: async () => {},
            onReportUpdated: () => {},
            notifyAdmins: async () => {},
            sendToTask: async () => {}
        })

        // Before restart: active run is watching, two PRs get queued.
        const storeBefore = new Store(dbPath)
        const serviceBefore = makeService(storeBefore)
        const runBefore = storeBefore.deployRuns.create({
            reportIds: [],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/300', number: 300, mergeCommit: '1'.repeat(40) }]
        }, 1_000_000)
        storeBefore.deployRuns.transition(runBefore.id, ['checking'], 'watching')
        storeBefore.deployRuns.markNotified(runBefore.id, 'watching')

        await serviceBefore.startCheckForPull({
            url: 'https://github.com/ykz9527/dugong/pull/301',
            number: 301,
            mergeCommit: '2'.repeat(40)
        })
        await serviceBefore.startCheckForPull({
            url: 'https://github.com/ykz9527/dugong/pull/302',
            number: 302,
            mergeCommit: '3'.repeat(40)
        })
        // Simulate deploy-run finishing while hub restarts.
        storeBefore.deployRuns.transition(runBefore.id, ['watching'], 'done')
        storeBefore.deployRuns.markNotified(runBefore.id, 'done')
        storeBefore.close()

        // After restart: reopen DB on a fresh DeployService instance and sync.
        const storeAfter = new Store(dbPath)
        expect(storeAfter.deployRuns.listPendingPulls().map((p) => p.number)).toEqual([301, 302])
        const serviceAfter = makeService(storeAfter)
        await serviceAfter.sync()

        expect(launched).toHaveLength(1)
        const restartedRun = storeAfter.deployRuns.get(launched[0].runId)
        expect(restartedRun?.status).toBe('checking')
        expect(restartedRun?.pulls.map((p) => p.number)).toEqual([301, 302])
        expect(storeAfter.deployRuns.listPendingPulls()).toEqual([])
        storeAfter.close()
    })

    it('keeps auto-check paused after rolled_back without losing queued PRs, and drains them on manual discover(true)', async () => {
        const { store, service, launched, pushes } = setup({ repoSlug: 'github.com/ykz9527/dugong' })
        const active = store.deployRuns.create({
            reportIds: [],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/400', number: 400, mergeCommit: '1'.repeat(40) }]
        }, 1_000_000)
        store.deployRuns.transition(active.id, ['checking'], 'watching')
        store.deployRuns.markNotified(active.id, 'watching')

        await service.startCheckForPull({
            url: 'https://github.com/ykz9527/dugong/pull/401',
            number: 401,
            mergeCommit: '2'.repeat(40)
        })
        await service.startCheckForPull({
            url: 'https://github.com/ykz9527/dugong/pull/402',
            number: 402,
            mergeCommit: '3'.repeat(40)
        })

        // Active run rolls back: automatic drain and automatic discover must stay paused.
        store.deployRuns.transition(active.id, ['watching'], 'rolled_back', '/health failed')
        await service.sync()

        expect(service.paused()).toBe(true)
        expect(launched).toHaveLength(0)
        expect(pushes.map((p) => p.title)).toEqual(['#400 已回滚'])
        expect(store.deployRuns.listPendingPulls().map((p) => p.number)).toEqual([401, 402])
        expect(await service.discover(false)).toMatchObject({ ok: false, status: 409 })
        expect(launched).toHaveLength(0)

        // A new PR merged while auto-deploy is paused by rollback must also queue instead of bypassing the pause.
        const mergedWhilePaused = await service.startCheckForPull({
            url: 'https://github.com/ykz9527/dugong/pull/403',
            number: 403,
            mergeCommit: '4'.repeat(40)
        })
        expect(mergedWhilePaused).toMatchObject({
            ok: true,
            queued: true,
            pendingCount: 3,
            blockingRun: { id: active.id, status: 'rolled_back' }
        })
        if (!mergedWhilePaused.ok || !mergedWhilePaused.queued) throw new Error('expected queued while paused')
        expect(mergedWhilePaused.message).toContain('回滚已暂停')
        expect(mergedWhilePaused.message).toContain('已加入待部署队列')
        expect(launched).toHaveLength(0)
        expect(pushes.map((p) => p.title)).toEqual(['#400 已回滚'])
        expect(store.deployRuns.listPendingPulls().map((p) => p.number)).toEqual([401, 402, 403])

        // Manual check by admin drains all preserved queued PRs into one run.
        const manual = await service.discover(true)
        expect(manual.ok).toBe(true)
        if (!manual.ok) throw new Error(manual.error)
        expect(launched).toHaveLength(1)
        expect(manual.run.pulls.map((p) => p.number)).toEqual([401, 402, 403])
        expect(store.deployRuns.listPendingPulls()).toEqual([])
    })

    it('drains queued PRs once after a checking run fails without looping on subsequent failures', async () => {
        const { store, service, launched } = setup({ repoSlug: 'github.com/ykz9527/dugong' })
        const active = store.deployRuns.create({
            reportIds: [],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/500', number: 500, mergeCommit: '1'.repeat(40) }]
        }, 1_000_000)

        await service.startCheckForPull({
            url: 'https://github.com/ykz9527/dugong/pull/501',
            number: 501,
            mergeCommit: '2'.repeat(40)
        })

        store.deployRuns.transition(active.id, ['checking'], 'failed', 'flaky test')
        await service.sync()

        expect(launched).toHaveLength(1)
        const followUp = store.deployRuns.get(launched[0].runId)
        expect(followUp?.pulls.map((p) => p.number)).toEqual([501])
        expect(store.deployRuns.listPendingPulls()).toEqual([])

        // If the follow-up run also fails, sync does not loop.
        store.deployRuns.transition(followUp!.id, ['checking'], 'failed', 'still failing')
        await service.sync()
        expect(launched).toHaveLength(1)
    })

    it('defaults watchMinutes to 15 minutes for both web and non-web deploys while allowing explicit overrides', () => {
        const base = {
            repo: '/srv/dugong',
            envFile: '/etc/dugong.env',
            hub: { unit: 'dugong-hub', binary: '/usr/local/bin/dugong', url: 'http://127.0.0.1:3008', backupDir: '/var/backups/dugong' },
            runner: { unit: 'dugong-runner', stop: ['/usr/local/bin/dugong', 'runner', 'stop'], stateFile: '/var/lib/dugong/runner.state.json' }
        }
        const defaults = DeployConfigSchema.parse(base)
        expect(defaults.watchMinutes).toEqual({ web: 15, other: 15 })

        const overridden = DeployConfigSchema.parse({
            ...base,
            watchMinutes: { web: 10, other: 25 }
        })
        expect(overridden.watchMinutes).toEqual({ web: 10, other: 25 })
    })

    it('reports launch failure cleanly instead of pretending deploy checks started', async () => {
        const { service } = setup({
            repoSlug: 'github.com/ykz9527/dugong',
            launch: async () => ({ ok: false, message: 'systemd unavailable' })
        })

        const result = await service.startCheckForPull({
            url: 'https://github.com/ykz9527/dugong/pull/66',
            number: 66,
            mergeCommit: 'b'.repeat(40)
        })
        expect(result).toEqual({
            ok: false,
            status: 500,
            error: '没能启动部署进程：systemd unavailable'
        })
    })

    it('merges an open PR and launches auto-deploy in one click via deployReport', async () => {
        const mergedTasks: string[] = []
        const { store, service, launched, running, advance } = setup({
            mergePull: async (taskId) => {
                mergedTasks.push(taskId)
                return {
                    ok: true,
                    pull: {
                        url: `https://github.com/ykz9527/dugong/pull/${taskId}`,
                        number: Number(taskId),
                        mergeCommit: `${taskId}`.padEnd(40, 'b')
                    }
                }
            }
        })
        const report = awaitingDeploy(store, 'render math', '87')

        const result = await service.deployReport(report.id)
        expect(result.ok).toBe(true)
        if (!result.ok || !result.run) throw new Error('expected auto-deploy run')
        expect(mergedTasks).toEqual(['87'])
        expect(launched).toEqual([{ runId: result.run.id, phase: 'check', autoDeploy: true }])

        // Auto-deploy transitions into `deploying` inside the `check` unit: sync must not treat it as stale.
        store.deployRuns.transition(result.run.id, ['checking'], 'deploying', null, 1_000_000)
        advance(5 * 60_000)
        await service.sync()
        expect(store.deployRuns.get(result.run.id)?.status).toBe('deploying')
        expect(running.has(`${result.run.id}-check`)).toBe(true)
    })

    it('reconciles awaiting_deploy reports and historical failed runs already in the live build, and hydrates task metadata', async () => {
        const liveSha = '36'.padEnd(40, 'a')
        const liveSha88 = '88'.padEnd(40, 'b')
        const { store, service, pushes } = setup({
            refreshPull: async () => null,
            isCommitLive: async (sha) => sha === liveSha || sha === liveSha88
        })
        // Task row deleted for old report #36, so reconcile falls back to deploy_runs.pulls mergeCommit.
        const oldReport = awaitingDeploy(store, 'already shipped', 'deleted-task-36')
        store.bugReports.setFix(oldReport.id, {
            taskId: 'deleted-task-36',
            startedAt: 1,
            cannotReproduce: 0,
            pullRequestUrl: 'https://github.com/ykz9527/dugong/pull/36'
        })
        const staleRun36 = store.deployRuns.create({
            reportIds: [oldReport.id],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/36', number: 36, mergeCommit: liveSha }]
        }, 1_000_000)
        store.deployRuns.transition(staleRun36.id, ['checking'], 'failed', 'policy gate')

        // Task row exists for PR #88: list() should hydrate taskTitle, pr title, and sessionId.
        const task88 = store.tasks.create({
            namespace: 'default',
            title: 'Surface reports in sidebar',
            prompt: 'do it',
            workdir: '/srv/dugong',
            spawn: { flavor: 'agy' },
            machineId: 'm-1'
        })
        store.sessions.getOrCreateSession('sess-88', { path: '/srv/dugong', host: 'h' }, null, 'default', undefined, undefined, undefined, 'sess-88')
        const run88 = store.tasks.startRun({ taskId: task88.id, namespace: 'default', origin: 'user' })
        if (run88.outcome !== 'started') throw new Error('expected started run')
        store.tasks.attachRunSession(run88.run.id, 'sess-88')
        store.tasks.setPullRequest(task88.id, 'default', {
            url: 'https://github.com/ykz9527/dugong/pull/88',
            number: 88,
            state: 'merged',
            title: 'feat(web,hub): surface bug reports',
            headBranch: 'feat-88',
            baseBranch: 'main',
            isDraft: false,
            mergeable: null,
            checks: 'passing',
            mergeCommitSha: liveSha88,
            checkedAt: 10
        })
        const staleRun88 = store.deployRuns.create({
            reportIds: [],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/88', number: 88, mergeCommit: liveSha88 }]
        }, 1_000_001)
        store.deployRuns.transition(staleRun88.id, ['checking'], 'failed', 'policy gate')

        expect(await service.reconcileDeployed()).toBe(3)
        expect(store.bugReports.get(oldReport.id)?.status).toBe('deployed')
        expect(store.deployRuns.get(staleRun36.id)).toMatchObject({ status: 'done', error: null })
        expect(store.deployRuns.get(staleRun88.id)).toMatchObject({ status: 'done', error: null })
        // Historical reconciliations must stay quiet (no spurious push on restart).
        await service.sync()
        expect(pushes).toHaveLength(0)

        const listed = service.list()
        const hydrated88 = listed.runs.find((run) => run.id === staleRun88.id)
        expect(hydrated88?.pulls[0]).toMatchObject({
            number: 88,
            title: 'feat(web,hub): surface bug reports',
            taskTitle: 'Surface reports in sidebar',
            sessionId: 'sess-88'
        })

        const stillFailed = store.deployRuns.create({ reportIds: [], pulls: [] }, 1_000_002)
        store.deployRuns.transition(stillFailed.id, ['checking'], 'failed', 'unrelated error')
        const dismissed = await service.dismiss(stillFailed.id)
        expect(dismissed.ok).toBe(true)
        expect(store.deployRuns.get(stillFailed.id)?.status).toBe('cancelled')
    })

    it('passes force flag through deployReport and includes warning text in ready admin push', async () => {
        const { store, service, merged, launched, pushes } = setup()
        const report = awaitingDeploy(store, 'large feature', '90')
        merged.add('90')

        const result = await service.deployReport(report.id, { force: true })
        expect(result.ok).toBe(true)
        if (!result.ok || !result.run) throw new Error('expected run')
        expect(launched).toEqual([{ runId: result.run.id, phase: 'check', autoDeploy: true, force: true }])

        store.deployRuns.transition(result.run.id, ['checking'], 'ready', '告警：改到敏感路径：hub/src/deploy/policy.ts（部署流水线）')
        await service.sync()
        expect(pushes[0]?.title).toBe('部署 #90？（有告警）')
        expect(pushes[0]?.body).toContain('改到敏感路径')
    })

    it('reconciles stale ready deploy runs, cleans their artifacts, and archives deployed fix cards', async () => {
        const liveSha = '94'.padEnd(40, 'a')
        const newerSha = '96'.padEnd(40, 'b')
        const { store, service, cleaned } = setup({
            isCommitLive: async (sha) => sha === liveSha
        })

        // Stale ready build whose commit is already in the live binary: must settle and clean up.
        const staleReady = store.deployRuns.create({
            reportIds: [],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/94', number: 94, mergeCommit: liveSha }]
        }, 1_000_000)
        store.deployRuns.update(staleReady.id, {
            commit: liveSha,
            artifact: { path: '/tmp/dg-build-stale/dugong', sha256: 'abc', buildDir: '/tmp/dg-build-stale' }
        })
        store.deployRuns.transition(staleReady.id, ['checking'], 'ready', '等了 30 分钟，还有 3 个会话在跑')

        // Newer ready build that includes #94 in pulls but built a newer commit not yet live: must stay ready.
        const newerReady = store.deployRuns.create({
            reportIds: [],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/94', number: 94, mergeCommit: liveSha }]
        }, 1_000_001)
        store.deployRuns.update(newerReady.id, { commit: newerSha })
        store.deployRuns.transition(newerReady.id, ['checking'], 'ready')

        // Already-deployed report whose fix card lingered in `review` without being archived.
        const fixTask = store.tasks.create({
            namespace: 'default',
            title: '需求 aebdafd7：支持会话复制',
            prompt: 'implement',
            workdir: '/srv/dugong-bugfix',
            spawn: { flavor: 'agy' },
            machineId: 'm-1'
        })
        store.tasks.move(fixTask.id, 'default', 'review')
        const deployedReport = store.bugReports.create({
            namespace: 'default',
            sourceHub: '37.1',
            reporterId: 'zzh',
            reporterName: 'zzh',
            text: 'feature request',
            sessionId: null,
            taskId: null,
            screenshots: [],
            context: null
        }, 1)
        store.bugReports.setFix(deployedReport.id, { taskId: fixTask.id, startedAt: 1, cannotReproduce: 0, pullRequestUrl: 'https://github.com/ykz9527/dugong/pull/90' })
        store.bugReports.addEvent(deployedReport.id, { status: 'deployed', actorName: '自动部署' }, 2)

        expect(await service.reconcileDeployed()).toBe(2)
        expect(store.deployRuns.get(staleReady.id)).toMatchObject({ status: 'done', error: null })
        expect(cleaned).toEqual([staleReady.id])
        expect(store.deployRuns.get(newerReady.id)?.status).toBe('ready')
        expect(store.tasks.get(fixTask.id)).toMatchObject({ column: 'done' })
        expect(store.tasks.get(fixTask.id)?.archivedAt).not.toBeNull()
    })

    it('forwards force flag on confirm and blocks accidental downgrades in checkLiveBeforeSwap', async () => {
        const { store, service, launched } = setup()
        const run = store.deployRuns.create({ reportIds: [], pulls: [] }, 1_000_000)
        store.deployRuns.transition(run.id, ['checking'], 'ready', '等了 30 分钟，还有 3 个会话在跑')

        const confirmed = await service.confirm(run.id, { force: true })
        expect(confirmed.ok).toBe(true)
        expect(launched).toEqual([{ runId: run.id, phase: 'deploy', force: true }])

        const liveSha = '69'.padEnd(40, 'f')
        const oldSha = 'b5'.padEnd(40, 'a')
        const newSha = 'be'.padEnd(40, 'c')
        expect(await checkLiveBeforeSwap('/repo', 'http://127.0.0.1:3008', oldSha, {
            readHealthFn: async () => ({ ok: true, commit: liveSha }),
            isAncestorFn: async (_repo, live, target) => live === liveSha && target === oldSha
        })).toEqual({ liveCommit: liveSha, alreadyLive: true })

        expect(await checkLiveBeforeSwap('/repo', 'http://127.0.0.1:3008', newSha, {
            readHealthFn: async () => ({ ok: true, commit: liveSha }),
            isAncestorFn: async (_repo, live, target) => live === liveSha && target === oldSha
        })).toEqual({ liveCommit: liveSha, alreadyLive: false })

        expect(await checkLiveBeforeSwap('/repo', 'http://127.0.0.1:3008', oldSha, {
            readHealthFn: async () => ({ ok: false, commit: null })
        })).toEqual({ liveCommit: null, alreadyLive: false })
    })

    it('settles a stale ready run immediately on confirm when its commit is already live', async () => {
        const liveSha = '94'.padEnd(40, 'a')
        const { store, service, launched, cleaned } = setup({
            isCommitLive: async (sha) => sha === liveSha
        })
        const report = awaitingDeploy(store, 'already shipped', '94')
        const staleReady = store.deployRuns.create({
            reportIds: [report.id],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/94', number: 94, mergeCommit: liveSha }]
        }, 1_000_000)
        store.deployRuns.update(staleReady.id, {
            commit: liveSha,
            artifact: { path: '/tmp/dg-build-stale/dugong', sha256: 'abc', buildDir: '/tmp/dg-build-stale' }
        })
        store.deployRuns.transition(staleReady.id, ['checking'], 'ready', '等了 30 分钟，还有 2 个会话在跑')

        const result = await service.confirm(staleReady.id, { force: true })
        expect(result.ok).toBe(true)
        if (!result.ok) throw new Error(result.error)
        expect(result.run).toMatchObject({ status: 'done', error: null })
        expect(launched).toHaveLength(0)
        expect(cleaned).toEqual([staleReady.id])
        expect(store.bugReports.get(report.id)?.status).toBe('deployed')
    })

    it('settles lingering running runs and retires sessions when reconciling already-archived deployed fix cards', async () => {
        const retired: string[] = []
        const changed: string[] = []
        const { store, service } = setup({
            retireTaskSession: (task) => { retired.push(task.id) },
            onTaskChanged: (task) => { changed.push(task.id) }
        })
        const fixTask = store.tasks.create({
            namespace: 'default',
            title: 'fix #90',
            prompt: 'fix',
            workdir: '/repo',
            machineId: 'm1',
            column: 'done',
            spawn: { flavor: 'agy' }
        })
        store.sessions.getOrCreateSession('sess-fix', { path: '/wt/fix', host: 'm1' }, null, 'default', undefined, undefined, undefined, 'sess-fix')
        store.tasks.startRun({
            taskId: fixTask.id,
            namespace: 'default',
            origin: 'user',
            sessionId: 'sess-fix',
            column: 'done',
            worktreePath: '/wt/fix'
        })
        store.tasks.archive(fixTask.id, 'default')
        const report = awaitingDeploy(store, 'already archived fix', fixTask.id)
        store.bugReports.addEvent(report.id, { status: 'deployed', actorName: 'admin' }, 1_000_000)

        expect(await service.reconcileDeployed()).toBe(1)
        expect(store.tasks.getActiveRun(fixTask.id)).toBeNull()
        expect(store.tasks.get(fixTask.id)?.lastRunStatus).toBe('succeeded')
        expect(retired).toEqual([fixTask.id])
        expect(changed).toEqual([fixTask.id])
    })

    it('retries a failed deploy run by launching a fresh check and cancelling the superseded failure', async () => {
        const { store, service, launched } = setup()
        const failedRun = store.deployRuns.create({
            reportIds: [],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/100', number: 100, mergeCommit: '100'.padEnd(40, 'a') }]
        }, 1_000_000)
        store.deployRuns.transition(failedRun.id, ['checking'], 'failed', 'bun run test 失败（退出码 1）')

        const retried = await service.retry(failedRun.id)
        expect(retried.ok).toBe(true)
        if (!retried.ok) throw new Error(retried.error)
        expect(retried.run.id).not.toBe(failedRun.id)
        expect(retried.run.status).toBe('checking')
        expect(retried.run.pulls).toEqual(failedRun.pulls)
        expect(launched).toEqual([{ runId: retried.run.id, phase: 'check' }])
        expect(store.deployRuns.get(failedRun.id)).toMatchObject({
            status: 'cancelled',
            error: '已由新一次检查接管'
        })

        // Cannot retry again while the new check is already running.
        const anotherFailed = store.deployRuns.create({ reportIds: [], pulls: [] }, 1_000_005)
        store.deployRuns.transition(anotherFailed.id, ['checking'], 'failed', 'error')
        expect(await service.retry(anotherFailed.id)).toMatchObject({ ok: false, status: 409 })
    })

    it('spawns an agent troubleshooting task for a failed deploy run via investigate()', async () => {
        const requests: Array<{ title: string; prompt: string }> = []
        const { store, service } = setup({
            investigateFailure: async ({ title, prompt }) => {
                requests.push({ title, prompt })
                return { ok: true, taskId: 'task-investigate-1', sessionId: 'sess-investigate-1' }
            }
        })
        const failedRun = store.deployRuns.create({
            reportIds: [],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/100', number: 100, mergeCommit: '100'.padEnd(40, 'a'), title: 'brand cleanup' }]
        }, 1_000_000)
        store.deployRuns.update(failedRun.id, { commit: '100'.padEnd(40, 'a') })
        store.deployRuns.setSteps(failedRun.id, [
            { key: 'test', label: '跑测试', status: 'failed', startedAt: 1000, endedAt: 2000, detail: 'kimiWireScanner.test.ts failed' }
        ])
        store.deployRuns.transition(failedRun.id, ['checking'], 'failed', 'bun run test 失败（退出码 1）\nExpected: 1\nReceived: 0')

        const result = await service.investigate(failedRun.id)
        expect(result).toMatchObject({
            ok: true,
            taskId: 'task-investigate-1',
            sessionId: 'sess-investigate-1'
        })
        expect(requests).toHaveLength(1)
        expect(requests[0].title).toBe('排查部署失败：#100')
        expect(requests[0].prompt).toContain('#100 brand cleanup')
        expect(requests[0].prompt).toContain('跑测试')
        expect(requests[0].prompt).toContain('kimiWireScanner.test.ts failed')

        // Non-failed runs cannot be investigated.
        store.deployRuns.transition(failedRun.id, ['failed'], 'cancelled')
        expect(await service.investigate(failedRun.id)).toMatchObject({ ok: false, status: 409 })
    })

    it('automatically supersedes earlier failed runs once a newer ready or done run covers their commit', async () => {
        const sha100 = '100'.padEnd(40, 'a')
        const sha102 = '102'.padEnd(40, 'b')
        const sha103 = '103'.padEnd(40, 'c')
        const { store, service } = setup({
            isAncestor: async (descendant, ancestor) =>
                (descendant === sha102 && ancestor === sha100)
                || (descendant === sha103 && (ancestor === sha102 || ancestor === sha100))
        })

        const failed100 = store.deployRuns.create({
            reportIds: [],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/100', number: 100, mergeCommit: sha100 }]
        }, 1_000_000)
        store.deployRuns.update(failed100.id, { commit: sha100 })
        store.deployRuns.transition(failed100.id, ['checking'], 'failed', 'flaky test timeout')

        const ready102 = store.deployRuns.create({
            reportIds: [],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/102', number: 102, mergeCommit: sha102 }]
        }, 1_000_010)
        store.deployRuns.update(ready102.id, { commit: sha102 })
        store.deployRuns.transition(ready102.id, ['checking'], 'ready')

        // A newer failed run AFTER ready102 must not be touched.
        const failed103 = store.deployRuns.create({
            reportIds: [],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/103', number: 103, mergeCommit: sha103 }]
        }, 1_000_020)
        store.deployRuns.update(failed103.id, { commit: sha103 })
        store.deployRuns.transition(failed103.id, ['checking'], 'failed', 'new build error')

        await service.sync()
        expect(store.deployRuns.get(failed100.id)).toMatchObject({
            status: 'cancelled',
            error: '已由 #102 覆盖'
        })
        expect(store.deployRuns.get(failed103.id)?.status).toBe('failed')

        // When a newer done run covers failed103, reconcileDeployed settles failed103 as done.
        const done103 = store.deployRuns.create({
            reportIds: [],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/103', number: 103, mergeCommit: sha103 }]
        }, 1_000_030)
        store.deployRuns.update(done103.id, { commit: sha103 })
        store.deployRuns.transition(done103.id, ['checking'], 'done')

        expect(await service.reconcileDeployed()).toBe(1)
        expect(store.deployRuns.get(failed103.id)).toMatchObject({ status: 'done', error: null })
    })
})
