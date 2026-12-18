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
        expect(store.tasks.get(recentMerged.id)?.worktreePath).toBeNull()
    })
})
