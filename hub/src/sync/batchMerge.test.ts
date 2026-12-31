import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { TaskPullRequest } from '@hapi/protocol'
import { Store, type StoredTask } from '../store'
import { BatchMergeService } from './batchMerge'
import type { TaskReviewResult } from './taskReview'

function makePull(number: number, overrides: Partial<TaskPullRequest> = {}): TaskPullRequest {
    return {
        url: `https://github.com/acme/widget/pull/${number}`,
        number,
        state: 'open',
        title: `PR #${number}`,
        headBranch: `dugong-pr-${number}`,
        baseBranch: 'main',
        isDraft: false,
        mergeable: true,
        checks: 'passing',
        mergeState: 'clean',
        headSha: `sha${number}`.padEnd(12, '0'),
        checkedAt: Date.now(),
        ...overrides
    }
}

describe('BatchMergeService', () => {
    let store: Store
    let activeSessions: Set<string>
    let sentMessages: Array<{ sessionId: string; text: string; headSha?: string }>
    let continuedTasks: Array<{ taskId: string; prompt: string }>
    let continueOutcome: 'started' | 'unavailable'
    let changedTasks: StoredTask[]

    beforeEach(() => {
        store = new Store(':memory:')
        activeSessions = new Set()
        sentMessages = []
        continuedTasks = []
        continueOutcome = 'started'
        changedTasks = []
    })

    afterEach(() => {
        store.close()
    })

    function seedTaskWithPull(
        number: number,
        pullOverrides: Partial<TaskPullRequest> = {},
        taskOverrides: Partial<Parameters<Store['tasks']['create']>[0]> = {}
    ): StoredTask {
        const task = store.tasks.create({
            namespace: 'default',
            title: `Card ${number}`,
            prompt: `Fix #${number}`,
            workdir: '/workspace/repo',
            machineId: 'box-1',
            isolation: 'worktree',
            column: 'review',
            spawn: { flavor: 'claude' },
            ...taskOverrides
        })
        const sessionId = `sess-${number}`
        store.sessions.getOrCreateSession(
            sessionId,
            { path: task.workdir, host: 'box-1' },
            null,
            task.namespace,
            undefined,
            undefined,
            undefined,
            sessionId
        )
        const started = store.tasks.startRun({
            taskId: task.id,
            namespace: task.namespace,
            origin: 'user',
            sessionId,
            branch: `dugong-pr-${number}`,
            worktreePath: `/workspace/repo-worktrees/pr-${number}`
        })
        if (started.outcome === 'started') {
            store.tasks.finishRun(started.run.id, { status: 'succeeded', column: 'review' })
        }
        const pull = makePull(number, pullOverrides)
        return store.tasks.setPullRequest(task.id, task.namespace, pull)!
    }

    it('rejects non-owner namespaces and enforces workspace scope predicate', async () => {
        const taskA = seedTaskWithPull(1, {}, { workdir: '/workspace/alice/repo' })
        const taskB = seedTaskWithPull(2, {}, { workdir: '/workspace/bob/repo' })
        const refreshCalls: string[] = []
        const mergeCalls: string[] = []

        const service = new BatchMergeService({
            store,
            review: {
                refreshPullRequest: async (taskId) => {
                    refreshCalls.push(taskId)
                    return { outcome: 'ok', value: store.tasks.get(taskId)!.pullRequest as TaskPullRequest }
                },
                mergePullRequest: async (taskId) => {
                    mergeCalls.push(taskId)
                    const pull = store.tasks.get(taskId)!.pullRequest as TaskPullRequest
                    return { outcome: 'ok', value: { ...pull, state: 'merged', mergeCommitSha: 'm'.repeat(40) } }
                }
            },
            isSessionActive: (id) => activeSessions.has(id),
            sendMessage: async () => {},
            continueTask: async () => ({ outcome: 'unavailable', message: 'offline' }),
            sameRepoRefreshDelayMs: 0
        })

        // Non-owner namespace rejected immediately.
        const forbidden = await service.batchMerge({ namespace: 'tenant-x', taskIds: [taskA.id] })
        expect(forbidden).toEqual({ ok: false, outcome: 'owner-only' })
        expect(refreshCalls).toHaveLength(0)

        // Defense-in-depth scope filter skips taskB without leaking PR number or touching forge.
        const scoped = await service.batchMerge({
            namespace: 'default',
            taskIds: [taskA.id, taskB.id],
            isTaskAllowed: (task) => task.workdir.startsWith('/workspace/alice')
        })
        expect(scoped.ok).toBe(true)
        if (!scoped.ok) return
        expect(scoped.value.results).toEqual([
            { taskId: taskA.id, prNumber: 1, status: 'merged', message: 'PR #1 merged' },
            { taskId: taskB.id, prNumber: null, status: 'skipped', message: 'Task access denied' }
        ])
        expect(refreshCalls).toEqual([taskA.id])
        expect(mergeCalls).toEqual([taskA.id])
    })

    it('merges eligible PRs strictly serially, refreshes same-repo PR after earlier merge, and auto-requeues conflicts with deduplication', async () => {
        const t1 = seedTaskWithPull(10)
        const t2 = seedTaskWithPull(11)
        const t3 = seedTaskWithPull(12, { isDraft: true })
        const t4 = seedTaskWithPull(13, { checks: 'failing' })
        activeSessions.add('sess-11')

        const events: string[] = []
        let inFlight = 0
        let maxInFlight = 0
        let t1Merged = false
        let t2RefreshCount = 0

        const service = new BatchMergeService({
            store,
            review: {
                refreshPullRequest: async (taskId): Promise<TaskReviewResult<TaskPullRequest>> => {
                    inFlight += 1
                    maxInFlight = Math.max(maxInFlight, inFlight)
                    events.push(`refresh:${taskId}`)
                    await new Promise((resolve) => setTimeout(resolve, 5))
                    inFlight -= 1

                    const stored = store.tasks.get(taskId)!.pullRequest as TaskPullRequest
                    if (taskId === t2.id && t1Merged) {
                        t2RefreshCount += 1
                        // First refresh right after t1 merge is still computing (`mergeable: null`),
                        // second refresh reports dirty conflict!
                        if (t2RefreshCount === 1) {
                            return { outcome: 'ok', value: { ...stored, mergeable: null, mergeState: 'unknown' } }
                        }
                        return { outcome: 'ok', value: { ...stored, mergeable: false, mergeState: 'dirty' } }
                    }
                    return { outcome: 'ok', value: stored }
                },
                mergePullRequest: async (taskId): Promise<TaskReviewResult<TaskPullRequest>> => {
                    inFlight += 1
                    maxInFlight = Math.max(maxInFlight, inFlight)
                    events.push(`merge:${taskId}`)
                    await new Promise((resolve) => setTimeout(resolve, 5))
                    inFlight -= 1

                    if (taskId === t1.id) t1Merged = true
                    const stored = store.tasks.get(taskId)!.pullRequest as TaskPullRequest
                    return { outcome: 'ok', value: { ...stored, state: 'merged', mergeCommitSha: 'a'.repeat(40) } }
                }
            },
            isSessionActive: (id) => activeSessions.has(id),
            sendMessage: async (sessionId, text, meta) => {
                sentMessages.push({ sessionId, text, headSha: meta?.headSha })
            },
            continueTask: async (taskId, _ns, opts) => {
                continuedTasks.push({ taskId, prompt: opts.prompt })
                return continueOutcome === 'started'
                    ? { outcome: 'started', task: store.tasks.get(taskId)!, runId: 'run-c', sessionId: 'sess-reopened' }
                    : { outcome: 'unavailable', message: 'runner offline' }
            },
            onTaskChanged: (task) => changedTasks.push(task),
            sameRepoRefreshDelayMs: 0,
            sameRepoRecomputeRetries: 2
        })

        const firstPass = await service.batchMerge({
            namespace: 'default',
            taskIds: [t1.id, t2.id, t3.id, t4.id]
        })
        expect(firstPass.ok).toBe(true)
        if (!firstPass.ok) return

        // Strictly serial: never more than 1 forge call in flight, t1 finishes before t2 refreshes!
        expect(maxInFlight).toBe(1)
        expect(events).toEqual([
            `refresh:${t1.id}`,
            `merge:${t1.id}`,
            `refresh:${t2.id}`,
            `refresh:${t2.id}`,
            `refresh:${t3.id}`,
            `refresh:${t4.id}`
        ])

        expect(firstPass.value.results).toEqual([
            { taskId: t1.id, prNumber: 10, status: 'merged', message: 'PR #10 merged' },
            {
                taskId: t2.id,
                prNumber: 11,
                status: 'conflict_requeued',
                message: 'PR #11 has merge conflicts; requeued to agent for rebase and conflict resolution'
            },
            { taskId: t3.id, prNumber: 12, status: 'skipped', message: 'PR #12 is still a draft' },
            { taskId: t4.id, prNumber: 13, status: 'skipped', message: 'PR #13 has failing checks' }
        ])
        expect(firstPass.value.summary).toEqual({
            total: 4,
            merged: 1,
            conflictRequeued: 1,
            skipped: 2,
            failed: 0
        })

        // Conflict prompt delivered to live session and task moved back to running.
        expect(sentMessages).toHaveLength(1)
        expect(sentMessages[0].sessionId).toBe('sess-11')
        expect(sentMessages[0].text).toContain('PR #11')
        expect(sentMessages[0].text).toContain('rebase')
        expect(store.tasks.get(t2.id)?.column).toBe('running')

        // Repeating batch merge for the exact same (t2, headSha) deduplicates without spamming!
        const repeatPass = await service.batchMerge({ namespace: 'default', taskIds: [t2.id] })
        expect(repeatPass.ok).toBe(true)
        if (!repeatPass.ok) return
        expect(repeatPass.value.results[0].status).toBe('conflict_requeued')
        expect(sentMessages).toHaveLength(1)

        // Once the agent pushes a new commit SHA and it still conflicts, a new requeue IS delivered.
        const updatedPull = makePull(11, { headSha: 'newsha999999', mergeable: false, mergeState: 'dirty' })
        store.tasks.setPullRequest(t2.id, 'default', updatedPull)
        const nextCommitPass = await service.batchMerge({ namespace: 'default', taskIds: [t2.id] })
        expect(nextCommitPass.ok).toBe(true)
        expect(sentMessages).toHaveLength(2)
        expect(sentMessages[1].headSha).toBe('newsha999999')
    })

    it('falls back to continueTask on merge-time conflict rejection, reports failure if unwakeable, and allows clean checks=none PRs', async () => {
        const conflictTask = seedTaskWithPull(20, { mergeable: true, mergeState: 'clean', checks: 'passing' })
        const unwakeableTask = seedTaskWithPull(21, { mergeable: false, mergeState: 'dirty' })
        const noCiCleanTask = seedTaskWithPull(22, { checks: 'none', mergeable: true, mergeState: 'clean' })

        const service = new BatchMergeService({
            store,
            review: {
                refreshPullRequest: async (taskId) => ({
                    outcome: 'ok',
                    value: store.tasks.get(taskId)!.pullRequest as TaskPullRequest
                }),
                mergePullRequest: async (taskId) => {
                    if (taskId === conflictTask.id) {
                        return { outcome: 'rejected', message: 'Pull request is not mergeable due to merge conflict' }
                    }
                    const pull = store.tasks.get(taskId)!.pullRequest as TaskPullRequest
                    return { outcome: 'ok', value: { ...pull, state: 'merged', mergeCommitSha: 'c'.repeat(40) } }
                }
            },
            isSessionActive: () => false,
            sendMessage: async () => {},
            continueTask: async (taskId, _ns, opts) => {
                continuedTasks.push({ taskId, prompt: opts.prompt })
                if (taskId === unwakeableTask.id) {
                    return { outcome: 'unavailable', message: 'machine offline' }
                }
                return { outcome: 'started', task: store.tasks.get(taskId)!, runId: 'r-cont', sessionId: 'sess-cont' }
            },
            sameRepoRefreshDelayMs: 0
        })

        const result = await service.batchMerge({
            namespace: 'default',
            taskIds: [conflictTask.id, unwakeableTask.id, noCiCleanTask.id]
        })
        expect(result.ok).toBe(true)
        if (!result.ok) return

        expect(result.value.results.map((item) => [item.taskId, item.status])).toEqual([
            [conflictTask.id, 'conflict_requeued'],
            [unwakeableTask.id, 'failed'],
            [noCiCleanTask.id, 'merged']
        ])
        expect(continuedTasks.map((item) => item.taskId)).toEqual([conflictTask.id, unwakeableTask.id])
        expect(continuedTasks[0].prompt).toContain('dugong-pr-20')
        expect(result.value.results[1].message).toContain('machine offline')
    })
})
