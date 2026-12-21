import type { QueryClient } from '@tanstack/react-query'
import { isOwnedByWorkspaceUser, TaskSchema, toTaskSummary, type TaskSummary } from '@hapi/protocol'
import type { TaskListResponse } from '@hapi/protocol/apiTypes'
import { getActiveWorkspaceRoots, getActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import { queryKeys } from '@/lib/query-keys'

/**
 * Apply a `task-updated` event to every cached task list.
 *
 * The event carries the whole task, so a list that already holds the card is
 * patched in place - refetching it would pull every task again (~50 KB gzip
 * for a few dozen cards, through the relay on a phone) to learn one row.
 * Deletion broadcasts `data: null` with `taskId`, which removes the row in
 * place as well. A list that does not hold an updated card (a new task, or one
 * entering a filter) is left to a refetch unless its local filter already rules
 * the card out.
 *
 * Returns the list query keys that still need a refetch.
 */
export function applyTaskUpdateToLists(
    queryClient: QueryClient,
    data: unknown,
    taskId?: string
): ReadonlyArray<readonly unknown[]> | 'all' {
    if (data === null && typeof taskId === 'string' && taskId.length > 0) {
        for (const [queryKey, list] of queryClient.getQueriesData<TaskListResponse>({ queryKey: queryKeys.taskLists })) {
            if (!list || !Array.isArray(list.tasks)) continue
            const index = list.tasks.findIndex((row) => row.id === taskId)
            if (index === -1) continue
            queryClient.setQueryData<TaskListResponse>(queryKey, removeFromList(list, index))
        }
        return []
    }

    const parsed = TaskSchema.safeParse(data)
    if (!parsed.success) {
        return 'all'
    }
    // Lists carry summaries; the event's prompt belongs to the detail view.
    const task = toTaskSummary(parsed.data)
    const activeWorkspaceUserId = getActiveWorkspaceUserId()
    const activeWorkspaceRoots = getActiveWorkspaceRoots()
    const stale: Array<readonly unknown[]> = []
    for (const [queryKey, list] of queryClient.getQueriesData<TaskListResponse>({ queryKey: queryKeys.taskLists })) {
        if (!list || !Array.isArray(list.tasks)) continue
        const filter = parseFilter(queryKey)
        const index = list.tasks.findIndex((row) => row.id === task.id)
        if (index === -1) {
            if (mayEnterList(task, filter, activeWorkspaceUserId, activeWorkspaceRoots)) {
                stale.push(queryKey)
            }
            continue
        }
        const next = patchList(list, index, task, filter)
        if (next !== list) {
            queryClient.setQueryData<TaskListResponse>(queryKey, next)
        }
    }
    return stale
}

type ListFilter = {
    column: string | null
    machineId: string | null
    includeArchived: boolean
    workspaceUserId: string | null
}

/** Reverse of `filterKey` in `useTasks`: `column:machine:archived|live:user`. */
function parseFilter(queryKey: readonly unknown[]): ListFilter {
    const [column, machineId, archived, user] = String(queryKey[2] ?? '').split(':')
    return {
        column: column && column !== 'all' ? column : null,
        machineId: machineId && machineId !== 'any' ? machineId : null,
        includeArchived: archived === 'archived',
        workspaceUserId: user && user !== 'everyone' ? user : null
    }
}

function matchesFilter(task: TaskSummary, filter: ListFilter): boolean {
    return (filter.includeArchived || task.archivedAt == null)
        && (filter.column === null || task.column === filter.column)
        && (filter.machineId === null || task.machineId === filter.machineId)
}

function mayEnterList(
    task: TaskSummary,
    filter: ListFilter,
    activeWorkspaceUserId: string | null,
    activeWorkspaceRoots: readonly string[] | null
): boolean {
    if (!matchesFilter(task, filter)) {
        return false
    }
    // Avoid refetching another workspace user's task list on every event when
    // we already hold the active user's roots and this card sits outside them.
    // Empty roots means the user list has not loaded yet — keep the refetch.
    if (
        filter.workspaceUserId !== null
        && filter.workspaceUserId === activeWorkspaceUserId
        && activeWorkspaceRoots !== null
        && activeWorkspaceRoots.length > 0
        && !isOwnedByWorkspaceUser([task.workdir, task.worktreePath], activeWorkspaceRoots)
    ) {
        return false
    }
    return true
}

function removeFromList(list: TaskListResponse, index: number): TaskListResponse {
    const previous = list.tasks[index]
    const tasks = list.tasks.filter((_, i) => i !== index)
    const counts = { ...list.counts }
    if (previous && previous.archivedAt == null) {
        counts[previous.column] = Math.max(0, (counts[previous.column] ?? 0) - 1)
    }
    return { ...list, tasks, counts }
}

function patchList(list: TaskListResponse, index: number, task: TaskSummary, filter: ListFilter): TaskListResponse {
    const previous = list.tasks[index]
    // Drop strictly older out-of-order patches; equal seq must still apply so
    // derived summary refreshes (autoReviewSummary, handoffSummary) land.
    if (previous && task.seq < previous.seq) {
        return list
    }
    const stillListed = matchesFilter(task, filter)
    const tasks = list.tasks.filter((_, i) => i !== index)
    if (stillListed) {
        tasks.push(task)
        // Same order as the hub's list query.
        tasks.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    }
    const counts = { ...list.counts }
    if (previous && previous.archivedAt == null) {
        counts[previous.column] = Math.max(0, (counts[previous.column] ?? 0) - 1)
    }
    if (task.archivedAt == null) {
        counts[task.column] = (counts[task.column] ?? 0) + 1
    }
    return { ...list, tasks, counts }
}
