import { recordFetchFailure } from '@/lib/errorRing'
import type {
    AttachmentMetadata,
    AbortChunkedUploadResponse,
    AuthResponse,
    InitChunkedUploadRequest,
    InitChunkedUploadResponse,
    UploadChunkResponse,
    CodexLocalSessionsResponse,
    CodexDuplicateSessionsResponse,
    CodexMergeDuplicateSessionsResponse,
    CodexDesktopScriptResponse,
    CodexDesktopSyncRequest,
    CodexDesktopStatusResponse,
    CodexArchiveSessionResponse,
    DecryptedMessage,
    CodexCollaborationMode,
    CopilotAgentMode,
    FileSearchResponse,
    MachinesResponse,
    MessagesResponse,
    UserTurnsResponse,
    PermissionMode,
    ClaudeImportSessionsResponse,
    ClaudeLocalSessionsResponse,
    AgyLocalSessionsResponse,
    AgyImportSessionsResponse,
    PiImportSessionsResponse,
    PiLocalSessionsResponse,
    PushSubscriptionPayload,
    PushUnsubscribePayload,
    PushVapidPublicKeyResponse,
    SlashCommandsResponse,
    SkillsResponse,
    SpawnResponse,
    VisibilityPayload,
    HapiSessionExportResponse,
    HubHealthResponse,
    SessionHandoffRequest,
    SessionHandoffResponse,
    SessionResponse,
    SessionTitleSuggestionResponse,
    SessionsResponse
} from '@/types/api'
import type {
    AgyModelsResponse,
    ClaudeModelsResponse,
    CodexModelsResponse,
    CreateSkillRepoRequest,
    CursorMigrateOutcome,
    SkillRepoListResponse,
    SkillRepoResponse,
    UpdateSkillRepoRequest,
    CursorMigrateToAcpRequest,
    CursorChatStoreStatus,
    CursorModelsResponse,
    DeleteUploadResponse,
    DiscoverWorkspaceReposResponse,
    FileReadResponse,
    GardenerDiscoverReposResponse,
    GitCommandResponse,
    GrokModelsResponse,
    CopilotModelsResponse,
    GrokReasoningEffortResponse,
    ListDirectoryResponse,
    MachineCreateDirectoryResponse,
    MachineListDirectoryResponse,
    MachinePathsExistsResponse,
    MachineWorktreeCleanupResponse,
    MachineWorktreesResponse,
    OpencodeModelsResponse,
    OpencodeReasoningEffortResponse,
    PiModelsResponse,
    QueuedStateResponse,
    ReopenSessionResponse,
    SqliteStorageUsageResponse,
    HubSettingsResponse,
    UpdateHubSettingsRequest,
    UsageMutedSignInsResponse,
    UsageQuotasResponse,
    DispatchInsightsResponse,
    UsageSummaryResponse,
    UploadFileResponse,
    AcceptTaskHandoffRequest,
    AcceptTaskHandoffResponse,
    AdoptTaskRequest,
    BatchMergeTasksRequest,
    BatchMergeTasksResponse,
    CreateTaskRequest,
    DequeueTaskRequest,
    FinishTaskWorktreeRequest,
    MergeTaskPullRequest,
    MergeTaskPullRequestResponse,
    MoveTaskRequest,
    TaskDetailResponse,
    TaskListResponse,
    TaskQueuePulseResponse,
    UpdateTaskRequest,
    WorktreeCommitsResponse,
    CreateWorkspaceUserRequest,
    UpdateWorkspaceUserPreferencesRequest,
    UpdateWorkspaceUserRequest,
    WorkspaceUserListResponse,
    WorkspaceUserPreferencesResponse,
    WorkspaceUserResponse
} from '@hapi/protocol/apiTypes'
import type {
    AdminCreateUserRequest,
    AdminResetPasswordRequest,
    AdminUpdateUserRequest,
    AdminUserListResponse,
    AdminUserMutationResponse,
    AuthActivateInspectResponse,
    AuthActivateRequest,
    AuthBootstrapCompleteRequest,
    AuthBootstrapInspectResponse,
    AuthChangePasswordRequest,
    AuthMeResponse,
    AuthPasswordLoginRequest,
    AuthStatusResponse,
    CreateTaskGoalRequest,
    TaskGoal,
    TaskGoalListResponse,
    WorkGraphEventsResponse,
} from '@hapi/protocol'
import type {
    AddBugReportEventRequest,
    AgentFlavor,
    ApplyCorrectionRequest,
    ApplyCorrectionResponse,
    AutoMemoryCorrectionRequest,
    AutoMemoryCorrectionResponse,
    AutoSavedMemorySummary,
    BugReportListResponse,
    BugReportResponse,
    DeployInvestigateResponse,
    DeployRunListResponse,
    DeployRunResponse,
    CreateBugReportRequest,
    DeployBugReportRequest,
    DeployBugReportResponse,
    MessageDeliveryMode,
    ReplyBugReportRequest,
    StartBugReportTaskRequest,
    SuggestCorrectionRequest,
    SuggestCorrectionResponse,
    UpdateBugReportTriageRequest,
    Task,
    TaskAutoReview,
    TaskColumn,
    TaskDeliveredMemoriesResponse,
    TaskHandoff,
    TaskHandoffListResponse,
    TaskPullRequest,
    TaskRun,
    TaskSchedule,
    TaskScheduleInput,
    TaskScheduleSlot,
    GardenerConfig,
    GardenerCreateConfigRequest,
    GardenerListResponse,
    GardenerRunResponse,
    GardenerSpawnCardResponse,
    GardenerUpdateConfigRequest,
    TaskTrigger,
    TaskTriggerCreateRequest,
    TaskTriggerListResponse,
    TaskTriggerPollResponse,
    TaskTriggerUpdateRequest,
    TrustSummaryResponse,
    TrustWindow
} from '@hapi/protocol'
import type {
    AnswerAssistantQuestionResponse,
    ApproveAssistantProposalResponse,
    AssistantGrantListResponse,
    AssistantProposalListResponse,
    AssistantProposalStatus,
    AssistantQuestionListResponse,
    AssistantMemoryListResponse,
    AssistantMemoryResponse,
    AssistantMemoryUndoResponse,
    AssistantSessionResponse,
    CreateAssistantMemoryRequest,
    OpenAssistantSessionRequest,
    OpenAssistantSessionResponse,
    RejectAssistantProposalResponse,
    SendAssistantMessageRequest,
    SendAssistantMessageResponse,
    SetAssistantAgentRequest,
    SetAssistantMachineRequest,
    UndoAssistantMemoryRequest,
    UpdateAssistantMemoryRequest,
    AssistantChannelBindingResponse,
    AssistantChannelBindingsResponse,
    AssistantChannelPlatform,
    AssistantChannelTestMessageResponse,
    BindAssistantChannelRequest,
    UpdateAssistantChannelConfigRequest,
    UpdateWeixinConfigRequest,
    WeixinBindingResponse,
    WeixinLoginStartResponse,
    WeixinLoginStatusResponse,
    WeixinTestMessageResponse
} from '@hapi/protocol'
import type { CancelMessageResponse, SteerQueuedMessageResponse } from '@hapi/protocol/schemas'
import type { TranscriptionMode, TranscriptionProvider, TranscriptionProviderInfo } from '@hapi/protocol/voice'

export type TaskWorktreeTeardown =
    | { outcome: 'removed'; branch: 'deleted' | 'kept-unmerged' | 'not-found' | 'failed' | 'skipped' }
    | { outcome: 'dirty'; changedFiles: number }
    | { outcome: 'not-a-worktree' }
    | { outcome: 'skipped'; reason: 'no-worktree' | 'no-machine' | 'machine-offline' | 'unsupported-runner' }
    | { outcome: 'error'; message: string }

/** What became of the agent session behind a deleted or archived task. */
export type TaskSessionOutcome = 'none' | 'stopped' | 'already-gone' | 'still-alive' | 'failed'

export type TaskDeleteResponse = {
    deleted: true
    worktree: TaskWorktreeTeardown
    session?: TaskSessionOutcome
}

export type TaskArchiveResponse = {
    task: Task
    worktree: TaskWorktreeTeardown
    session: TaskSessionOutcome
}

/** `start` is set when the task was created with `start: true`; a failed
 *  start still answers 201 with the task, and says why here. */
export type CreateTaskResponse = {
    task: Task
    start?: { outcome: string; runId?: string; sessionId?: string; message?: string }
}

export type RetryIndeterminateMessageResponse =
    | { status: 'retried' | 'already-queued' | 'retry-unavailable'; localId: string | null }
    | { status: 'invoked'; message: DecryptedMessage }
    | { status: 'not-found' }

export type ProviderCredentialSource = 'env' | 'settings' | 'none'

export interface MaskedCredentialStatus {
    configured: boolean
    source: ProviderCredentialSource
    hint: string | null
    editable: boolean
}

export interface TranscriptionCredentialStatus {
    openai: MaskedCredentialStatus
    elevenlabs: MaskedCredentialStatus
    deepgram: MaskedCredentialStatus
    groq: MaskedCredentialStatus
    openaiCompatible: {
        configured: boolean
        source: ProviderCredentialSource
        baseUrl: string | null
        model: string | null
        baseUrlEditable: boolean
        modelEditable: boolean
        apiKey: MaskedCredentialStatus
    }
    voiceBackends: {
        elevenlabs: MaskedCredentialStatus
        geminiLive: MaskedCredentialStatus
        qwenRealtime: MaskedCredentialStatus
    }
}

export interface TranscriptionCredentialsUpdate {
    openai?: string | null
    elevenlabs?: string | null
    deepgram?: string | null
    groq?: string | null
    openaiCompatible?: {
        baseUrl?: string | null
        model?: string | null
        apiKey?: string | null
    }
    geminiLive?: string | null
    qwenRealtime?: string | null
}

type ApiClientOptions = {
    baseUrl?: string
    getToken?: () => string | null
    onUnauthorized?: () => Promise<string | null>
}

type ErrorPayload = {
    error?: unknown
    code?: unknown
}

function parseErrorCode(bodyText: string): string | undefined {
    try {
        const parsed = JSON.parse(bodyText) as ErrorPayload
        if (typeof parsed.code === 'string') return parsed.code
        if (typeof parsed.error === 'string') return parsed.error
        return undefined
    } catch {
        return undefined
    }
}

export class ApiError extends Error {
    status: number
    code?: string
    body?: string

    constructor(message: string, status: number, code?: string, body?: string) {
        super(message)
        this.name = 'ApiError'
        this.status = status
        this.code = code
        this.body = body
    }
}

/**
 * The hub's own words, not the HTTP envelope around them.
 *
 * `ApiError.message` is "HTTP 409 Conflict: {json}"; the `error` field of that
 * JSON is what the operator can act on.
 */
export function readableError(cause: unknown): string {
    if (cause instanceof ApiError && cause.body) {
        try {
            const parsed = JSON.parse(cause.body) as { error?: unknown }
            if (typeof parsed.error === 'string' && parsed.error) return parsed.error
        } catch {
            // Not JSON; fall through to the message.
        }
    }
    return cause instanceof Error ? cause.message : String(cause)
}

export class ApiClient {
    private token: string
    private readonly baseUrl: string | null
    private readonly getToken: (() => string | null) | null
    private readonly onUnauthorized: (() => Promise<string | null>) | null

    constructor(token: string, options?: ApiClientOptions) {
        this.token = token
        this.baseUrl = options?.baseUrl ?? null
        this.getToken = options?.getToken ?? null
        this.onUnauthorized = options?.onUnauthorized ?? null
    }

    /**
     * Which hub and namespace this client talks to, for data kept across
     * page loads. The namespace comes from the JWT (`ns`), so a token for
     * another namespace never sees this one's cached lists.
     */
    cacheScope(): string {
        let namespace = ''
        try {
            const payload = this.token.split('.')[1] ?? ''
            const json = globalThis.atob(payload.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(payload.length / 4) * 4, '='))
            const ns = (JSON.parse(json) as { ns?: unknown }).ns
            namespace = typeof ns === 'string' ? ns : ''
        } catch {
            // Not a JWT (tests): one shared scope.
        }
        return `${this.baseUrl ?? ''}::${namespace}`
    }

    private buildUrl(path: string): string {
        if (!this.baseUrl) {
            return path
        }
        try {
            return new URL(path, this.baseUrl).toString()
        } catch {
            return path
        }
    }

    private async request<T>(
        path: string,
        init?: RequestInit,
        attempt: number = 0,
        overrideToken?: string | null
    ): Promise<T> {
        const headers = new Headers(init?.headers)
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = overrideToken !== undefined
            ? (overrideToken ?? (liveToken ?? this.token))
            : (liveToken ?? this.token)
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        if (init?.body !== undefined && !(init.body instanceof FormData) && !headers.has('content-type')) {
            headers.set('content-type', 'application/json')
        }

        const url = this.buildUrl(path)
        const method = init?.method ?? 'GET'
        const startedAt = performance.now()
        let res: Response
        try {
            res = await fetch(url, {
                ...init,
                headers
            })
        } catch (error) {
            recordFetchFailure(method, url, null, performance.now() - startedAt, error instanceof Error ? error.message : String(error))
            throw error
        }
        if (!res.ok) {
            recordFetchFailure(method, url, res.status, performance.now() - startedAt)
        }

        if (res.status === 401) {
            if (attempt === 0 && this.onUnauthorized) {
                const refreshed = await this.onUnauthorized()
                if (refreshed) {
                    this.token = refreshed
                    return await this.request<T>(path, init, attempt + 1, refreshed)
                }
            }
            throw new Error('Session expired. Please sign in again.')
        }

        if (!res.ok) {
            const body = await res.text().catch(() => '')
            const code = parseErrorCode(body)
            throw new ApiError(
                `HTTP ${res.status} ${res.statusText}: ${body}`,
                res.status,
                code,
                body || undefined
            )
        }

        // No Content / Reset Content carry no body; `res.json()` would throw on
        // them. Callers of such endpoints type `T` as void.
        if (res.status === 204 || res.status === 205) {
            return undefined as T
        }

        return await res.json() as T
    }

    async getAuthStatus(): Promise<AuthStatusResponse> {
        const res = await fetch(this.buildUrl('/api/auth/status'), { method: 'GET' })
        if (!res.ok) {
            const body = await res.text().catch(() => '')
            throw new ApiError(`HTTP ${res.status}`, res.status, parseErrorCode(body), body || undefined)
        }
        return await res.json() as AuthStatusResponse
    }

    async loginWithPassword(payload: AuthPasswordLoginRequest): Promise<AuthResponse> {
        const res = await fetch(this.buildUrl('/api/auth/login'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload)
        })
        if (!res.ok) {
            const body = await res.text().catch(() => '')
            const code = parseErrorCode(body)
            let msg = `Auth failed: HTTP ${res.status}`
            try {
                const parsed = JSON.parse(body) as { error?: string }
                if (parsed.error) msg = parsed.error
            } catch { /* ignore */ }
            throw new ApiError(msg, res.status, code, body || undefined)
        }
        return await res.json() as AuthResponse
    }

    async bootstrapInspect(accessToken: string): Promise<AuthBootstrapInspectResponse> {
        const res = await fetch(this.buildUrl('/api/auth/bootstrap/inspect'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ accessToken })
        })
        if (!res.ok) {
            const body = await res.text().catch(() => '')
            let msg = `HTTP ${res.status}`
            try {
                const parsed = JSON.parse(body) as { error?: string }
                if (parsed.error) msg = parsed.error
            } catch { /* ignore */ }
            throw new ApiError(msg, res.status, parseErrorCode(body), body || undefined)
        }
        return await res.json() as AuthBootstrapInspectResponse
    }

    async bootstrapComplete(payload: AuthBootstrapCompleteRequest): Promise<AuthResponse> {
        const res = await fetch(this.buildUrl('/api/auth/bootstrap/complete'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload)
        })
        if (!res.ok) {
            const body = await res.text().catch(() => '')
            let msg = `HTTP ${res.status}`
            try {
                const parsed = JSON.parse(body) as { error?: string }
                if (parsed.error) msg = parsed.error
            } catch { /* ignore */ }
            throw new ApiError(msg, res.status, parseErrorCode(body), body || undefined)
        }
        return await res.json() as AuthResponse
    }

    async inspectActivationToken(token: string): Promise<AuthActivateInspectResponse> {
        const res = await fetch(this.buildUrl(`/api/auth/activate/inspect?token=${encodeURIComponent(token)}`), {
            method: 'GET'
        })
        if (!res.ok) {
            const body = await res.text().catch(() => '')
            let msg = `HTTP ${res.status}`
            try {
                const parsed = JSON.parse(body) as { error?: string }
                if (parsed.error) msg = parsed.error
            } catch { /* ignore */ }
            throw new ApiError(msg, res.status, parseErrorCode(body), body || undefined)
        }
        return await res.json() as AuthActivateInspectResponse
    }

    async activateAccount(payload: AuthActivateRequest): Promise<AuthResponse> {
        const res = await fetch(this.buildUrl('/api/auth/activate'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload)
        })
        if (!res.ok) {
            const body = await res.text().catch(() => '')
            let msg = `HTTP ${res.status}`
            try {
                const parsed = JSON.parse(body) as { error?: string }
                if (parsed.error) msg = parsed.error
            } catch { /* ignore */ }
            throw new ApiError(msg, res.status, parseErrorCode(body), body || undefined)
        }
        return await res.json() as AuthResponse
    }

    async getAuthMe(): Promise<AuthMeResponse> {
        return await this.request<AuthMeResponse>('/api/auth/me')
    }

    async logout(): Promise<{ ok: true }> {
        return await this.request<{ ok: true }>('/api/auth/logout', { method: 'POST' })
    }

    async changePassword(payload: AuthChangePasswordRequest): Promise<AuthMeResponse> {
        return await this.request<AuthMeResponse>('/api/auth/change-password', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async listAdminUsers(): Promise<AdminUserListResponse> {
        return await this.request<AdminUserListResponse>('/api/admin/users')
    }

    async createAdminUser(payload: AdminCreateUserRequest): Promise<AdminUserMutationResponse> {
        return await this.request<AdminUserMutationResponse>('/api/admin/users', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async updateAdminUser(id: string, payload: AdminUpdateUserRequest): Promise<AdminUserMutationResponse> {
        return await this.request<AdminUserMutationResponse>(`/api/admin/users/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify(payload)
        })
    }

    async resetAdminUserPassword(id: string, payload: AdminResetPasswordRequest): Promise<AdminUserMutationResponse> {
        return await this.request<AdminUserMutationResponse>(`/api/admin/users/${encodeURIComponent(id)}/reset-password`, {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async revokeAdminUserSessions(id: string): Promise<{ ok: true; revoked: number }> {
        return await this.request<{ ok: true; revoked: number }>(`/api/admin/users/${encodeURIComponent(id)}/revoke-sessions`, {
            method: 'POST'
        })
    }

    async deleteAdminUser(id: string): Promise<{ ok: true }> {
        return await this.request<{ ok: true }>(`/api/admin/users/${encodeURIComponent(id)}`, {
            method: 'DELETE'
        })
    }

    async authenticate(auth: { initData: string } | { accessToken: string } | { username: string; password: string }): Promise<AuthResponse> {
        const res = await fetch(this.buildUrl('/api/auth'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(auth)
        })

        if (!res.ok) {
            const body = await res.text().catch(() => '')
            const code = parseErrorCode(body)
            const detail = body ? `: ${body}` : ''
            throw new ApiError(`Auth failed: HTTP ${res.status} ${res.statusText}${detail}`, res.status, code, body || undefined)
        }

        return await res.json() as AuthResponse
    }

    async bind(auth: { initData: string; accessToken: string } | { initData: string; username: string; password: string }): Promise<AuthResponse> {
        const res = await fetch(this.buildUrl('/api/bind'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(auth)
        })

        if (!res.ok) {
            const body = await res.text().catch(() => '')
            const code = parseErrorCode(body)
            const detail = body ? `: ${body}` : ''
            throw new ApiError(`Bind failed: HTTP ${res.status} ${res.statusText}${detail}`, res.status, code, body || undefined)
        }

        return await res.json() as AuthResponse
    }

    async getSessions(options?: { workspaceUserId?: string | null }): Promise<SessionsResponse> {
        const query = options?.workspaceUserId
            ? `?workspaceUser=${encodeURIComponent(options.workspaceUserId)}`
            : ''
        return await this.request<SessionsResponse>(`/api/sessions${query}`)
    }

    async getWorkspaceUsers(): Promise<WorkspaceUserListResponse> {
        return await this.request<WorkspaceUserListResponse>('/api/workspace-users')
    }

    async createWorkspaceUser(payload: CreateWorkspaceUserRequest): Promise<WorkspaceUserResponse> {
        return await this.request<WorkspaceUserResponse>('/api/workspace-users', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async updateWorkspaceUser(id: string, payload: UpdateWorkspaceUserRequest): Promise<WorkspaceUserResponse> {
        return await this.request<WorkspaceUserResponse>(`/api/workspace-users/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify(payload)
        })
    }

    async deleteWorkspaceUser(id: string): Promise<void> {
        await this.request(`/api/workspace-users/${encodeURIComponent(id)}`, { method: 'DELETE' })
    }

    async getWorkspaceUserPreferences(id: string): Promise<WorkspaceUserPreferencesResponse> {
        return await this.request<WorkspaceUserPreferencesResponse>(
            `/api/workspace-users/${encodeURIComponent(id)}/preferences`
        )
    }

    async updateWorkspaceUserPreferences(
        id: string,
        payload: UpdateWorkspaceUserPreferencesRequest
    ): Promise<WorkspaceUserPreferencesResponse> {
        return await this.request<WorkspaceUserPreferencesResponse>(
            `/api/workspace-users/${encodeURIComponent(id)}/preferences`,
            {
                method: 'PATCH',
                body: JSON.stringify(payload)
            }
        )
    }

    // --- Task assistant: one conversation per workspace user ------------

    async getAssistantSession(workspaceUserId: string): Promise<AssistantSessionResponse> {
        return await this.request<AssistantSessionResponse>(
            `/api/assistant/session?workspaceUser=${encodeURIComponent(workspaceUserId)}`
        )
    }

    async setAssistantAgent(payload: SetAssistantAgentRequest): Promise<AssistantSessionResponse> {
        return await this.request<AssistantSessionResponse>('/api/assistant/agent', {
            method: 'PUT',
            body: JSON.stringify(payload)
        })
    }

    async setAssistantMachine(payload: SetAssistantMachineRequest): Promise<AssistantSessionResponse> {
        return await this.request<AssistantSessionResponse>('/api/assistant/machine', {
            method: 'PUT',
            body: JSON.stringify(payload)
        })
    }

    async openAssistantSession(payload: OpenAssistantSessionRequest): Promise<OpenAssistantSessionResponse> {
        return await this.request<OpenAssistantSessionResponse>('/api/assistant/session', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async sendAssistantMessage(payload: SendAssistantMessageRequest): Promise<SendAssistantMessageResponse> {
        return await this.request<SendAssistantMessageResponse>('/api/assistant/messages', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async getAssistantMemories(workspaceUserId: string): Promise<AssistantMemoryListResponse> {
        return await this.request<AssistantMemoryListResponse>(
            `/api/assistant/memories?workspaceUser=${encodeURIComponent(workspaceUserId)}`
        )
    }

    async createAssistantMemory(payload: CreateAssistantMemoryRequest): Promise<AssistantMemoryResponse> {
        return await this.request<AssistantMemoryResponse>('/api/assistant/memories', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async updateAssistantMemory(id: string, payload: UpdateAssistantMemoryRequest): Promise<AssistantMemoryResponse> {
        return await this.request<AssistantMemoryResponse>(`/api/assistant/memories/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify(payload)
        })
    }

    async deleteAssistantMemory(id: string): Promise<void> {
        await this.request(`/api/assistant/memories/${encodeURIComponent(id)}`, { method: 'DELETE' })
    }

    async undoAssistantMemory(id: string, payload: UndoAssistantMemoryRequest = {}): Promise<AssistantMemoryUndoResponse> {
        return await this.request<AssistantMemoryUndoResponse>(
            `/api/assistant/memories/${encodeURIComponent(id)}/undo`,
            { method: 'POST', body: JSON.stringify(payload) }
        )
    }

    async getAssistantGrants(workspaceUserId: string): Promise<AssistantGrantListResponse> {
        return await this.request<AssistantGrantListResponse>(
            `/api/assistant/grants?workspaceUser=${encodeURIComponent(workspaceUserId)}`
        )
    }

    async revokeAssistantGrant(workspaceUserId: string, grantId: string): Promise<void> {
        await this.request(
            `/api/assistant/grants/${encodeURIComponent(grantId)}?workspaceUser=${encodeURIComponent(workspaceUserId)}`,
            { method: 'DELETE' }
        )
    }

    async getAssistantQuestions(workspaceUserId: string): Promise<AssistantQuestionListResponse> {
        return await this.request<AssistantQuestionListResponse>(
            `/api/assistant/questions?workspaceUser=${encodeURIComponent(workspaceUserId)}`
        )
    }

    async answerAssistantQuestion(id: string, answer: string): Promise<AnswerAssistantQuestionResponse> {
        return await this.request<AnswerAssistantQuestionResponse>(
            `/api/assistant/questions/${encodeURIComponent(id)}/answer`,
            { method: 'POST', body: JSON.stringify({ answer }) }
        )
    }

    async getAssistantProposals(
        workspaceUserId: string,
        options?: { status?: AssistantProposalStatus | 'all'; limit?: number }
    ): Promise<AssistantProposalListResponse> {
        const params = new URLSearchParams({ workspaceUser: workspaceUserId })
        if (options?.status) params.set('status', options.status)
        if (options?.limit !== undefined) params.set('limit', String(options.limit))
        return await this.request<AssistantProposalListResponse>(`/api/assistant/proposals?${params.toString()}`)
    }

    async approveAssistantProposal(id: string): Promise<ApproveAssistantProposalResponse> {
        return await this.request<ApproveAssistantProposalResponse>(
            `/api/assistant/proposals/${encodeURIComponent(id)}/approve`,
            { method: 'POST' }
        )
    }

    async rejectAssistantProposal(id: string, note?: string): Promise<RejectAssistantProposalResponse> {
        return await this.request<RejectAssistantProposalResponse>(
            `/api/assistant/proposals/${encodeURIComponent(id)}/reject`,
            { method: 'POST', body: JSON.stringify(note ? { note } : {}) }
        )
    }

    async getHealth(): Promise<HubHealthResponse> {
        return await this.request<HubHealthResponse>('/health')
    }

    async getPushVapidPublicKey(): Promise<PushVapidPublicKeyResponse> {
        return await this.request<PushVapidPublicKeyResponse>('/api/push/vapid-public-key')
    }

    async subscribePushNotifications(payload: PushSubscriptionPayload): Promise<void> {
        await this.request('/api/push/subscribe', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async syncCodexSession(payload?: CodexDesktopSyncRequest): Promise<CodexDesktopScriptResponse> {
        // 中文注释：当前按钮语义已改为“从 Codex 导入到 Hapi”；这里提交的是本地 transcript 对应的 Codex thread ID 列表。
        return await this.request<CodexDesktopScriptResponse>('/api/codex/sync-session', {
            method: 'POST',
            ...(payload ? { body: JSON.stringify(payload) } : {})
        })
    }

    async getCodexSessions(cwd?: string | null, machineId?: string | null, workspaceUserId?: string | null): Promise<CodexLocalSessionsResponse> {
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        // Only that user's directories; see the hub's listing route.
        if (workspaceUserId) params.set('workspaceUser', workspaceUserId)
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<CodexLocalSessionsResponse>(`/api/codex/sessions${query}`)
    }

    async getPiSessions(cwd?: string | null, machineId?: string | null): Promise<PiLocalSessionsResponse> {
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<PiLocalSessionsResponse>(`/api/pi/sessions${query}`)
    }

    async importPiSessions(payload: { sessionIds: string[]; cwd?: string | null; machineId?: string | null }): Promise<PiImportSessionsResponse> {
        return await this.request<PiImportSessionsResponse>('/api/pi/import-sessions', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async getClaudeSessions(cwd?: string | null, machineId?: string | null, workspaceUserId?: string | null): Promise<ClaudeLocalSessionsResponse> {
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        // Only that user's directories; see the hub's listing route.
        if (workspaceUserId) params.set('workspaceUser', workspaceUserId)
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<ClaudeLocalSessionsResponse>(`/api/claude/sessions${query}`)
    }

    async importClaudeSessions(payload: {
        sessionIds: string[]
        cwd?: string | null
        machineId?: string | null
        permissionMode?: PermissionMode
        /** The operator confirmed the session is closed. */
        force?: boolean
    }): Promise<ClaudeImportSessionsResponse> {
        return await this.request<ClaudeImportSessionsResponse>('/api/claude/import-sessions', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async getAgySessions(machineId?: string | null, workspaceUserId?: string | null): Promise<AgyLocalSessionsResponse> {
        const params = new URLSearchParams()
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        if (workspaceUserId) params.set('workspaceUser', workspaceUserId)
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<AgyLocalSessionsResponse>(`/api/agy/sessions${query}`)
    }

    async importAgySessions(payload: {
        sessionIds: string[]
        machineId?: string | null
        permissionMode?: PermissionMode
        /** The operator confirmed the session is closed. */
        force?: boolean
    }): Promise<AgyImportSessionsResponse> {
        return await this.request<AgyImportSessionsResponse>('/api/agy/import-sessions', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async archiveCodexSession(sessionId: string, machineId?: string | null): Promise<CodexArchiveSessionResponse> {
        return await this.request<CodexArchiveSessionResponse>('/api/codex/archive-session', {
            method: 'POST',
            body: JSON.stringify({ sessionId, machineId: machineId ?? undefined })
        })
    }

    async getCodexDesktopStatus(): Promise<CodexDesktopStatusResponse> {
        return await this.request<CodexDesktopStatusResponse>('/api/codex/status')
    }

    async getCodexDuplicateSessions(payload: CodexDesktopSyncRequest): Promise<CodexDuplicateSessionsResponse> {
        // 中文注释：重复会话检测只传本次用户勾选导入的 codexSessionId，避免把未选中的历史会话也纳入提示。
        return await this.request<CodexDuplicateSessionsResponse>('/api/codex/duplicate-sessions', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async mergeCodexDuplicateSessions(payload: CodexDesktopSyncRequest): Promise<CodexMergeDuplicateSessionsResponse> {
        // 中文注释：真正执行合并时沿用同一批选中 codexSessionId，保证检测范围与执行范围一致。
        return await this.request<CodexMergeDuplicateSessionsResponse>('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async restartCodexDesktop(): Promise<CodexDesktopScriptResponse> {
        return await this.request<CodexDesktopScriptResponse>('/api/codex/restart-desktop', {
            method: 'POST'
        })
    }

    async unsubscribePushNotifications(payload: PushUnsubscribePayload): Promise<void> {
        await this.request('/api/push/subscribe', {
            method: 'DELETE',
            body: JSON.stringify(payload)
        })
    }

    async setVisibility(payload: VisibilityPayload): Promise<void> {
        await this.request('/api/visibility', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async getSession(sessionId: string): Promise<SessionResponse> {
        return await this.request<SessionResponse>(`/api/sessions/${encodeURIComponent(sessionId)}`)
    }

    async getSessionExport(
        sessionId: string,
        options?: { force?: boolean; signal?: AbortSignal }
    ): Promise<HapiSessionExportResponse> {
        const query = options?.force ? '?force=true' : ''
        return await this.request<HapiSessionExportResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/export${query}`,
            { signal: options?.signal }
        )
    }

    async getMessages(
        sessionId: string,
        options: {
            beforeSeq?: number | null
            beforeAt?: number | null
            afterSeq?: number | null
            afterAt?: number | null
            untilSeq?: number | null
            untilAt?: number | null
            epoch?: number | null
            limit?: number
        }
    ): Promise<MessagesResponse> {
        const params = new URLSearchParams()
        if (options.beforeAt !== undefined && options.beforeAt !== null) {
            params.set('beforeAt', `${options.beforeAt}`)
        }
        if (options.beforeSeq !== undefined && options.beforeSeq !== null) {
            params.set('beforeSeq', `${options.beforeSeq}`)
        }
        if (options.afterAt !== undefined && options.afterAt !== null) {
            params.set('afterAt', `${options.afterAt}`)
        }
        if (options.afterSeq !== undefined && options.afterSeq !== null) {
            params.set('afterSeq', `${options.afterSeq}`)
        }
        if (options.untilAt !== undefined && options.untilAt !== null) {
            params.set('untilAt', `${options.untilAt}`)
        }
        if (options.untilSeq !== undefined && options.untilSeq !== null) {
            params.set('untilSeq', `${options.untilSeq}`)
        }
        if (options.epoch !== undefined && options.epoch !== null) {
            params.set('epoch', `${options.epoch}`)
        }
        if (options.limit !== undefined && options.limit !== null) {
            params.set('limit', `${options.limit}`)
        }

        const qs = params.toString()
        const url = `/api/sessions/${encodeURIComponent(sessionId)}/messages${qs ? `?${qs}` : ''}`
        return await this.request<MessagesResponse>(url)
    }

    async getGitStatus(sessionId: string): Promise<GitCommandResponse> {
        return await this.request<GitCommandResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/git-status`)
    }

    async getGitDiffNumstat(sessionId: string, staged: boolean): Promise<GitCommandResponse> {
        const params = new URLSearchParams()
        params.set('staged', staged ? 'true' : 'false')
        return await this.request<GitCommandResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/git-diff-numstat?${params.toString()}`)
    }

    async getGitDiffFile(sessionId: string, path: string, staged?: boolean): Promise<GitCommandResponse> {
        const params = new URLSearchParams()
        params.set('path', path)
        if (staged !== undefined) {
            params.set('staged', staged ? 'true' : 'false')
        }
        return await this.request<GitCommandResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/git-diff-file?${params.toString()}`)
    }

    async searchSessionFiles(sessionId: string, query: string, limit?: number): Promise<FileSearchResponse> {
        const params = new URLSearchParams()
        if (query) {
            params.set('query', query)
        }
        if (limit !== undefined) {
            params.set('limit', `${limit}`)
        }
        const qs = params.toString()
        return await this.request<FileSearchResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/files${qs ? `?${qs}` : ''}`)
    }

    async getGeneratedImageBlob(sessionId: string, imageId: string, attempt: number = 0, overrideToken?: string | null): Promise<Blob> {
        const headers = new Headers()
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = overrideToken !== undefined
            ? (overrideToken ?? (liveToken ?? this.token))
            : (liveToken ?? this.token)
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        const url = this.buildUrl(`/api/sessions/${encodeURIComponent(sessionId)}/generated-images/${encodeURIComponent(imageId)}`)
        let res = await fetch(url, { headers })
        // Hub returns ETag + immutable Cache-Control (#927). Default fetch cache stores 200
        // responses so remounts avoid RPC; on 304 the body is empty — read from cache.
        if (res.status === 304) {
            res = await fetch(url, { headers, cache: 'force-cache' })
        }
        if (res.status === 401 && attempt === 0 && this.onUnauthorized) {
            const refreshed = await this.onUnauthorized()
            if (refreshed) {
                this.token = refreshed
                return await this.getGeneratedImageBlob(sessionId, imageId, attempt + 1, refreshed)
            }
        }
        if (!res.ok) {
            throw new ApiError(`HTTP ${res.status}`, res.status, undefined, await res.text().catch(() => undefined))
        }
        return await res.blob()
    }

    async readSessionFile(sessionId: string, path: string): Promise<FileReadResponse> {
        const params = new URLSearchParams()
        params.set('path', path)
        return await this.request<FileReadResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/file?${params.toString()}`)
    }

    async listSessionDirectory(sessionId: string, path?: string): Promise<ListDirectoryResponse> {
        const params = new URLSearchParams()
        if (path) {
            params.set('path', path)
        }

        const qs = params.toString()
        return await this.request<ListDirectoryResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/directory${qs ? `?${qs}` : ''}`
        )
    }

    async uploadFile(sessionId: string, filename: string, content: string, mimeType: string): Promise<UploadFileResponse> {
        return await this.request<UploadFileResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/upload`, {
            method: 'POST',
            body: JSON.stringify({ filename, content, mimeType })
        })
    }

    async initChunkedUpload(
        sessionId: string,
        payload: InitChunkedUploadRequest,
        options?: { signal?: AbortSignal }
    ): Promise<InitChunkedUploadResponse> {
        return await this.request<InitChunkedUploadResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/uploads`, {
            method: 'POST',
            body: JSON.stringify(payload),
            signal: options?.signal
        })
    }

    async uploadFileChunk(
        sessionId: string,
        uploadId: string,
        index: number,
        chunk: Blob | ArrayBuffer | Uint8Array,
        options?: { signal?: AbortSignal }
    ): Promise<UploadChunkResponse> {
        return await this.request<UploadChunkResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/uploads/${encodeURIComponent(uploadId)}/chunk?index=${index}`,
            {
                method: 'POST',
                headers: { 'content-type': 'application/octet-stream' },
                body: chunk as BodyInit,
                signal: options?.signal
            }
        )
    }

    async finalizeChunkedUpload(
        sessionId: string,
        uploadId: string,
        options?: { signal?: AbortSignal }
    ): Promise<UploadFileResponse> {
        return await this.request<UploadFileResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/uploads/${encodeURIComponent(uploadId)}/finalize`,
            {
                method: 'POST',
                signal: options?.signal
            }
        )
    }

    async abortChunkedUpload(sessionId: string, uploadId: string): Promise<AbortChunkedUploadResponse> {
        return await this.request<AbortChunkedUploadResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/uploads/${encodeURIComponent(uploadId)}/abort`,
            {
                method: 'POST'
            }
        )
    }

    async deleteUploadFile(sessionId: string, path: string): Promise<DeleteUploadResponse> {
        return await this.request<DeleteUploadResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/upload/delete`, {
            method: 'POST',
            body: JSON.stringify({ path })
        })
    }

    async resumeSession(sessionId: string, opts?: { permissionMode?: string }): Promise<string> {
        const response = await this.request<{ sessionId: string }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/resume`,
            {
                method: 'POST',
                ...(opts?.permissionMode !== undefined && {
                    body: JSON.stringify({ permissionMode: opts.permissionMode })
                })
            }
        )
        return response.sessionId
    }

    async getCursorChatStoreStatus(sessionId: string): Promise<CursorChatStoreStatus> {
        return await this.request<CursorChatStoreStatus>(
            `/api/sessions/${encodeURIComponent(sessionId)}/cursor-chat-store`
        )
    }

    async sendMessage(
        sessionId: string,
        text: string,
        localId?: string | null,
        attachments?: AttachmentMetadata[],
        scheduledAt?: number | null,
        deliveryMode?: MessageDeliveryMode,
        signal?: AbortSignal,
    ): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
            method: 'POST',
            signal,
            body: JSON.stringify({
                text,
                localId: localId ?? undefined,
                attachments: attachments ?? undefined,
                scheduledAt: scheduledAt ?? undefined,
                deliveryMode: deliveryMode ?? undefined,
            })
        })
    }

    async getUserTurns(sessionId: string): Promise<UserTurnsResponse> {
        return await this.request<UserTurnsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/user-turns`
        )
    }

    async getQueuedState(sessionId: string, localIds: string[]): Promise<QueuedStateResponse> {
        return await this.request<QueuedStateResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/queued-state`,
            {
                method: 'POST',
                body: JSON.stringify({ localIds })
            }
        )
    }

    async cancelMessage(sessionId: string, messageId: string): Promise<CancelMessageResponse> {
        const response = await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}`,
            { method: 'DELETE' }
        )
        return response as CancelMessageResponse
    }

    async steerMessage(sessionId: string, messageId: string): Promise<SteerQueuedMessageResponse> {
        const response = await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/steer`,
            { method: 'POST' }
        )
        return response as SteerQueuedMessageResponse
    }

    async retryIndeterminateMessage(sessionId: string, messageId: string): Promise<RetryIndeterminateMessageResponse> {
        return await this.request<RetryIndeterminateMessageResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/retry`,
            { method: 'POST' }
        )
    }

    async cancelUsageLimitContinue(sessionId: string): Promise<{ ok: boolean; cancelled: boolean }> {
        return await this.request<{ ok: boolean; cancelled: boolean }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/usage-limit-continue`,
            { method: 'DELETE' }
        )
    }

    async resumeQueuedMessages(sessionId: string): Promise<{ ok: boolean; resumed: boolean; releasedCount: number }> {
        return await this.request<{ ok: boolean; resumed: boolean; releasedCount: number }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/queue/resume`,
            { method: 'POST', body: JSON.stringify({}) }
        )
    }

    async abortSession(sessionId: string): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/abort`, {
            method: 'POST',
            body: JSON.stringify({})
        })
    }

    async forkConversation(sessionId: string, messageLocalId?: string): Promise<{ sessionId: string }> {
        return await this.request<{ sessionId: string }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
            {
                method: 'POST',
                body: JSON.stringify(messageLocalId ? { messageLocalId } : {})
            }
        )
    }

    async handoffSession(sessionId: string, payload: SessionHandoffRequest): Promise<SessionHandoffResponse> {
        return await this.request<SessionHandoffResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/handoff`,
            {
                method: 'POST',
                body: JSON.stringify(payload)
            }
        )
    }

    async askSideQuestion(sessionId: string, question: string): Promise<{ answer: string }> {
        return await this.request<{ answer: string }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/btw`,
            {
                method: 'POST',
                body: JSON.stringify({ question })
            }
        )
    }

    async rewindConversation(sessionId: string, messageLocalId: string): Promise<{ success: true }> {
        return await this.request<{ success: true }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/rewind`,
            {
                method: 'POST',
                body: JSON.stringify({ messageLocalId })
            }
        )
    }

    async archiveSession(sessionId: string): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/archive`, {
            method: 'POST',
            body: JSON.stringify({})
        })
    }

    async reopenSession(sessionId: string): Promise<ReopenSessionResponse> {
        return await this.request<ReopenSessionResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/reopen`,
            { method: 'POST', body: JSON.stringify({}) }
        )
    }

    /**
     * Migrate a legacy stream-json Cursor session to ACP. See tiann/hapi#824.
     *
     * Refusals (e.g. running session, missing on-disk store, target collision)
     * are returned as structured `{ok: false, reason, message}` outcomes
     * rather than thrown - the UI surfaces the reason to the operator and the
     * underlying state on disk is unchanged.
     *
     * 401s trigger the same onUnauthorized refresh path as the shared
     * `request()` helper so an expired JWT silently re-auths instead of
     * hard-failing the migration dialog (Codex review #34 P2).
     */
    async migrateCursorSessionToAcp(sessionId: string, body: CursorMigrateToAcpRequest = {}): Promise<CursorMigrateOutcome> {
        const path = `/api/sessions/${encodeURIComponent(sessionId)}/migrate-to-acp`
        const tryOnce = async (overrideToken: string | null): Promise<Response> => {
            const headers = new Headers({ 'content-type': 'application/json' })
            const liveToken = this.getToken ? this.getToken() : null
            const authToken = overrideToken ?? liveToken ?? this.token
            if (authToken) {
                headers.set('authorization', `Bearer ${authToken}`)
            }
            return fetch(this.buildUrl(path), { method: 'POST', headers, body: JSON.stringify(body) })
        }

        let res = await tryOnce(null)
        if (res.status === 401 && this.onUnauthorized) {
            const refreshed = await this.onUnauthorized()
            if (refreshed) {
                this.token = refreshed
                res = await tryOnce(refreshed)
            }
        }
        if (res.status === 401) {
            throw new Error('Session expired. Please sign in again.')
        }
        const text = await res.text()
        let parsed: CursorMigrateOutcome | null = null
        try {
            parsed = text ? JSON.parse(text) as CursorMigrateOutcome : null
        } catch {
            parsed = null
        }
        if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
            return parsed
        }
        throw new Error(`HTTP ${res.status} ${res.statusText}: ${text}`)
    }

    async switchSession(sessionId: string): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/switch`, {
            method: 'POST',
            body: JSON.stringify({})
        })
    }

    async setPermissionMode(sessionId: string, mode: PermissionMode): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/permission-mode`, {
            method: 'POST',
            body: JSON.stringify({ mode })
        })
    }

    async setCollaborationMode(sessionId: string, mode: CodexCollaborationMode): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/collaboration-mode`, {
            method: 'POST',
            body: JSON.stringify({ mode })
        })
    }

    async setModel(sessionId: string, model: { provider: string; modelId: string } | string | null): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/model`, {
            method: 'POST',
            body: JSON.stringify({ model })
        })
    }

    async setModelReasoningEffort(sessionId: string, modelReasoningEffort: string | null): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/model-reasoning-effort`, {
            method: 'POST',
            body: JSON.stringify({ modelReasoningEffort })
        })
    }

    async setEffort(sessionId: string, effort: string | null): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/effort`, {
            method: 'POST',
            body: JSON.stringify({ effort })
        })
    }

    async setServiceTier(sessionId: string, serviceTier: string | null): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/service-tier`, {
            method: 'POST',
            body: JSON.stringify({ serviceTier })
        })
    }

    async approvePermission(
        sessionId: string,
        requestId: string,
        modeOrOptions?: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan' | {
            mode?: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan'
            allowTools?: string[]
            decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
            answers?: Record<string, string[]> | Record<string, { answers: string[] }>
        }
    ): Promise<void> {
        const body = typeof modeOrOptions === 'string' || modeOrOptions === undefined
            ? { mode: modeOrOptions }
            : modeOrOptions
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}/approve`, {
            method: 'POST',
            body: JSON.stringify(body)
        })
    }

    async denyPermission(
        sessionId: string,
        requestId: string,
        options?: {
            decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
        }
    ): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}/deny`, {
            method: 'POST',
            body: JSON.stringify(options ?? {})
        })
    }

    async getMachines(): Promise<MachinesResponse> {
        return await this.request<MachinesResponse>('/api/machines')
    }

    /** Pass an empty string to clear the custom name and fall back to the hostname. */
    async renameMachine(machineId: string, displayName: string): Promise<void> {
        await this.request(`/api/machines/${encodeURIComponent(machineId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ displayName })
        })
    }

    async getMachineWorktrees(): Promise<MachineWorktreesResponse> {
        return await this.request<MachineWorktreesResponse>('/api/machines/worktrees')
    }

    async cleanupMachineWorktrees(
        machineId: string,
        options?: { includeRecent?: boolean; taskIds?: string[]; force?: boolean; archive?: boolean }
    ): Promise<MachineWorktreeCleanupResponse> {
        return await this.request<MachineWorktreeCleanupResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/worktrees/cleanup`,
            {
                method: 'POST',
                body: JSON.stringify(options ?? { includeRecent: true })
            }
        )
    }

    async getSqliteStorageUsage(): Promise<SqliteStorageUsageResponse> {
        return await this.request<SqliteStorageUsageResponse>('/api/storage/sqlite')
    }

    async getGithubStars(): Promise<{ stars: number | null }> {
        return await this.request<{ stars: number | null }>('/api/github-stars')
    }

    async getHubSettings(): Promise<HubSettingsResponse> {
        return await this.request<HubSettingsResponse>('/api/hub-settings')
    }

    async updateHubSettings(settings: UpdateHubSettingsRequest): Promise<HubSettingsResponse> {
        return await this.request<HubSettingsResponse>('/api/hub-settings', {
            method: 'PUT',
            body: JSON.stringify(settings)
        })
    }

    async getUsageQuotas(refresh?: boolean): Promise<UsageQuotasResponse> {
        return await this.request<UsageQuotasResponse>(`/api/usage/quotas${refresh ? '?refresh=1' : ''}`)
    }

    async setUsageSignInsMuted(keys: readonly string[], muted: boolean): Promise<UsageMutedSignInsResponse> {
        return await this.request<UsageMutedSignInsResponse>('/api/usage/muted-sign-ins', {
            method: 'PUT',
            body: JSON.stringify({ keys: [...keys], muted })
        })
    }

    async getDispatchInsights(workspaceUserId: string | null, timeZone: string): Promise<DispatchInsightsResponse> {
        const params = new URLSearchParams({ timeZone })
        if (workspaceUserId) params.set('workspaceUser', workspaceUserId)
        return await this.request<DispatchInsightsResponse>(`/api/insights?${params.toString()}`)
    }

    async getUsageSummary(
        range: '7d' | '30d' | 'all' = '7d',
        timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    ): Promise<UsageSummaryResponse> {
        const params = new URLSearchParams({
            range,
            timeZone
        })
        return await this.request<UsageSummaryResponse>(`/api/usage/summary?${params.toString()}`)
    }

    async restartMachineRunner(machineId: string): Promise<{ message: string }> {
        return await this.request<{ message: string }>(
            `/api/machines/${encodeURIComponent(machineId)}/restart-runner`,
            { method: 'POST', body: '{}' }
        )
    }

    async listMachineDirectory(
        machineId: string,
        path: string,
        options?: { includeHidden?: boolean }
    ): Promise<MachineListDirectoryResponse> {
        return await this.request<MachineListDirectoryResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/list-directory`,
            {
                method: 'POST',
                body: JSON.stringify({ path, includeHidden: options?.includeHidden === true })
            }
        )
    }

    async createMachineDirectory(machineId: string, path: string): Promise<MachineCreateDirectoryResponse> {
        return await this.request<MachineCreateDirectoryResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/create-directory`,
            {
                method: 'POST',
                body: JSON.stringify({ path })
            }
        )
    }

    async checkMachinePathsExists(
        machineId: string,
        paths: string[]
    ): Promise<MachinePathsExistsResponse> {
        return await this.request<MachinePathsExistsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/paths/exists`,
            {
                method: 'POST',
                body: JSON.stringify({ paths })
            }
        )
    }

    async spawnSession(
        machineId: string,
        directory: string,
        agent?: AgentFlavor,
        model?: string,
        modelReasoningEffort?: string,
        yolo?: boolean,
        sessionType?: 'simple' | 'worktree',
        worktreeName?: string,
        effort?: string,
        permissionMode?: PermissionMode,
        serviceTier?: 'fast' | 'standard',
        collaborationMode?: CodexCollaborationMode,
        copilotAgentMode?: CopilotAgentMode,
        startingMode?: 'remote' | 'pty'
    ): Promise<SpawnResponse> {
        return await this.request<SpawnResponse>(`/api/machines/${encodeURIComponent(machineId)}/spawn`, {
            method: 'POST',
            body: JSON.stringify({
                directory,
                agent,
                model,
                modelReasoningEffort,
                yolo,
                sessionType,
                worktreeName,
                effort,
                permissionMode,
                serviceTier,
                collaborationMode,
                copilotAgentMode,
                startingMode
            })
        })
    }

    async getMachineAgyModels(machineId: string): Promise<AgyModelsResponse> {
        return await this.request<AgyModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/agy-models`
        )
    }

    async getMachinePiModels(machineId: string): Promise<PiModelsResponse> {
        return await this.request<PiModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/pi-models`
        )
    }

    async getMachineClaudeModels(machineId: string): Promise<ClaudeModelsResponse> {
        return await this.request<ClaudeModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/claude-models`
        )
    }

    async getMachineCodexModels(machineId: string): Promise<CodexModelsResponse> {
        return await this.request<CodexModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/codex-models`
        )
    }

    async getSessionCodexModels(sessionId: string): Promise<CodexModelsResponse> {
        return await this.request<CodexModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/codex-models`
        )
    }

    async getSessionOpencodeModels(sessionId: string): Promise<OpencodeModelsResponse> {
        return await this.request<OpencodeModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/opencode-models`
        )
    }

    async getSessionOpencodeReasoningEffortOptions(sessionId: string): Promise<OpencodeReasoningEffortResponse> {
        return await this.request<OpencodeReasoningEffortResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/opencode-reasoning-effort-options`
        )
    }

    async getSessionCursorModels(sessionId: string): Promise<CursorModelsResponse> {
        return await this.request<CursorModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/cursor-models`
        )
    }

    /** Generic Pi session endpoint — replaces per-method wrappers. */
    async callPiEndpoint<T = unknown>(sessionId: string, path: string, init?: RequestInit): Promise<T> {
        return await this.request<T>(
            `/api/sessions/${encodeURIComponent(sessionId)}/pi-${path}`,
            init
        )
    }

    async getMachineCursorModels(machineId: string): Promise<CursorModelsResponse> {
        return await this.request<CursorModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/cursor-models`
        )
    }

    async getMachineOpencodeModelsForCwd(machineId: string, cwd: string): Promise<OpencodeModelsResponse> {
        return await this.request<OpencodeModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/opencode-models?cwd=${encodeURIComponent(cwd)}`
        )
    }

    async getMachineGrokModelsForCwd(machineId: string, cwd: string): Promise<GrokModelsResponse> {
        return await this.request<GrokModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/grok-models?cwd=${encodeURIComponent(cwd)}`
        )
    }

    async getMachineCopilotModelsForCwd(machineId: string, cwd: string): Promise<CopilotModelsResponse> {
        return await this.request<CopilotModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/copilot-models?cwd=${encodeURIComponent(cwd)}`
        )
    }

    async getSessionGrokModels(sessionId: string): Promise<GrokModelsResponse> {
        return await this.request<GrokModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/grok-models`
        )
    }

    async getSessionCopilotModels(sessionId: string): Promise<CopilotModelsResponse> {
        return await this.request<CopilotModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/copilot-models`
        )
    }

    async setCopilotAgentMode(sessionId: string, mode: CopilotAgentMode): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/copilot-agent-mode`, {
            method: 'POST',
            body: JSON.stringify({ mode })
        })
    }

    async getSessionGrokReasoningEffortOptions(sessionId: string): Promise<GrokReasoningEffortResponse> {
        return await this.request<GrokReasoningEffortResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/grok-reasoning-effort-options`
        )
    }

    async getSlashCommands(sessionId: string): Promise<SlashCommandsResponse> {
        return await this.request<SlashCommandsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/slash-commands`
        )
    }

    async getSkills(sessionId: string, workspaceUserId?: string | null): Promise<SkillsResponse> {
        const query = workspaceUserId
            ? `?workspaceUser=${encodeURIComponent(workspaceUserId)}`
            : ''
        return await this.request<SkillsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/skills${query}`
        )
    }

    async getSkillRepos(workspaceUserId?: string | null): Promise<SkillRepoListResponse> {
        const query = workspaceUserId
            ? `?workspaceUser=${encodeURIComponent(workspaceUserId)}`
            : ''
        return await this.request<SkillRepoListResponse>(`/api/skill-repos${query}`)
    }

    async createSkillRepo(body: CreateSkillRepoRequest): Promise<SkillRepoResponse> {
        return await this.request<SkillRepoResponse>('/api/skill-repos', {
            method: 'POST',
            body: JSON.stringify(body)
        })
    }

    async updateSkillRepo(id: string, patch: UpdateSkillRepoRequest): Promise<SkillRepoResponse> {
        return await this.request<SkillRepoResponse>(`/api/skill-repos/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify(patch)
        })
    }

    async syncSkillRepo(id: string): Promise<SkillRepoResponse> {
        return await this.request<SkillRepoResponse>(`/api/skill-repos/${encodeURIComponent(id)}/sync`, {
            method: 'POST'
        })
    }

    async deleteSkillRepo(id: string): Promise<{ ok: boolean }> {
        return await this.request<{ ok: boolean }>(`/api/skill-repos/${encodeURIComponent(id)}`, {
            method: 'DELETE'
        })
    }

    async renameSession(sessionId: string, name: string): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ name })
        })
    }

    async suggestSessionTitle(sessionId: string): Promise<SessionTitleSuggestionResponse> {
        return await this.request<SessionTitleSuggestionResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/title-suggestion`,
            { method: 'POST' }
        )
    }

    async updateSessionSummary(sessionId: string, text: string): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/summary`, {
            method: 'PATCH',
            body: JSON.stringify({ text })
        })
    }

    async setSessionPinMode(sessionId: string, mode: 'none' | 'project' | 'global'): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/pin`, {
            method: 'PUT',
            body: JSON.stringify({ mode })
        })
    }

    async deleteSession(sessionId: string): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
            method: 'DELETE'
        })
    }

    /*
     * Scratchlist v2 (tiann/hapi#893).
     *
     * The hub is the durable store; localStorage is demoted to an
     * offline cache. Mutations return the canonical entry so optimistic
     * updates can reconcile with the hub-stamped `updatedAt`.
     */

    async getScratchlist(sessionId: string): Promise<{
        entries: Array<{
            entryId: string
            text: string
            createdAt: number
            updatedAt: number
            attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }>
    }> {
        return await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist`
        )
    }

    async uploadScratchlistAttachment(
        sessionId: string,
        filename: string,
        content: string,
        mimeType: string
    ): Promise<{
        success: boolean
        attachment?: import('@hapi/protocol').ScratchlistAttachmentMetadata
        error?: string
        code?: string
    }> {
        return await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/upload`,
            {
                method: 'POST',
                body: JSON.stringify({ filename, content, mimeType })
            }
        )
    }

    async fetchScratchlistAttachmentBlob(sessionId: string, attachmentId: string): Promise<Blob> {
        const headers = new Headers()
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = liveToken ?? this.token
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        const response = await fetch(
            this.buildUrl(
                `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/attachments/${encodeURIComponent(attachmentId)}`
            ),
            { headers }
        )
        if (!response.ok) {
            throw new ApiError(`Failed to fetch scratchlist attachment (${response.status})`, response.status)
        }
        return await response.blob()
    }

    async deleteScratchlistAttachment(sessionId: string, attachmentId: string): Promise<void> {
        await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/attachments/${encodeURIComponent(attachmentId)}`,
            { method: 'DELETE' }
        )
    }

    async createScratchlistEntry(
        sessionId: string,
        body: {
            text: string
            entryId?: string
            createdAt?: number
            attachments?: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }
    ): Promise<{
        entry: {
            entryId: string
            text: string
            createdAt: number
            updatedAt: number
            attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }
    }> {
        return await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist`,
            {
                method: 'POST',
                body: JSON.stringify(body)
            }
        )
    }

    async updateScratchlistEntry(
        sessionId: string,
        entryId: string,
        text: string
    ): Promise<{
        entry: {
            entryId: string
            text: string
            createdAt: number
            updatedAt: number
            attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }
    }> {
        return await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/${encodeURIComponent(entryId)}`,
            {
                method: 'PUT',
                body: JSON.stringify({ text })
            }
        )
    }

    async deleteScratchlistEntry(sessionId: string, entryId: string): Promise<void> {
        await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/${encodeURIComponent(entryId)}`,
            { method: 'DELETE' }
        )
    }

    async fetchVoiceToken(options?: { customAgentId?: string; customApiKey?: string; voiceId?: string }): Promise<{
        allowed: boolean
        token?: string
        agentId?: string
        error?: string
    }> {
        return await this.request('/api/voice/token', {
            method: 'POST',
            body: JSON.stringify(options || {})
        })
    }

    async fetchVoices(): Promise<{ voices: Array<{ id: string; name: string; previewUrl: string; category: string }> }> {
        return await this.request('/api/voice/voices')
    }

    async sendVoiceTelemetry(event: {
        stage: string
        message: string
        sessionId?: string
        voiceId?: string
        language?: string
        details?: Record<string, unknown>
    }): Promise<void> {
        await this.request('/api/voice/telemetry', {
            method: 'POST',
            body: JSON.stringify(event)
        })
    }

    /** Return the current auth token (for WebSocket query-param auth). */
    getAuthToken(): string | null {
        return this.getToken ? this.getToken() : this.token
    }

    async fetchVoiceBackend(): Promise<{ backend: string | null; backends: string[] }> {
        return await this.request('/api/voice/backend')
    }

    async fetchTranscriptionProviders(): Promise<{ providers: TranscriptionProviderInfo[] }> {
        return await this.request('/api/voice/transcription/providers')
    }

    async fetchTranscriptionCredentials(): Promise<TranscriptionCredentialStatus> {
        return await this.request('/api/voice/transcription/credentials')
    }

    async updateTranscriptionCredentials(
        update: TranscriptionCredentialsUpdate
    ): Promise<TranscriptionCredentialStatus> {
        return await this.request('/api/voice/transcription/credentials', {
            method: 'PUT',
            body: JSON.stringify(update),
        })
    }

    async transcribeVoice(options: {
        file: File
        provider: TranscriptionProvider
        mode: TranscriptionMode
        language?: string
    }): Promise<{ text: string; language?: string }> {
        const form = new FormData()
        form.set('file', options.file)
        form.set('provider', options.provider)
        form.set('mode', options.mode)
        if (options.language) form.set('language', options.language)
        return await this.request('/api/voice/transcription', { method: 'POST', body: form })
    }

    async fetchRealtimeTranscriptionToken(
        provider: 'openai' | 'elevenlabs' | 'deepgram',
        language?: string,
        signal?: AbortSignal
    ): Promise<{ token: string }> {
        return await this.request('/api/voice/transcription/realtime-token', {
            method: 'POST',
            signal,
            body: JSON.stringify({ provider, language })
        })
    }

    async fetchQwenToken(): Promise<{
        allowed: boolean
        wsUrl?: string
        error?: string
    }> {
        return await this.request('/api/voice/qwen-token', {
            method: 'POST',
            body: JSON.stringify({})
        })
    }

    async fetchGeminiToken(): Promise<{
        allowed: boolean
        apiKey?: string
        wsUrl?: string
        baseUrl?: string
        error?: string
    }> {
        return await this.request('/api/voice/gemini-token', {
            method: 'POST',
            body: JSON.stringify({})
        })
    }

    // --- Tasks --------------------------------------------------------

    async getTasks(options?: {
        column?: TaskColumn
        machineId?: string
        includeArchived?: boolean
        limit?: number
        workspaceUserId?: string | null
    }): Promise<TaskListResponse> {
        const params = new URLSearchParams()
        if (options?.column) params.set('column', options.column)
        if (options?.machineId) params.set('machineId', options.machineId)
        if (options?.includeArchived) params.set('includeArchived', 'true')
        if (options?.limit !== undefined) params.set('limit', String(options.limit))
        if (options?.workspaceUserId) params.set('workspaceUser', options.workspaceUserId)
        const query = params.toString()
        return await this.request<TaskListResponse>(`/api/tasks${query ? `?${query}` : ''}`)
    }

    async getTask(taskId: string): Promise<TaskDetailResponse> {
        return await this.request<TaskDetailResponse>(`/api/tasks/${encodeURIComponent(taskId)}`)
    }

    async createTask(payload: CreateTaskRequest): Promise<CreateTaskResponse> {
        return await this.request('/api/tasks', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async adoptTask(payload: AdoptTaskRequest): Promise<{ task: Task }> {
        return await this.request('/api/tasks/adopt', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async updateTask(taskId: string, payload: UpdateTaskRequest): Promise<{ task: Task }> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}`, {
            method: 'PATCH',
            body: JSON.stringify(payload)
        })
    }

    async moveTask(taskId: string, column: TaskColumn): Promise<{ task: Task }> {
        const payload: MoveTaskRequest = { column }
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/move`, {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async startTask(taskId: string): Promise<{ task: Task; runId: string; sessionId: string }> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/start`, { method: 'POST' })
    }

    async cancelTask(taskId: string): Promise<{ task: Task }> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST' })
    }

    async archiveTask(
        taskId: string,
        options?: {
            force?: boolean
            stopRun?: boolean
            keepWorktree?: boolean
            forceWorktree?: boolean
        }
    ): Promise<TaskArchiveResponse> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/archive`, {
            method: 'POST',
            body: JSON.stringify(options ?? {})
        })
    }

    async unarchiveTask(taskId: string): Promise<{ task: Task }> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/unarchive`, { method: 'POST' })
    }

    async finishTaskWorktree(
        taskId: string,
        options?: FinishTaskWorktreeRequest
    ): Promise<{ task: Task; sessionId: string | null }> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/finish-worktree`, {
            method: 'POST',
            body: JSON.stringify(options ?? {})
        })
    }

    /** dugong 2.0: the automatic reviews of a card's PR, newest first (empty outside the pilot). */
    async getTaskAutoReviews(taskId: string): Promise<{ reviews: TaskAutoReview[] }> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/auto-reviews`)
    }

    /** dugong 2.0 F8: repo and task memories delivered to this pilot card's sessions (empty outside the pilot). */
    async getTaskMemories(taskId: string): Promise<TaskDeliveredMemoriesResponse> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/memories`)
    }

    /** dugong 2.0: versioned handoff cards for a task, newest first. */
    async getTaskHandoffs(taskId: string): Promise<TaskHandoffListResponse> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/handoffs`)
    }

    async fetchTaskHandoffAsset(taskId: string, handoffId: string, assetId: string): Promise<Blob> {
        const headers = new Headers()
        const authToken = (this.getToken ? this.getToken() : null) ?? this.token
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        const response = await fetch(
            this.buildUrl(`/api/tasks/${encodeURIComponent(taskId)}/handoffs/${encodeURIComponent(handoffId)}/assets/${encodeURIComponent(assetId)}`),
            { headers }
        )
        if (!response.ok) {
            throw new ApiError(`Failed to fetch handoff asset (${response.status})`, response.status)
        }
        return await response.blob()
    }

    async acceptTaskHandoff(
        taskId: string,
        options?: AcceptTaskHandoffRequest
    ): Promise<AcceptTaskHandoffResponse> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/handoff/accept`, {
            method: 'POST',
            ...(options !== undefined ? { body: JSON.stringify(options) } : {})
        })
    }

    async rejectTaskHandoff(
        taskId: string,
        reason: string
    ): Promise<{ task: Task; handoff: TaskHandoff | null; autoSavedMemory?: AutoSavedMemorySummary }> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/handoff/reject`, {
            method: 'POST',
            body: JSON.stringify({ reason })
        })
    }

    async mergeTaskPullRequest(
        taskId: string,
        options?: MergeTaskPullRequest
    ): Promise<MergeTaskPullRequestResponse> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/handoff/merge`, {
            method: 'POST',
            body: JSON.stringify(options ?? {})
        })
    }

    /** Global per-machine concurrency slots and FIFO queued tasks (scoped to workspace user when set). */
    async getTaskQueuePulse(workspaceUserId?: string | null): Promise<TaskQueuePulseResponse> {
        const query = workspaceUserId ? `?workspaceUser=${encodeURIComponent(workspaceUserId)}` : ''
        return await this.request(`/api/tasks/queue${query}`)
    }

    /** Remove a queued task from the concurrency queue (moving it back to backlog by default). */
    async dequeueTask(
        taskId: string,
        body?: DequeueTaskRequest
    ): Promise<{ task: Task; dequeued: boolean }> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/dequeue`, {
            method: 'POST',
            body: JSON.stringify(body ?? {})
        })
    }

    /** Serially merge low-risk PRs with automatic same-repo conflict detection and agent requeue. */
    async batchMergeTasks(body: BatchMergeTasksRequest): Promise<BatchMergeTasksResponse> {
        return await this.request('/api/tasks/batch-merge', {
            method: 'POST',
            body: JSON.stringify(body)
        })
    }

    /** Read-only check whether a worktree task without an open PR has commits ahead of its base branch. */
    async getTaskWorktreeCommits(taskId: string): Promise<WorktreeCommitsResponse> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/worktree-commits`)
    }

    async suggestCorrection(payload: SuggestCorrectionRequest): Promise<SuggestCorrectionResponse> {
        return await this.request<SuggestCorrectionResponse>('/api/corrections/suggest', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async applyCorrection(payload: ApplyCorrectionRequest): Promise<ApplyCorrectionResponse> {
        return await this.request<ApplyCorrectionResponse>('/api/corrections/apply', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async autoSaveCorrectionMemory(payload: AutoMemoryCorrectionRequest): Promise<AutoMemoryCorrectionResponse> {
        return await this.request<AutoMemoryCorrectionResponse>('/api/corrections/auto-memory', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async getTaskRuns(taskId: string, limit?: number): Promise<{ runs: TaskRun[] }> {
        const query = limit === undefined ? '' : `?limit=${limit}`
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/runs${query}`)
    }

    /**
     * Delete a task.
     *
     * `worktree: 'keep'` leaves the checkout on disk. Without `force`, a
     * worktree holding uncommitted work makes the hub refuse with a 409
     * (`worktree_dirty`) and the task survives. Without `stopRun`, a task
     * still holding a running run is refused the same way (`task_running`).
     */
    async deleteTask(taskId: string, options?: {
        worktree?: 'remove' | 'keep'
        force?: boolean
        stopRun?: boolean
    }): Promise<TaskDeleteResponse> {
        const params = new URLSearchParams()
        if (options?.worktree) params.set('worktree', options.worktree)
        if (options?.force) params.set('force', 'true')
        if (options?.stopRun) params.set('stopRun', 'true')
        const query = params.toString()
        return await this.request(
            `/api/tasks/${encodeURIComponent(taskId)}${query ? `?${query}` : ''}`,
            { method: 'DELETE' }
        )
    }

    // --- Task schedules -----------------------------------------------

    async getTaskSchedules(workspaceUserId?: string | null): Promise<{ schedules: TaskSchedule[] }> {
        const query = workspaceUserId ? `?workspaceUser=${encodeURIComponent(workspaceUserId)}` : ''
        return await this.request(`/api/schedules${query}`)
    }

    async getTaskSchedule(taskId: string): Promise<{ schedule: TaskSchedule | null }> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/schedule`)
    }

    async saveTaskSchedule(taskId: string, payload: TaskScheduleInput): Promise<{ schedule: TaskSchedule }> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/schedule`, {
            method: 'PUT',
            body: JSON.stringify(payload)
        })
    }

    async deleteTaskSchedule(taskId: string): Promise<void> {
        await this.request(`/api/tasks/${encodeURIComponent(taskId)}/schedule`, { method: 'DELETE' })
    }

    async pauseTaskSchedule(taskId: string): Promise<{ schedule: TaskSchedule }> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/schedule/pause`, { method: 'POST' })
    }

    async resumeTaskSchedule(taskId: string): Promise<{ schedule: TaskSchedule }> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/schedule/resume`, { method: 'POST' })
    }

    async runTaskScheduleNow(taskId: string): Promise<{ slot: TaskScheduleSlot }> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/schedule/run-now`, { method: 'POST' })
    }

    async getTaskScheduleSlots(taskId: string, limit?: number): Promise<{ slots: TaskScheduleSlot[] }> {
        const query = limit === undefined ? '' : `?limit=${limit}`
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/schedule/slots${query}`)
    }

    // --- Review (pull requests) ---------------------------------------

    /** Pushes the task branch from its machine, then opens the pull request. */
    async openTaskPullRequest(taskId: string, options?: {
        baseBranch?: string
        title?: string
        draft?: boolean
    }): Promise<{ task: Task; pullRequest: TaskPullRequest }> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/pr`, {
            method: 'POST',
            body: JSON.stringify(options ?? {})
        })
    }

    /** Re-reads the pull request from the forge. Needs no live session. */
    async refreshTaskPullRequest(taskId: string): Promise<{ task: Task; pullRequest: TaskPullRequest }> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/pr/refresh`, { method: 'POST' })
    }

    async forgetTaskPullRequest(taskId: string): Promise<{ task: Task }> {
        return await this.request(`/api/tasks/${encodeURIComponent(taskId)}/pr`, { method: 'DELETE' })
    }

    // --- Git host tokens ----------------------------------------------

    async getGitHostTokens(): Promise<{ tokens: Array<{ host: string; hint: string }> }> {
        return await this.request('/api/git-host/tokens')
    }

    async putGitHostToken(host: string, token: string): Promise<{ tokens: Array<{ host: string; hint: string }> }> {
        return await this.request('/api/git-host/tokens', {
            method: 'PUT',
            body: JSON.stringify({ host, token })
        })
    }

    async deleteGitHostToken(host: string): Promise<{ tokens: Array<{ host: string; hint: string }> }> {
        return await this.request(`/api/git-host/tokens/${encodeURIComponent(host)}`, { method: 'DELETE' })
    }

    async createBugReport(payload: CreateBugReportRequest): Promise<BugReportResponse> {
        return await this.request<BugReportResponse>('/api/bug-reports', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async getBugReports(options: { workspaceUserId: string | null; all?: boolean }): Promise<BugReportListResponse> {
        const params = new URLSearchParams()
        if (options.workspaceUserId) params.set('workspaceUser', options.workspaceUserId)
        if (options.all) params.set('scope', 'all')
        const query = params.toString()
        return await this.request<BugReportListResponse>(`/api/bug-reports${query ? `?${query}` : ''}`)
    }

    async getBugReport(id: string, workspaceUserId: string | null): Promise<BugReportResponse> {
        const query = workspaceUserId ? `?workspaceUser=${encodeURIComponent(workspaceUserId)}` : ''
        return await this.request<BugReportResponse>(`/api/bug-reports/${encodeURIComponent(id)}${query}`)
    }

    async addBugReportEvent(id: string, payload: AddBugReportEventRequest): Promise<BugReportResponse> {
        return await this.request<BugReportResponse>(`/api/bug-reports/${encodeURIComponent(id)}/events`, {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async replyToBugReport(id: string, payload: ReplyBugReportRequest): Promise<BugReportResponse> {
        return await this.request<BugReportResponse>(`/api/bug-reports/${encodeURIComponent(id)}/reply`, {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async updateBugReportTriage(id: string, payload: UpdateBugReportTriageRequest): Promise<BugReportResponse> {
        return await this.request<BugReportResponse>(`/api/bug-reports/${encodeURIComponent(id)}/triage`, {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async startBugReportTask(id: string, payload: StartBugReportTaskRequest): Promise<BugReportResponse> {
        return await this.request<BugReportResponse>(`/api/bug-reports/${encodeURIComponent(id)}/start-task`, {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async deployBugReport(id: string, payload: DeployBugReportRequest): Promise<DeployBugReportResponse> {
        return await this.request<DeployBugReportResponse>(`/api/bug-reports/${encodeURIComponent(id)}/deploy`, {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async getDeployRuns(workspaceUserId: string | null): Promise<DeployRunListResponse> {
        const query = workspaceUserId ? `?workspaceUser=${encodeURIComponent(workspaceUserId)}` : ''
        return await this.request<DeployRunListResponse>(`/api/bug-reports/deploys${query}`)
    }

    /** `check` starts a run over merged fixes; `confirm`, `cancel`, and `dismiss` act on a run. */
    async deployAction(
        action: { kind: 'check' } | { kind: 'confirm'; runId: string; force?: boolean } | { kind: 'cancel' | 'dismiss' | 'retry'; runId: string },
        workspaceUserId: string | null
    ): Promise<DeployRunResponse> {
        const path = action.kind === 'check'
            ? '/api/bug-reports/deploys/check'
            : `/api/bug-reports/deploys/${encodeURIComponent(action.runId)}/${action.kind}`
        return await this.request<DeployRunResponse>(path, {
            method: 'POST',
            body: JSON.stringify({
                workspaceUserId,
                ...(action.kind === 'confirm' && action.force ? { force: true } : {})
            })
        })
    }

    async investigateDeployFailure(
        runId: string,
        workspaceUserId: string | null
    ): Promise<DeployInvestigateResponse> {
        return await this.request<DeployInvestigateResponse>(
            `/api/bug-reports/deploys/${encodeURIComponent(runId)}/investigate`,
            {
                method: 'POST',
                body: JSON.stringify({ workspaceUserId })
            }
        )
    }

    async fetchBugReportScreenshot(id: string, index: number, workspaceUserId: string | null): Promise<Blob> {
        const headers = new Headers()
        const authToken = (this.getToken ? this.getToken() : null) ?? this.token
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        const query = workspaceUserId ? `?workspaceUser=${encodeURIComponent(workspaceUserId)}` : ''
        const response = await fetch(
            this.buildUrl(`/api/bug-reports/${encodeURIComponent(id)}/screenshots/${index}${query}`),
            { headers }
        )
        if (!response.ok) {
            throw new ApiError(`Failed to fetch screenshot (${response.status})`, response.status)
        }
        return await response.blob()
    }

    /** dugong 2.0 F12: pilot-only trust metrics summary. */
    async getTrustSummary(workspaceUserId: string, window: TrustWindow = '30d'): Promise<TrustSummaryResponse> {
        const params = new URLSearchParams({
            workspaceUser: workspaceUserId,
            window
        })
        return await this.request<TrustSummaryResponse>(`/api/trust/summary?${params.toString()}`)
    }

    /** Goals: a lead conversation that opens and drives cards (pilot only). */
    async getTaskGoals(workspaceUserId: string): Promise<TaskGoalListResponse> {
        const params = new URLSearchParams({ workspaceUser: workspaceUserId })
        return await this.request<TaskGoalListResponse>(`/api/goals?${params.toString()}`)
    }

    async createTaskGoal(payload: CreateTaskGoalRequest): Promise<{ goal: TaskGoal }> {
        return await this.request<{ goal: TaskGoal }>('/api/goals', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async taskGoalAction(
        id: string,
        action: 'confirm' | 'reject-brief' | 'grant' | 'budget' | 'pause' | 'resume' | 'finish' | 'reopen',
        payload: Record<string, unknown> = {}
    ): Promise<{ goal: TaskGoal }> {
        return await this.request<{ goal: TaskGoal }>(`/api/goals/${encodeURIComponent(id)}/${action}`, {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async answerTaskGoalAsk(id: string, askId: string, action: 'approve' | 'dismiss'): Promise<{ goal: TaskGoal }> {
        return await this.request<{ goal: TaskGoal }>(`/api/goals/${encodeURIComponent(id)}/asks/${encodeURIComponent(askId)}`, {
            method: 'POST',
            body: JSON.stringify({ action })
        })
    }

    /** dugong 2.0 F10: pilot-only external GitHub polling triggers. */
    async getTaskTriggers(workspaceUserId: string): Promise<TaskTriggerListResponse> {
        const params = new URLSearchParams({ workspaceUser: workspaceUserId })
        return await this.request<TaskTriggerListResponse>(`/api/triggers?${params.toString()}`)
    }

    async discoverTriggerRepos(workspaceUserId: string): Promise<DiscoverWorkspaceReposResponse> {
        const params = new URLSearchParams({ workspaceUser: workspaceUserId })
        return await this.request<DiscoverWorkspaceReposResponse>(`/api/task-triggers/discover-repos?${params.toString()}`)
    }

    async createTaskTrigger(payload: TaskTriggerCreateRequest): Promise<{ trigger: TaskTrigger }> {
        return await this.request<{ trigger: TaskTrigger }>('/api/triggers', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async updateTaskTrigger(id: string, payload: TaskTriggerUpdateRequest): Promise<{ trigger: TaskTrigger }> {
        return await this.request<{ trigger: TaskTrigger }>(`/api/triggers/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify(payload)
        })
    }

    async deleteTaskTrigger(id: string): Promise<{ ok: boolean }> {
        return await this.request<{ ok: boolean }>(`/api/triggers/${encodeURIComponent(id)}`, {
            method: 'DELETE'
        })
    }

    async pollTaskTrigger(id: string): Promise<TaskTriggerPollResponse> {
        return await this.request<TaskTriggerPollResponse>(`/api/triggers/${encodeURIComponent(id)}/poll`, {
            method: 'POST'
        })
    }

    /** dugong 2.0 F11: pilot-only weekly repository gardener. */
    async getGardener(workspaceUserId: string): Promise<GardenerListResponse> {
        const params = new URLSearchParams({ workspaceUser: workspaceUserId })
        return await this.request<GardenerListResponse>(`/api/gardener?${params.toString()}`)
    }

    async discoverGardenerRepos(workspaceUserId: string): Promise<GardenerDiscoverReposResponse> {
        const params = new URLSearchParams({ workspaceUser: workspaceUserId })
        return await this.request<GardenerDiscoverReposResponse>(`/api/gardener/discover-repos?${params.toString()}`)
    }

    async createGardenerConfig(payload: GardenerCreateConfigRequest): Promise<{ config: GardenerConfig }> {
        return await this.request<{ config: GardenerConfig }>('/api/gardener/configs', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async updateGardenerConfig(id: string, payload: GardenerUpdateConfigRequest): Promise<{ config: GardenerConfig }> {
        return await this.request<{ config: GardenerConfig }>(`/api/gardener/configs/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify(payload)
        })
    }

    async deleteGardenerConfig(id: string): Promise<{ ok: boolean }> {
        return await this.request<{ ok: boolean }>(`/api/gardener/configs/${encodeURIComponent(id)}`, {
            method: 'DELETE'
        })
    }

    async runGardenerScan(id: string): Promise<GardenerRunResponse> {
        return await this.request<GardenerRunResponse>(`/api/gardener/configs/${encodeURIComponent(id)}/run`, {
            method: 'POST'
        })
    }

    async spawnGardenerCard(reportId: string, findingKey?: string | null): Promise<GardenerSpawnCardResponse> {
        return await this.request<GardenerSpawnCardResponse>(`/api/gardener/reports/${encodeURIComponent(reportId)}/spawn-card`, {
            method: 'POST',
            body: JSON.stringify(findingKey ? { findingKey } : {})
        })
    }

    async fetchGardenerScreenshot(reportId: string, findingIndex: number, shotIndex: number): Promise<Blob> {
        const headers = new Headers()
        const authToken = (this.getToken ? this.getToken() : null) ?? this.token
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        const response = await fetch(
            this.buildUrl(
                `/api/gardener/reports/${encodeURIComponent(reportId)}/screenshots/${findingIndex}/${shotIndex}`
            ),
            { headers }
        )
        if (!response.ok) {
            throw new ApiError(`Failed to fetch gardener screenshot (${response.status})`, response.status)
        }
        return await response.blob()
    }

    // --- Personal assistant Weixin channel -----------------------------

    async getWeixinBinding(workspaceUserId: string): Promise<WeixinBindingResponse> {
        const params = new URLSearchParams({ workspaceUser: workspaceUserId })
        return await this.request<WeixinBindingResponse>(`/api/weixin/binding?${params.toString()}`)
    }

    async startWeixinLogin(workspaceUserId: string, force = false): Promise<WeixinLoginStartResponse> {
        return await this.request<WeixinLoginStartResponse>('/api/weixin/login/start', {
            method: 'POST',
            body: JSON.stringify({ workspaceUserId, force })
        })
    }

    async getWeixinLoginStatus(workspaceUserId: string, sessionKey: string): Promise<WeixinLoginStatusResponse> {
        const params = new URLSearchParams({ workspaceUser: workspaceUserId, sessionKey })
        return await this.request<WeixinLoginStatusResponse>(`/api/weixin/login/status?${params.toString()}`)
    }

    async submitWeixinVerifyCode(
        workspaceUserId: string,
        sessionKey: string,
        verifyCode: string
    ): Promise<WeixinLoginStatusResponse> {
        return await this.request<WeixinLoginStatusResponse>('/api/weixin/login/verify', {
            method: 'POST',
            body: JSON.stringify({ workspaceUserId, sessionKey, verifyCode })
        })
    }

    async updateWeixinConfig(payload: UpdateWeixinConfigRequest): Promise<WeixinBindingResponse> {
        return await this.request<WeixinBindingResponse>('/api/weixin/config', {
            method: 'PATCH',
            body: JSON.stringify(payload)
        })
    }

    async sendWeixinTestMessage(workspaceUserId: string): Promise<WeixinTestMessageResponse> {
        return await this.request<WeixinTestMessageResponse>('/api/weixin/test', {
            method: 'POST',
            body: JSON.stringify({ workspaceUserId })
        })
    }

    async unbindWeixin(workspaceUserId: string): Promise<{ ok: boolean }> {
        const params = new URLSearchParams({ workspaceUser: workspaceUserId })
        return await this.request<{ ok: boolean }>(`/api/weixin/binding?${params.toString()}`, {
            method: 'DELETE'
        })
    }

    // --- Multi-platform personal assistant channels (Feishu / QQ / DingTalk) ---

    async getAssistantChannelBindings(workspaceUserId: string): Promise<AssistantChannelBindingsResponse> {
        const params = new URLSearchParams({ workspaceUser: workspaceUserId })
        return await this.request<AssistantChannelBindingsResponse>(`/api/assistant-channels/bindings?${params.toString()}`)
    }

    async bindAssistantChannel(payload: BindAssistantChannelRequest): Promise<AssistantChannelBindingResponse> {
        return await this.request<AssistantChannelBindingResponse>('/api/assistant-channels/bind', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async updateAssistantChannelConfig(payload: UpdateAssistantChannelConfigRequest): Promise<AssistantChannelBindingResponse> {
        return await this.request<AssistantChannelBindingResponse>('/api/assistant-channels/config', {
            method: 'PATCH',
            body: JSON.stringify(payload)
        })
    }

    async sendAssistantChannelTestMessage(
        workspaceUserId: string,
        platform: AssistantChannelPlatform
    ): Promise<AssistantChannelTestMessageResponse> {
        return await this.request<AssistantChannelTestMessageResponse>('/api/assistant-channels/test', {
            method: 'POST',
            body: JSON.stringify({ workspaceUserId, platform })
        })
    }

    async unbindAssistantChannel(
        workspaceUserId: string,
        platform: AssistantChannelPlatform
    ): Promise<{ ok: boolean }> {
        const params = new URLSearchParams({ workspaceUser: workspaceUserId, platform })
        return await this.request<{ ok: boolean }>(`/api/assistant-channels/binding?${params.toString()}`, {
            method: 'DELETE'
        })
    }

    // --- Work-graph & unified domain event ledger (read-only) ----------

    async getWorkGraphEvents(options?: {
        sinceTs?: number
        types?: readonly string[]
        limit?: number
        workspaceUserId?: string
        relatedSessionId?: string
    }): Promise<WorkGraphEventsResponse> {
        const params = new URLSearchParams()
        if (options?.sinceTs !== undefined) {
            params.set('sinceTs', String(options.sinceTs))
        }
        if (options?.types && options.types.length > 0) {
            params.set('types', options.types.join(','))
        }
        if (options?.limit !== undefined) {
            params.set('limit', String(options.limit))
        }
        if (options?.workspaceUserId) {
            params.set('workspaceUser', options.workspaceUserId)
        }
        if (options?.relatedSessionId) {
            params.set('related_session_id', options.relatedSessionId)
        }
        const query = params.toString()
        return await this.request<WorkGraphEventsResponse>(
            query ? `/api/work-graph/events?${query}` : '/api/work-graph/events'
        )
    }
}
