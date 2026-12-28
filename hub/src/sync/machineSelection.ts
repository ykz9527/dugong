import {
    countRunningTasksByMachine,
    isMachineDiskLow,
    isOwnedByWorkspaceUser,
    selectBestMachine,
    type Machine
} from '@hapi/protocol'
import type { Store } from '../store'
import type { SyncEngine } from './syncEngine'

export { countRunningTasksByMachine, isMachineDiskLow, selectBestMachine }

const DEFAULT_PROBE_TIMEOUT_MS = 2_500

async function probeWorkdirOnMachines(
    engine: Pick<SyncEngine, 'checkPathsExist'>,
    machines: readonly Machine[],
    workdir: string,
    timeoutMs: number
): Promise<Record<string, boolean | undefined>> {
    const trimmed = workdir.trim()
    if (!trimmed || machines.length <= 1 || typeof engine.checkPathsExist !== 'function') {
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

/**
 * Pick the best online machine in `namespace` for starting a task or goal:
 * probes candidate machines for `workdir` existence via `checkPathsExist`,
 * checks disk health, counts running tasks, and breaks ties using the caller's
 * persisted `lastMachineId` preference.
 */
export async function selectMachineForHub(options: {
    engine: Pick<SyncEngine, 'getOnlineMachinesByNamespace' | 'checkPathsExist'>
    store: Store
    namespace: string
    workdir?: string | null
    workspaceUserId?: string | null
    probeTimeoutMs?: number
}): Promise<Machine | null> {
    const onlineMachines = typeof options.engine.getOnlineMachinesByNamespace === 'function'
        ? options.engine.getOnlineMachinesByNamespace(options.namespace)
        : []
    if (onlineMachines.length === 0) {
        return null
    }
    if (onlineMachines.length === 1) {
        return onlineMachines[0]
    }

    const trimmedWorkdir = options.workdir?.trim() ?? ''
    const workdirExistsByMachine = trimmedWorkdir
        ? await probeWorkdirOnMachines(
            options.engine,
            onlineMachines,
            trimmedWorkdir,
            options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
        )
        : {}

    const runningTasks = options.store.tasks.list(options.namespace, { column: 'running' })
    const runningTaskCounts = countRunningTasksByMachine(runningTasks)
    const preferredMachineId = resolvePreferredMachineId(
        options.store,
        options.namespace,
        options.workspaceUserId,
        trimmedWorkdir
    )

    return selectBestMachine({
        machines: onlineMachines,
        workdir: trimmedWorkdir,
        workdirExistsByMachine,
        runningTaskCounts,
        preferredMachineId
    })
}
