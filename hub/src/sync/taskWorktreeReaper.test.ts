import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import type { WorktreeTeardownResult } from './taskWorktree'
import {
    DEFAULT_MERGED_WORKTREE_RETAIN_HOURS,
    DEFAULT_WORKTREE_RETAIN_DAYS,
    SWEEP_INTERVAL_MS,
    readMergedWorktreeRetainHours,
    readWorktreeRetainDays,
    TaskWorktreeReaper
} from './taskWorktreeReaper'

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

describe('TaskWorktreeReaper (F15)', () => {
    it('reads retention env vars with 7d/24h defaults, allows 0 to disable, and uses a 1-hour sweep interval', () => {
        expect(readWorktreeRetainDays({})).toBe(DEFAULT_WORKTREE_RETAIN_DAYS)
        expect(readWorktreeRetainDays({ DUGONG_WORKTREE_RETAIN_DAYS: '14' })).toBe(14)
        expect(readWorktreeRetainDays({ DUGONG_WORKTREE_RETAIN_DAYS: '0' })).toBe(0)
        expect(readWorktreeRetainDays({ DUGONG_WORKTREE_RETAIN_DAYS: '-3' })).toBe(DEFAULT_WORKTREE_RETAIN_DAYS)

        expect(readMergedWorktreeRetainHours({})).toBe(DEFAULT_MERGED_WORKTREE_RETAIN_HOURS)
        expect(readMergedWorktreeRetainHours({ DUGONG_MERGED_WORKTREE_RETAIN_HOURS: '12' })).toBe(12)
        expect(readMergedWorktreeRetainHours({ DUGONG_MERGED_WORKTREE_RETAIN_HOURS: '0' })).toBe(0)
        expect(readMergedWorktreeRetainHours({ DUGONG_MERGED_WORKTREE_RETAIN_HOURS: '-1' })).toBe(DEFAULT_MERGED_WORKTREE_RETAIN_HOURS)
        expect(SWEEP_INTERVAL_MS).toBe(HOUR_MS)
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

        // Automatic sweep skips recentMerged & activeCard, removes + auto-archives oldMerged, prunes missingWt, skips dirty & unmerged
        await reaper.sweep('default')
        expect(calls.find((c) => c.worktreePath === '/wt/old-merged')?.mergedHeadSha).toBe('abc1234567')
        expect(calls.some((c) => c.worktreePath === '/wt/recent-merged')).toBe(false)
        expect(calls.some((c) => c.worktreePath === '/wt/active')).toBe(false)
        expect(store.tasks.get(oldMerged.id)?.worktreePath).toBeNull()
        expect(store.tasks.get(oldMerged.id)?.archivedAt).not.toBeNull()
        expect(store.tasks.get(missingWt.id)?.worktreePath).toBeNull()
        expect(store.tasks.get(dirtyCard.id)?.worktreePath).toBe('/wt/dirty')
        expect(store.tasks.get(dirtyCard.id)?.archivedAt).toBeNull()
        expect(store.tasks.get(unmergedCard.id)?.worktreePath).toBe('/wt/unmerged')
        expect(store.tasks.get(unmergedCard.id)?.archivedAt).toBeNull()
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

    it('reclaims and auto-archives clean merged worktrees after 24h while keeping <24h, non-merged <7d, dirty, unmerged, shared, and busy cards safe', async () => {
        const store = new Store(':memory:')
        const now = Date.now()
        const setFinishedAge = (taskId: string, ageMs: number) => {
            const ts = now - ageMs
            const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db
            db.prepare('UPDATE tasks SET updated_at = ?, archived_at = CASE WHEN archived_at IS NOT NULL THEN ? ELSE NULL END WHERE id = ?')
                .run(ts, ts, taskId)
        }
        const makeCard = (opts: {
            title: string
            column: string
            worktreePath: string
            ageMs: number
            pullState?: 'merged' | 'open'
            headSha?: string
            archived?: boolean
            sessionId?: string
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
            if (opts.sessionId) {
                store.sessions.getOrCreateSession(opts.sessionId, { path: opts.worktreePath, host: 'm1' }, null, 'default', undefined, undefined, undefined, opts.sessionId)
                store.tasks.startRun({
                    taskId: task.id,
                    namespace: 'default',
                    origin: 'user',
                    sessionId: opts.sessionId,
                    column: opts.column,
                    worktreePath: opts.worktreePath
                })
            }
            if (opts.pullState) {
                store.tasks.setPullRequest(task.id, 'default', {
                    url: `https://github.com/a/b/pull/${opts.title}`,
                    number: 10,
                    state: opts.pullState,
                    title: opts.title,
                    headBranch: `dugong-${opts.title}`,
                    baseBranch: 'main',
                    isDraft: false,
                    mergeable: true,
                    checks: 'passing',
                    checkedAt: now,
                    ...(opts.headSha ? { headSha: opts.headSha } : {})
                })
            }
            if (opts.archived) {
                store.tasks.archive(task.id, 'default')
            }
            setFinishedAge(task.id, opts.ageMs)
            return store.tasks.get(task.id)!
        }

        // 1. Merged & clean done card at exactly 24h (with an enabled schedule) -> reclaim + auto-archive + pause schedule.
        const mergedDue = makeCard({ title: 'merged-24h', column: 'done', worktreePath: '/wt/merged-24h', ageMs: 24 * HOUR_MS, pullState: 'merged', headSha: 'sha-24h' })
        store.taskSchedules.upsert({
            taskId: mergedDue.id,
            namespace: 'default',
            cron: '0 9 * * *',
            tz: 'UTC',
            catchup: true,
            overlap: 'skip',
            sessionMode: 'fresh',
            maxRunMs: 3_600_000,
            nextRunAt: now + HOUR_MS
        })

        // 2. Merged & missing on disk at 25h -> prunedMissing + auto-archive.
        const mergedMissing = makeCard({ title: 'merged-missing', column: 'done', worktreePath: '/wt/merged-missing', ageMs: 25 * HOUR_MS, pullState: 'merged', headSha: 'sha-miss' })

        // 3. Merged done card under 24h (23h) -> must wait.
        const mergedTooFresh = makeCard({ title: 'merged-23h', column: 'done', worktreePath: '/wt/merged-23h', ageMs: 23 * HOUR_MS, pullState: 'merged', headSha: 'sha-23h' })

        // 4. Merged done card at 30h but dirty / unmerged -> strictly skipped, never archived.
        const mergedDirty = makeCard({ title: 'merged-dirty', column: 'done', worktreePath: '/wt/merged-dirty', ageMs: 30 * HOUR_MS, pullState: 'merged', headSha: 'sha-dirty' })
        const mergedUnmerged = makeCard({ title: 'merged-unmerged', column: 'done', worktreePath: '/wt/merged-unmerged', ageMs: 30 * HOUR_MS, pullState: 'merged', headSha: 'sha-unm' })

        // 5. Merged done card at 30h sharing worktree with an active review card -> strictly skipped.
        const mergedShared = makeCard({ title: 'merged-shared', column: 'done', worktreePath: '/wt/shared-active', ageMs: 30 * HOUR_MS, pullState: 'merged', headSha: 'sha-shared' })
        const activeReview = makeCard({ title: 'active-review', column: 'review', worktreePath: '/wt/shared-active', ageMs: 1 * HOUR_MS })

        // 6. Merged done card at 30h with a busy session -> strictly skipped.
        const mergedBusy = makeCard({ title: 'merged-busy', column: 'done', worktreePath: '/wt/merged-busy', ageMs: 30 * HOUR_MS, pullState: 'merged', headSha: 'sha-busy', sessionId: 'sess-busy' })

        // 7. Finished sibling card without its own PR sharing a worktree with an archived merged card (both >= 24h) -> reclaimed & archived.
        const siblingArchivedMerged = makeCard({ title: 'sib-archived', column: 'done', worktreePath: '/wt/sib-ready', ageMs: 30 * HOUR_MS, pullState: 'merged', headSha: 'sha-sib', archived: true })
        const siblingDoneReady = makeCard({ title: 'sib-done', column: 'done', worktreePath: '/wt/sib-ready', ageMs: 26 * HOUR_MS })

        // 8. Non-merged done cards: 30h & 6d stay until 7d; 7d is reclaimed + auto-archived.
        const plain30h = makeCard({ title: 'plain-30h', column: 'done', worktreePath: '/wt/plain-30h', ageMs: 30 * HOUR_MS })
        const plain6d = makeCard({ title: 'plain-6d', column: 'done', worktreePath: '/wt/plain-6d', ageMs: 6 * DAY_MS, pullState: 'open', headSha: 'sha-open' })
        const plain7d = makeCard({ title: 'plain-7d', column: 'done', worktreePath: '/wt/plain-7d', ageMs: 7 * DAY_MS })

        const seenCalls: Array<{ id: string; force?: boolean; keepUnmerged?: boolean; mergedHeadSha?: string }> = []
        const reaper = new TaskWorktreeReaper({
            store,
            retainDays: 7,
            mergedRetainHours: 24,
            now: () => now,
            getOnlineMachineIds: () => ['m1'],
            isSessionBusy: (sessionId) => sessionId === 'sess-busy',
            worktree: {
                teardown: async (task, options): Promise<WorktreeTeardownResult> => {
                    seenCalls.push({
                        id: task.id,
                        force: options?.force,
                        keepUnmerged: options?.keepUnmerged,
                        mergedHeadSha: options?.mergedHeadSha
                    })
                    expect(options?.force).toBe(false)
                    expect(options?.keepUnmerged).toBe(true)
                    if (task.id === mergedMissing.id) return { outcome: 'not-a-worktree' }
                    if (task.id === mergedDirty.id) return { outcome: 'dirty', changedFiles: 1 }
                    if (task.id === mergedUnmerged.id) return { outcome: 'unmerged', branch: 'extra', headSha: 'fff999' }
                    return { outcome: 'removed', branch: 'deleted' }
                }
            },
            log: () => {}
        })

        // autoReclaimableCount counts: mergedDue, mergedMissing, mergedDirty, mergedUnmerged, sib-ready (once), plain7d = 6
        expect(reaper.summarizeMachine('m1', 'default')).toEqual({
            machineId: 'm1',
            totalWorktrees: 11,
            reclaimableCount: 9,
            autoReclaimableCount: 6
        })

        await reaper.sweep('default')

        // Reclaimed & auto-archived: mergedDue, mergedMissing, siblingDoneReady (+ siblingArchivedMerged cleared), plain7d.
        expect(store.tasks.get(mergedDue.id)?.worktreePath).toBeNull()
        expect(store.tasks.get(mergedDue.id)?.archivedAt).not.toBeNull()
        expect(store.taskSchedules.get(mergedDue.id, 'default')).toMatchObject({ enabled: false, pausedReason: 'archived' })
        expect(seenCalls.find((c) => c.id === mergedDue.id)?.mergedHeadSha).toBe('sha-24h')

        expect(store.tasks.get(mergedMissing.id)?.worktreePath).toBeNull()
        expect(store.tasks.get(mergedMissing.id)?.archivedAt).not.toBeNull()

        expect(store.tasks.get(siblingDoneReady.id)?.worktreePath).toBeNull()
        expect(store.tasks.get(siblingDoneReady.id)?.archivedAt).not.toBeNull()
        expect(store.tasks.get(siblingArchivedMerged.id)?.worktreePath).toBeNull()
        expect(seenCalls.find((c) => c.id === siblingDoneReady.id)?.mergedHeadSha).toBe('sha-sib')

        expect(store.tasks.get(plain7d.id)?.worktreePath).toBeNull()
        expect(store.tasks.get(plain7d.id)?.archivedAt).not.toBeNull()

        // Untouched: <24h merged, dirty, unmerged, shared with active review, busy session, and non-merged <7d.
        expect(seenCalls.some((c) => c.id === mergedTooFresh.id)).toBe(false)
        expect(seenCalls.some((c) => c.id === mergedShared.id || c.id === activeReview.id)).toBe(false)
        expect(seenCalls.some((c) => c.id === mergedBusy.id)).toBe(false)
        expect(seenCalls.some((c) => c.id === plain30h.id || c.id === plain6d.id)).toBe(false)

        for (const preserved of [mergedTooFresh, mergedDirty, mergedUnmerged, mergedShared, activeReview, mergedBusy, plain30h, plain6d]) {
            const current = store.tasks.get(preserved.id)
            expect(current?.worktreePath).toBe(preserved.worktreePath)
            expect(current?.archivedAt).toBeNull()
        }
    })

    it('disables accelerated merged reclaim when mergedRetainHours is 0 and still honors mergedRetainHours when retainDays is 0', async () => {
        const store = new Store(':memory:')
        const now = Date.now()
        const setAge = (taskId: string, ageMs: number) => {
            const ts = now - ageMs
            const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db
            db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(ts, taskId)
        }
        const merged30h = store.tasks.create({
            namespace: 'default', title: 'm30', prompt: 'p', workdir: '/repo', machineId: 'm1', column: 'done', spawn: { flavor: 'codex' }
        })
        store.tasks.update(merged30h.id, 'default', { branch: 'b1', worktreePath: '/wt/m30' })
        store.tasks.setPullRequest(merged30h.id, 'default', {
            url: 'https://github.com/a/b/pull/30', number: 30, state: 'merged', title: 'm30',
            headBranch: 'b1', baseBranch: 'main', isDraft: false, mergeable: true, checks: 'passing', checkedAt: now, headSha: 'sha30'
        })
        setAge(merged30h.id, 30 * HOUR_MS)

        const plain10d = store.tasks.create({
            namespace: 'default', title: 'p10d', prompt: 'p', workdir: '/repo', machineId: 'm1', column: 'done', spawn: { flavor: 'codex' }
        })
        store.tasks.update(plain10d.id, 'default', { branch: 'b2', worktreePath: '/wt/p10d' })
        setAge(plain10d.id, 10 * DAY_MS)

        // mergedRetainHours: 0 disables 24h accelerated reclaim (merged30h waits for 7d).
        const disabledMerged = new TaskWorktreeReaper({
            store,
            retainDays: 7,
            mergedRetainHours: 0,
            now: () => now,
            getOnlineMachineIds: () => ['m1'],
            worktree: { teardown: async () => ({ outcome: 'removed', branch: 'deleted' }) },
            log: () => {}
        })
        expect(disabledMerged.summarizeMachine('m1', 'default').autoReclaimableCount).toBe(1) // only plain10d

        // retainDays: 0, mergedRetainHours: 24 only reclaims merged30h and leaves plain10d alone.
        const mergedOnly = new TaskWorktreeReaper({
            store,
            retainDays: 0,
            mergedRetainHours: 24,
            now: () => now,
            getOnlineMachineIds: () => ['m1'],
            worktree: { teardown: async () => ({ outcome: 'removed', branch: 'deleted' }) },
            log: () => {}
        })
        expect(mergedOnly.summarizeMachine('m1', 'default').autoReclaimableCount).toBe(1) // only merged30h
        await mergedOnly.sweep('default')
        expect(store.tasks.get(merged30h.id)?.worktreePath).toBeNull()
        expect(store.tasks.get(merged30h.id)?.archivedAt).not.toBeNull()
        expect(store.tasks.get(plain10d.id)?.worktreePath).toBe('/wt/p10d')
        expect(store.tasks.get(plain10d.id)?.archivedAt).toBeNull()
    })
})
