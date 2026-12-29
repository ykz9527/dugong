import type { TaskPullRequest } from '@hapi/protocol'
import type {
    MachineWorktreeCleanupResult,
    MachineWorktreeSkippedItem,
    MachineWorktreeSummary
} from '@hapi/protocol/apiTypes'
import { GIT_HOST_OWNER_NAMESPACE } from '../gitHost'
import type { Store, StoredTask } from '../store'
import { readStoredPull } from './taskReview'
import type { TaskWorktreeService } from './taskWorktree'

/**
 * dugong 2.0 F15: safe background and on-demand reclamation of finished
 * task worktrees.
 *
 * Rules:
 *  - Only finished (`done` or archived), non-running tasks with a recorded
 *    `worktreePath` are eligible.
 *  - Automatic sweeps reclaim clean worktrees whose PR (including finished
 *    sibling cards sharing the same worktree) is confirmed `merged` once
 *    `DUGONG_MERGED_WORKTREE_RETAIN_HOURS` has elapsed (default 24; set to 0
 *    to disable accelerated merged reclamation), and other finished worktrees
 *    once `DUGONG_WORKTREE_RETAIN_DAYS` has elapsed (default 7; set both to 0
 *    to disable auto sweeps while keeping manual cleanup in Settings -> Machines).
 *  - Automatic sweeps also auto-archive `done` cards whose worktree was
 *    successfully removed or pruned as missing, pausing any active schedule.
 *  - Every automatic teardown runs with `force: false` and `keepUnmerged: true`
 *    (passing `mergedHeadSha` when the task's PR is confirmed `merged`), so
 *    dirty worktrees and unmerged local commits are never destroyed.
 */

export const DEFAULT_WORKTREE_RETAIN_DAYS = 7
export const DEFAULT_MERGED_WORKTREE_RETAIN_HOURS = 24
const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const INITIAL_SWEEP_DELAY_MS = 2 * 60 * 1000
export const SWEEP_INTERVAL_MS = 60 * 60 * 1000

export function readWorktreeRetainDays(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.DUGONG_WORKTREE_RETAIN_DAYS?.trim()
    if (!raw) return DEFAULT_WORKTREE_RETAIN_DAYS
    const parsed = Number.parseInt(raw, 10)
    if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_WORKTREE_RETAIN_DAYS
    return parsed
}

export function readMergedWorktreeRetainHours(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.DUGONG_MERGED_WORKTREE_RETAIN_HOURS?.trim()
    if (!raw) return DEFAULT_MERGED_WORKTREE_RETAIN_HOURS
    const parsed = Number.parseInt(raw, 10)
    if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_MERGED_WORKTREE_RETAIN_HOURS
    return parsed
}

export function normalizeWorktreePath(path: string): string {
    return path.replace(/[\\/]+$/, '')
}

export function isFinishedReclaimCandidate(
    task: StoredTask,
    isSessionBusy?: (sessionId: string) => boolean
): boolean {
    if (!task.worktreePath || !task.machineId) return false
    if (task.column === 'running') return false
    if (task.column !== 'done' && task.archivedAt === null) return false
    // Long-lived CLI sessions stay connected after a turn ends, so a finished
    // or archived card routinely keeps `lastRunStatus === 'running'` while the
    // agent sits idle. Only hold back cards whose session is actively working.
    if (task.currentSessionId && isSessionBusy?.(task.currentSessionId)) return false
    return true
}

/**
 * Keys (`machineId\0normalizedWorktreePath`) currently held by any unfinished
 * or running task. A finished/archived card sharing one of these paths (e.g.
 * after handing off a session to a successor card in the same worktree) must
 * never be reclaimed or torn down.
 */
export function collectActiveWorktreeKeys(
    tasks: readonly StoredTask[],
    isSessionBusy?: (sessionId: string) => boolean
): Set<string> {
    const active = new Set<string>()
    for (const task of tasks) {
        if (!task.worktreePath || !task.machineId) continue
        if (!isFinishedReclaimCandidate(task, isSessionBusy)) {
            active.add(`${task.machineId}\0${normalizeWorktreePath(task.worktreePath)}`)
        }
    }
    return active
}

function worktreeKey(machineId: string, worktreePath: string): string {
    return `${machineId}\0${normalizeWorktreePath(worktreePath)}`
}

function finishedAtMs(task: StoredTask): number {
    return task.archivedAt ?? task.updatedAt
}

function sortReclaimCandidates(tasks: readonly StoredTask[]): StoredTask[] {
    return [...tasks].sort((a, b) => {
        const aArchived = a.archivedAt !== null ? 1 : 0
        const bArchived = b.archivedAt !== null ? 1 : 0
        if (aArchived !== bArchived) return aArchived - bArchived
        return b.updatedAt - a.updatedAt
    })
}

function findMergedPullForGroup(primary: StoredTask, group: readonly StoredTask[]): TaskPullRequest | null {
    const direct = readStoredPull(primary)
    if (direct) return direct.state === 'merged' ? direct : null
    for (const other of group) {
        if (other.id === primary.id) continue
        const pull = readStoredPull(other)
        if (pull?.state === 'merged') return pull
    }
    return null
}

export type TaskWorktreeReaperDeps = {
    store: Store
    worktree: Pick<TaskWorktreeService, 'teardown'>
    getOnlineMachineIds?: (namespace: string) => string[]
    /** Returns true only while a live session is actively executing a turn or background work. */
    isSessionBusy?: (sessionId: string) => boolean
    retireSession?: (task: StoredTask) => Promise<void>
    onTaskChanged?: (task: StoredTask) => void
    retainDays?: number
    mergedRetainHours?: number
    now?: () => number
    log?: (message: string) => void
}

export class TaskWorktreeReaper {
    private readonly deps: TaskWorktreeReaperDeps
    readonly retainDays: number
    readonly mergedRetainHours: number
    private startupTimer: ReturnType<typeof setTimeout> | null = null
    private intervalTimer: ReturnType<typeof setInterval> | null = null
    private sweeping = false

    constructor(deps: TaskWorktreeReaperDeps) {
        this.deps = deps
        this.retainDays = deps.retainDays ?? readWorktreeRetainDays()
        this.mergedRetainHours = deps.mergedRetainHours ?? readMergedWorktreeRetainHours()
    }

    private hasAutoSweepPolicy(): boolean {
        return this.retainDays > 0 || this.mergedRetainHours > 0
    }

    private isAutoReclaimEligible(finishedAt: number, isMergedPull: boolean, now: number): boolean {
        if (this.retainDays > 0 && finishedAt <= now - this.retainDays * DAY_MS) {
            return true
        }
        if (isMergedPull && this.mergedRetainHours > 0 && finishedAt <= now - this.mergedRetainHours * HOUR_MS) {
            return true
        }
        return false
    }

    start(): void {
        if (!this.hasAutoSweepPolicy() || this.startupTimer || this.intervalTimer) return
        this.startupTimer = setTimeout(() => {
            this.startupTimer = null
            void this.sweep()
            this.intervalTimer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS)
        }, INITIAL_SWEEP_DELAY_MS)
    }

    stop(): void {
        if (this.startupTimer) {
            clearTimeout(this.startupTimer)
            this.startupTimer = null
        }
        if (this.intervalTimer) {
            clearInterval(this.intervalTimer)
            this.intervalTimer = null
        }
    }

    summarizeByMachine(namespace: string): MachineWorktreeSummary[] {
        const now = (this.deps.now ?? Date.now)()
        const byMachine = new Map<string, MachineWorktreeSummary>()
        const tasks = this.deps.store.tasks.list(namespace, { includeArchived: true })
        const activeKeys = collectActiveWorktreeKeys(tasks, this.deps.isSessionBusy)
        const orderedTasks = sortReclaimCandidates(tasks)
        const seenTotal = new Map<string, Set<string>>()
        const finishedGroups = new Map<string, { machineId: string; tasks: StoredTask[] }>()

        for (const task of orderedTasks) {
            if (!task.worktreePath || !task.machineId) continue
            const normalizedPath = normalizeWorktreePath(task.worktreePath)
            const key = worktreeKey(task.machineId, normalizedPath)
            let entry = byMachine.get(task.machineId)
            if (!entry) {
                entry = {
                    machineId: task.machineId,
                    totalWorktrees: 0,
                    reclaimableCount: 0,
                    autoReclaimableCount: 0
                }
                byMachine.set(task.machineId, entry)
                seenTotal.set(task.machineId, new Set())
            }
            const totalSet = seenTotal.get(task.machineId)!
            if (!totalSet.has(normalizedPath)) {
                totalSet.add(normalizedPath)
                entry.totalWorktrees += 1
            }
            if (isFinishedReclaimCandidate(task, this.deps.isSessionBusy) && !activeKeys.has(key)) {
                const group = finishedGroups.get(key)
                if (group) {
                    group.tasks.push(task)
                } else {
                    finishedGroups.set(key, { machineId: task.machineId, tasks: [task] })
                }
            }
        }

        for (const { machineId, tasks: group } of finishedGroups.values()) {
            const entry = byMachine.get(machineId)!
            entry.reclaimableCount += 1
            const primary = group[0]
            const mergedPull = findMergedPullForGroup(primary, group)
            const latestFinishedAt = group.reduce((latest, item) => Math.max(latest, finishedAtMs(item)), 0)
            if (this.isAutoReclaimEligible(latestFinishedAt, mergedPull !== null, now)) {
                entry.autoReclaimableCount += 1
            }
        }
        return Array.from(byMachine.values())
    }

    summarizeMachine(machineId: string, namespace: string): MachineWorktreeSummary {
        return this.summarizeByMachine(namespace).find((entry) => entry.machineId === machineId) ?? {
            machineId,
            totalWorktrees: 0,
            reclaimableCount: 0,
            autoReclaimableCount: 0
        }
    }

    async reclaimForMachine(
        machineId: string,
        namespace: string,
        options?: { includeRecent?: boolean; taskIds?: readonly string[]; force?: boolean; archive?: boolean }
    ): Promise<MachineWorktreeCleanupResult> {
        const now = (this.deps.now ?? Date.now)()
        const includeRecent = options?.includeRecent === true
        const requestedIds = options?.taskIds ? new Set(options.taskIds) : null
        // Forced teardown is only ever honored for an explicit subset of finished
        // task IDs chosen by the operator, never for a broad sweep.
        const force = options?.force === true && requestedIds !== null && requestedIds.size > 0
        const shouldArchive = options?.archive === true
        const allMachineTasks = this.deps.store.tasks.list(namespace, { machineId, includeArchived: true })
        const activeKeys = collectActiveWorktreeKeys(allMachineTasks, this.deps.isSessionBusy)
        // When multiple finished cards point at the same physical worktree,
        // prefer an unarchived card (then newest update) as the representative
        // item shown to the operator; `settleRemovedWorktree` still clears all
        // finished cards sharing the path.
        const orderedCandidates = sortReclaimCandidates(allMachineTasks)
        const finishedByPath = new Map<string, StoredTask[]>()
        for (const task of orderedCandidates) {
            if (!isFinishedReclaimCandidate(task, this.deps.isSessionBusy)) continue
            const normalizedPath = normalizeWorktreePath(task.worktreePath!)
            if (activeKeys.has(worktreeKey(machineId, normalizedPath))) continue
            const group = finishedByPath.get(normalizedPath)
            if (group) {
                group.push(task)
            } else {
                finishedByPath.set(normalizedPath, [task])
            }
        }

        const candidates: StoredTask[] = []
        if (requestedIds) {
            const seenPaths = new Set<string>()
            for (const task of orderedCandidates) {
                if (!requestedIds.has(task.id)) continue
                if (!isFinishedReclaimCandidate(task, this.deps.isSessionBusy)) continue
                const normalizedPath = normalizeWorktreePath(task.worktreePath!)
                if (activeKeys.has(worktreeKey(machineId, normalizedPath))) continue
                if (seenPaths.has(normalizedPath)) continue
                seenPaths.add(normalizedPath)
                candidates.push(task)
            }
        } else {
            for (const group of finishedByPath.values()) {
                const primary = group[0]
                if (!includeRecent) {
                    const mergedPull = findMergedPullForGroup(primary, group)
                    const latestFinishedAt = group.reduce((latest, item) => Math.max(latest, finishedAtMs(item)), 0)
                    if (!this.isAutoReclaimEligible(latestFinishedAt, mergedPull !== null, now)) continue
                }
                candidates.push(primary)
            }
        }

        const skippedItems: MachineWorktreeSkippedItem[] = []
        const result: MachineWorktreeCleanupResult = {
            scanned: candidates.length,
            removed: 0,
            prunedMissing: 0,
            archived: 0,
            skippedDirty: 0,
            skippedUnmerged: 0,
            skippedOther: 0,
            errors: 0,
            skippedItems
        }

        const settleRemovedWorktree = async (primary: StoredTask) => {
            const normalizedPath = normalizeWorktreePath(primary.worktreePath!)
            const affected = allMachineTasks.filter((other) =>
                isFinishedReclaimCandidate(other, this.deps.isSessionBusy)
                && other.worktreePath !== null
                && normalizeWorktreePath(other.worktreePath) === normalizedPath
            )
            for (const target of affected) {
                await this.retireLingeringSession(target)
                const activeRun = this.deps.store.tasks.getActiveRun(target.id)
                if (activeRun) {
                    this.deps.store.tasks.finishRun(activeRun.id, {
                        status: target.column === 'done' ? 'succeeded' : 'canceled'
                    })
                }
                let latest = this.deps.store.tasks.update(target.id, target.namespace, { worktreePath: null }) ?? target
                if (shouldArchive && latest.column === 'done' && latest.archivedAt === null
                    && this.deps.store.taskGoals.getByLeadTask(latest.id) === null) {
                    if (this.deps.store.taskSchedules.get(latest.id, latest.namespace)?.enabled) {
                        this.deps.store.taskSchedules.pause(latest.id, 'archived')
                    }
                    const archived = this.deps.store.tasks.archive(latest.id, latest.namespace)
                    if (archived) {
                        latest = archived
                        result.archived = (result.archived ?? 0) + 1
                    }
                }
                this.deps.onTaskChanged?.(latest)
            }
        }

        const findMergedPull = (primary: StoredTask) => {
            const normalizedPath = normalizeWorktreePath(primary.worktreePath!)
            const group = finishedByPath.get(normalizedPath) ?? [primary]
            return findMergedPullForGroup(primary, group)
        }

        const buildSkippedItem = (
            task: StoredTask,
            extra: Pick<MachineWorktreeSkippedItem, 'reason' | 'changedFiles' | 'message' | 'headSha' | 'detached' | 'mergedPull'> & {
                branch?: string | null
            }
        ): MachineWorktreeSkippedItem => {
            const { branch, ...rest } = extra
            return {
                taskId: task.id,
                title: task.title,
                branch: branch !== undefined ? branch : task.branch,
                worktreePath: task.worktreePath!,
                sessionId: task.currentSessionId,
                updatedAt: finishedAtMs(task),
                archived: task.archivedAt !== null,
                ...rest
            }
        }

        for (const task of candidates) {
            const mergedPullSnapshot = findMergedPull(task)
            const mergedHeadSha = mergedPullSnapshot?.headSha || undefined
            const mergedPull = mergedPullSnapshot
                ? { number: mergedPullSnapshot.number, headBranch: mergedPullSnapshot.headBranch }
                : undefined
            const outcome = await this.deps.worktree.teardown(task, {
                force,
                keepUnmerged: !force,
                ...(mergedHeadSha ? { mergedHeadSha } : {})
            })
            switch (outcome.outcome) {
                case 'removed': {
                    result.removed += 1
                    await settleRemovedWorktree(task)
                    break
                }
                case 'not-a-worktree': {
                    result.prunedMissing += 1
                    await settleRemovedWorktree(task)
                    break
                }
                case 'dirty':
                    result.skippedDirty += 1
                    skippedItems.push(buildSkippedItem(task, {
                        branch: outcome.detached ? null : (outcome.branch ?? task.branch),
                        ...(outcome.headSha ? { headSha: outcome.headSha } : {}),
                        ...(outcome.detached ? { detached: true } : {}),
                        ...(mergedPull ? { mergedPull } : {}),
                        reason: 'dirty',
                        changedFiles: outcome.changedFiles
                    }))
                    break
                case 'unmerged':
                    result.skippedUnmerged += 1
                    skippedItems.push(buildSkippedItem(task, {
                        branch: outcome.detached ? null : (outcome.branch ?? task.branch),
                        ...(outcome.headSha ? { headSha: outcome.headSha } : {}),
                        ...(outcome.detached ? { detached: true } : {}),
                        ...(mergedPull ? { mergedPull } : {}),
                        reason: 'unmerged'
                    }))
                    break
                case 'skipped':
                    result.skippedOther += 1
                    break
                case 'error':
                    result.errors += 1
                    skippedItems.push(buildSkippedItem(task, {
                        reason: 'error',
                        message: outcome.message
                    }))
                    this.log(`reclaim ${task.id} (${task.worktreePath}) failed: ${outcome.message}`)
                    break
            }
        }

        if (result.removed > 0 || result.prunedMissing > 0 || force) {
            this.log(
                `machine ${machineId}${force ? ' (forced)' : ''}: scanned=${result.scanned} removed=${result.removed} ` +
                `prunedMissing=${result.prunedMissing} archived=${result.archived ?? 0} dirty=${result.skippedDirty} unmerged=${result.skippedUnmerged}`
            )
        }
        return result
    }

    private async retireLingeringSession(task: StoredTask): Promise<void> {
        if (!this.deps.retireSession || !task.currentSessionId) return
        try {
            await this.deps.retireSession(task)
        } catch (error) {
            this.log(`retire session for ${task.id} failed: ${error instanceof Error ? error.message : String(error)}`)
        }
    }

    async sweep(namespace: string = GIT_HOST_OWNER_NAMESPACE): Promise<void> {
        if (this.sweeping || !this.hasAutoSweepPolicy()) return
        this.sweeping = true
        try {
            const machineIds = this.deps.getOnlineMachineIds?.(namespace) ?? []
            for (const machineId of machineIds) {
                await this.reclaimForMachine(machineId, namespace, { includeRecent: false, archive: true })
            }
        } finally {
            this.sweeping = false
        }
    }

    private log(message: string): void {
        (this.deps.log ?? console.log)(`[TaskWorktreeReaper] ${message}`)
    }
}
