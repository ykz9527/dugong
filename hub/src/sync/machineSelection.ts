import {
    DEFAULT_MACHINE_CONCURRENCY_LIMIT,
    countRunningTasksByMachine,
    isMachineDiskLow,
    isOwnedByWorkspaceUser,
    parseMachineConcurrencyLimit,
    selectBestMachine,
    type Machine
} from '@hapi/protocol'
import type { Settings } from '../config/settings'
import type { Store } from '../store'
import type { QuotaHealthTracker } from './quotaHealthTracker'
import type { SyncEngine } from './syncEngine'

export { countRunningTasksByMachine, isMachineDiskLow, selectBestMachine }
export { QuotaHealthTracker } from './quotaHealthTracker'

const DEFAULT_PROBE_TIMEOUT_MS = 2_500

export type MachineConcurrencyConfig = {
    defaultLimit: number
    limitsByMachine?: Readonly<Record<string, number | undefined>>
}

/**
 * Resolve default per-machine concurrency limit:
 * `DUGONG_MACHINE_MAX_CONCURRENT` env var (when valid positive integer) >
 * `settings.machineMaxConcurrent` > `DEFAULT_MACHINE_CONCURRENCY_LIMIT` (4).
 */
function readMachineConcurrencyLimit(
    env: NodeJS.ProcessEnv = process.env,
    settings?: Pick<Settings, 'machineMaxConcurrent'> | null
): number {
    const fallback = parseMachineConcurrencyLimit(
        settings?.machineMaxConcurrent,
        DEFAULT_MACHINE_CONCURRENCY_LIMIT
    )
    return parseMachineConcurrencyLimit(env.DUGONG_MACHINE_MAX_CONCURRENT, fallback)
}

export function resolveMachineConcurrencyConfig(options?: {
    env?: NodeJS.ProcessEnv
    settings?: Pick<Settings, 'machineMaxConcurrent' | 'machineConcurrencyLimits'> | null
    defaultLimit?: number
    limitsByMachine?: Readonly<Record<string, number | undefined>>
}): MachineConcurrencyConfig {
    const envDefault = readMachineConcurrencyLimit(options?.env, options?.settings)
    const defaultLimit = options?.defaultLimit !== undefined
        ? parseMachineConcurrencyLimit(options.defaultLimit, envDefault)
        : envDefault
    const mergedLimits: Record<string, number | undefined> = {
        ...(options?.settings?.machineConcurrencyLimits ?? {}),
        ...(options?.limitsByMachine ?? {})
    }
    return {
        defaultLimit,
        ...(Object.keys(mergedLimits).length > 0 ? { limitsByMachine: mergedLimits } : {})
    }
}

async function probeWorkdirOnMachines(
    engine: Pick<SyncEngine, 'checkPathsExist'>,
    machines: readonly Machine[],
    workdir: string,
    timeoutMs: number,
    options?: { probeSingle?: boolean }
): Promise<Record<string, boolean | undefined>> {
    const trimmed = workdir.trim()
    if (
        !trimmed
        || machines.length === 0
        || (machines.length <= 1 && !options?.probeSingle)
        || typeof engine.checkPathsExist !== 'function'
    ) {
        return {}
    }

    const entries = await Promise.all(
        machines.map(async (machine): Promise<[string, boolean | undefined]> => {
            let timer: ReturnType<typeof setTimeout> | null = null
            try {
                const result = await Promise.race([
                    engine.checkPathsExist(machine.id, [trimmed]),
                    new Promise<null>((resolve) => {
                        timer = setTimeout(() => resolve(null), timeoutMs)
                    })
                ])
                if (!result || typeof result[trimmed] !== 'boolean') {
                    return [machine.id, undefined]
                }
                return [machine.id, result[trimmed]]
            } catch {
                return [machine.id, undefined]
            } finally {
                if (timer) clearTimeout(timer)
            }
        })
    )

    return Object.fromEntries(entries)
}

function resolvePreferredMachineId(
    store: Store,
    namespace: string,
    workspaceUserId: string | null | undefined,
    workdir?: string
): string | null {
    let resolvedUserId = workspaceUserId?.trim() || null
    if (!resolvedUserId && workdir?.trim()) {
        const owners = store.workspaceUsers
            .list(namespace)
            .filter((user) => isOwnedByWorkspaceUser([workdir], user.paths))
        if (owners.length === 1) {
            resolvedUserId = owners[0].id
        }
    }
    if (!resolvedUserId) return null
    const prefs = store.workspaceUsers.getPreferences(resolvedUserId, namespace)
    return prefs?.preferences.lastMachineId ?? null
}

function collectRunningCounts(
    store: Store,
    namespace: string,
    extraRunningCounts?: Readonly<Record<string, number>>
): Record<string, number> {
    const runningTasks = typeof store.tasks.listRunningTasks === 'function'
        ? store.tasks.listRunningTasks()
        : store.tasks.list(namespace, { column: 'running' })
    const counts = countRunningTasksByMachine(runningTasks)
    if (extraRunningCounts) {
        for (const [machineId, extra] of Object.entries(extraRunningCounts)) {
            if (!Number.isFinite(extra) || extra <= 0) continue
            counts[machineId] = (counts[machineId] ?? 0) + Math.floor(extra)
        }
    }
    return counts
}

function mergeDegradedMachineIds(
    quotaHealth: Pick<QuotaHealthTracker, 'getDegradedMachineIds'> | null | undefined,
    flavor: string | null | undefined,
    explicit: ReadonlySet<string> | readonly string[] | undefined
): Set<string> | undefined {
    const merged = new Set<string>()
    if (quotaHealth && flavor) {
        for (const id of quotaHealth.getDegradedMachineIds(flavor)) {
            merged.add(id)
        }
    }
    if (explicit) {
        for (const id of explicit) {
            merged.add(id)
        }
    }
    return merged.size > 0 ? merged : undefined
}

/**
 * Pick the best online machine in `namespace` for starting a task or goal:
 * probes candidate machines for `workdir` existence via `checkPathsExist`,
 * checks disk health, concurrency slot availability, quota/auth health,
 * running task load, and breaks ties using the caller's persisted `lastMachineId` preference.
 */
export async function selectMachineForHub(options: {
    engine: Pick<SyncEngine, 'getOnlineMachinesByNamespace' | 'checkPathsExist'>
    store: Store
    namespace: string
    workdir?: string | null
    workspaceUserId?: string | null
    probeTimeoutMs?: number
    flavor?: string | null
    maxConcurrentPerMachine?: number
    maxConcurrentByMachine?: Readonly<Record<string, number | undefined>>
    requireAvailableSlot?: boolean
    requireWorkdirMatch?: boolean
    quotaHealth?: Pick<QuotaHealthTracker, 'getDegradedMachineIds'> | null
    quotaDegradedMachineIds?: ReadonlySet<string> | readonly string[]
    extraRunningCounts?: Readonly<Record<string, number>>
    excludeMachineIds?: ReadonlySet<string> | readonly string[]
    preferredMachineId?: string | null
    settings?: Pick<Settings, 'machineMaxConcurrent' | 'machineConcurrencyLimits'> | null
}): Promise<Machine | null> {
    const rawOnline = typeof options.engine.getOnlineMachinesByNamespace === 'function'
        ? options.engine.getOnlineMachinesByNamespace(options.namespace)
        : []
    const excluded = options.excludeMachineIds
        ? (options.excludeMachineIds instanceof Set ? options.excludeMachineIds : new Set(options.excludeMachineIds))
        : null
    const onlineMachines = excluded
        ? rawOnline.filter((machine) => !excluded.has(machine.id))
        : rawOnline
    if (onlineMachines.length === 0) {
        return null
    }

    const trimmedWorkdir = options.workdir?.trim() ?? ''
    const workdirExistsByMachine = trimmedWorkdir
        ? await probeWorkdirOnMachines(
            options.engine,
            onlineMachines,
            trimmedWorkdir,
            options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
            { probeSingle: options.requireWorkdirMatch === true }
        )
        : {}

    const concurrency = resolveMachineConcurrencyConfig({
        settings: options.settings,
        defaultLimit: options.maxConcurrentPerMachine,
        limitsByMachine: options.maxConcurrentByMachine
    })
    const runningTaskCounts = collectRunningCounts(options.store, options.namespace, options.extraRunningCounts)
    const preferredMachineId = options.preferredMachineId !== undefined
        ? options.preferredMachineId
        : resolvePreferredMachineId(
            options.store,
            options.namespace,
            options.workspaceUserId,
            trimmedWorkdir
        )
    const quotaDegradedMachineIds = mergeDegradedMachineIds(
        options.quotaHealth,
        options.flavor,
        options.quotaDegradedMachineIds
    )

    return selectBestMachine({
        machines: onlineMachines,
        workdir: trimmedWorkdir,
        workdirExistsByMachine,
        requireWorkdirMatch: options.requireWorkdirMatch,
        runningTaskCounts,
        maxConcurrentPerMachine: concurrency.defaultLimit,
        maxConcurrentByMachine: concurrency.limitsByMachine,
        requireAvailableSlot: options.requireAvailableSlot,
        quotaDegradedMachineIds,
        preferredMachineId
    })
}
