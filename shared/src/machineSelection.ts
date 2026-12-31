import type { Machine, MachineHealth } from './schemas'

const DISK_FULL_PCT = 95
/** 5% of a large disk is still plenty of headroom. */
const DISK_ROOMY_BYTES = 100 * 1024 ** 3

/** Default per-machine concurrent running task slot limit. */
export const DEFAULT_MACHINE_CONCURRENCY_LIMIT = 4

export type MachineSelectionCandidate = Pick<Machine, 'id'> & {
    active?: boolean
    health?: MachineHealth | null
}

export type MachineSlotSnapshot = {
    machineId: string
    online: boolean
    diskLow: boolean
    running: number
    maxConcurrent: number
    availableSlots: number
    loadRatio: number
    quotaDegraded: boolean
}

export type MachineCapacitySummary = {
    totalRunning: number
    totalCapacity: number
    totalAvailableSlots: number
    onlineMachineCount: number
    healthyMachineCount: number
}

export type SelectBestMachineInput<T extends MachineSelectionCandidate> = {
    machines: readonly T[]
    workdir?: string | null
    /** Map of machineId -> whether `workdir` exists on that machine (undefined = unknown/unprobed). */
    workdirExistsByMachine?: Readonly<Record<string, boolean | undefined>>
    /** When true and `workdir` is provided, only machines confirmed to have `workdir` (`=== true`) are eligible. */
    requireWorkdirMatch?: boolean
    /** Active running task count per machineId. */
    runningTaskCounts?: Readonly<Record<string, number>>
    /** Default max concurrent tasks per machine (defaults to DEFAULT_MACHINE_CONCURRENCY_LIMIT). */
    maxConcurrentPerMachine?: number
    /** Optional per-machine max concurrent task overrides. */
    maxConcurrentByMachine?: Readonly<Record<string, number | undefined>>
    /** When true, return null if all eligible online machines have reached their concurrency limit. */
    requireAvailableSlot?: boolean
    /** Machine IDs currently in quota/auth degradation cooldown (avoided when healthier candidates exist). */
    quotaDegradedMachineIds?: ReadonlySet<string> | readonly string[]
    /** User's last used machineId (used as tie-breaker when load is equal). */
    preferredMachineId?: string | null
}

/**
 * Parse a positive integer concurrency limit, returning `fallback` when invalid.
 */
export function parseMachineConcurrencyLimit(
    raw: unknown,
    fallback: number = DEFAULT_MACHINE_CONCURRENCY_LIMIT
): number {
    const safeFallback = Number.isInteger(fallback) && fallback > 0
        ? fallback
        : DEFAULT_MACHINE_CONCURRENCY_LIMIT
    if (typeof raw === 'number') {
        return Number.isInteger(raw) && raw > 0 ? raw : safeFallback
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (!/^\d+$/.test(trimmed)) return safeFallback
        const parsed = Number.parseInt(trimmed, 10)
        return Number.isInteger(parsed) && parsed > 0 ? parsed : safeFallback
    }
    return safeFallback
}

/**
 * Resolve the effective concurrency slot limit for a single machine.
 */
export function resolveMachineConcurrencyLimit(
    machineId: string,
    options?: {
        defaultLimit?: number
        limitsByMachine?: Readonly<Record<string, number | undefined>>
    }
): number {
    const defaultLimit = parseMachineConcurrencyLimit(options?.defaultLimit, DEFAULT_MACHINE_CONCURRENCY_LIMIT)
    const override = options?.limitsByMachine?.[machineId]
    if (override === undefined) {
        return defaultLimit
    }
    return parseMachineConcurrencyLimit(override, defaultLimit)
}

function toDegradedSet(
    quotaDegradedMachineIds: ReadonlySet<string> | readonly string[] | undefined
): ReadonlySet<string> {
    if (!quotaDegradedMachineIds) return new Set()
    return quotaDegradedMachineIds instanceof Set
        ? quotaDegradedMachineIds
        : new Set(quotaDegradedMachineIds)
}

/**
 * Compute per-machine running load, slot limits, and available slot snapshots.
 */
export function computeMachineSlotSnapshots<T extends MachineSelectionCandidate>(options: {
    machines: readonly T[]
    runningTaskCounts?: Readonly<Record<string, number>>
    maxConcurrentPerMachine?: number
    maxConcurrentByMachine?: Readonly<Record<string, number | undefined>>
    quotaDegradedMachineIds?: ReadonlySet<string> | readonly string[]
}): MachineSlotSnapshot[] {
    const degradedSet = toDegradedSet(options.quotaDegradedMachineIds)
    return options.machines.map((machine) => {
        const online = machine.active !== false
        const diskLow = isMachineDiskLow(machine.health)
        const maxConcurrent = resolveMachineConcurrencyLimit(machine.id, {
            defaultLimit: options.maxConcurrentPerMachine,
            limitsByMachine: options.maxConcurrentByMachine
        })
        const rawRunning = options.runningTaskCounts?.[machine.id] ?? 0
        const running = Number.isFinite(rawRunning) && rawRunning > 0 ? Math.floor(rawRunning) : 0
        const availableSlots = online ? Math.max(0, maxConcurrent - running) : 0
        const loadRatio = maxConcurrent > 0 ? running / maxConcurrent : 1
        return {
            machineId: machine.id,
            online,
            diskLow,
            running,
            maxConcurrent,
            availableSlots,
            loadRatio,
            quotaDegraded: degradedSet.has(machine.id)
        }
    })
}

/**
 * Aggregate total running count, total online slot capacity, and free slots across machines.
 */
export function computeTotalAvailableCapacity(
    snapshots: readonly MachineSlotSnapshot[]
): MachineCapacitySummary {
    let totalRunning = 0
    let totalCapacity = 0
    let totalAvailableSlots = 0
    let onlineMachineCount = 0
    let healthyMachineCount = 0

    for (const snapshot of snapshots) {
        totalRunning += snapshot.running
        if (!snapshot.online) continue
        onlineMachineCount += 1
        totalCapacity += snapshot.maxConcurrent
        totalAvailableSlots += snapshot.availableSlots
        if (!snapshot.diskLow && !snapshot.quotaDegraded) {
            healthyMachineCount += 1
        }
    }

    return {
        totalRunning,
        totalCapacity,
        totalAvailableSlots,
        onlineMachineCount,
        healthyMachineCount
    }
}

/**
 * True when a machine triggers a low-disk warning:
 * - below configured `diskMinFreeBytes` floor (when > 0), OR
 * - >= 95% used while remaining free space is < 100 GiB.
 */
export function isMachineDiskLow(health: MachineHealth | null | undefined): boolean {
    const { diskFreeBytes, diskTotalBytes, diskMinFreeBytes } = health ?? {}
    if (diskFreeBytes === undefined) return false
    if (diskMinFreeBytes !== undefined && diskMinFreeBytes > 0 && diskFreeBytes < diskMinFreeBytes) {
        return true
    }
    if (!diskTotalBytes || diskTotalBytes <= 0) return false
    const usedPct = Math.round(((diskTotalBytes - diskFreeBytes) / diskTotalBytes) * 100)
    return diskFreeBytes < DISK_ROOMY_BYTES && usedPct >= DISK_FULL_PCT
}

export function getMachineDisplayName(machine: Pick<Machine, 'id' | 'metadata'>): string {
    return machine.metadata?.displayName?.trim() || machine.metadata?.host?.trim() || machine.id
}

export function countRunningTasksByMachine(
    tasks: readonly { machineId?: string | null; column: string; archivedAt: number | null }[]
): Record<string, number> {
    const counts: Record<string, number> = {}
    for (const task of tasks) {
        if (task.archivedAt !== null || task.column !== 'running' || !task.machineId) {
            continue
        }
        counts[task.machineId] = (counts[task.machineId] ?? 0) + 1
    }
    return counts
}

/**
 * Automatically pick the best online machine in strict priority order:
 * 1. Online machines only; if `workdir` is provided and at least one online machine is known to
 *    have it, restrict to machines where `workdir` exists (if `requireWorkdirMatch` is true and
 *    none match, return `null`).
 * 2. Prefer disk-healthy machines (not triggering low-disk warnings).
 * 3. Prefer machines with available concurrency slots (`running < maxConcurrent`); when
 *    `requireAvailableSlot` is true and all candidates are full, return `null`.
 * 4. Prefer quota/auth-healthy machines (not in `quotaDegradedMachineIds`).
 * 5. Load balance by lowest load ratio (`running / maxConcurrent`), then fewest running tasks.
 * 6. On equal load, prefer the user's last used machine (`preferredMachineId`).
 * 7. Deterministic tie-break by machine id.
 */
export function selectBestMachine<T extends MachineSelectionCandidate>(
    input: SelectBestMachineInput<T>
): T | null {
    let candidates = input.machines.filter((machine) => machine.active !== false)
    if (candidates.length === 0) {
        return null
    }

    const trimmedWorkdir = input.workdir?.trim() ?? ''
    if (trimmedWorkdir && input.workdirExistsByMachine) {
        const withWorkdir = candidates.filter((machine) => input.workdirExistsByMachine?.[machine.id] === true)
        if (withWorkdir.length > 0) {
            candidates = withWorkdir
        } else if (input.requireWorkdirMatch) {
            return null
        }
    } else if (trimmedWorkdir && input.requireWorkdirMatch) {
        return null
    }

    const diskHealthy = candidates.filter((machine) => !isMachineDiskLow(machine.health))
    if (diskHealthy.length > 0) {
        candidates = diskHealthy
    }

    const runningCountOf = (machineId: string): number => {
        const value = input.runningTaskCounts?.[machineId] ?? 0
        return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
    }
    const limitOf = (machineId: string): number => resolveMachineConcurrencyLimit(machineId, {
        defaultLimit: input.maxConcurrentPerMachine,
        limitsByMachine: input.maxConcurrentByMachine
    })

    const withAvailableSlot = candidates.filter((machine) => runningCountOf(machine.id) < limitOf(machine.id))
    if (withAvailableSlot.length > 0) {
        candidates = withAvailableSlot
    } else if (input.requireAvailableSlot) {
        return null
    }

    const degradedSet = toDegradedSet(input.quotaDegradedMachineIds)
    if (degradedSet.size > 0) {
        const quotaHealthy = candidates.filter((machine) => !degradedSet.has(machine.id))
        if (quotaHealthy.length > 0) {
            candidates = quotaHealthy
        }
    }

    const loadRatioOf = (machineId: string): number => runningCountOf(machineId) / limitOf(machineId)
    const minRatio = Math.min(...candidates.map((machine) => loadRatioOf(machine.id)))
    candidates = candidates.filter((machine) => Math.abs(loadRatioOf(machine.id) - minRatio) < 1e-9)

    const minRunning = Math.min(...candidates.map((machine) => runningCountOf(machine.id)))
    candidates = candidates.filter((machine) => runningCountOf(machine.id) === minRunning)

    if (input.preferredMachineId) {
        const preferred = candidates.find((machine) => machine.id === input.preferredMachineId)
        if (preferred) {
            return preferred
        }
    }

    return [...candidates].sort((left, right) => left.id.localeCompare(right.id))[0] ?? null
}
