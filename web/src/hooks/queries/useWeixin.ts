import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { UpdateWeixinConfigRequest, WeixinBindingSummary } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'

export function useWeixinBinding(api: ApiClient | null, workspaceUserId: string | null) {
    const query = useQuery({
        queryKey: workspaceUserId ? queryKeys.weixinBinding(workspaceUserId) : ['weixin', '__none__'],
        queryFn: async () => {
            if (!api || !workspaceUserId) return { binding: null }
            return await api.getWeixinBinding(workspaceUserId)
        },
        enabled: Boolean(api && workspaceUserId),
        staleTime: 15_000,
    })

    return {
        binding: (query.data?.binding ?? null) as WeixinBindingSummary | null,
        isLoading: query.isLoading,
        error: query.error instanceof Error ? query.error.message : null,
        refetch: query.refetch,
    }
}

export function useWeixinMutations(api: ApiClient | null, workspaceUserId: string | null) {
    const queryClient = useQueryClient()

    const invalidate = () => {
        if (workspaceUserId) {
            void queryClient.invalidateQueries({ queryKey: queryKeys.weixinBinding(workspaceUserId) })
        }
    }

    const updateConfig = useMutation({
        mutationFn: async (patch: Omit<UpdateWeixinConfigRequest, 'workspaceUserId'>) => {
            if (!api || !workspaceUserId) throw new Error('Workspace user required')
            return await api.updateWeixinConfig({ workspaceUserId, ...patch })
        },
        onSuccess: (data) => {
            if (workspaceUserId) {
                queryClient.setQueryData(queryKeys.weixinBinding(workspaceUserId), data)
            }
        },
    })

    const sendTest = useMutation({
        mutationFn: async () => {
            if (!api || !workspaceUserId) throw new Error('Workspace user required')
            return await api.sendWeixinTestMessage(workspaceUserId)
        },
        onSettled: invalidate,
    })

    const unbind = useMutation({
        mutationFn: async () => {
            if (!api || !workspaceUserId) throw new Error('Workspace user required')
            return await api.unbindWeixin(workspaceUserId)
        },
        onSuccess: () => {
            if (workspaceUserId) {
                queryClient.setQueryData(queryKeys.weixinBinding(workspaceUserId), { binding: null })
            }
        },
    })

    return { updateConfig, sendTest, unbind, invalidate }
}
