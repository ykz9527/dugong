import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
    BatchMergeTasksRequest,
    BatchMergeTasksResponse,
    DequeueTaskRequest,
    TaskQueuePulseResponse
} from '@hapi/protocol/apiTypes'
import { readableError, type ApiClient } from '@/api/client'
import { useActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import { queryKeys } from '@/lib/query-keys'

export function useTaskQueuePulse(api: ApiClient | null): {
    pulse: TaskQueuePulseResponse | null
    isLoading: boolean
    error: string | null
    refetch: () => Promise<unknown>
} {
    const workspaceUserId = useActiveWorkspaceUserId()
    const query = useQuery({
        queryKey: queryKeys.taskQueuePulse(workspaceUserId),
        queryFn: async () => {
            if (!api || typeof api.getTaskQueuePulse !== 'function') {
                return null
            }
            return await api.getTaskQueuePulse(workspaceUserId)
        },
        enabled: Boolean(api && typeof api.getTaskQueuePulse === 'function'),
        staleTime: 10_000,
        refetchOnWindowFocus: false
    })

    return {
        pulse: query.data ?? null,
        isLoading: query.isLoading,
        error: query.error ? readableError(query.error) : null,
        refetch: query.refetch
    }
}

export function useDequeueTask(api: ApiClient | null) {
    const queryClient = useQueryClient()
    const mutation = useMutation({
        mutationFn: async (input: { taskId: string; body?: DequeueTaskRequest }) => {
            if (!api || typeof api.dequeueTask !== 'function') {
                throw new Error('API unavailable')
            }
            return await api.dequeueTask(input.taskId, input.body)
        },
        onSettled: () => {
            void queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
            void queryClient.invalidateQueries({ queryKey: queryKeys.taskQueuePulseAll })
        }
    })

    return {
        dequeue: mutation.mutateAsync,
        pendingTaskId: mutation.isPending ? mutation.variables?.taskId ?? null : null,
        isPending: mutation.isPending,
        error: mutation.error ? readableError(mutation.error) : null
    }
}

export function useBatchMergeTasks(api: ApiClient | null, workspaceUserId?: string | null) {
    const queryClient = useQueryClient()
    const mutation = useMutation<BatchMergeTasksResponse, unknown, BatchMergeTasksRequest>({
        mutationFn: async (body: BatchMergeTasksRequest) => {
            if (!api || typeof api.batchMergeTasks !== 'function') {
                throw new Error('API unavailable')
            }
            return await api.batchMergeTasks(body)
        },
        onSettled: () => {
            void queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
            void queryClient.invalidateQueries({ queryKey: queryKeys.taskQueuePulseAll })
            if (workspaceUserId) {
                void queryClient.invalidateQueries({ queryKey: queryKeys.assistantProposals(workspaceUserId) })
            }
        }
    })

    return {
        batchMerge: mutation.mutateAsync,
        isPending: mutation.isPending,
        error: mutation.error ? readableError(mutation.error) : null
    }
}
