import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import {
    TaskSpawnConfigSchema,
    computeMachineSlotSnapshots,
    computeTotalAvailableCapacity,
    getMachineDisplayName,
    isMachineDiskLow,
    resolveMachineConcurrencyLimit,
    type Machine,
    type MachineCapacityPulseItem,
    type MachineCapacitySummary,
    type MachineSlotSnapshot,
    type QueuedTaskPulseItem,
    type SyncEvent,
    type TaskQueuePulseResponse,
    type TaskQueueReason,
    type TaskQueueSummary,
    type TaskRunOrigin,
    type TaskSpawnConfig
} from '@hapi/protocol'
import type { Store, StoredTask } from '../store'
import {
    resolveMachineConcurrencyConfig,
    selectMachineForHub,
    type MachineConcurrencyConfig
} from './machineSelection'
import type { QuotaHealthTracker } from './quotaHealthTracker'
import type { StartTaskResult } from './taskOrchestrator'

/**
 * Concurrency-aware FIFO task queue with automatic rolling dequeue and safe
 * machine-offline migration.
 *
 * Persistence note: by design this service does NOT add SQLite tables or bump
 * `SCHEMA_VERSION`. Queued tasks live in the existing `ready` column, paired
 * with in-memory FIFO metadata (optionally mirrored to a small JSON state file
 * in `dataDir` so pending queue entries survive a hub restart and are verified
 * against live `ready` rows on boot).
 */

const MAX_DRAIN_ROUNDS = 16

type QueuedTaskEntry = {
    taskId: string
    namespace: string
    machineId: string | null
    reason: TaskQueueReason
    queuedAt: number
    origin: TaskRunOrigin
    prompt?: string
    workspaceUserId?: string | null
}

type TaskQueueStartOptions = {
    origin?: TaskRunOrigin
    prompt?: string
    workspaceUserId?: string | null
}

export type TaskQueueController = {
    startOrEnqueue: (
        taskId: string,
        namespace: string,
        options?: TaskQueueStartOptions
    ) => Promise<StartTaskResult>
}

type TaskQueueDeps = {
    store: Store
    getMachinesByNamespace: (namespace: string) => Machine[]
    getMachine: (machineId: string) => Machine | undefined
    checkPathsExist?: (machineId: string, paths: string[]) => Promise<Record<string, boolean>>
    /** Launch a task directly on `TaskOrchestrator` (with `bypassQueue: true`). */
    launchTask: (
        taskId: string,
        namespace: string,
        options?: { origin?: TaskRunOrigin; prompt?: string; bypassQueue?: boolean }
    ) => Promise<StartTaskResult>
    onTaskChanged?: (task: StoredTask) => void
    quotaHealth?: QuotaHealthTracker
    /** Dynamic concurrency settings reader (env + settings.json). */
    getConcurrencyConfig?: () => MachineConcurrencyConfig
    maxConcurrentPerMachine?: number
    maxConcurrentByMachine?: Readonly<Record<string, number | undefined>>
    /** Optional JSON file path to mirror queue entries across hub restarts. */
    stateFile?: string
    probeTimeoutMs?: number
    now?: () => number
    log?: (message: string) => void
}

function parseTaskSpawn(task: Pick<StoredTask, 'spawn'>): TaskSpawnConfig | null {
    const parsed = TaskSpawnConfigSchema.safeParse(task.spawn)
    return parsed.success ? parsed.data : null
}

/**
 * True when a task is anchored to its current machine and MUST NOT be migrated
 * across machines (existing worktree/branch on disk or adopted native session).
 */
function isTaskPinnedToMachine(task: Pick<StoredTask, 'isolation' | 'worktreePath' | 'branch' | 'spawn'>): boolean {
    if (task.isolation === 'worktree' && (task.worktreePath !== null || task.branch !== null)) {
        return true
    }
    const spawn = parseTaskSpawn(task)
    if (spawn && (spawn.adoptedSessionId || spawn.adoptedNativeSessionId)) {
        return true
    }
    return false
}

/**
 * Strict fail-closed guardrail for machine-offline auto-migration:
 * NEVER touch tasks with active runs, archived tasks, adopted sessions, or
 * worktree tasks that already created a worktree/branch on disk (which may
 * contain uncommitted changes or local commits).
 *
 * Only eligible:
 * - queued tasks still waiting in `ready` without an existing worktree, OR
 * - freshly spawn-failed tasks (`blocked` + `lastRunStatus === 'failed'` +
 *   no session attached) without an existing worktree (or in `simple` mode).
 */
function canSafelyMigrateTaskOnMachineOffline(
    task: StoredTask,
    context: { isQueued: boolean; hasActiveRun: boolean }
): boolean {
    if (task.archivedAt !== null) return false
    if (context.hasActiveRun) return false
    if (isTaskPinnedToMachine(task)) return false

    if (context.isQueued && task.column === 'ready') {
        return true
    }
    if (
        task.column === 'blocked'
        && task.lastRunStatus === 'failed'
        && task.currentSessionId === null
    ) {
        return true
    }
    return false
}

function formatQueuedMessage(reason: TaskQueueReason, position: number): string {
    if (reason === 'machine_offline') {
        return `目标执行机离线且暂无可用替代机器，任务已进入排队队列（第 ${position} 位），机器上线后将自动启动`
    }
    return `当前执行机并发槽位已满，任务已进入排队队列（第 ${position} 位），空出槽位后将自动启动`
}

export class TaskQueueService implements TaskQueueController {
    private readonly deps: TaskQueueDeps
    /** FIFO ordered queue keyed by taskId. */
    private readonly queue = new Map<string, QueuedTaskEntry>()
    /** Tasks currently between slot reservation and spawn completion, keyed by machineId. */
    private readonly reservedTasksByMachine = new Map<string, Set<string>>()
    /** Re-entrancy guard preventing concurrent start attempts for the same taskId. */
    private readonly inFlightStarts = new Set<string>()
    /** Last observed online state per machineId for rising/falling edge detection. */
    private readonly lastKnownMachineOnline = new Map<string, boolean>()
    /** Re-entrancy guard for per-machine offline migration scans. */
    private readonly migratingMachines = new Set<string>()
    /** Guard so self-emitted `onTaskChanged` broadcasts do not loop back into `onTaskChanged`. */
    private emittingSelfChange = false
    private draining = false
    private drainPendingNamespaces = new Set<string>()
    private drainScheduledTimer: ReturnType<typeof setTimeout> | null = null
    private persistChain: Promise<void> = Promise.resolve()
    private stopped = false

    constructor(deps: TaskQueueDeps) {
        this.deps = deps
    }

    private now(): number {
        return this.deps.now?.() ?? Date.now()
    }

    private log(message: string): void {
        (this.deps.log ?? console.log)(`[TaskQueue] ${message}`)
    }

    private emitTaskChanged(task: StoredTask): void {
        if (!this.deps.onTaskChanged) return
        this.emittingSelfChange = true
        try {
            this.deps.onTaskChanged(task)
        } finally {
            this.emittingSelfChange = false
        }
    }

    private concurrencyConfig(): MachineConcurrencyConfig {
        if (this.deps.getConcurrencyConfig) {
            return this.deps.getConcurrencyConfig()
        }
        return resolveMachineConcurrencyConfig({
            defaultLimit: this.deps.maxConcurrentPerMachine,
            limitsByMachine: this.deps.maxConcurrentByMachine
        })
    }

    private machineLimit(machineId: string): number {
        const cfg = this.concurrencyConfig()
        return resolveMachineConcurrencyLimit(machineId, {
            defaultLimit: cfg.defaultLimit,
            limitsByMachine: cfg.limitsByMachine
        })
    }

    /**
     * Restore valid queued entries from `stateFile` (only rows still unarchived
     * in `ready` without an active run) and seed machine online-state tracking.
     */
    async start(namespacesToSeed: readonly string[] = ['default']): Promise<void> {
        this.stopped = false
        for (const namespace of namespacesToSeed) {
            for (const machine of this.deps.getMachinesByNamespace(namespace)) {
                this.lastKnownMachineOnline.set(machine.id, machine.active === true)
            }
        }
        await this.restorePersistedQueue()
        if (this.queue.size > 0) {
            this.scheduleDrain()
        }
    }

    /** Wait for any pending async queue-state writes to complete. */
    async flushPersistence(): Promise<void> {
        await this.persistChain
    }

    stop(): void {
        this.stopped = true
        if (this.drainScheduledTimer) {
            clearTimeout(this.drainScheduledTimer)
            this.drainScheduledTimer = null
        }
        this.drainPendingNamespaces.clear()
    }

    isQueued(taskId: string): boolean {
        return this.queue.has(taskId)
    }

    getEntry(taskId: string): QueuedTaskEntry | null {
        return this.queue.get(taskId) ?? null
    }

    /** 1-based FIFO position within the task's namespace, or null if not queued. */
    getQueueSummary(taskId: string): TaskQueueSummary | null {
        const entry = this.queue.get(taskId)
        if (!entry) return null
        let position = 0
        for (const candidate of this.queue.values()) {
            if (candidate.namespace !== entry.namespace) continue
            position += 1
            if (candidate.taskId === taskId) {
                return {
                    position,
                    queuedAt: entry.queuedAt,
                    reason: entry.reason
                }
            }
        }
        return null
    }

    private positionInNamespace(taskId: string, namespace: string): number {
        let position = 0
        for (const entry of this.queue.values()) {
            if (entry.namespace !== namespace) continue
            position += 1
            if (entry.taskId === taskId) return position
        }
        return position
    }

    /**
     * Effective running load per machine, deduplicating tasks present in both
     * SQLite `running` rows and in-flight slot reservations.
     */
    private effectiveRunningCountsByMachine(namespace?: string): Record<string, number> {
        const runningTasks = typeof this.deps.store.tasks.listRunningTasks === 'function'
            ? this.deps.store.tasks.listRunningTasks()
            : (namespace ? this.deps.store.tasks.list(namespace, { column: 'running' }) : [])

        const idsByMachine = new Map<string, Set<string>>()
        for (const task of runningTasks) {
            if (task.archivedAt !== null || task.column !== 'running' || !task.machineId) continue
            let set = idsByMachine.get(task.machineId)
            if (!set) {
                set = new Set()
                idsByMachine.set(task.machineId, set)
            }
            set.add(task.id)
        }
        for (const [machineId, reservedIds] of this.reservedTasksByMachine) {
            if (reservedIds.size === 0) continue
            let set = idsByMachine.get(machineId)
            if (!set) {
                set = new Set()
                idsByMachine.set(machineId, set)
            }
            for (const taskId of reservedIds) {
                set.add(taskId)
            }
        }

        const counts: Record<string, number> = {}
        for (const [machineId, ids] of idsByMachine) {
            counts[machineId] = ids.size
        }
        return counts
    }

    /** Extra in-flight reservations NOT yet reflected in SQLite `running` rows. */
    private unpersistedReservationCounts(namespace: string): Record<string, number> {
        const runningTasks = typeof this.deps.store.tasks.listRunningTasks === 'function'
            ? this.deps.store.tasks.listRunningTasks()
            : this.deps.store.tasks.list(namespace, { column: 'running' })
        const runningIds = new Set(
            runningTasks
                .filter((task) => task.archivedAt === null && task.column === 'running')
                .map((task) => task.id)
        )
        const extra: Record<string, number> = {}
        for (const [machineId, reservedIds] of this.reservedTasksByMachine) {
            let count = 0
            for (const taskId of reservedIds) {
                if (!runningIds.has(taskId)) count += 1
            }
            if (count > 0) extra[machineId] = count
        }
        return extra
    }

    private effectiveRunningOnMachine(machineId: string, namespace: string): number {
        const counts = this.effectiveRunningCountsByMachine(namespace)
        return counts[machineId] ?? 0
    }

    /** Synchronous atomic check-and-reserve for a machine slot. */
    private tryReserveSlot(machineId: string, taskId: string, namespace: string): boolean {
        const machine = this.deps.getMachine(machineId)
        if (!machine || !machine.active || machine.namespace !== namespace) {
            return false
        }
        const limit = this.machineLimit(machineId)
        const current = this.effectiveRunningOnMachine(machineId, namespace)
        const reserved = this.reservedTasksByMachine.get(machineId)
        const alreadyReserved = reserved?.has(taskId) === true
        if (!alreadyReserved && current >= limit) {
            return false
        }
        let set = reserved
        if (!set) {
            set = new Set<string>()
            this.reservedTasksByMachine.set(machineId, set)
        }
        set.add(taskId)
        return true
    }

    private releaseSlot(machineId: string, taskId: string): void {
        const set = this.reservedTasksByMachine.get(machineId)
        if (!set) return
        set.delete(taskId)
        if (set.size === 0) {
            this.reservedTasksByMachine.delete(machineId)
        }
    }

    private getSelectionEngine() {
        return {
            getOnlineMachinesByNamespace: (ns: string) =>
                this.deps.getMachinesByNamespace(ns).filter((machine) => machine.active === true),
            checkPathsExist: async (machineId: string, paths: string[]) => {
                if (!this.deps.checkPathsExist) {
                    return Object.fromEntries(paths.map((path) => [path, true]))
                }
                return await this.deps.checkPathsExist(machineId, paths)
            }
        }
    }

    private async selectAlternativeMachine(options: {
        task: StoredTask
        flavor: string
        excludeMachineIds?: readonly string[]
        requireAvailableSlot: boolean
        requireWorkdirMatch: boolean
        workspaceUserId?: string | null
    }): Promise<Machine | null> {
        const cfg = this.concurrencyConfig()
        const engine = this.getSelectionEngine()
        return await selectMachineForHub({
            engine,
            store: this.deps.store,
            namespace: options.task.namespace,
            workdir: options.task.workdir,
            workspaceUserId: options.workspaceUserId ?? null,
            probeTimeoutMs: this.deps.probeTimeoutMs,
            flavor: options.flavor,
            maxConcurrentPerMachine: cfg.defaultLimit,
            maxConcurrentByMachine: cfg.limitsByMachine,
            requireAvailableSlot: options.requireAvailableSlot,
            requireWorkdirMatch: options.requireWorkdirMatch,
            quotaHealth: this.deps.quotaHealth ?? null,
            extraRunningCounts: this.unpersistedReservationCounts(options.task.namespace),
            excludeMachineIds: options.excludeMachineIds,
            preferredMachineId: options.task.machineId
        })
    }

    /**
     * Resolve a ready-to-run machine with a free slot for `task`, preferring
     * `task.machineId` when healthy/unfilled and spilling over to an eligible
     * same-workdir machine otherwise (unless the task is pinned to an existing
     * worktree or adopted session).
     */
    private async resolveRunnableMachine(
        task: StoredTask,
        flavor: string,
        workspaceUserId?: string | null
    ): Promise<{ machineId: string } | { reason: TaskQueueReason }> {
        const onlineMachines = this.deps
            .getMachinesByNamespace(task.namespace)
            .filter((machine) => machine.active === true)

        if (onlineMachines.length === 0) {
            return { reason: 'machine_offline' }
        }

        const pinned = isTaskPinnedToMachine(task)
        const currentMachine = task.machineId ? this.deps.getMachine(task.machineId) : undefined
        const currentOnline = Boolean(
            currentMachine
            && currentMachine.active === true
            && currentMachine.namespace === task.namespace
        )
        const currentHasSlot = currentOnline
            && this.effectiveRunningOnMachine(currentMachine!.id, task.namespace) < this.machineLimit(currentMachine!.id)
        const currentHealthy = currentHasSlot
            && !isMachineDiskLow(currentMachine!.health)
            && !(this.deps.quotaHealth?.isDegraded(currentMachine!.id, flavor) === true)

        if (currentMachine && currentHealthy) {
            return { machineId: currentMachine.id }
        }

        if (pinned) {
            if (currentMachine && currentHasSlot) {
                return { machineId: currentMachine.id }
            }
            return { reason: currentOnline ? 'capacity_full' : 'machine_offline' }
        }

        // Try selecting an optimal online machine with an available slot.
        // If the task already names a machine and we are spilling to a different one,
        // require workdir verification so we never land on a host missing the repo.
        const selected = await this.selectAlternativeMachine({
            task,
            flavor,
            excludeMachineIds: currentMachine && !currentOnline ? [currentMachine.id] : undefined,
            requireAvailableSlot: true,
            requireWorkdirMatch: Boolean(task.machineId) && onlineMachines.length > 1,
            workspaceUserId
        })
        if (selected) {
            return { machineId: selected.id }
        }

        // If the assigned machine is online with a free slot (merely disk-low or quota-degraded)
        // and no healthier alternative had a free slot, fall back to running on it.
        if (currentMachine && currentHasSlot) {
            return { machineId: currentMachine.id }
        }

        // No machine had an available slot right now. Distinguish offline vs capacity full.
        if (!currentOnline && task.machineId) {
            const anyWorkdirOnline = await this.selectAlternativeMachine({
                task,
                flavor,
                excludeMachineIds: [task.machineId],
                requireAvailableSlot: false,
                requireWorkdirMatch: true,
                workspaceUserId
            })
            return { reason: anyWorkdirOnline ? 'capacity_full' : 'machine_offline' }
        }

        return { reason: 'capacity_full' }
    }

    /**
     * Put a task into the FIFO queue in `ready` column and broadcast the update.
     */
    enqueueTask(
        taskId: string,
        namespace: string,
        options: {
            reason: TaskQueueReason
            origin?: TaskRunOrigin
            prompt?: string
            workspaceUserId?: string | null
            machineId?: string | null
        }
    ): { task: StoredTask; entry: QueuedTaskEntry; position: number } | null {
        const store = this.deps.store
        let task = store.tasks.getByNamespace(taskId, namespace)
        if (!task || task.archivedAt !== null) return null

        const patch: { column?: string; machineId?: string | null } = {}
        if (task.column !== 'ready') {
            patch.column = 'ready'
        }
        if (options.machineId !== undefined && task.machineId !== options.machineId) {
            patch.machineId = options.machineId
        }
        if (Object.keys(patch).length > 0) {
            task = store.tasks.update(task.id, namespace, patch) ?? task
        }

        const existing = this.queue.get(task.id)
        const entry: QueuedTaskEntry = existing
            ? {
                ...existing,
                machineId: task.machineId,
                reason: options.reason,
                origin: options.origin ?? existing.origin,
                ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
                ...(options.workspaceUserId !== undefined ? { workspaceUserId: options.workspaceUserId } : {})
            }
            : {
                taskId: task.id,
                namespace,
                machineId: task.machineId,
                reason: options.reason,
                queuedAt: this.now(),
                origin: options.origin ?? 'user',
                ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
                ...(options.workspaceUserId !== undefined ? { workspaceUserId: options.workspaceUserId } : {})
            }

        this.queue.set(task.id, entry)
        this.persistQueueState()
        this.emitTaskChanged(task)
        const position = this.positionInNamespace(task.id, namespace)
        return { task, entry, position }
    }

    /**
     * Cancel a queued task (removing it from the queue and optionally moving it
     * back to `backlog`).
     */
    dequeueTask(
        taskId: string,
        namespace: string,
        options?: { moveToBacklog?: boolean }
    ): { outcome: 'dequeued'; task: StoredTask } | { outcome: 'task-not-found' } | { outcome: 'not-queued'; task: StoredTask } {
        const store = this.deps.store
        const task = store.tasks.getByNamespace(taskId, namespace)
        if (!task) return { outcome: 'task-not-found' }

        const entry = this.queue.get(task.id)
        if (!entry || entry.namespace !== namespace) {
            return { outcome: 'not-queued', task }
        }

        this.queue.delete(task.id)
        this.persistQueueState()

        let updated = task
        if (options?.moveToBacklog !== false && task.column === 'ready') {
            updated = store.tasks.move(task.id, namespace, 'backlog') ?? task
        }
        this.emitTaskChanged(updated)
        return { outcome: 'dequeued', task: updated }
    }

    /**
     * Primary start entry point: if an eligible machine has a free slot, reserve
     * it atomically and start immediately; otherwise enqueue in `ready` without
     * failing the request.
     */
    async startOrEnqueue(
        taskId: string,
        namespace: string,
        options?: TaskQueueStartOptions
    ): Promise<StartTaskResult> {
        const store = this.deps.store
        const task = store.tasks.getByNamespace(taskId, namespace)
        if (!task) return { outcome: 'task-not-found' }
        if (task.archivedAt !== null) return { outcome: 'archived', task }
        if (store.tasks.getActiveRun(task.id) || this.inFlightStarts.has(task.id)) {
            return { outcome: 'already-running', task }
        }

        const parsedSpawn = TaskSpawnConfigSchema.safeParse(task.spawn)
        if (!parsedSpawn.success) {
            return {
                outcome: 'invalid-spawn-config',
                task,
                message: parsedSpawn.error.issues.map((issue) => issue.message).join('; ')
            }
        }

        // Preserve explicit no-machine validation when the task has no machine
        // and the namespace has zero online machines to select from.
        const onlineMachines = this.deps
            .getMachinesByNamespace(namespace)
            .filter((machine) => machine.active === true)
        if (!task.machineId && onlineMachines.length === 0) {
            return { outcome: 'no-machine', task }
        }

        const resolution = await this.resolveRunnableMachine(
            task,
            parsedSpawn.data.flavor,
            options?.workspaceUserId
        )

        if ('reason' in resolution) {
            const enqueued = this.enqueueTask(task.id, namespace, {
                reason: resolution.reason,
                origin: options?.origin ?? 'user',
                prompt: options?.prompt,
                workspaceUserId: options?.workspaceUserId
            })
            if (!enqueued) return { outcome: 'task-not-found' }
            return {
                outcome: 'queued',
                task: enqueued.task,
                position: enqueued.position,
                queuedAt: enqueued.entry.queuedAt,
                reason: enqueued.entry.reason,
                message: formatQueuedMessage(enqueued.entry.reason, enqueued.position)
            }
        }

        // Re-check task state after async workdir probes and reserve synchronously.
        const fresh = store.tasks.getByNamespace(taskId, namespace)
        if (!fresh) return { outcome: 'task-not-found' }
        if (fresh.archivedAt !== null) return { outcome: 'archived', task: fresh }
        if (store.tasks.getActiveRun(fresh.id) || this.inFlightStarts.has(fresh.id)) {
            return { outcome: 'already-running', task: fresh }
        }

        if (!this.tryReserveSlot(resolution.machineId, fresh.id, namespace)) {
            const enqueued = this.enqueueTask(fresh.id, namespace, {
                reason: 'capacity_full',
                origin: options?.origin ?? 'user',
                prompt: options?.prompt,
                workspaceUserId: options?.workspaceUserId
            })
            if (!enqueued) return { outcome: 'task-not-found' }
            return {
                outcome: 'queued',
                task: enqueued.task,
                position: enqueued.position,
                queuedAt: enqueued.entry.queuedAt,
                reason: enqueued.entry.reason,
                message: formatQueuedMessage(enqueued.entry.reason, enqueued.position)
            }
        }

        return await this.launchReserved(fresh, resolution.machineId, {
            origin: options?.origin ?? 'user',
            prompt: options?.prompt
        })
    }

    private async launchReserved(
        task: StoredTask,
        targetMachineId: string,
        options: { origin: TaskRunOrigin; prompt?: string }
    ): Promise<StartTaskResult> {
        const store = this.deps.store
        const wasQueued = this.queue.delete(task.id)
        if (wasQueued) {
            this.persistQueueState()
        }
        this.inFlightStarts.add(task.id)

        try {
            if (task.machineId !== targetMachineId) {
                const reassigned = store.tasks.update(task.id, task.namespace, { machineId: targetMachineId })
                if (reassigned) {
                    this.emitTaskChanged(reassigned)
                }
            }
            const result = await this.deps.launchTask(task.id, task.namespace, {
                origin: options.origin,
                prompt: options.prompt,
                bypassQueue: true
            })
            return result
        } finally {
            this.releaseSlot(targetMachineId, task.id)
            this.inFlightStarts.delete(task.id)
            // If the launch failed or settled immediately, a slot may now be free.
            const latest = store.tasks.get(task.id)
            if (!latest || latest.column !== 'running') {
                this.scheduleDrain(task.namespace)
            }
        }
    }

    /**
     * Observe any task transition:
     * 1. Feed quota health tracker;
     * 2. Drop stale queue entries when a queued task leaves `ready`, archives, or starts;
     * 3. Trigger FIFO dequeue whenever a task leaves `running` (freeing a slot).
     */
    onTaskChanged(task: StoredTask): void {
        if (this.emittingSelfChange) return
        this.deps.quotaHealth?.recordTaskState(task)

        const queued = this.queue.get(task.id)
        if (queued) {
            const hasActiveRun = this.deps.store.tasks.getActiveRun(task.id) !== null
            if (task.archivedAt !== null || task.column !== 'ready' || hasActiveRun) {
                this.queue.delete(task.id)
                this.persistQueueState()
            }
        }

        if (task.column !== 'running' || task.archivedAt !== null) {
            if (this.hasQueuedInNamespace(task.namespace)) {
                this.scheduleDrain(task.namespace)
            }
        }
    }

    onTaskDeleted(taskId: string, namespace: string): void {
        if (this.queue.delete(taskId)) {
            this.persistQueueState()
        }
        if (this.hasQueuedInNamespace(namespace)) {
            this.scheduleDrain(namespace)
        }
    }

    /**
     * Observe sync events for machine online/offline transitions.
     */
    handleSyncEvent(event: SyncEvent): void {
        if (event.type !== 'machine-updated' || !event.machineId) return

        const machine = this.deps.getMachine(event.machineId)
        const patchActive = (
            event.data
            && typeof event.data === 'object'
            && 'active' in event.data
            && typeof (event.data as { active?: unknown }).active === 'boolean'
        )
            ? (event.data as { active: boolean }).active
            : undefined

        const isOnline = patchActive !== undefined ? patchActive : (machine?.active === true)
        const wasOnline = this.lastKnownMachineOnline.get(event.machineId)
        this.lastKnownMachineOnline.set(event.machineId, isOnline)

        const namespace = machine?.namespace
        if (isOnline && wasOnline !== true) {
            this.handleMachineOnline(event.machineId, namespace)
        } else if (!isOnline && (wasOnline === true || patchActive === false)) {
            void this.handleMachineOffline(event.machineId, namespace).catch((error) => {
                this.log(`handleMachineOffline(${event.machineId}) failed: ${error instanceof Error ? error.message : String(error)}`)
            })
        }
    }

    handleMachineOnline(machineId: string, namespace?: string): void {
        this.lastKnownMachineOnline.set(machineId, true)
        const resolvedNs = namespace ?? this.deps.getMachine(machineId)?.namespace
        if (resolvedNs && !this.hasQueuedInNamespace(resolvedNs)) {
            return
        }
        this.scheduleDrain(resolvedNs)
    }

    /**
     * When a machine goes offline, scan its queued tasks and freshly spawn-failed
     * tasks that have NO local worktree on disk, and migrate them to another
     * online machine with the same `workdir`, healthy disk, and available slot.
     *
     * Tasks with existing worktrees/branches or active runs are NEVER migrated
     * or modified destructively.
     */
    async handleMachineOffline(
        offlineMachineId: string,
        namespace?: string
    ): Promise<{ migratedTaskIds: string[]; keptWaitingTaskIds: string[]; skippedProtectedTaskIds: string[] }> {
        this.lastKnownMachineOnline.set(offlineMachineId, false)
        const migratedTaskIds: string[] = []
        const keptWaitingTaskIds: string[] = []
        const skippedProtectedTaskIds: string[] = []

        if (this.migratingMachines.has(offlineMachineId)) {
            return { migratedTaskIds, keptWaitingTaskIds, skippedProtectedTaskIds }
        }
        this.migratingMachines.add(offlineMachineId)

        try {
            const store = this.deps.store
            const resolvedNamespace = namespace ?? this.deps.getMachine(offlineMachineId)?.namespace
            const namespaces = new Set<string>()
            if (resolvedNamespace) namespaces.add(resolvedNamespace)
            for (const entry of this.queue.values()) {
                if (entry.machineId === offlineMachineId || entry.machineId === null) {
                    namespaces.add(entry.namespace)
                }
            }

            const namespacesToDrain = new Set<string>()
            for (const ns of namespaces) {
                const tasksOnMachine = store.tasks.list(ns, { machineId: offlineMachineId })
                for (const task of tasksOnMachine) {
                    const isQueued = this.queue.has(task.id)
                    const hasActiveRun = store.tasks.getActiveRun(task.id) !== null
                    const isSpawnFailedCandidate = (
                        task.column === 'blocked'
                        && task.lastRunStatus === 'failed'
                        && task.currentSessionId === null
                    )

                    if (!isQueued && !isSpawnFailedCandidate) {
                        continue
                    }

                    if (!canSafelyMigrateTaskOnMachineOffline(task, { isQueued, hasActiveRun })) {
                        skippedProtectedTaskIds.push(task.id)
                        if (isQueued) {
                            const existing = this.queue.get(task.id)
                            if (existing && existing.reason !== 'machine_offline') {
                                this.queue.set(task.id, { ...existing, reason: 'machine_offline' })
                                this.persistQueueState()
                                this.emitTaskChanged(task)
                            }
                            keptWaitingTaskIds.push(task.id)
                        }
                        continue
                    }

                    const spawn = parseTaskSpawn(task)
                    if (!spawn) continue

                    // 1. Prefer an online alternative machine with the same workdir AND a free slot.
                    const altWithSlot = await this.selectAlternativeMachine({
                        task,
                        flavor: spawn.flavor,
                        excludeMachineIds: [offlineMachineId],
                        requireAvailableSlot: true,
                        requireWorkdirMatch: true,
                        workspaceUserId: this.queue.get(task.id)?.workspaceUserId ?? null
                    })

                    if (altWithSlot) {
                        const existing = this.queue.get(task.id)
                        const enqueued = this.enqueueTask(task.id, ns, {
                            machineId: altWithSlot.id,
                            reason: 'capacity_full',
                            origin: existing?.origin ?? 'reconcile',
                            prompt: existing?.prompt,
                            workspaceUserId: existing?.workspaceUserId
                        })
                        if (enqueued) {
                            migratedTaskIds.push(task.id)
                            namespacesToDrain.add(ns)
                        }
                        continue
                    }

                    // 2. Otherwise check if an online alternative with the same workdir exists (currently full).
                    const altFull = await this.selectAlternativeMachine({
                        task,
                        flavor: spawn.flavor,
                        excludeMachineIds: [offlineMachineId],
                        requireAvailableSlot: false,
                        requireWorkdirMatch: true,
                        workspaceUserId: this.queue.get(task.id)?.workspaceUserId ?? null
                    })

                    if (altFull) {
                        const existing = this.queue.get(task.id)
                        const enqueued = this.enqueueTask(task.id, ns, {
                            machineId: altFull.id,
                            reason: 'capacity_full',
                            origin: existing?.origin ?? 'reconcile',
                            prompt: existing?.prompt,
                            workspaceUserId: existing?.workspaceUserId
                        })
                        if (enqueued) {
                            migratedTaskIds.push(task.id)
                        }
                        continue
                    }

                    // 3. No alternative online machine has this workdir: keep waiting safely in `ready`
                    //    so when the original or a matching machine comes online, dequeue launches it.
                    const existing = this.queue.get(task.id)
                    const enqueued = this.enqueueTask(task.id, ns, {
                        reason: 'machine_offline',
                        origin: existing?.origin ?? 'reconcile',
                        prompt: existing?.prompt,
                        workspaceUserId: existing?.workspaceUserId
                    })
                    if (enqueued) {
                        keptWaitingTaskIds.push(task.id)
                    }
                }
            }

            for (const ns of namespacesToDrain) {
                await this.drainNow(ns)
            }

            return { migratedTaskIds, keptWaitingTaskIds, skippedProtectedTaskIds }
        } finally {
            this.migratingMachines.delete(offlineMachineId)
        }
    }

    scheduleDrain(namespace?: string): void {
        if (this.stopped) return
        if (namespace) {
            this.drainPendingNamespaces.add(namespace)
        } else {
            this.drainPendingNamespaces.add('*')
        }
        if (this.draining || this.drainScheduledTimer) return
        this.drainScheduledTimer = setTimeout(() => {
            this.drainScheduledTimer = null
            void this.drainNow().catch((error) => {
                this.log(`scheduled drain failed: ${error instanceof Error ? error.message : String(error)}`)
            })
        }, 0)
        this.drainScheduledTimer.unref?.()
    }

    /**
     * Drain queued tasks in FIFO order, respecting per-machine concurrency slot
     * limits and quota health. Re-entrant calls coalesce cleanly without racing.
     */
    async drainNow(namespace?: string): Promise<number> {
        if (this.stopped) return 0
        if (this.draining) {
            this.drainPendingNamespaces.add(namespace ?? '*')
            return 0
        }

        this.draining = true
        let totalLaunched = 0
        try {
            let targetNamespaces: Set<string> | null = namespace ? new Set([namespace]) : null
            for (let round = 0; round < MAX_DRAIN_ROUNDS; round += 1) {
                const launchedThisRound = await this.drainOnePass(targetNamespaces)
                totalLaunched += launchedThisRound

                if (this.drainPendingNamespaces.size === 0) {
                    break
                }
                const nextPending = new Set(this.drainPendingNamespaces)
                this.drainPendingNamespaces.clear()
                targetNamespaces = nextPending.has('*') ? null : nextPending
            }
            return totalLaunched
        } finally {
            this.draining = false
        }
    }

    private async drainOnePass(targetNamespaces: ReadonlySet<string> | null): Promise<number> {
        const store = this.deps.store
        const entries = [...this.queue.values()]
        const launches: Array<Promise<StartTaskResult>> = []
        let dirtyState = false

        for (const entry of entries) {
            if (targetNamespaces && !targetNamespaces.has(entry.namespace)) {
                continue
            }
            if (this.inFlightStarts.has(entry.taskId)) {
                continue
            }

            const task = store.tasks.getByNamespace(entry.taskId, entry.namespace)
            if (
                !task
                || task.archivedAt !== null
                || task.column !== 'ready'
                || store.tasks.getActiveRun(task.id) !== null
            ) {
                this.queue.delete(entry.taskId)
                dirtyState = true
                continue
            }

            const spawn = parseTaskSpawn(task)
            if (!spawn) {
                this.queue.delete(entry.taskId)
                dirtyState = true
                continue
            }

            const resolution = await this.resolveRunnableMachine(
                task,
                spawn.flavor,
                entry.workspaceUserId
            )
            if ('reason' in resolution) {
                if (entry.reason !== resolution.reason) {
                    this.queue.set(entry.taskId, { ...entry, reason: resolution.reason })
                    dirtyState = true
                    this.emitTaskChanged(task)
                }
                continue
            }

            // Re-verify task state and reserve slot atomically right before launching.
            const latest = store.tasks.getByNamespace(entry.taskId, entry.namespace)
            if (
                !latest
                || latest.archivedAt !== null
                || latest.column !== 'ready'
                || store.tasks.getActiveRun(latest.id) !== null
                || this.inFlightStarts.has(latest.id)
            ) {
                this.queue.delete(entry.taskId)
                dirtyState = true
                continue
            }

            if (!this.tryReserveSlot(resolution.machineId, latest.id, latest.namespace)) {
                continue
            }

            launches.push(
                this.launchReserved(latest, resolution.machineId, {
                    origin: entry.origin,
                    prompt: entry.prompt
                })
            )
        }

        if (dirtyState) {
            this.persistQueueState()
        }
        if (launches.length === 0) {
            return 0
        }

        const settled = await Promise.allSettled(launches)
        let startedCount = 0
        for (const item of settled) {
            if (item.status === 'fulfilled' && item.value.outcome === 'started') {
                startedCount += 1
            }
        }
        return startedCount
    }

    /**
     * Global capacity summary for a namespace (used by GoalLead elastic concurrency).
     */
    getCapacitySummary(namespace: string): MachineCapacitySummary {
        const machines = this.deps.getMachinesByNamespace(namespace)
        const cfg = this.concurrencyConfig()
        const runningCounts = this.effectiveRunningCountsByMachine(namespace)
        const snapshots: MachineSlotSnapshot[] = computeMachineSlotSnapshots({
            machines,
            runningTaskCounts: runningCounts,
            maxConcurrentPerMachine: cfg.defaultLimit,
            maxConcurrentByMachine: cfg.limitsByMachine
        })
        return computeTotalAvailableCapacity(snapshots)
    }

    /**
     * Full read-only queue and machine capacity pulse for `/api/tasks/queue`.
     * Enforces namespace isolation and applies optional per-task workspace scope filtering.
     */
    getPulse(
        namespace: string,
        filterTask?: (task: StoredTask) => boolean
    ): TaskQueuePulseResponse {
        const store = this.deps.store
        const machines = this.deps.getMachinesByNamespace(namespace)
        const cfg = this.concurrencyConfig()
        const runningCounts = this.effectiveRunningCountsByMachine(namespace)

        const machineItems: MachineCapacityPulseItem[] = machines
            .map((machine) => {
                const online = machine.active === true
                const diskLow = isMachineDiskLow(machine.health)
                const maxConcurrent = resolveMachineConcurrencyLimit(machine.id, {
                    defaultLimit: cfg.defaultLimit,
                    limitsByMachine: cfg.limitsByMachine
                })
                const running = runningCounts[machine.id] ?? 0
                const availableSlots = online ? Math.max(0, maxConcurrent - running) : 0
                const quotaDegradedFlavors = this.deps.quotaHealth?.getDegradedFlavorsForMachine(machine.id) ?? []
                return {
                    machineId: machine.id,
                    name: getMachineDisplayName(machine),
                    online,
                    diskLow,
                    running,
                    maxConcurrent,
                    availableSlots,
                    quotaDegradedFlavors
                }
            })
            .sort((left, right) => left.machineId.localeCompare(right.machineId))

        let totalRunning = 0
        let totalCapacity = 0
        let totalAvailableSlots = 0
        for (const item of machineItems) {
            totalRunning += item.running
            if (!item.online) continue
            totalCapacity += item.maxConcurrent
            totalAvailableSlots += item.availableSlots
        }

        // Prune stale queue entries on read and compute positions within namespace.
        const queued: QueuedTaskPulseItem[] = []
        let position = 0
        let prunedAny = false
        for (const entry of [...this.queue.values()]) {
            if (entry.namespace !== namespace) continue
            const task = store.tasks.getByNamespace(entry.taskId, namespace)
            if (
                !task
                || task.archivedAt !== null
                || task.column !== 'ready'
                || store.tasks.getActiveRun(task.id) !== null
            ) {
                this.queue.delete(entry.taskId)
                prunedAny = true
                continue
            }
            position += 1
            if (filterTask && !filterTask(task)) {
                continue
            }
            queued.push({
                taskId: task.id,
                title: task.title,
                workdir: task.workdir,
                position,
                queuedAt: entry.queuedAt,
                reason: entry.reason,
                machineId: task.machineId
            })
        }
        if (prunedAny) {
            this.persistQueueState()
        }

        return {
            machines: machineItems,
            queued,
            totalRunning,
            totalCapacity,
            totalAvailableSlots,
            totalQueued: queued.length
        }
    }

    private hasQueuedInNamespace(namespace: string): boolean {
        for (const entry of this.queue.values()) {
            if (entry.namespace === namespace) return true
        }
        return false
    }

    private async restorePersistedQueue(): Promise<void> {
        const stateFile = this.deps.stateFile
        if (!stateFile) return
        try {
            const raw = await readFile(stateFile, 'utf8')
            const parsed = JSON.parse(raw) as unknown
            if (!Array.isArray(parsed)) return

            const validEntries: QueuedTaskEntry[] = []
            for (const item of parsed) {
                if (!item || typeof item !== 'object') continue
                const candidate = item as Partial<QueuedTaskEntry>
                if (
                    typeof candidate.taskId !== 'string'
                    || typeof candidate.namespace !== 'string'
                    || typeof candidate.queuedAt !== 'number'
                    || (candidate.reason !== 'capacity_full' && candidate.reason !== 'machine_offline')
                ) {
                    continue
                }
                const task = this.deps.store.tasks.getByNamespace(candidate.taskId, candidate.namespace)
                if (
                    !task
                    || task.archivedAt !== null
                    || task.column !== 'ready'
                    || this.deps.store.tasks.getActiveRun(task.id) !== null
                ) {
                    continue
                }
                validEntries.push({
                    taskId: task.id,
                    namespace: task.namespace,
                    machineId: task.machineId,
                    reason: candidate.reason,
                    queuedAt: candidate.queuedAt,
                    origin: candidate.origin ?? 'user',
                    ...(typeof candidate.prompt === 'string' ? { prompt: candidate.prompt } : {}),
                    ...(typeof candidate.workspaceUserId === 'string' ? { workspaceUserId: candidate.workspaceUserId } : {})
                })
            }

            validEntries.sort((left, right) => left.queuedAt - right.queuedAt)
            for (const entry of validEntries) {
                if (!this.queue.has(entry.taskId)) {
                    this.queue.set(entry.taskId, entry)
                }
            }
            if (validEntries.length !== parsed.length) {
                this.persistQueueState()
            }
        } catch (error) {
            const code = (error as NodeJS.ErrnoException | null)?.code
            if (code === 'ENOENT') return
            this.log(`Failed to restore persisted queue state from ${stateFile}: ${error instanceof Error ? error.message : String(error)}`)
        }
    }

    private persistQueueState(): void {
        const stateFile = this.deps.stateFile
        if (!stateFile) return
        const snapshot = JSON.stringify([...this.queue.values()], null, 2)
        this.persistChain = this.persistChain
            .catch(() => undefined)
            .then(async () => {
                const tmp = `${stateFile}.${randomUUID()}.tmp`
                try {
                    await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 })
                    await writeFile(tmp, snapshot, { mode: 0o600 })
                    await rename(tmp, stateFile)
                } catch (error) {
                    await unlink(tmp).catch(() => undefined)
                    this.log(`Failed to persist queue state to ${stateFile}: ${error instanceof Error ? error.message : String(error)}`)
                }
            })
    }
}
