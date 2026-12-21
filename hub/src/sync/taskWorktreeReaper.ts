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
 *  - Automatic sweeps only consider tasks finished at least
 *    `DUGONG_WORKTREE_RETAIN_DAYS` ago (default 7; set to 0 to disable auto
 *    sweeps while keeping manual cleanup in Settings -> Machines).
 *  - Every teardown runs with `force: false` and `keepUnmerged: true` (passing
 *    `mergedHeadSha` when the task's PR is confirmed `merged`), so dirty
 *    worktrees and unmerged local commits are never destroyed.
 */

export const DEFAULT_WORKTREE_RETAIN_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000
const INITIAL_SWEEP_DELAY_MS = 2 * 60 * 1000
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000

export function readWorktreeRetainDays(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.DUGONG_WORKTREE_RETAIN_DAYS?.trim()
    if (!raw) return DEFAULT_WORKTREE_RETAIN_DAYS
    const parsed = Number.parseInt(raw, 10)
    if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_WORKTREE_RETAIN_DAYS
    return parsed
}

function isFinishedReclaimCandidate(task: StoredTask): boolean {
    if (!task.worktreePath || !task.machineId) return false
    if (task.column === 'running' || task.lastRunStatus === 'running') return false
    return task.column === 'done' || task.archivedAt !== null
}

function finishedAtMs(task: StoredTask): number {
    return task.archivedAt ?? task.updatedAt
}

export type TaskWorktreeReaperDeps = {
    store: Store
    worktree: Pick<TaskWorktreeService, 'teardown'>
    getOnlineMachineIds?: (namespace: string) => string[]
    retireSession?: (task: StoredTask) => Promise<void>
    onTaskChanged?: (task: StoredTask) => void
    retainDays?: number
    now?: () => number
    log?: (message: string) => void
}

export class TaskWorktreeReaper {
    private readonly deps: TaskWorktreeReaperDeps
    readonly retainDays: number
    private startupTimer: ReturnType<typeof setTimeout> | null = null
    private intervalTimer: ReturnType<typeof setInterval> | null = null
    private sweeping = false

    constructor(deps: TaskWorktreeReaperDeps) {
        this.deps = deps
        this.retainDays = deps.retainDays ?? readWorktreeRetainDays()
    }

    start(): void {
        if (this.retainDays <= 0 || this.startupTimer || this.intervalTimer) return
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
        const cutoff = this.retainDays > 0 ? now - this.retainDays * DAY_MS : null
        const byMachine = new Map<string, MachineWorktreeSummary>()
        const tasks = this.deps.store.tasks.list(namespace, { includeArchived: true })

        for (const task of tasks) {
            if (!task.worktreePath || !task.machineId) continue
            let entry = byMachine.get(task.machineId)
            if (!entry) {
                entry = {
                    machineId: task.machineId,
                    totalWorktrees: 0,
                    reclaimableCount: 0,
                    autoReclaimableCount: 0
                }
                byMachine.set(task.machineId, entry)
            }
            entry.totalWorktrees += 1
            if (isFinishedReclaimCandidate(task)) {
                entry.reclaimableCount += 1
                if (cutoff !== null && finishedAtMs(task) <= cutoff) {
                    entry.autoReclaimableCount += 1
                }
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
        options?: { includeRecent?: boolean; taskIds?: readonly string[]; force?: boolean }
    ): Promise<MachineWorktreeCleanupResult> {
        const now = (this.deps.now ?? Date.now)()
        const includeRecent = options?.includeRecent === true
        const requestedIds = options?.taskIds ? new Set(options.taskIds) : null
        // Forced teardown is only ever honored for an explicit subset of finished
        // task IDs chosen by the operator, never for a broad sweep.
        const force = options?.force === true && requestedIds !== null && requestedIds.size > 0
        const cutoff = now - this.retainDays * DAY_MS
        const candidates = this.deps.store.tasks
            .list(namespace, { machineId, includeArchived: true })
            .filter((task) => {
                if (!isFinishedReclaimCandidate(task)) return false
                if (requestedIds && !requestedIds.has(task.id)) return false
                if (!includeRecent && !requestedIds && (this.retainDays <= 0 || finishedAtMs(task) > cutoff)) return false
                return true
            })

        const skippedItems: MachineWorktreeSkippedItem[] = []
        const result: MachineWorktreeCleanupResult = {
            scanned: candidates.length,
            removed: 0,
            prunedMissing: 0,
            skippedDirty: 0,
            skippedUnmerged: 0,
            skippedOther: 0,
            errors: 0,
            skippedItems
        }

        for (const task of candidates) {
            const pull = readStoredPull(task)
            const mergedHeadSha = pull?.state === 'merged' && pull.headSha ? pull.headSha : undefined
            const outcome = await this.deps.worktree.teardown(task, {
                force,
                keepUnmerged: !force,
                ...(mergedHeadSha ? { mergedHeadSha } : {})
            })
            switch (outcome.outcome) {
                case 'removed': {
                    result.removed += 1
                    await this.retireLingeringSession(task)
                    const updated = this.deps.store.tasks.update(task.id, task.namespace, { worktreePath: null })
                    if (updated) this.deps.onTaskChanged?.(updated)
                    break
                }
                case 'not-a-worktree': {
                    result.prunedMissing += 1
                    await this.retireLingeringSession(task)
                    const updated = this.deps.store.tasks.update(task.id, task.namespace, { worktreePath: null })
                    if (updated) this.deps.onTaskChanged?.(updated)
                    break
                }
                case 'dirty':
                    result.skippedDirty += 1
                    skippedItems.push({
                        taskId: task.id,
                        title: task.title,
                        branch: task.branch,
                        worktreePath: task.worktreePath!,
                        reason: 'dirty',
                        changedFiles: outcome.changedFiles
                    })
                    break
                case 'unmerged':
                    result.skippedUnmerged += 1
                    skippedItems.push({
                        taskId: task.id,
                        title: task.title,
                        branch: task.branch,
                        worktreePath: task.worktreePath!,
                        reason: 'unmerged'
                    })
                    break
                case 'skipped':
                    result.skippedOther += 1
                    break
                case 'error':
                    result.errors += 1
                    skippedItems.push({
                        taskId: task.id,
                        title: task.title,
                        branch: task.branch,
                        worktreePath: task.worktreePath!,
                        reason: 'error',
                        message: outcome.message
                    })
                    this.log(`reclaim ${task.id} (${task.worktreePath}) failed: ${outcome.message}`)
                    break
            }
        }

        if (result.removed > 0 || result.prunedMissing > 0 || force) {
            this.log(
                `machine ${machineId}${force ? ' (forced)' : ''}: scanned=${result.scanned} removed=${result.removed} ` +
                `prunedMissing=${result.prunedMissing} dirty=${result.skippedDirty} unmerged=${result.skippedUnmerged}`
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
        if (this.sweeping || this.retainDays <= 0) return
        this.sweeping = true
        try {
            const machineIds = this.deps.getOnlineMachineIds?.(namespace) ?? []
            for (const machineId of machineIds) {
                await this.reclaimForMachine(machineId, namespace, { includeRecent: false })
            }
        } finally {
            this.sweeping = false
        }
    }

    private log(message: string): void {
        (this.deps.log ?? console.log)(`[TaskWorktreeReaper] ${message}`)
    }
}
