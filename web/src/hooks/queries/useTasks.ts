import { useQuery } from '@tanstack/react-query'
import type { Task, TaskColumn, TaskSummary } from '@hapi/protocol'
import type { WorktreeCommitsResponse } from '@hapi/protocol/apiTypes'
import { readableError, type ApiClient } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'
import { useActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import { readStoredTaskList, writeStoredTaskList } from '@/lib/taskListCache'

export type TaskFilter = {
    column?: TaskColumn
    machineId?: string
    includeArchived?: boolean
}

/** Stable cache key for a filter combination. The workspace user is part of it
 *  rather than an invalidation trigger: switching lens must show the new user's
 *  tasks immediately, not the previous one's until a refetch lands. */
function filterKey(filter: TaskFilter | undefined, workspaceUserId: string | null): string {
    return [
        filter?.column ?? 'all',
        filter?.machineId ?? 'any',
        filter?.includeArchived ? 'archived' : 'live',
        workspaceUserId ?? 'everyone'
    ].join(':')
}

export function useTasks(api: ApiClient | null, filter?: TaskFilter): {
    tasks: TaskSummary[]
    counts: Record<string, number>
    isLoading: boolean
    error: string | null
    refetch: () => Promise<unknown>
} {
    const workspaceUserId = useActiveWorkspaceUserId()
    const key = filterKey(filter, workspaceUserId)
    // Partial clients (tests, previews) may lack it: then no stored list.
    const scope = typeof api?.cacheScope === 'function' ? api.cacheScope() : null
    const query = useQuery({
        queryKey: queryKeys.taskList(key),
        queryFn: async () => {
            if (!api) {
                throw new Error('API unavailable')
            }
            const data = await api.getTasks({ ...filter, workspaceUserId })
            if (scope) writeStoredTaskList(scope, key, data)
            return data
        },
        enabled: Boolean(api),
        // Show the last list at once; it is refetched straight away (updated
        // at 0 = stale), so it is only on screen for that round trip.
        initialData: () => (scope ? readStoredTaskList(scope, key) : undefined),
        initialDataUpdatedAt: 0,
    })

    return {
        tasks: query.data?.tasks ?? [],
        counts: query.data?.counts ?? {},
        isLoading: query.isLoading,
        error: query.error ? readableError(query.error) : null,
        refetch: query.refetch,
    }
}

export function useTask(api: ApiClient | null, taskId: string | null) {
    return useQuery({
        queryKey: queryKeys.task(taskId ?? ''),
        queryFn: async () => {
            if (!api || !taskId) {
                throw new Error('API unavailable')
            }
            return await api.getTask(taskId)
        },
        enabled: Boolean(api && taskId),
    })
}

export function useTaskWorktreeCommits(
    api: ApiClient | null,
    taskId: string | null,
    enabled: boolean
): {
    commits: WorktreeCommitsResponse | null
    isLoading: boolean
    refetch: () => Promise<unknown>
} {
    const canFetch = Boolean(
        enabled
        && api
        && taskId
        && typeof api.getTaskWorktreeCommits === 'function'
    )
    const query = useQuery<WorktreeCommitsResponse | null>({
        queryKey: queryKeys.taskWorktreeCommits(taskId ?? ''),
        queryFn: async () => {
            if (!api || !taskId || typeof api.getTaskWorktreeCommits !== 'function') {
                return null
            }
            try {
                return await api.getTaskWorktreeCommits(taskId)
            } catch {
                // Silent degradation when older hubs lack the route or runner is offline.
                return null
            }
        },
        enabled: canFetch,
        staleTime: 30_000,
        retry: false,
        refetchOnWindowFocus: false
    })

    return {
        commits: query.data ?? null,
        isLoading: query.isLoading,
        refetch: query.refetch
    }
}
