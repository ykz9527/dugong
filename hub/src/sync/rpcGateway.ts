import type { AgentFlavor, CodexCollaborationMode, CopilotAgentMode, PermissionMode } from '@hapi/protocol/types'
import { RPC_METHODS, type KillSessionRequest } from '@hapi/protocol/rpcMethods'
import {
    AccountHotSwapProbeResponseSchema,
    AgentQuotasResponseSchema,
    ArchiveCodexSessionRpcResponseSchema,
    CursorChatStoreStatusSchema,
    ListClaudeSessionsRpcResponseSchema,
    ListAgySessionsRpcResponseSchema,
    ListCodexSessionsRpcResponseSchema,
    ListPiSessionsRpcResponseSchema,
    RemoveWorktreeResponseSchema,
    type AccountHotSwapProbeRequest,
    type AccountHotSwapProbeResponse,
    type SideQuestionFailureCode,
    type SideQuestionMachineRequest,
    type OneShotPromptRequest,
    type OneShotPromptRpcResult
} from '@hapi/protocol/apiTypes'
import type {
    AbortChunkedUploadResponse,
    AgentQuotasResponse,
    AgyModelsResponse,
    CodexModelSummary,
    ClaudeModelsResponse,
    CodexModelsResponse,
    CommandResponse,
    CursorModelSummary,
    CursorModelsResponse,
    CursorChatStoreStatus,
    DeleteUploadResponse,
    DirectoryEntry,
    FileReadResponse,
    GeneratedImageResponse,
    InitChunkedUploadRequest,
    InitChunkedUploadResponse,
    CopilotModelsResponse,
    GrokModelsResponse,
    GrokReasoningEffortResponse,
    ListDirectoryResponse,
    MachineCreateDirectoryResponse,
    ListClaudeSessionsRpcResponse,
    ClaudeTranscriptCursor,
    ListAgySessionsRpcResponse,
    AgyTranscriptCursor,
    ListCodexSessionsRpcResponse,
    ListPiSessionsRpcResponse,
    ArchiveCodexSessionRpcResponse,
    OpencodeModelsResponse,
    OpencodeModelSummary,
    OpencodeReasoningEffortResponse,
    PathExistsResponse,
    PiModelsResponse,
    SlashCommandsResponse,
    RemoveWorktreeRequest,
    RemoveWorktreeResponse,
    StatFilesResponse,
    UploadChunkResponse,
    UploadFileResponse
} from '@hapi/protocol/apiTypes'
import type { Server } from 'socket.io'
import type { RpcRegistry } from '../socket/rpcRegistry'

const DEFAULT_RPC_TIMEOUT_MS = 30_000
// Allow headroom over the 15 s Codex/agy CLI quota probes (including cold start and disconnect cleanup)
// while staying well below the HTTP server's 50 s idleTimeout.
export const AGENT_QUOTAS_RPC_TIMEOUT_MS = 30_000
const MODEL_LIST_RPC_TIMEOUT_MS = 120_000
const UPLOAD_CHUNK_RPC_TIMEOUT_MS = 60_000

/**
 * tiann/hapi#916: thrown by {@link RpcGateway.rpcCall} when the target CLI is
 * unreachable (handler not registered or socket disconnected). Callers can
 * narrow on this to treat "CLI gone" as a benign condition (e.g. archive
 * still succeeds at the hub level) without swallowing real RPC errors like
 * timeouts or protocol failures.
 */
/** Spawn fields added after the positional list got too long. */
export type SpawnExtra = {
    worktreeBaseRef?: string
    /** Spawn (or resume) a workspace user's task assistant; see the runner's
     *  `SpawnSessionOptions.assistant`. */
    assistant?: { workspaceUserId: string; addDirs: string[] }
    /** Bug fix card: run the agent in the bugfix sandbox. */
    sandbox?: 'bugfix'
    /** dugong 2.0 pilot task session: enable lightweight `submit_handoff` system hint. */
    pilotHandoff?: boolean
    /** dugong 2.0 F8: compact repo/task memory index for pilot task sessions. */
    taskMemoryIndex?: string
    /** Goal lead: the goal this session leads. */
    goalLead?: string
    /** Preferred isolated account id (or 'system-default') for Codex/Claude spawns. */
    accountId?: string
    /** Account id to exclude during launch / hot-swap selection. */
    excludeAccountId?: string
    /** Require a healthy alternate account for quota hot-swap. */
    hotSwapAccount?: boolean
}

function buildAccountSpawnFields(extra?: SpawnExtra): Record<string, unknown> {
    const fields: Record<string, unknown> = {}
    if (extra?.accountId) fields.accountId = extra.accountId
    if (extra?.excludeAccountId) fields.excludeAccountId = extra.excludeAccountId
    if (extra?.hotSwapAccount === true) fields.hotSwapAccount = true
    return fields
}

/**
 * Decides whether a spawn must be sandboxed even though the caller did not
 * ask: it reuses, or works in the directory of, a sandboxed session.
 */
export type SandboxPolicy = (spawn: { directory: string; existingSessionId?: string; resumeSessionId?: string }) => 'bugfix' | undefined

/** Decides whether a resumed/reopened session belongs to a dugong 2.0 pilot task. */
export type PilotHandoffPolicy = (spawn: { existingSessionId?: string }) => boolean

/** The goal a resumed/reopened session leads, if any. */
export type GoalLeadPolicy = (spawn: { existingSessionId?: string }) => string | null

/** Resolves a fresh repo/task memory index when a pilot task session is resumed/reopened. */
export type TaskMemoryPolicy = (spawn: { existingSessionId?: string }) => string | null

export class RpcTargetMissingError extends Error {
    readonly code: 'handler-not-registered' | 'socket-disconnected'
    readonly method: string

    constructor(method: string, reason: 'handler-not-registered' | 'socket-disconnected') {
        super(reason === 'handler-not-registered'
            ? `RPC handler not registered: ${method}`
            : `RPC socket disconnected: ${method}`)
        this.name = 'RpcTargetMissingError'
        this.code = reason
        this.method = method
    }
}

/** The CLI ran the /btw fork but got no answer; `code` says why, when known. */
export class SideQuestionFailedError extends Error {
    constructor(message: string, readonly code?: SideQuestionFailureCode | 'side_question_outside_roots') {
        super(message)
        this.name = 'SideQuestionFailedError'
    }
}

const SIDE_QUESTION_FAILURE_CODES: readonly string[] = ['side_question_no_answer', 'side_question_timeout', 'side_question_outside_roots'] satisfies NonNullable<SideQuestionFailedError['code']>[]
const SIDE_QUESTION_RPC_TIMEOUT_MS = 180_000
const ONE_SHOT_RPC_TIMEOUT_MS = 180_000

export type SideQuestionTarget = {
    id: string
    model?: string | null
    metadata: { path: string; machineId?: string; claudeSessionId?: string } | null
}

function readSideQuestionResult(raw: unknown): { answer: string } {
    const result = raw as { answer?: unknown; error?: unknown; code?: unknown } | null
    // The CLI reports a failed handler as `{ error }`, plus a `code` when
    // the fork ran but gave no answer; pass both on.
    if (typeof result?.error === 'string' && result.error) {
        const code = typeof result.code === 'string' && SIDE_QUESTION_FAILURE_CODES.includes(result.code)
            ? result.code as SideQuestionFailedError['code']
            : undefined
        throw new SideQuestionFailedError(result.error, code)
    }
    if (typeof result?.answer !== 'string') {
        throw new Error('Unexpected side question response')
    }
    return { answer: result.answer }
}

export type RpcCommandResponse = CommandResponse
export type FileSearchOptions = {
    query: string
    limit: number
}
export type RpcReadFileResponse = FileReadResponse
export type RpcGeneratedImageResponse = GeneratedImageResponse
export type RpcUploadFileResponse = UploadFileResponse
export type RpcDeleteUploadResponse = DeleteUploadResponse
export type RpcDirectoryEntry = DirectoryEntry
export type RpcListDirectoryResponse = ListDirectoryResponse
export type RpcStatFilesResponse = StatFilesResponse
export type RpcPathExistsResponse = PathExistsResponse
export type RpcCodexModel = CodexModelSummary
export type RpcListCodexModelsResponse = CodexModelsResponse
export type RpcListCodexSessionsResponse = ListCodexSessionsRpcResponse
export type RpcListPiSessionsResponse = ListPiSessionsRpcResponse
export type RpcListClaudeSessionsResponse = ListClaudeSessionsRpcResponse
export type RpcListAgySessionsResponse = ListAgySessionsRpcResponse
export type RpcArchiveCodexSessionResponse = ArchiveCodexSessionRpcResponse
export type RpcCursorModel = CursorModelSummary
export type RpcListCursorModelsResponse = CursorModelsResponse
export type RpcCursorChatStoreStatus = CursorChatStoreStatus
export type RpcOpencodeModel = OpencodeModelSummary
export type RpcListOpencodeModelsResponse = OpencodeModelsResponse
export type RpcListGrokModelsResponse = GrokModelsResponse
export type RpcListCopilotModelsResponse = CopilotModelsResponse
export type RpcListGrokReasoningEffortOptionsResponse = GrokReasoningEffortResponse
export type RpcListOpencodeReasoningEffortOptionsResponse = OpencodeReasoningEffortResponse
export type RpcListAgyModelsResponse = AgyModelsResponse
export type RpcListPiModelsResponse = PiModelsResponse

export class RpcGateway {
    /** Set by the sync engine; see {@link SandboxPolicy}. */
    sandboxPolicy: SandboxPolicy | null = null
    /** Set by the hub when dugong 2.0 pilot is enabled; see {@link PilotHandoffPolicy}. */
    pilotHandoffPolicy: PilotHandoffPolicy | null = null
    /** Set by the hub when dugong 2.0 pilot is enabled; see {@link TaskMemoryPolicy}. */
    taskMemoryPolicy: TaskMemoryPolicy | null = null
    goalLeadPolicy: GoalLeadPolicy | null = null

    constructor(
        private readonly io: Server,
        private readonly rpcRegistry: RpcRegistry
    ) {
    }

    async approvePermission(
        sessionId: string,
        requestId: string,
        mode?: PermissionMode,
        allowTools?: string[],
        decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort',
        answers?: Record<string, string[]> | Record<string, { answers: string[] }>
    ): Promise<void> {
        await this.sessionRpc(sessionId, RPC_METHODS.Permission, {
            id: requestId,
            approved: true,
            mode,
            allowTools,
            decision,
            answers
        })
    }

    async denyPermission(
        sessionId: string,
        requestId: string,
        decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
    ): Promise<void> {
        await this.sessionRpc(sessionId, RPC_METHODS.Permission, {
            id: requestId,
            approved: false,
            decision
        })
    }

    async abortSession(sessionId: string): Promise<void> {
        await this.sessionRpc(sessionId, RPC_METHODS.Abort, { reason: 'User aborted via Telegram Bot' })
    }

    async switchSession(sessionId: string, to: 'remote' | 'local'): Promise<void> {
        await this.sessionRpc(sessionId, RPC_METHODS.Switch, { to })
    }

    async requestSessionConfig(
        sessionId: string,
        config: {
            permissionMode?: PermissionMode
            model?: { provider: string; modelId: string } | string | null
            modelReasoningEffort?: string | null
            effort?: string | null
            collaborationMode?: CodexCollaborationMode
            copilotAgentMode?: CopilotAgentMode
        }
    ): Promise<unknown> {
        return await this.sessionRpc(sessionId, RPC_METHODS.SetSessionConfig, config)
    }

    async killSession(sessionId: string, request: KillSessionRequest = {}): Promise<void> {
        await this.sessionRpc(sessionId, RPC_METHODS.KillSession, request)
    }

    async stopRunnerSession(machineId: string, sessionId: string): Promise<'stopped' | 'already_gone' | 'still_alive'> {
        const result = await this.machineRpc(machineId, RPC_METHODS.StopSession, { sessionId })
        const status = result && typeof result === 'object' ? (result as { status?: unknown }).status : undefined
        if (status === 'stopped' || status === 'already_gone' || status === 'still_alive') return status
        throw new Error('Unexpected stop-session response')
    }

    async handoffSessionToLocal(sessionId: string): Promise<void> {
        await this.sessionRpc(sessionId, RPC_METHODS.HandoffLocal, {})
    }

    /**
     * KNOWN GAP — this call inherits `DEFAULT_RPC_TIMEOUT_MS` (30s), while the
     * runner waits `DUGONG_RUNNER_WEBHOOK_TIMEOUT_MS` (default 15s) for the
     * child's "session started" webhook and documents real starts taking
     * "30s – 60min" on a heavy `--resume` (see `cli/src/runner/run.ts`).
     *
     * Raising the runner's knob past 30s therefore buys nothing here: the hub
     * gives up first, a board card settles as failed, and the session the
     * runner goes on to register has no card left to attach to. Observed while
     * resuming an adopted 366-message transcript.
     *
     * Left as-is deliberately. Fixing it means either a spawn-specific timeout
     * that tracks the runner's, or not settling the run on timeout and instead
     * claiming the session when it shows up — for an adopted card
     * `metadata.claudeSessionId` is an exact key for that.
     */
    async spawnSession(
        machineId: string,
        directory: string,
        agent: AgentFlavor = 'claude',
        model?: string,
        modelReasoningEffort?: string,
        yolo?: boolean,
        sessionType?: 'simple' | 'worktree',
        worktreeName?: string,
        resumeSessionId?: string,
        effort?: string,
        permissionMode?: PermissionMode,
        serviceTier?: string,
        existingSessionId?: string,
        collaborationMode?: CodexCollaborationMode,
        copilotAgentMode?: CopilotAgentMode,
        startingMode?: 'remote' | 'pty',
        // Hub session id to reuse for this spawn. When set, the runner boots the
        // CLI with `--hapi-session-id`, so the child reuses the existing hub
        // session row (same id) instead of minting a new one.
        forkSession?: boolean,
        // Trailing bag for anything added from here on. The positional list is
        // already sixteen long; growing it further makes every call site count
        // arguments to add one field.
        extra?: SpawnExtra
    ): Promise<{ type: 'success'; sessionId: string } | { type: 'error'; message: string }> {
        // Every spawn passes here, so a bug fix card's agent cannot be resumed,
        // reopened or forked out of its sandbox by a path that forgot to ask.
        const sandbox = extra?.sandbox ?? this.sandboxPolicy?.({ directory, existingSessionId, resumeSessionId })
        const goalLead = !extra?.assistant && !sandbox
            ? (extra?.goalLead || this.goalLeadPolicy?.({ existingSessionId }) || undefined)
            : undefined
        const pilotHandoff = !extra?.assistant && !sandbox && !goalLead && (
            extra?.pilotHandoff === true || this.pilotHandoffPolicy?.({ existingSessionId }) === true
        )
        const taskMemoryIndex = !extra?.assistant && !sandbox && !goalLead
            ? (extra?.taskMemoryIndex?.trim() || this.taskMemoryPolicy?.({ existingSessionId })?.trim() || undefined)
            : undefined
        try {
            const result = await this.machineRpc(
                machineId,
                RPC_METHODS.SpawnHappySession,
                {
                    type: 'spawn-in-directory',
                    directory,
                    agent,
                    model,
                    modelReasoningEffort,
                    yolo,
                    sessionType,
                    worktreeName,
                    worktreeBaseRef: extra?.worktreeBaseRef,
                    resumeSessionId,
                    effort,
                    permissionMode,
                    serviceTier,
                    existingSessionId,
                    sessionId: existingSessionId,
                    collaborationMode,
                    copilotAgentMode,
                    startingMode,
                    forkSession: forkSession === true,
                    ...(extra?.assistant ? { assistant: extra.assistant } : {}),
                    ...(sandbox ? { sandbox } : {}),
                    ...(pilotHandoff ? { pilotHandoff: true } : {}),
                    ...(taskMemoryIndex ? { taskMemoryIndex } : {}),
                    ...(goalLead ? { goalLead } : {}),
                    ...buildAccountSpawnFields(extra)
                }
            )
            if (result && typeof result === 'object') {
                const obj = result as Record<string, unknown>
                if (obj.type === 'success' && typeof obj.sessionId === 'string') {
                    return { type: 'success', sessionId: obj.sessionId }
                }
                if (obj.type === 'error' && typeof obj.errorMessage === 'string') {
                    return { type: 'error', message: obj.errorMessage }
                }
                if (obj.type === 'requestToApproveDirectoryCreation' && typeof obj.directory === 'string') {
                    return { type: 'error', message: `Directory creation requires approval: ${obj.directory}` }
                }
                if (typeof obj.error === 'string') {
                    return { type: 'error', message: obj.error }
                }
                if (obj.type !== 'success' && typeof obj.message === 'string') {
                    return { type: 'error', message: obj.message }
                }
            }
            const details = typeof result === 'string'
                ? result
                : (() => {
                    try {
                        return JSON.stringify(result)
                    } catch {
                        return String(result)
                    }
                })()
            return { type: 'error', message: `Unexpected spawn result: ${details}` }
        } catch (error) {
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        }
    }

    async listMachineDirectory(machineId: string, path: string, includeHidden?: boolean): Promise<RpcListDirectoryResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.ListMachineDirectory, { path, includeHidden }) as RpcListDirectoryResponse | unknown
        if (!result || typeof result !== 'object') {
            return { success: false, error: 'Unexpected list-directory result' }
        }
        return result as RpcListDirectoryResponse
    }

    async createMachineDirectory(machineId: string, path: string): Promise<MachineCreateDirectoryResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.CreateMachineDirectory, { path }) as MachineCreateDirectoryResponse | unknown
        if (!result || typeof result !== 'object') {
            return { success: false, error: 'Unexpected create-directory result' }
        }
        return result as MachineCreateDirectoryResponse
    }

    async getAgentQuotas(machineId: string, options?: { refresh?: boolean }): Promise<AgentQuotasResponse> {
        const params = options?.refresh ? { refresh: true } : {}
        const result = await this.machineRpc(machineId, RPC_METHODS.AgentQuotas, params, AGENT_QUOTAS_RPC_TIMEOUT_MS)
        return AgentQuotasResponseSchema.parse(result)
    }

    async probeAccountHotSwap(
        machineId: string,
        request: AccountHotSwapProbeRequest
    ): Promise<AccountHotSwapProbeResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.AccountHotSwapProbe, request, 10_000)
        return AccountHotSwapProbeResponseSchema.parse(result)
    }

    async checkPathsExist(machineId: string, paths: string[]): Promise<Record<string, boolean>> {
        const result = await this.machineRpc(machineId, RPC_METHODS.PathExists, { paths }) as RpcPathExistsResponse | unknown
        if (!result || typeof result !== 'object') {
            throw new Error('Unexpected path-exists result')
        }

        const existsValue = (result as RpcPathExistsResponse).exists
        if (!existsValue || typeof existsValue !== 'object') {
            throw new Error('Unexpected path-exists result')
        }

        const exists: Record<string, boolean> = {}
        for (const [key, value] of Object.entries(existsValue)) {
            exists[key] = value === true
        }
        return exists
    }

    async getCursorChatStoreStatus(
        machineId: string,
        workspacePath: string,
        cursorSessionId: string,
        homeDir?: string
    ): Promise<RpcCursorChatStoreStatus> {
        const result = await this.machineRpc(
            machineId,
            RPC_METHODS.CursorChatStoreStatus,
            { workspacePath, cursorSessionId, homeDir }
        )
        return CursorChatStoreStatusSchema.parse(result)
    }

    async stopRunner(machineId: string): Promise<void> {
        await this.machineRpc(machineId, RPC_METHODS.StopRunner, {})
    }

    /**
     * Tear down a board task's git worktree on its machine.
     *
     * Machine-scoped, not session-scoped: a task's worktree normally outlives
     * the session that created it, so a session-scoped call could only ever
     * clean up worktrees that do not need cleaning up yet.
     */
    async removeWorktree(
        machineId: string,
        request: RemoveWorktreeRequest
    ): Promise<RemoveWorktreeResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.RemoveWorktree, request)
        return RemoveWorktreeResponseSchema.parse(result)
    }

    /**
     * Run a shell command in a session's working tree.
     *
     * The CLI handler confines `cwd` to the session's own directory, so this
     * cannot reach outside the checkout the agent was given. Used by the review
     * flow to push a task branch — pushing has to happen on the machine that
     * holds the worktree, and the hub only ever sees the repo through this.
     */
    async runBash(
        sessionId: string,
        options: { command: string; cwd?: string; timeout?: number }
    ): Promise<RpcCommandResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.Bash, options) as RpcCommandResponse
    }

    async getGitStatus(sessionId: string, cwd?: string): Promise<RpcCommandResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.GitStatus, { cwd }) as RpcCommandResponse
    }

    async getGitDiffNumstat(sessionId: string, options: { cwd?: string; staged?: boolean }): Promise<RpcCommandResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.GitDiffNumstat, options) as RpcCommandResponse
    }

    async getGitDiffFile(sessionId: string, options: { cwd?: string; filePath: string; staged?: boolean }): Promise<RpcCommandResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.GitDiffFile, options) as RpcCommandResponse
    }

    async readSessionFile(sessionId: string, path: string): Promise<RpcReadFileResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ReadFile, { path }) as RpcReadFileResponse
    }

    async readGeneratedImage(sessionId: string, imageId: string): Promise<RpcGeneratedImageResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ReadGeneratedImage, { id: imageId }) as RpcGeneratedImageResponse
    }

    async listDirectory(sessionId: string, path: string): Promise<RpcListDirectoryResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListDirectory, { path }) as RpcListDirectoryResponse
    }

    async statFiles(sessionId: string, paths: string[]): Promise<RpcStatFilesResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.StatFiles, { paths }) as RpcStatFilesResponse
    }

    async uploadFile(sessionId: string, filename: string, content: string, mimeType: string): Promise<RpcUploadFileResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.UploadFile, { sessionId, filename, content, mimeType }) as RpcUploadFileResponse
    }

    async initChunkedUpload(sessionId: string, request: InitChunkedUploadRequest): Promise<InitChunkedUploadResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.UploadInit, { sessionId, ...request }) as InitChunkedUploadResponse
    }

    async uploadFileChunk(sessionId: string, uploadId: string, index: number, content: string): Promise<UploadChunkResponse> {
        return await this.sessionRpc(
            sessionId,
            RPC_METHODS.UploadChunk,
            { sessionId, uploadId, index, content },
            UPLOAD_CHUNK_RPC_TIMEOUT_MS
        ) as UploadChunkResponse
    }

    async finalizeChunkedUpload(sessionId: string, uploadId: string): Promise<RpcUploadFileResponse> {
        return await this.sessionRpc(
            sessionId,
            RPC_METHODS.UploadFinalize,
            { sessionId, uploadId },
            UPLOAD_CHUNK_RPC_TIMEOUT_MS
        ) as RpcUploadFileResponse
    }

    async abortChunkedUpload(sessionId: string, uploadId: string): Promise<AbortChunkedUploadResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.UploadAbort, { sessionId, uploadId }) as AbortChunkedUploadResponse
    }

    async deleteUploadFile(sessionId: string, path: string): Promise<RpcDeleteUploadResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.DeleteUpload, { sessionId, path }) as RpcDeleteUploadResponse
    }

    async runRipgrep(sessionId: string, args: string[], cwd?: string, fileSearch?: FileSearchOptions): Promise<RpcCommandResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.Ripgrep, { args, cwd, fileSearch }) as RpcCommandResponse
    }

    async listSlashCommands(sessionId: string, agent: string): Promise<SlashCommandsResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListSlashCommands, { agent }) as SlashCommandsResponse
    }

    async listSkills(sessionId: string, flavor?: string): Promise<{
        success: boolean
        skills?: Array<{ name: string; description?: string }>
        error?: string
    }> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListSkills, { flavor }) as {
            success: boolean
            skills?: Array<{ name: string; description?: string }>
            error?: string
        }
    }

    async listClaudeModelsForMachine(machineId: string): Promise<ClaudeModelsResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.ListClaudeModels, {}, MODEL_LIST_RPC_TIMEOUT_MS) as ClaudeModelsResponse
    }

    async listCodexModelsForMachine(machineId: string): Promise<RpcListCodexModelsResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.ListCodexModels, {}, MODEL_LIST_RPC_TIMEOUT_MS) as RpcListCodexModelsResponse
    }

    async listCodexModelsForSession(sessionId: string): Promise<RpcListCodexModelsResponse> {
        return await this.sessionRpc(
            sessionId,
            RPC_METHODS.ListCodexModels,
            {},
            MODEL_LIST_RPC_TIMEOUT_MS
        ) as RpcListCodexModelsResponse
    }

    /**
     * A listing reads only the ends of each rollout and answers in about a
     * second, so it gets the ordinary timeout; an import still converts whole
     * rollouts and keeps the long one.
     */
    async listCodexSessionsForMachine(machineId: string, cwd?: string | null, sessionIds?: string[], userRoots?: string[]): Promise<RpcListCodexSessionsResponse> {
        const timeoutMs = sessionIds?.length ? MODEL_LIST_RPC_TIMEOUT_MS : DEFAULT_RPC_TIMEOUT_MS
        const result = await this.machineRpc(machineId, RPC_METHODS.ListCodexSessions, { cwd: cwd ?? null, sessionIds, ...(userRoots ? { userRoots } : {}) }, timeoutMs)
        return ListCodexSessionsRpcResponseSchema.parse(result)
    }

    async listPiSessionsForMachine(machineId: string, cwd?: string | null, sessionIds?: string[]): Promise<RpcListPiSessionsResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.ListPiSessions, { cwd: cwd ?? null, sessionIds }, MODEL_LIST_RPC_TIMEOUT_MS)
        return ListPiSessionsRpcResponseSchema.parse(result)
    }

    /**
     * A listing reads only the ends of each transcript and an import page is
     * bounded, so either answers in well under a second. The long model-list
     * timeout would only ever be reached by a runner that is never going to
     * answer, and every second of it is a spinner.
     */
    async listClaudeSessionsForMachine(
        machineId: string,
        cwd?: string | null,
        sessionIds?: string[],
        cursor?: ClaudeTranscriptCursor,
        userRoots?: string[]
    ): Promise<RpcListClaudeSessionsResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.ListClaudeSessions, {
            cwd: cwd ?? null,
            sessionIds,
            ...(cursor ? { cursor } : {}),
            ...(userRoots ? { userRoots } : {})
        }, DEFAULT_RPC_TIMEOUT_MS)
        return ListClaudeSessionsRpcResponseSchema.parse(result)
    }

    /** Same shape and timing as the Claude listing: one summaries query and
     *  bounded import pages. */
    async listAgySessionsForMachine(
        machineId: string,
        sessionIds?: string[],
        cursor?: AgyTranscriptCursor,
        userRoots?: string[]
    ): Promise<RpcListAgySessionsResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.ListAgySessions, {
            sessionIds,
            ...(cursor ? { cursor } : {}),
            ...(userRoots ? { userRoots } : {})
        }, DEFAULT_RPC_TIMEOUT_MS)
        return ListAgySessionsRpcResponseSchema.parse(result)
    }

    async archiveCodexSessionForMachine(machineId: string, sessionId: string): Promise<RpcArchiveCodexSessionResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.ArchiveCodexSession, { sessionId }, MODEL_LIST_RPC_TIMEOUT_MS)
        return ArchiveCodexSessionRpcResponseSchema.parse(result)
    }

    async listCursorModelsForSession(sessionId: string): Promise<RpcListCursorModelsResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListCursorModels, {}, MODEL_LIST_RPC_TIMEOUT_MS) as RpcListCursorModelsResponse
    }

    async listCursorModelsForMachine(machineId: string): Promise<RpcListCursorModelsResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.ListCursorModels, {}, MODEL_LIST_RPC_TIMEOUT_MS) as RpcListCursorModelsResponse
    }

    async listOpencodeModelsForSession(sessionId: string): Promise<RpcListOpencodeModelsResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListOpencodeModels, {}) as RpcListOpencodeModelsResponse
    }

    async listOpencodeModelsForCwd(machineId: string, cwd: string): Promise<RpcListOpencodeModelsResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.ListOpencodeModelsForCwd, { cwd }) as RpcListOpencodeModelsResponse
    }

    async listGrokModelsForCwd(machineId: string, cwd: string): Promise<RpcListGrokModelsResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.ListGrokModelsForCwd, { cwd }) as RpcListGrokModelsResponse
    }

    async listGrokModelsForSession(sessionId: string): Promise<RpcListGrokModelsResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListGrokModels, {}) as RpcListGrokModelsResponse
    }

    async listGrokReasoningEffortOptionsForSession(sessionId: string): Promise<RpcListGrokReasoningEffortOptionsResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListGrokReasoningEffortOptions, {}) as RpcListGrokReasoningEffortOptionsResponse
    }

    async listCopilotModelsForCwd(machineId: string, cwd: string): Promise<RpcListCopilotModelsResponse> {
        return await this.machineRpc(
            machineId,
            RPC_METHODS.ListCopilotModelsForCwd,
            { cwd },
            MODEL_LIST_RPC_TIMEOUT_MS
        ) as RpcListCopilotModelsResponse
    }

    async listCopilotModelsForSession(sessionId: string): Promise<RpcListCopilotModelsResponse> {
        return await this.sessionRpc(
            sessionId,
            RPC_METHODS.ListCopilotModels,
            {},
            MODEL_LIST_RPC_TIMEOUT_MS
        ) as RpcListCopilotModelsResponse
    }

    /** Generic Pi RPC call — routes all Pi-specific session RPCs through
     *  a single entry point instead of per-method wrappers. */
    async callPiRpc<T = unknown>(sessionId: string, method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
        return await this.sessionRpc(sessionId, method, params ?? {}, timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS) as T
    }

    /**
     * Ask the CLI to deliver one queued message into the active Pi turn
     * (Pi native steer). Only the pi flavor registers this handler.
     */
    async steerQueuedMessage(
        sessionId: string,
        localId: string
    ): Promise<{ steered: boolean; error?: string }> {
        return await this.sessionRpc(sessionId, RPC_METHODS.SteerQueuedMessage, { localId }) as {
            steered: boolean
            error?: string
        }
    }

    async forkConversation(
        sessionId: string,
        params: { messageLocalId?: string }
    ): Promise<import('@hapi/protocol/apiTypes').ForkConversationRpcResult> {
        return await this.sessionRpc(
            sessionId,
            RPC_METHODS.ForkConversation,
            params,
            120_000
        ) as import('@hapi/protocol/apiTypes').ForkConversationRpcResult
    }

    /**
     * Ask the session's runner first: it runs whatever code was deployed
     * last, while a session process keeps the code it started with. Fall back
     * to the session process when that machine has no runner taking /btw
     * (offline, or a runner from before this route).
     */
    async askSideQuestion(session: SideQuestionTarget, question: string): Promise<{ answer: string }> {
        const metadata = session.metadata
        if (metadata?.machineId && metadata.claudeSessionId) {
            try {
                return readSideQuestionResult(await this.machineRpc(
                    metadata.machineId,
                    RPC_METHODS.SideQuestion,
                    {
                        question,
                        nativeSessionId: metadata.claudeSessionId,
                        cwd: metadata.path,
                        ...(session.model ? { model: session.model } : {})
                    } satisfies SideQuestionMachineRequest,
                    SIDE_QUESTION_RPC_TIMEOUT_MS
                ))
            } catch (error) {
                // No runner, or one that may not fork there (a session started
                // outside its workspace roots): the session process can still answer.
                const runnerCannotAnswer = error instanceof RpcTargetMissingError
                    || (error instanceof SideQuestionFailedError && error.code === 'side_question_outside_roots')
                if (!runnerCannotAnswer) throw error
            }
        }
        return readSideQuestionResult(await this.sessionRpc(
            session.id,
            RPC_METHODS.SideQuestion,
            { question },
            SIDE_QUESTION_RPC_TIMEOUT_MS
        ))
    }

    /** Tool-less one-shot prompt on a machine's runner (bug report triage). */
    async oneShotPrompt(machineId: string, request: OneShotPromptRequest): Promise<string> {
        const result = await this.machineRpc(machineId, RPC_METHODS.OneShotPrompt, request, ONE_SHOT_RPC_TIMEOUT_MS) as OneShotPromptRpcResult
        if (result && typeof result === 'object' && 'text' in result && typeof result.text === 'string') return result.text
        throw new Error(result && typeof result === 'object' && 'error' in result ? String(result.error) : 'No answer from the runner')
    }

    async rewindConversation(
        sessionId: string,
        params: { messageLocalId: string }
    ): Promise<import('@hapi/protocol/apiTypes').RewindConversationRpcResult> {
        return await this.sessionRpc(
            sessionId,
            RPC_METHODS.RewindConversation,
            params,
            120_000
        ) as import('@hapi/protocol/apiTypes').RewindConversationRpcResult
    }

    async listOpencodeReasoningEffortOptionsForSession(sessionId: string): Promise<RpcListOpencodeReasoningEffortOptionsResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListOpencodeReasoningEffortOptions, {}) as RpcListOpencodeReasoningEffortOptionsResponse
    }

    async listAgyModelsForMachine(machineId: string): Promise<RpcListAgyModelsResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.ListAgyModels, {}, MODEL_LIST_RPC_TIMEOUT_MS) as RpcListAgyModelsResponse
    }

    async listPiModelsForMachine(machineId: string): Promise<RpcListPiModelsResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.ListPiModelsForMachine, {}, MODEL_LIST_RPC_TIMEOUT_MS) as RpcListPiModelsResponse
    }

    private async sessionRpc(
        sessionId: string,
        method: string,
        params: unknown,
        timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS
    ): Promise<unknown> {
        return await this.rpcCall(`${sessionId}:${method}`, params, timeoutMs)
    }

    private async machineRpc(
        machineId: string,
        method: string,
        params: unknown,
        timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS
    ): Promise<unknown> {
        return await this.rpcCall(`${machineId}:${method}`, params, timeoutMs)
    }

    private async rpcCall(method: string, params: unknown, timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS): Promise<unknown> {
        const socketId = this.rpcRegistry.getSocketIdForMethod(method)
        if (!socketId) {
            throw new RpcTargetMissingError(method, 'handler-not-registered')
        }

        const socket = this.io.of('/cli').sockets.get(socketId)
        if (!socket) {
            throw new RpcTargetMissingError(method, 'socket-disconnected')
        }

        const response = await socket.timeout(timeoutMs).emitWithAck('rpc-request', {
            method,
            params: JSON.stringify(params)
        }) as unknown

        if (typeof response !== 'string') {
            return response
        }

        try {
            return JSON.parse(response) as unknown
        } catch {
            return response
        }
    }
}
