import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import type { WorktreeTeardownResult } from './taskWorktree'
import {
    DEFAULT_WORKTREE_RETAIN_DAYS,
    readWorktreeRetainDays,
    TaskWorktreeReaper
} from './taskWorktreeReaper'

const DAY_MS = 24 * 60 * 60 * 1000

describe('TaskWorktreeReaper (F15)', () => {
    it('reads DUGONG_WORKTREE_RETAIN_DAYS with a 7-day default and allows 0 to disable auto sweeps', () => {
        expect(readWorktreeRetainDays({})).toBe(DEFAULT_WORKTREE_RETAIN_DAYS)
        expect(readWorktreeRetainDays({ DUGONG_WORKTREE_RETAIN_DAYS: '14' })).toBe(14)
        expect(readWorktreeRetainDays({ DUGONG_WORKTREE_RETAIN_DAYS: '0' })).toBe(0)
        expect(readWorktreeRetainDays({ DUGONG_WORKTREE_RETAIN_DAYS: '-3' })).toBe(DEFAULT_WORKTREE_RETAIN_DAYS)
    })

    it('reclaims only finished tasks safely, honors retention days on auto sweeps, and leaves dirty/unmerged/active cards untouched', async () => {
        const store = new Store(':memory:')
        const now = Date.now()
        const oldTimestamp = now - 10 * DAY_MS

        const makeCard = (opts: {
            title: string
            column: string
            worktreePath: string | null
            mergedSha?: string
            old?: boolean
            archived?: boolean
        }) => {
            const task = store.tasks.create({
                namespace: 'default',
                title: opts.title,
                prompt: 'p',
                workdir: '/repo',
                machineId: 'm1',
                column: opts.column,
                spawn: { flavor: 'codex' }
            })
            store.tasks.update(task.id, 'default', {
                branch: `dugong-${opts.title}`,
                worktreePath: opts.worktreePath
            })
            if (opts.mergedSha) {
                store.tasks.setPullRequest(task.id, 'default', {
                    url: 'https://github.com/a/b/pull/1',
                    number: 1,
                    state: 'merged',
                    title: opts.title,
                    headBranch: `dugong-${opts.title}`,
                    baseBranch: 'main',
                    isDraft: false,
                    mergeable: true,
                    checks: 'passing',
                    checkedAt: now,
                    headSha: opts.mergedSha
                })
            }
            if (opts.archived) {
                store.tasks.archive(task.id, 'default')
            }
            if (opts.old) {
                const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db
                db.prepare('UPDATE tasks SET updated_at = ?, archived_at = CASE WHEN archived_at IS NOT NULL THEN ? ELSE NULL END WHERE id = ?')
                    .run(oldTimestamp, oldTimestamp, task.id)
            }
            return store.tasks.get(task.id)!
        }

        const oldMerged = makeCard({ title: 'old-merged', column: 'done', worktreePath: '/wt/old-merged', mergedSha: 'abc1234567', old: true })
        const recentMerged = makeCard({ title: 'recent-merged', column: 'done', worktreePath: '/wt/recent-merged', mergedSha: 'def1234567' })
        const dirtyCard = makeCard({ title: 'dirty', column: 'done', worktreePath: '/wt/dirty', old: true })
        const unmergedCard = makeCard({ title: 'unmerged', column: 'done', worktreePath: '/wt/unmerged', old: true })
        const activeCard = makeCard({ title: 'active', column: 'running', worktreePath: '/wt/active', old: true })
        const missingWt = makeCard({ title: 'missing', column: 'review', worktreePath: '/wt/missing', archived: true, old: true })

        const calls: Array<{ worktreePath: string | null; mergedHeadSha?: string }> = []
        const changedIds: string[] = []

        const reaper = new TaskWorktreeReaper({
            store,
            retainDays: 7,
            now: () => now,
            getOnlineMachineIds: () => ['m1'],
            onTaskChanged: (task) => changedIds.push(task.id),
            worktree: {
                teardown: async (task, options): Promise<WorktreeTeardownResult> => {
                    calls.push({ worktreePath: task.worktreePath, mergedHeadSha: options?.mergedHeadSha })
                    expect(options?.force).toBe(false)
                    expect(options?.keepUnmerged).toBe(true)
                    if (task.id === oldMerged.id || task.id === recentMerged.id) {
                        return { outcome: 'removed', branch: 'deleted' }
                    }
                    if (task.id === dirtyCard.id) {
                        return { outcome: 'dirty', changedFiles: 2 }
                    }
                    if (task.id === unmergedCard.id) {
                        return { outcome: 'unmerged' }
                    }
                    if (task.id === missingWt.id) {
                        return { outcome: 'not-a-worktree' }
                    }
                    throw new Error(`unexpected teardown for ${task.title}`)
                }
            },
            log: () => {}
        })

        // Before sweep: 6 total worktrees, 5 reclaimable (all except active), 4 auto-reclaimable (older than 7d)
        const before = reaper.summarizeMachine('m1', 'default')
        expect(before).toEqual({
            machineId: 'm1',
            totalWorktrees: 6,
            reclaimableCount: 5,
            autoReclaimableCount: 4
        })

        // Automatic sweep skips recentMerged & activeCard, removes oldMerged, prunes missingWt, skips dirty & unmerged
        await reaper.sweep('default')
        expect(calls.find((c) => c.worktreePath === '/wt/old-merged')?.mergedHeadSha).toBe('abc1234567')
        expect(calls.some((c) => c.worktreePath === '/wt/recent-merged')).toBe(false)
        expect(calls.some((c) => c.worktreePath === '/wt/active')).toBe(false)
        expect(store.tasks.get(oldMerged.id)?.worktreePath).toBeNull()
        expect(store.tasks.get(missingWt.id)?.worktreePath).toBeNull()
        expect(store.tasks.get(dirtyCard.id)?.worktreePath).toBe('/wt/dirty')
        expect(store.tasks.get(unmergedCard.id)?.worktreePath).toBe('/wt/unmerged')
        expect(store.tasks.get(activeCard.id)?.worktreePath).toBe('/wt/active')
        expect(changedIds).toContain(oldMerged.id)
        expect(changedIds).toContain(missingWt.id)

        // Manual cleanup with includeRecent: true reclaims recentMerged too
        const manual = await reaper.reclaimForMachine('m1', 'default', { includeRecent: true })
        expect(manual.removed).toBe(1)
        expect(manual.skippedDirty).toBe(1)
        expect(manual.skippedUnmerged).toBe(1)
        expect(manual.skippedItems).toHaveLength(2)
        expect(manual.skippedItems).toContainEqual(expect.objectContaining({ taskId: dirtyCard.id, reason: 'dirty', changedFiles: 2 }))
        expect(manual.skippedItems).toContainEqual(expect.objectContaining({ taskId: unmergedCard.id, reason: 'unmerged' }))
        expect(store.tasks.get(recentMerged.id)?.worktreePath).toBeNull()
    })

    it('retires lingering sessions on removed/missing worktrees and supports explicit forced cleanup for selected finished tasks only', async () => {
        const store = new Store(':memory:')
        const dirtyCard = store.tasks.create({
            namespace: 'default',
            title: 'dirty-done',
            prompt: 'p',
            workdir: '/repo',
            machineId: 'm1',
            column: 'done',
            spawn: { flavor: 'codex' }
        })
        store.tasks.update(dirtyCard.id, 'default', { branch: 'dugong-dirty', worktreePath: '/wt/dirty' })
        store.sessions.getOrCreateSession('sess-dirty', { path: '/wt/dirty', host: 'm1' }, null, 'default', undefined, undefined, undefined, 'sess-dirty')
        const started = store.tasks.startRun({
            taskId: dirtyCard.id,
            namespace: 'default',
            origin: 'user',
            sessionId: 'sess-dirty',
            column: 'running'
        })
        if (started.outcome === 'started') {
            store.tasks.finishRun(started.run.id, { status: 'succeeded', column: 'done' })
        }

        const activeCard = store.tasks.create({
            namespace: 'default',
            title: 'active-running',
            prompt: 'p',
            workdir: '/repo',
            machineId: 'm1',
            column: 'running',
            spawn: { flavor: 'codex' }
        })
        store.tasks.update(activeCard.id, 'default', { branch: 'dugong-active', worktreePath: '/wt/active' })

        const retired: string[] = []
        const seenOptions: Array<{ taskId: string; force?: boolean; keepUnmerged?: boolean }> = []
        const reaper = new TaskWorktreeReaper({
            store,
            retainDays: 7,
            retireSession: async (task) => {
                retired.push(task.id)
            },
            worktree: {
                teardown: async (task, options): Promise<WorktreeTeardownResult> => {
                    seenOptions.push({ taskId: task.id, force: options?.force, keepUnmerged: options?.keepUnmerged })
                    if (options?.force) {
                        return { outcome: 'removed', branch: 'kept-unmerged' }
                    }
                    return { outcome: 'dirty', changedFiles: 3 }
                }
            },
            log: () => {}
        })

        // Broad force without taskIds is ignored (stays safe) and does not retire skipped sessions.
        const ignoredBroadForce = await reaper.reclaimForMachine('m1', 'default', { includeRecent: true, force: true })
        expect(ignoredBroadForce.removed).toBe(0)
        expect(ignoredBroadForce.skippedDirty).toBe(1)
        expect(retired).toEqual([])
        expect(seenOptions[0]).toEqual({ taskId: dirtyCard.id, force: false, keepUnmerged: true })

        // Explicit taskIds with force: true reclaims dirty finished task, retires its idle session, and ignores active running cards.
        const forced = await reaper.reclaimForMachine('m1', 'default', {
            includeRecent: true,
            taskIds: [dirtyCard.id, activeCard.id],
            force: true
        })
        expect(forced.scanned).toBe(1)
        expect(forced.removed).toBe(1)
        expect(forced.skippedItems).toEqual([])
        expect(seenOptions[1]).toEqual({ taskId: dirtyCard.id, force: true, keepUnmerged: false })
        expect(retired).toEqual([dirtyCard.id])
        expect(store.tasks.get(dirtyCard.id)?.worktreePath).toBeNull()
        expect(store.tasks.get(activeCard.id)?.worktreePath).toBe('/wt/active')
    })

    it('never reclaims or counts a finished worktree shared with an active/in-review successor card, and supports archive on forced discard', async () => {
        const store = new Store(':memory:')
        const oldDone = store.tasks.create({
            namespace: 'default',
            title: 'Old card before handoff',
            prompt: 'p',
            workdir: '/repo',
            machineId: 'm1',
            column: 'done',
            spawn: { flavor: 'agy' }
        })
        store.tasks.update(oldDone.id, 'default', { branch: 'dugong-shared', worktreePath: '/wt/shared' })
        store.tasks.archive(oldDone.id, 'default')

        const successorReview = store.tasks.create({
            namespace: 'default',
            title: 'Claude Code handoff successor',
            prompt: 'p',
            workdir: '/repo',
            machineId: 'm1',
            column: 'review',
            spawn: { flavor: 'claude', kind: 'conversation' }
        })
        store.tasks.update(successorReview.id, 'default', { branch: 'dugong-shared', worktreePath: '/wt/shared/' })

        const standaloneDirty = store.tasks.create({
            namespace: 'default',
            title: 'Standalone finished dirty card',
            prompt: 'p',
            workdir: '/repo',
            machineId: 'm1',
            column: 'done',
            spawn: { flavor: 'agy' }
        })
        store.tasks.update(standaloneDirty.id, 'default', { branch: 'dugong-solo', worktreePath: '/wt/solo' })

        const torndown: string[] = []
        const reaper = new TaskWorktreeReaper({
            store,
            retainDays: 7,
            worktree: {
                teardown: async (task, options): Promise<WorktreeTeardownResult> => {
                    torndown.push(task.id)
                    return options?.force ? { outcome: 'removed', branch: 'kept-unmerged' } : { outcome: 'dirty', changedFiles: 4 }
                }
            },
            log: () => {}
        })

        // Shared physical path counts once in totalWorktrees and is excluded from reclaimableCount.
        expect(reaper.summarizeMachine('m1', 'default')).toEqual({
            machineId: 'm1',
            totalWorktrees: 2,
            reclaimableCount: 1,
            autoReclaimableCount: 0
        })

        // Even explicit force on oldDone must refuse to touch the shared active worktree.
        const forced = await reaper.reclaimForMachine('m1', 'default', {
            includeRecent: true,
            taskIds: [oldDone.id, standaloneDirty.id],
            force: true,
            archive: true
        })
        expect(forced.scanned).toBe(1)
        expect(forced.removed).toBe(1)
        expect(torndown).toEqual([standaloneDirty.id])
        expect(store.tasks.get(oldDone.id)?.worktreePath).toBe('/wt/shared')
        expect(store.tasks.get(successorReview.id)?.worktreePath).toBe('/wt/shared/')
        // standaloneDirty was both cleaned and archived in one operation.
        expect(store.tasks.get(standaloneDirty.id)?.worktreePath).toBeNull()
        expect(store.tasks.get(standaloneDirty.id)?.archivedAt).not.toBeNull()
        expect(forced.archived).toBe(1)
    })

    it('reclaims finished/archived cards whose lingering CLI session is idle (lastRunStatus=running) while protecting actively thinking sessions', async () => {
        const store = new Store(':memory:')
        const idleDone = store.tasks.create({
            namespace: 'default',
            title: 'Done with lingering idle session',
            prompt: 'p',
            workdir: '/repo',
            machineId: 'm1',
            column: 'done',
            spawn: { flavor: 'agy' }
        })
        store.sessions.getOrCreateSession('sess-idle-done', { path: '/wt/idle-done', host: 'm1' }, null, 'default', undefined, undefined, undefined, 'sess-idle-done')
        store.tasks.startRun({
            taskId: idleDone.id,
            namespace: 'default',
            origin: 'user',
            sessionId: 'sess-idle-done',
            column: 'done',
            worktreePath: '/wt/idle-done'
        })

        const busyDone = store.tasks.create({
            namespace: 'default',
            title: 'Done with actively thinking session',
            prompt: 'p',
            workdir: '/repo',
            machineId: 'm1',
            column: 'done',
            spawn: { flavor: 'claude' }
        })
        store.sessions.getOrCreateSession('sess-busy-done', { path: '/wt/busy-done', host: 'm1' }, null, 'default', undefined, undefined, undefined, 'sess-busy-done')
        store.tasks.startRun({
            taskId: busyDone.id,
            namespace: 'default',
            origin: 'user',
            sessionId: 'sess-busy-done',
            column: 'done',
            worktreePath: '/wt/busy-done'
        })

        const retired: string[] = []
        const reaper = new TaskWorktreeReaper({
            store,
            retainDays: 7,
            isSessionBusy: (sessionId) => sessionId === 'sess-busy-done',
            retireSession: async (task) => { retired.push(task.id) },
            worktree: {
                teardown: async (): Promise<WorktreeTeardownResult> => ({ outcome: 'removed', branch: 'deleted' })
            },
            log: () => {}
        })

        expect(reaper.summarizeMachine('m1', 'default')).toEqual({
            machineId: 'm1',
            totalWorktrees: 2,
            reclaimableCount: 1,
            autoReclaimableCount: 0
        })

        const result = await reaper.reclaimForMachine('m1', 'default', { includeRecent: true, archive: true })
        expect(result.scanned).toBe(1)
        expect(result.removed).toBe(1)
        expect(result.archived).toBe(1)
        expect(retired).toEqual([idleDone.id])

        const settledIdle = store.tasks.get(idleDone.id)
        expect(settledIdle?.worktreePath).toBeNull()
        expect(settledIdle?.archivedAt).not.toBeNull()
        expect(settledIdle?.lastRunStatus).toBe('succeeded')
        expect(store.tasks.getActiveRun(idleDone.id)).toBeNull()

        // Actively thinking session stays untouched.
        expect(store.tasks.get(busyDone.id)?.worktreePath).toBe('/wt/busy-done')
        expect(store.tasks.get(busyDone.id)?.archivedAt).toBeNull()
    })

    it('reports the actual checked-out unmerged branch (or detached HEAD) and mergedPull context in skippedItems', async () => {
        const store = new Store(':memory:')
        const switchedCard = store.tasks.create({
            namespace: 'default',
            title: 'Switched branch card',
            prompt: 'p',
            workdir: '/repo',
            machineId: 'm1',
            column: 'done',
            spawn: { flavor: 'codex' }
        })
        store.tasks.update(switchedCard.id, 'default', { branch: 'dugong-1222-b220', worktreePath: '/wt/switched' })
        store.tasks.setPullRequest(switchedCard.id, 'default', {
            url: 'https://github.com/a/b/pull/17',
            number: 17,
            state: 'merged',
            title: 'result split',
            headBranch: 'result-split',
            baseBranch: 'main',
            isDraft: false,
            mergeable: true,
            checks: 'passing',
            checkedAt: Date.now(),
            headSha: '33c4a6b1234567'
        })

        const detachedCard = store.tasks.create({
            namespace: 'default',
            title: 'Detached HEAD card',
            prompt: 'p',
            workdir: '/repo',
            machineId: 'm1',
            column: 'done',
            spawn: { flavor: 'codex' }
        })
        store.tasks.update(detachedCard.id, 'default', { branch: 'dugong-old-detached', worktreePath: '/wt/detached' })

        const reaper = new TaskWorktreeReaper({
            store,
            retainDays: 7,
            worktree: {
                teardown: async (task): Promise<WorktreeTeardownResult> => {
                    if (task.id === switchedCard.id) {
                        return { outcome: 'unmerged', branch: 'feat/wip-extra', headSha: 'abcdef1234567' }
                    }
                    return { outcome: 'unmerged', detached: true, headSha: '9999999abcdef' }
                }
            },
            log: () => {}
        })

        const result = await reaper.reclaimForMachine('m1', 'default', { includeRecent: true })
        expect(result.skippedUnmerged).toBe(2)
        expect(result.skippedItems).toContainEqual(expect.objectContaining({
            taskId: switchedCard.id,
            branch: 'feat/wip-extra',
            headSha: 'abcdef1234567',
            mergedPull: { number: 17, headBranch: 'result-split' },
            reason: 'unmerged'
        }))
        expect(result.skippedItems).toContainEqual(expect.objectContaining({
            taskId: detachedCard.id,
            branch: null,
            detached: true,
            headSha: '9999999abcdef',
            reason: 'unmerged'
        }))
    })
})
