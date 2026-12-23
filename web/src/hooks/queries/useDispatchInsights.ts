import { useQuery } from '@tanstack/react-query'
import type { DispatchInsightsResponse } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { useActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import { queryKeys } from '@/lib/query-keys'

/** The numbers behind the dispatch page's charts. The hub recomputes them at most every five minutes. */
export function useDispatchInsights(api: ApiClient | null): {
    data: DispatchInsightsResponse | undefined
    isLoading: boolean
    isAvailable: boolean
} {
    const workspaceUserId = useActiveWorkspaceUserId()
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    const isAvailable = Boolean(api?.getDispatchInsights)
    const query = useQuery({
        queryKey: queryKeys.dispatchInsights(workspaceUserId ?? 'everyone', timeZone),
        queryFn: async () => await api!.getDispatchInsights(workspaceUserId, timeZone),
        enabled: isAvailable,
        staleTime: 5 * 60_000,
        refetchInterval: 5 * 60_000,
        refetchOnWindowFocus: false,
        retry: 1
    })
    return { data: query.data, isLoading: query.isLoading, isAvailable }
}
