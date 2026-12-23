import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { DEPLOY_RUN_ACTIVE, type AddBugReportEventRequest, type BugReport, type BugReportListResponse, type CreateBugReportRequest, type DeployBugReportRequest, type DeployRunListResponse, type ReplyBugReportRequest, type StartBugReportTaskRequest, type UpdateBugReportTriageRequest } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'

export function useBugReportList(api: ApiClient | null, workspaceUserId: string | null, scope: 'mine' | 'all') {
    return useQuery<BugReportListResponse>({
        queryKey: queryKeys.bugReportList(scope, workspaceUserId),
        queryFn: async () => {
            if (!api?.getBugReports) throw new Error('API unavailable')
            return await api.getBugReports({ workspaceUserId, all: scope === 'all' })
        },
        enabled: Boolean(api?.getBugReports),
        refetchOnWindowFocus: true
    })
}

export function useBugReport(api: ApiClient | null, id: string | null, workspaceUserId: string | null) {
    return useQuery<BugReport>({
        queryKey: queryKeys.bugReport(id ?? '', workspaceUserId),
        queryFn: async () => {
            if (!api?.getBugReport || !id) throw new Error('API unavailable')
            return (await api.getBugReport(id, workspaceUserId)).report
        },
        enabled: Boolean(api?.getBugReport && id)
    })
}

export function useCreateBugReport(api: ApiClient | null) {
    const queryClient = useQueryClient()
    return useMutation({
        mutationFn: async (payload: CreateBugReportRequest) => {
            if (!api) throw new Error('API unavailable')
            return (await api.createBugReport(payload)).report
        },
        onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.bugReports })
    })
}

export function useAddBugReportEvent(api: ApiClient | null, id: string) {
    const queryClient = useQueryClient()
    return useMutation({
        mutationFn: async (payload: AddBugReportEventRequest) => {
            if (!api) throw new Error('API unavailable')
            return (await api.addBugReportEvent(id, payload)).report
        },
        onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.bugReports })
    })
}

export function useReplyToBugReport(api: ApiClient | null, id: string) {
    const queryClient = useQueryClient()
    return useMutation({
        mutationFn: async (payload: ReplyBugReportRequest) => {
            if (!api) throw new Error('API unavailable')
            return (await api.replyToBugReport(id, payload)).report
        },
        onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.bugReports })
    })
}

export function useUpdateBugReportTriage(api: ApiClient | null, id: string) {
    const queryClient = useQueryClient()
    return useMutation({
        mutationFn: async (payload: UpdateBugReportTriageRequest) => {
            if (!api) throw new Error('API unavailable')
            return (await api.updateBugReportTriage(id, payload)).report
        },
        onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.bugReports })
    })
}

export function useStartBugReportTask(api: ApiClient | null, id: string) {
    const queryClient = useQueryClient()
    return useMutation({
        mutationFn: async (payload: StartBugReportTaskRequest) => {
            if (!api) throw new Error('API unavailable')
            return (await api.startBugReportTask(id, payload)).report
        },
        onSuccess: () => {
            void queryClient.invalidateQueries({ queryKey: queryKeys.bugReports })
            void queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
            void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
        }
    })
}

export function useDeployBugReport(api: ApiClient | null, id: string) {
    const queryClient = useQueryClient()
    return useMutation({
        mutationFn: async (payload: DeployBugReportRequest) => {
            if (!api) throw new Error('API unavailable')
            return await api.deployBugReport(id, payload)
        },
        onSettled: () => void queryClient.invalidateQueries({ queryKey: queryKeys.bugReports })
    })
}

/** Admins only. Polls while a run is moving: the deploy process writes its steps as it goes. */
export function useDeployRuns(api: ApiClient | null, workspaceUserId: string | null) {
    return useQuery<DeployRunListResponse>({
        queryKey: queryKeys.deployRuns(workspaceUserId),
        queryFn: async () => {
            if (!api?.getDeployRuns) throw new Error('API unavailable')
            return await api.getDeployRuns(workspaceUserId)
        },
        enabled: Boolean(api?.getDeployRuns),
        refetchOnWindowFocus: true,
        refetchInterval: (query) => query.state.data?.runs.some((run) => DEPLOY_RUN_ACTIVE.includes(run.status)) ? 5000 : false
    })
}

export function useDeployAction(api: ApiClient | null, workspaceUserId: string | null) {
    const queryClient = useQueryClient()
    return useMutation({
        mutationFn: async (action: { kind: 'check' } | { kind: 'confirm'; runId: string; force?: boolean } | { kind: 'cancel' | 'dismiss' | 'retry'; runId: string }) => {
            if (!api) throw new Error('API unavailable')
            return (await api.deployAction(action, workspaceUserId)).run
        },
        onSettled: () => void queryClient.invalidateQueries({ queryKey: queryKeys.bugReports })
    })
}

export function useInvestigateDeployFailure(api: ApiClient | null, workspaceUserId: string | null) {
    const queryClient = useQueryClient()
    return useMutation({
        mutationFn: async (runId: string) => {
            if (!api?.investigateDeployFailure) throw new Error('API unavailable')
            return await api.investigateDeployFailure(runId, workspaceUserId)
        },
        onSuccess: () => {
            void queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
            void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
            void queryClient.invalidateQueries({ queryKey: queryKeys.bugReports })
        }
    })
}
