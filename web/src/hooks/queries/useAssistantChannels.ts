import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
    AssistantChannelBindingSummary,
    AssistantChannelPlatform,
    BindAssistantChannelRequest,
    UpdateAssistantChannelConfigRequest
} from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'

const EMPTY_BINDINGS: AssistantChannelBindingSummary[] = []

export function useAssistantChannelBindings(api: ApiClient | null, workspaceUserId: string | null) {
    const query = useQuery({
        queryKey: workspaceUserId
            ? queryKeys.assistantChannelBindings(workspaceUserId)
            : ['assistant-channels', '__none__'],
        queryFn: async () => {
            if (!api || !workspaceUserId) return { bindings: EMPTY_BINDINGS }
            if (typeof api.getAssistantChannelBindings !== 'function') {
                return { bindings: EMPTY_BINDINGS }
            }
            return await api.getAssistantChannelBindings(workspaceUserId)
        },
        enabled: Boolean(api && workspaceUserId),
        staleTime: 15_000,
    })

    return {
        bindings: query.data?.bindings ?? EMPTY_BINDINGS,
        isLoading: query.isLoading,
        error: query.error instanceof Error ? query.error.message : null,
        refetch: query.refetch,
    }
}

export function useAssistantChannelMutations(api: ApiClient | null, workspaceUserId: string | null) {
    const queryClient = useQueryClient()

    const invalidate = () => {
        if (workspaceUserId) {
            void queryClient.invalidateQueries({ queryKey: queryKeys.assistantChannelBindings(workspaceUserId) })
        }
    }

    const upsertInCache = (binding: AssistantChannelBindingSummary | null) => {
        if (!workspaceUserId || !binding) return
        queryClient.setQueryData<{ bindings: AssistantChannelBindingSummary[] }>(
            queryKeys.assistantChannelBindings(workspaceUserId),
            (prev) => {
                const list = prev?.bindings ?? []
                const idx = list.findIndex((item) => item.platform === binding.platform)
                if (idx >= 0) {
                    const next = [...list]
                    next[idx] = binding
                    return { bindings: next }
                }
                return { bindings: [...list, binding] }
            }
        )
    }

    const bind = useMutation({
        mutationFn: async (payload: BindAssistantChannelRequest) => {
            if (!api || !workspaceUserId) throw new Error('Workspace user required')
            return await api.bindAssistantChannel(payload)
        },
        onSuccess: (data) => {
            upsertInCache(data.binding)
            invalidate()
        }
    })

    const updateConfig = useMutation({
        mutationFn: async (
            args: { platform: AssistantChannelPlatform }
                & Omit<UpdateAssistantChannelConfigRequest, 'workspaceUserId' | 'platform'>
        ) => {
            if (!api || !workspaceUserId) throw new Error('Workspace user required')
            return await api.updateAssistantChannelConfig({ workspaceUserId, ...args })
        },
        onSuccess: (data) => {
            upsertInCache(data.binding)
        }
    })

    const sendTest = useMutation({
        mutationFn: async (platform: AssistantChannelPlatform) => {
            if (!api || !workspaceUserId) throw new Error('Workspace user required')
            return await api.sendAssistantChannelTestMessage(workspaceUserId, platform)
        },
        onSettled: invalidate
    })

    const unbind = useMutation({
        mutationFn: async (platform: AssistantChannelPlatform) => {
            if (!api || !workspaceUserId) throw new Error('Workspace user required')
            return await api.unbindAssistantChannel(workspaceUserId, platform)
        },
        onSuccess: (_data, platform) => {
            if (workspaceUserId) {
                queryClient.setQueryData<{ bindings: AssistantChannelBindingSummary[] }>(
                    queryKeys.assistantChannelBindings(workspaceUserId),
                    (prev) => ({
                        bindings: (prev?.bindings ?? []).filter((item) => item.platform !== platform)
                    })
                )
            }
        }
    })

    return { bind, updateConfig, sendTest, unbind, invalidate }
}
