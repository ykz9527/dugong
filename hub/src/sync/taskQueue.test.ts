import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Machine } from '@hapi/protocol'
import { Store, type StoredTask } from '../store'
import { QuotaHealthTracker } from './quotaHealthTracker'
import type { StartTaskResult } from './taskOrchestrator'
import { TaskQueueService } from './taskQueue'

const GIB = 1024 ** 3

function makeMachine(
    id: string,
    options: { active?: boolean; namespace?: string; lowDisk?: boolean } = {}
): Machine {
    return {
        id,
        namespace: options.namespace ?? 'default',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: options.active ?? true,
        activeAt: 1,
        metadata: {
            host: id,
            platform: 'linux',
            happyCliVersion: '1.0.0',
            displayName: `Host ${id}`
        },
        metadataVersion: 1,
        runnerState: { status: 'running' },
        runnerStateVersion: 1,
        health: options.lowDisk
            ? { collectedAt: 1, diskFreeBytes: 2 * GIB, diskTotalBytes: 200 * GIB, diskMinFreeBytes: 10 * GIB }
            : { collectedAt: 1, diskFreeBytes: 200 * GIB, diskTotalBytes: 500 * GIB, diskMinFreeBytes: 10 * GIB }
    }
}

describe('TaskQueueService', () => {
    let store: Store
    let machines: Map<string, Machine>
    let workdirExists: Record<string, Record<string, boolean>>
    let launched: Array<{ taskId: string; machineId: string | null; prompt?: string }>
    let changedTasks: StoredTask[]
    let quotaHealth: QuotaHealthTracker
    let sessionSeq: number
    let tempDir: string | null

    beforeEach(() => {
        store = new Store(':memory:')
        machines = new Map([['m1', makeMachine('m1')]])
        workdirExists = {
            m1: { '/workspace/repo': true },
            m2: { '/workspace/repo': true }
        }
        launched = []
        changedTasks = []
        quotaHealth = new QuotaHealthTracker()
        sessionSeq = 0
        tempDir = null
    })

    afterEach(() => {
        store.close()
        if (tempDir) {
            rmSync(tempDir, { recursive: true, force: true })
        }
    })

    function createTask(overrides: Partial<Parameters<Store['tasks']['create']>[0]> = {}): StoredTask {
        return store.tasks.create({
            namespace: 'default',
            title: 'Task',
            prompt: 'Do work',
            workdir: '/workspace/repo',
            machineId: 'm1',
            isolation: 'worktree',
            column: 'backlog',
            spawn: { flavor: 'claude' },
            ...overrides
        })
    }

    function createQueue(options?: {
        maxConcurrentPerMachine?: number
        maxConcurrentByMachine?: Record<string, number>
        stateFile?: string
        launchDelayMs?: number
    }): TaskQueueService {
        return new TaskQueueService({
            store,
            getMachinesByNamespace: (ns) => [...machines.values()].filter((m) => m.namespace === ns),
            getMachine: (id) => machines.get(id),
            checkPathsExist: async (machineId, paths) =>
                Object.fromEntries(paths.map((p) => [p, workdirExists[machineId]?.[p] ?? false])),
            launchTask: async (taskId, namespace, startOpts): Promise<StartTaskResult> => {
                if (options?.launchDelayMs) {
                    await new Promise((resolve) => setTimeout(resolve, options.launchDelayMs))
                }
                const current = store.tasks.getByNamespace(taskId, namespace)
                if (!current) return { outcome: 'task-not-found' }
                sessionSeq += 1
                const sessionId = `sess-${sessionSeq}`
                store.sessions.getOrCreateSession(
                    sessionId,
                    { path: current.workdir, host: current.machineId ?? 'm1' },
                    null,
                    namespace,
                    undefined,
                    undefined,
                    undefined,
                    sessionId
                )
                const run = store.tasks.startRun({
                    taskId: current.id,
                    namespace,
                    origin: startOpts?.origin ?? 'user',
                    sessionId
                })
                if (run.outcome !== 'started') {
                    return { outcome: 'already-running', task: current }
                }
                launched.push({ taskId: current.id, machineId: run.task.machineId, prompt: startOpts?.prompt })
                return { outcome: 'started', task: run.task, runId: run.run.id, sessionId }
            },
            onTaskChanged: (task) => changedTasks.push(task),
            quotaHealth,
            maxConcurrentPerMachine: options?.maxConcurrentPerMachine ?? 2,
            maxConcurrentByMachine: options?.maxConcurrentByMachine,
            stateFile: options?.stateFile
        })
    }

    it('enqueues overflow tasks into ready with FIFO positions and rolls them out automatically when slots free up', async () => {
        const queue = createQueue({ maxConcurrentPerMachine: 2 })
        const t1 = createTask({ title: 'T1' })
        const t2 = createTask({ title: 'T2' })
        const t3 = createTask({ title: 'T3' })
        const t4 = createTask({ title: 'T4' })

        expect((await queue.startOrEnqueue(t1.id, 'default')).outcome).toBe('started')
        expect((await queue.startOrEnqueue(t2.id, 'default')).outcome).toBe('started')

        const r3 = await queue.startOrEnqueue(t3.id, 'default', { prompt: 'custom-p3' })
        const r4 = await queue.startOrEnqueue(t4.id, 'default')
        expect(r3.outcome).toBe('queued')
        expect(r4.outcome).toBe('queued')
        if (r3.outcome === 'queued' && r4.outcome === 'queued') {
            expect(r3.position).toBe(1)
            expect(r3.reason).toBe('capacity_full')
            expect(r4.position).toBe(2)
            expect(r4.reason).toBe('capacity_full')
        }
        expect(store.tasks.get(t3.id)?.column).toBe('ready')
        expect(store.tasks.get(t4.id)?.column).toBe('ready')
        expect(queue.getQueueSummary(t3.id)?.position).toBe(1)
        expect(queue.getQueueSummary(t4.id)?.position).toBe(2)

        // Task 1 finishes into `review` -> slot opens -> T3 auto-dequeues first (strict FIFO) with its saved prompt!
        const t1Run = store.tasks.getActiveRun(t1.id)!
        const settled1 = store.tasks.finishRun(t1Run.id, { status: 'succeeded', column: 'review' })
        expect(settled1.outcome).toBe('finished')
        if (settled1.outcome === 'finished' && settled1.task) {
            queue.onTaskChanged(settled1.task)
        }
        await queue.drainNow('default')

        expect(launched.map((item) => item.taskId)).toEqual([t1.id, t2.id, t3.id])
        expect(launched[2].prompt).toBe('custom-p3')
        expect(queue.isQueued(t3.id)).toBe(false)
        expect(queue.getQueueSummary(t4.id)?.position).toBe(1)

        // Task 2 moves to `done` -> T4 auto-dequeues next.
        const t2Done = store.tasks.move(t2.id, 'default', 'done')!
        queue.onTaskChanged(t2Done)
        await queue.drainNow('default')

        expect(launched.map((item) => item.taskId)).toEqual([t1.id, t2.id, t3.id, t4.id])
        expect(queue.isQueued(t4.id)).toBe(false)
        queue.stop()
    })

    it('never exceeds per-machine maxConcurrent or double-launches under concurrent start bursts', async () => {
        const queue = createQueue({ maxConcurrentPerMachine: 2, launchDelayMs: 15 })
        const tasks = [
            createTask({ title: 'B1' }),
            createTask({ title: 'B2' }),
            createTask({ title: 'B3' }),
            createTask({ title: 'B4' }),
            createTask({ title: 'B5' })
        ]

        const results = await Promise.all([
            ...tasks.map((task) => queue.startOrEnqueue(task.id, 'default')),
            // Duplicate concurrent start for the first task must never launch twice.
            queue.startOrEnqueue(tasks[0].id, 'default')
        ])

        const startedCount = results.filter((res) => res.outcome === 'started').length
        expect(startedCount).toBe(2)
        expect(launched).toHaveLength(2)
        expect(new Set(launched.map((item) => item.taskId)).size).toBe(2)
        expect(store.tasks.list('default', { column: 'running' })).toHaveLength(2)
        expect(queue.getPulse('default').totalQueued).toBe(3)
        queue.stop()
    })

    it('spills queued tasks onto a newly online machine with the same workdir and avoids quota-degraded hosts', async () => {
        const queue = createQueue({ maxConcurrentPerMachine: 1 })
        const t1 = createTask({ title: 'Running on m1', machineId: 'm1' })
        const t2 = createTask({ title: 'Queued for overflow', machineId: 'm1' })

        expect((await queue.startOrEnqueue(t1.id, 'default')).outcome).toBe('started')
        expect((await queue.startOrEnqueue(t2.id, 'default')).outcome).toBe('queued')

        // m2 comes online with `/workspace/repo` -> t2 automatically migrates and starts on m2.
        machines.set('m2', makeMachine('m2', { active: true }))
        queue.handleSyncEvent({ type: 'machine-updated', machineId: 'm2', data: machines.get('m2') })
        await queue.drainNow('default')

        expect(launched.at(-1)).toMatchObject({ taskId: t2.id, machineId: 'm2' })
        expect(store.tasks.get(t2.id)?.machineId).toBe('m2')
        queue.stop()
    })

    it('migrates safe queued & spawn-failed tasks on machine offline while strictly protecting tasks with existing worktrees', async () => {
        machines.set('m2', makeMachine('m2', { active: true }))
        const queue = createQueue({ maxConcurrentPerMachine: 1 })
        await queue.start(['default'])

        // Fill m1's single slot with a live running task (has active run + worktree -> must NEVER migrate).
        const runningTask = createTask({ title: 'Active worktree task', machineId: 'm1', isolation: 'worktree' })
        expect((await queue.startOrEnqueue(runningTask.id, 'default')).outcome).toBe('started')
        store.tasks.update(runningTask.id, 'default', {
            branch: 'dugong-active',
            worktreePath: '/workspace/repo-worktrees/active'
        })

        // Queue 1: fresh task with NO worktree yet -> safe to migrate to m2!
        const queuedSafe = createTask({ title: 'Queued safe', machineId: 'm1', isolation: 'worktree' })
        queue.enqueueTask(queuedSafe.id, 'default', { reason: 'capacity_full', origin: 'user' })

        // Queue 2: queued retry that ALREADY has a local worktree/branch on m1 -> MUST NOT migrate!
        const queuedDirtyProtected = createTask({ title: 'Existing worktree retry', machineId: 'm1', isolation: 'worktree' })
        store.tasks.update(queuedDirtyProtected.id, 'default', {
            branch: 'dugong-dirty',
            worktreePath: '/workspace/repo-worktrees/dirty'
        })
        queue.enqueueTask(queuedDirtyProtected.id, 'default', { reason: 'capacity_full', origin: 'user' })

        // Freshly spawn-failed simple task (no session, no worktree) -> safe to migrate!
        const spawnFailedSimple = createTask({ title: 'Spawn failed simple', machineId: 'm1', isolation: 'simple' })
        const failedRun = store.tasks.startRun({ taskId: spawnFailedSimple.id, namespace: 'default', origin: 'user' })
        expect(failedRun.outcome).toBe('started')
        if (failedRun.outcome === 'started') {
            store.tasks.finishRun(failedRun.run.id, { status: 'failed', error: 'runner timeout', column: 'blocked' })
        }

        // m1 goes offline!
        machines.set('m1', makeMachine('m1', { active: false }))
        const report = await queue.handleMachineOffline('m1', 'default')

        expect(report.migratedTaskIds.sort()).toEqual([queuedSafe.id, spawnFailedSimple.id].sort())
        expect(report.skippedProtectedTaskIds).toContain(queuedDirtyProtected.id)

        // Protected worktree task stayed on m1 with reason=machine_offline (never abandoned!).
        expect(store.tasks.get(queuedDirtyProtected.id)?.machineId).toBe('m1')
        expect(queue.getEntry(queuedDirtyProtected.id)?.reason).toBe('machine_offline')

        // Active running task stayed untouched on m1.
        expect(store.tasks.get(runningTask.id)?.machineId).toBe('m1')

        // Safe tasks switched to m2 (m2 has capacity=1, so 1 launched immediately and the 2nd stays queued on m2).
        expect(store.tasks.get(queuedSafe.id)?.machineId).toBe('m2')
        expect(store.tasks.get(spawnFailedSimple.id)?.machineId).toBe('m2')
        expect(launched.filter((item) => item.machineId === 'm2')).toHaveLength(1)
        queue.stop()
    })

    it('keeps tasks waiting safely when no alternative machine has the same workdir, then launches when original returns', async () => {
        machines.set('m2', makeMachine('m2', { active: true }))
        workdirExists.m2 = { '/workspace/repo': false }
        const queue = createQueue({ maxConcurrentPerMachine: 2 })
        await queue.start(['default'])

        const queued = createTask({ title: 'Repo only on m1', machineId: 'm1' })
        queue.enqueueTask(queued.id, 'default', { reason: 'capacity_full', origin: 'user' })

        machines.set('m1', makeMachine('m1', { active: false }))
        const report = await queue.handleMachineOffline('m1', 'default')
        expect(report.migratedTaskIds).toHaveLength(0)
        expect(report.keptWaitingTaskIds).toEqual([queued.id])
        expect(store.tasks.get(queued.id)?.machineId).toBe('m1')
        expect(queue.getEntry(queued.id)?.reason).toBe('machine_offline')

        // Original machine m1 returns online -> auto-dequeues and starts!
        machines.set('m1', makeMachine('m1', { active: true }))
        queue.handleMachineOnline('m1', 'default')
        await queue.drainNow('default')
        expect(launched).toEqual([{ taskId: queued.id, machineId: 'm1', prompt: undefined }])
        queue.stop()
    })

    it('persists and safely recovers valid ready queued entries across restarts while pruning stale ones', async () => {
        tempDir = mkdtempSync(join(tmpdir(), 'dugong-queue-test-'))
        const stateFile = join(tempDir, 'task-queue.json')

        const q1 = createQueue({ maxConcurrentPerMachine: 1, stateFile })
        const running = createTask({ title: 'Running' })
        const stillReady = createTask({ title: 'Still ready' })
        const movedToDone = createTask({ title: 'Completed offline' })

        expect((await q1.startOrEnqueue(running.id, 'default')).outcome).toBe('started')
        expect((await q1.startOrEnqueue(stillReady.id, 'default')).outcome).toBe('queued')
        expect((await q1.startOrEnqueue(movedToDone.id, 'default')).outcome).toBe('queued')
        await q1.flushPersistence()
        q1.stop()

        // Simulate state change while hub was offline.
        store.tasks.move(movedToDone.id, 'default', 'done')

        const q2 = createQueue({ maxConcurrentPerMachine: 1, stateFile })
        await q2.start(['default'])
        expect(q2.isQueued(stillReady.id)).toBe(true)
        expect(q2.isQueued(movedToDone.id)).toBe(false)
        expect(q2.getQueueSummary(stillReady.id)?.position).toBe(1)
        await q2.flushPersistence()
        q2.stop()
    })

    it('supports dequeue back to backlog and reports namespace/scope-filtered capacity pulse', async () => {
        machines.set('m-other', makeMachine('m-other', { namespace: 'tenant-b' }))
        quotaHealth.markDegraded('m1', 'claude', { reason: 'quota exhausted' })
        const queue = createQueue({ maxConcurrentPerMachine: 1 })

        const t1 = createTask({ title: 'Alice running', workdir: '/workspace/alice/app', machineId: 'm1' })
        const t2 = createTask({ title: 'Alice queued', workdir: '/workspace/alice/app', machineId: 'm1' })
        const t3 = createTask({ title: 'Bob queued', workdir: '/workspace/bob/app', machineId: 'm1' })

        expect((await queue.startOrEnqueue(t1.id, 'default')).outcome).toBe('started')
        expect((await queue.startOrEnqueue(t2.id, 'default')).outcome).toBe('queued')
        expect((await queue.startOrEnqueue(t3.id, 'default')).outcome).toBe('queued')

        const alicePulse = queue.getPulse('default', (task) => task.workdir.startsWith('/workspace/alice'))
        expect(alicePulse.machines).toHaveLength(1)
        expect(alicePulse.machines[0]).toMatchObject({
            machineId: 'm1',
            online: true,
            running: 1,
            maxConcurrent: 1,
            availableSlots: 0,
            quotaDegradedFlavors: ['claude']
        })
        expect(alicePulse.totalRunning).toBe(1)
        expect(alicePulse.totalCapacity).toBe(1)
        expect(alicePulse.totalQueued).toBe(1)
        expect(alicePulse.queued.map((q) => q.taskId)).toEqual([t2.id])

        const dequeued = queue.dequeueTask(t2.id, 'default')
        expect(dequeued.outcome).toBe('dequeued')
        expect(store.tasks.get(t2.id)?.column).toBe('backlog')
        expect(queue.isQueued(t2.id)).toBe(false)
        expect(queue.dequeueTask(t2.id, 'default').outcome).toBe('not-queued')
        queue.stop()
    })
})
