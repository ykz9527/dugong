import { describe, expect, it } from 'bun:test'
import { createPilot } from '../pilot'
import { Store, type StoredTask } from '../store'
import { TaskTriggerService } from './taskTriggerService'

describe('TaskTriggerService', () => {
    function buildHarness(options?: {
        tokens?: Record<string, string>
        startOutcome?: 'started' | 'no-machine'
        now?: () => number
    }) {
        const store = new Store(':memory:')
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const pilot = createPilot(store.workspaceUsers, ['kzz'])
        const changedTasks: StoredTask[] = []
        const startedTaskIds: string[] = []
        let currentNow = 1_700_000_100_000

        const service = new TaskTriggerService({
            store,
            pilot,
            readTokens: async () => options?.tokens ?? { 'github.com': 'ghp_test' },
            pickDefaultMachineId: () => 'box-1',
            startTask: async (taskId) => {
                startedTaskIds.push(taskId)
                if (options?.startOutcome === 'no-machine') {
                    return { outcome: 'no-machine', task: store.tasks.get(taskId)! }
                }
                const session = store.sessions.getOrCreateSession(`tag-${taskId}`, { path: '/home/kzz/dugong' }, {}, 'default')
                const started = store.tasks.startRun({
                    taskId,
                    namespace: 'default',
                    origin: 'user',
                    sessionId: session.id,
                    column: 'running'
                })
                if (started.outcome !== 'started') {
                    return { outcome: 'task-not-found' }
                }
                return { outcome: 'started', task: started.task, runId: started.run.id, sessionId: session.id }
            },
            onTaskChanged: (task) => changedTasks.push(task),
            listLabeledIssues: async () => ({
                outcome: 'ok',
                value: [
                    {
                        number: 101,
                        title: 'Sidebar clips title',
                        body: 'Occurs on narrow screens.',
                        url: 'https://github.com/ykz9527/dugong/issues/101',
                        author: 'kzz',
                        labels: ['dugong'],
                        createdAt: 1_700_000_050_000,
                        updatedAt: 1_700_000_060_000
                    }
                ]
            }),
            listFailedWorkflowRuns: async () => ({
                outcome: 'ok',
                value: [
                    {
                        id: 1,
                        workflowId: 10,
                        workflowName: 'Test',
                        headBranch: 'main',
                        headSha: 'oldsha123456',
                        commitMessage: 'old broken commit',
                        url: 'https://github.com/ykz9527/dugong/actions/runs/1',
                        createdAt: 1_700_000_000_000,
                        updatedAt: 1_700_000_010_000 // older than trigger.createdAt
                    },
                    {
                        id: 2,
                        workflowId: 10,
                        workflowName: 'Test',
                        headBranch: 'main',
                        headSha: 'newsha987654',
                        commitMessage: 'feat: fresh push',
                        url: 'https://github.com/ykz9527/dugong/actions/runs/2',
                        createdAt: 1_700_000_120_000,
                        updatedAt: 1_700_000_130_000
                    }
                ]
            }),
            listWorkflowRunFailedJobs: async () => ({
                outcome: 'ok',
                value: [{ name: 'test (web)', url: 'https://github.com/ykz9527/dugong/actions/runs/2/job/9' }]
            }),
            now: options?.now ?? (() => currentNow),
            log: () => {}
        })

        return {
            store,
            user,
            service,
            changedTasks,
            startedTaskIds,
            advanceNow: (ms: number) => { currentNow += ms }
        }
    }

    it('creates deduplicated backlog worktree cards for labeled issues and does not duplicate on re-poll', async () => {
        const { store, user, service, changedTasks, startedTaskIds } = buildHarness()
        const trigger = store.taskTriggers.create({
            namespace: 'default',
            workspaceUserId: user.id,
            name: 'dugong · #dugong',
            kind: 'github_issue_label',
            repoUrl: 'https://github.com/ykz9527/dugong',
            repoSlug: 'ykz9527/dugong',
            label: 'dugong',
            workdir: '/workspace/demo-app',
            spawn: { flavor: 'agy' },
            autoStart: false
        })

        const first = await service.pollTrigger(trigger.id, 'default')
        expect(first).not.toBeNull()
        expect(first!.error).toBeNull()
        expect(first!.createdCount).toBe(1)
        expect(first!.skippedCount).toBe(0)
        expect(first!.trigger.triggeredCount).toBe(1)
        expect(first!.events[0]).toMatchObject({
            eventKey: 'issue:101',
            status: 'created',
            taskSessionId: null
        })
        expect(startedTaskIds).toEqual([])
        expect(changedTasks).toHaveLength(1)
        expect(changedTasks[0].title).toBe('[#101] Sidebar clips title')
        expect(changedTasks[0].column).toBe('backlog')
        expect(changedTasks[0].isolation).toBe('worktree')
        expect(changedTasks[0].prompt).toContain('<external_issue_content>')
        expect(changedTasks[0].prompt).toContain('attach_evidence')

        // Second poll sees the same issue and skips it without creating another card.
        const second = await service.pollTrigger(trigger.id, 'default')
        expect(second!.createdCount).toBe(0)
        expect(second!.skippedCount).toBe(1)
        expect(store.tasks.list('default')).toHaveLength(1)
    })

    it('ignores historical CI failures before trigger creation and auto-starts when configured', async () => {
        const { store, user, service, startedTaskIds } = buildHarness()
        const trigger = store.taskTriggers.create({
            namespace: 'default',
            workspaceUserId: user.id,
            name: 'dugong · CI (main)',
            kind: 'github_ci_failure',
            repoUrl: 'https://github.com/ykz9527/dugong',
            repoSlug: 'ykz9527/dugong',
            branch: 'main',
            workdir: '/home/kzz/dugong',
            spawn: { flavor: 'agy' },
            autoStart: true,
            createdAt: 1_700_000_090_000
        })

        const res = await service.pollTrigger(trigger.id, 'default')
        expect(res!.createdCount).toBe(1)
        expect(res!.events[0]).toMatchObject({
            eventKey: 'ci:10:newsha987654',
            status: 'started'
        })
        expect(res!.events[0].taskSessionId).toBeTruthy()
        expect(startedTaskIds).toHaveLength(1)

        const createdTask = store.tasks.get(res!.events[0].taskId!)!
        expect(createdTask.title).toContain('[CI] Test failed on main (newsha9)')
        expect(createdTask.prompt).toContain('test (web)')
        expect(createdTask.baseRef).toBe('main')
    })

    it('records start_failed when autoStart cannot find an online machine while preserving the backlog card', async () => {
        const { store, user, service } = buildHarness({ startOutcome: 'no-machine' })
        const trigger = store.taskTriggers.create({
            namespace: 'default',
            workspaceUserId: user.id,
            name: 'dugong · #dugong',
            kind: 'github_issue_label',
            repoUrl: 'https://github.com/ykz9527/dugong',
            repoSlug: 'ykz9527/dugong',
            label: 'dugong',
            workdir: '/workspace/demo-app',
            spawn: { flavor: 'agy' },
            autoStart: true
        })

        const res = await service.pollTrigger(trigger.id, 'default')
        expect(res!.createdCount).toBe(1)
        expect(res!.events[0].status).toBe('start_failed')
        expect(res!.events[0].error).toContain('No online machine')
        expect(store.tasks.list('default')).toHaveLength(1)
    })

    it('records a clear error when no GitHub token is configured', async () => {
        const { store, user, service } = buildHarness({ tokens: {} })
        const trigger = store.taskTriggers.create({
            namespace: 'default',
            workspaceUserId: user.id,
            name: 'dugong · #dugong',
            kind: 'github_issue_label',
            repoUrl: 'https://github.com/ykz9527/dugong',
            repoSlug: 'ykz9527/dugong',
            label: 'dugong',
            workdir: '/workspace/demo-app',
            spawn: { flavor: 'agy' }
        })

        const res = await service.pollTrigger(trigger.id, 'default')
        expect(res!.createdCount).toBe(0)
        expect(res!.error).toContain('No GitHub token configured')
        expect(res!.trigger.lastError).toContain('No GitHub token configured')
    })

    it('respects pollIntervalSec on scheduled tick()', async () => {
        const { store, user, service, advanceNow } = buildHarness()
        const trigger = store.taskTriggers.create({
            namespace: 'default',
            workspaceUserId: user.id,
            name: 'dugong · #dugong',
            kind: 'github_issue_label',
            repoUrl: 'https://github.com/ykz9527/dugong',
            repoSlug: 'ykz9527/dugong',
            label: 'dugong',
            workdir: '/workspace/demo-app',
            spawn: { flavor: 'agy' },
            pollIntervalSec: 120
        })

        await service.tick()
        const afterFirst = store.taskTriggers.get(trigger.id, 'default')!
        expect(afterFirst.lastPolledAt).toBe(1_700_000_100_000)
        expect(afterFirst.triggeredCount).toBe(1)

        // 30s later: not due yet.
        advanceNow(30_000)
        await service.tick()
        expect(store.taskTriggers.get(trigger.id, 'default')!.lastPolledAt).toBe(1_700_000_100_000)

        // 130s after first poll: due again.
        advanceNow(100_000)
        await service.tick()
        expect(store.taskTriggers.get(trigger.id, 'default')!.lastPolledAt).toBe(1_700_000_230_000)
    })

    it('silently skips scheduled tick() when no Git Host token is configured', async () => {
        const { store, user, service } = buildHarness({ tokens: {} })
        const trigger = store.taskTriggers.create({
            namespace: 'default',
            workspaceUserId: user.id,
            name: 'dugong · #dugong',
            kind: 'github_issue_label',
            repoUrl: 'https://github.com/ykz9527/dugong',
            repoSlug: 'ykz9527/dugong',
            label: 'dugong',
            workdir: '/workspace/demo-app',
            spawn: { flavor: 'agy' }
        })

        await service.tick()
        const afterTick = store.taskTriggers.get(trigger.id, 'default')!
        expect(afterTick.lastPolledAt).toBeNull()
        expect(afterTick.lastError).toBeNull()
    })
})
