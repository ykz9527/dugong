import {
    WORKSPACE_USER_RECENT_WORKDIRS_MAX,
    countRunningTasksByMachine,
    getMachineDisplayName,
    isMachineDiskLow,
    normalizeRecentWorkdirs,
    selectBestMachine,
    type TaskSummary
} from '@hapi/protocol'

export {
    countRunningTasksByMachine,
    getMachineDisplayName,
    isMachineDiskLow,
    selectBestMachine
}

function splitPathSegments(path: string): string[] {
    return path.trim().replace(/\\/g, '/').split('/').filter((segment) => segment.length > 0)
}

/**
 * Compact display label for a recent directory quick pill:
 * shows basename (e.g. `dugong`), escalating to `parent/basename` when two
 * recent directories share the same basename.
 */
export function formatRecentWorkdirLabel(path: string, allPaths: readonly string[]): string {
    const segments = splitPathSegments(path)
    if (segments.length === 0) return path.trim() || '/'
    const base = segments[segments.length - 1]
    const duplicateCount = allPaths.reduce((count, other) => {
        const otherSegments = splitPathSegments(other)
        return otherSegments[otherSegments.length - 1] === base ? count + 1 : count
    }, 0)
    if (duplicateCount > 1 && segments.length >= 2) {
        return `${segments[segments.length - 2]}/${base}`
    }
    return base
}

/**
 * Build up to 6 deduplicated recent directories for one-click switching:
 * server-persisted `recentWorkdirs` first, backfilled with recent non-archived
 * task workdirs for users who have not saved preferences yet.
 */
export function buildRecentWorkdirPills(input: {
    preferencesRecent?: readonly string[]
    lastWorkdir?: string
    existingTasks?: readonly Pick<TaskSummary, 'workdir' | 'archivedAt'>[]
    limit?: number
}): string[] {
    const limit = input.limit ?? WORKSPACE_USER_RECENT_WORKDIRS_MAX
    const taskWorkdirs = (input.existingTasks ?? [])
        .filter((task) => task.archivedAt === null && task.workdir.trim().length > 0)
        .map((task) => task.workdir)
    const combined: string[] = [
        ...(input.preferencesRecent ?? []),
        ...(input.lastWorkdir ? [input.lastWorkdir] : []),
        ...taskWorkdirs
    ]
    return normalizeRecentWorkdirs(combined, limit)
}
