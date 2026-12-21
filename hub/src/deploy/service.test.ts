import { describe, expect, it } from 'bun:test'
import type { TaskPullRequest } from '@hapi/protocol'
import type { PushPayload } from '../push/pushService'
import { Store, type StoredBugReport } from '../store'
import { DeployService, type DeployPhase, type DeployServiceDeps } from './service'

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
    const launched: Array<{ runId: string; phase: DeployPhase; autoDeploy?: boolean }> = []
    const pushes: PushPayload[] = []
    const sent: Array<{ taskId: string; text: string }> = []
    const cleaned: string[] = []
    const running = new Set<string>()
    const service = new DeployService({
        store,
        refreshPull: async (taskId) => pull(taskId, merged.has(taskId)),
        launch: async (runId, phase, options) => {
            launched.push({ runId, phase, ...(options?.autoDeploy ? { autoDeploy: true } : {}) })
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

    it('names the blocking deploy run and notifies admins when startCheckForPull is skipped', async () => {
        const { store, service, pushes } = setup({ repoSlug: 'github.com/ykz9527/dugong' })
        const existing = store.deployRuns.create({
            reportIds: [],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/36', number: 36, mergeCommit: 'a'.repeat(40) }]
        }, 1_000_000)
        store.deployRuns.transition(existing.id, ['checking'], 'ready')

        const result = await service.startCheckForPull({
            url: 'https://github.com/ykz9527/dugong/pull/66',
            number: 66,
            mergeCommit: 'b'.repeat(40)
        })
        expect(result).toEqual({
            ok: false,
            status: 409,
            error: '已有一次部署待处理（#36，待确认部署）'
        })
        expect(pushes).toHaveLength(1)
        expect(pushes[0]).toMatchObject({
            title: '#66 已合并，未启动部署',
            body: '已有一次部署待处理（#36，待确认部署）。点开去部署页处理。',
            data: { type: 'deploy', url: '/console/reports' }
        })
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

    it('reconciles awaiting_deploy reports already included in the live build and dismisses failed runs', async () => {
        const liveSha = '36'.padEnd(40, 'a')
        const { store, service, merged } = setup({
            isCommitLive: async (sha) => sha === liveSha
        })
        const oldReport = awaitingDeploy(store, 'already shipped', '36')
        merged.add('36')

        expect(await service.reconcileDeployed()).toBe(1)
        expect(store.bugReports.get(oldReport.id)?.status).toBe('deployed')

        const failedRun = store.deployRuns.create({ reportIds: [], pulls: [] }, 1_000_000)
        store.deployRuns.transition(failedRun.id, ['checking'], 'failed', 'policy gate')
        const dismissed = await service.dismiss(failedRun.id)
        expect(dismissed.ok).toBe(true)
        expect(store.deployRuns.get(failedRun.id)?.status).toBe('cancelled')
    })
})
