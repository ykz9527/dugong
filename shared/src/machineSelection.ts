import type { Machine, MachineHealth } from './schemas'

const DISK_FULL_PCT = 95
/** 5% of a large disk is still plenty of headroom. */
const DISK_ROOMY_BYTES = 100 * 1024 ** 3

export type MachineSelectionCandidate = Pick<Machine, 'id'> & {
    active?: boolean
    health?: MachineHealth | null
}

export type SelectBestMachineInput<T extends MachineSelectionCandidate> = {
    machines: readonly T[]
    workdir?: string | null
    /** Map of machineId -> whether `workdir` exists on that machine (undefined = unknown/unprobed). */
    workdirExistsByMachine?: Readonly<Record<string, boolean | undefined>>
    /** Active running task count per machineId. */
    runningTaskCounts?: Readonly<Record<string, number>>
    /** User's last used machineId (used as tie-breaker when load is equal). */
    preferredMachineId?: string | null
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
 * 1. If `workdir` is provided and at least one online machine is known to have it,
 *    restrict to machines where `workdir` exists.
 * 2. Prefer disk-healthy machines (not triggering low-disk warnings).
 * 3. Prefer machines with the fewest currently `running` tasks.
 * 4. On equal load, prefer the user's last used machine (`preferredMachineId`).
 * 5. Deterministic tie-break by machine id.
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
        }
    }

    const diskHealthy = candidates.filter((machine) => !isMachineDiskLow(machine.health))
    if (diskHealthy.length > 0) {
        candidates = diskHealthy
    }

    const runningCountOf = (machineId: string): number => input.runningTaskCounts?.[machineId] ?? 0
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
