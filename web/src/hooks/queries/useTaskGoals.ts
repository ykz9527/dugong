import { useQuery } from '@tanstack/react-query'
import type { TaskGoal } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'
import { useActiveWorkspaceUser } from './useWorkspaceUsers'

/** The active person's goals; empty (and no request) until an active workspace user is selected. */
export function useTaskGoals(api: ApiClient | null): { goals: TaskGoal[]; enabled: boolean; isLoading: boolean } {
    const { activeUser } = useActiveWorkspaceUser(api)
    const workspaceUserId = activeUser?.id ?? null
    const query = useQuery({
        queryKey: queryKeys.taskGoals(workspaceUserId ?? 'none'),
        queryFn: async () => {
            if (!api || !workspaceUserId) throw new Error('Goals unavailable')
            return (await api.getTaskGoals(workspaceUserId)).goals
        },
        enabled: Boolean(api && workspaceUserId)
    })
    return { goals: query.data ?? [], enabled: workspaceUserId !== null, isLoading: query.isLoading }
}
