/**
 * WebSocket client for machine/runner communication with hapi-hub
 */

import { io, type Socket } from 'socket.io-client'
import { mkdir, readdir, realpath, stat } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path'
import { logger } from '@/ui/logger'
import { configuration } from '@/configuration'
import type { ClientToServerEvents, ServerToClientEvents, Update, UpdateMachineBody } from '@hapi/protocol'
import {
    AccountHotSwapProbeRequestSchema,
    ArchiveCodexSessionRpcRequestSchema,
    ListAgySessionsRpcRequestSchema,
    ListClaudeSessionsRpcRequestSchema,
    ListCodexSessionsRpcRequestSchema,
    ListPiSessionsRpcRequestSchema,
    RemoveWorktreeRequestSchema,
    type AccountHotSwapProbeResponse,
    type AgentQuotasRequest,
    type AgentQuotasResponse,
    type ArchiveCodexSessionRpcResponse,
    type ListAgySessionsRpcResponse,
    type ListClaudeSessionsRpcResponse,
    type ListCodexSessionsRpcResponse,
    type ListPiSessionsRpcResponse,
    type MachineCreateDirectoryResponse,
    type MachineDirectoryEntry,
    type MachineListDirectoryResponse,
    type PathExistsResponse,
    type RemoveWorktreeRequest,
    type RemoveWorktreeResponse
} from '@hapi/protocol/apiTypes'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { RUNNER_CAPABILITIES } from '@hapi/protocol'
import type { RunnerState, Machine, MachineMetadata } from './types'
import { RunnerStateSchema, MachineMetadataSchema } from './types'
import { getInstalledCliMtimeMs } from '@/runner/controlClient'
import { backoff } from '@/utils/time'
import { getInvokedCwd } from '@/utils/invokedCwd'
import { RpcHandlerManager } from './rpc/RpcHandlerManager'
import { registerCommonHandlers } from '../modules/common/registerCommonHandlers'
import {
    listOpencodeModelsForCwd,
    type ListOpencodeModelsForCwdRequest,
    type ListOpencodeModelsForCwdResponse
} from '../modules/common/opencodeModels'
import {
    listGrokModelsForCwd,
    type ListGrokModelsForCwdRequest,
    type ListGrokModelsForCwdResponse
} from '../modules/common/grokModels'
import {
    listCopilotModelsForCwd,
    type ListCopilotModelsForCwdRequest,
    type ListCopilotModelsForCwdResponse
} from '../modules/common/copilotModels'
import type { SpawnSessionOptions, SpawnSessionResult } from '../modules/common/rpcTypes'
import { applyVersionedAck } from './versionedUpdate'
import { archiveLocalCodexSession, listLocalCodexSessionSummaries, listLocalCodexSessionsWithMessagesByIds } from '../modules/common/codexSessions'
import { listLocalPiSessionSummaries, listLocalPiSessionsWithMessagesByIds } from '../modules/common/piSessions'
import { listLocalClaudeSessionSummaries, listLocalClaudeSessionsWithMessagesByIds } from '../modules/common/claudeSessions'
import { listLocalAgySessionSummaries, listLocalAgySessionsWithMessagesByIds } from '../modules/common/agySessions'
import { isSessionOwnedByUser } from '../modules/common/userOwnedSession'
import { buildSocketIoExtraHeaderOptions } from './hubExtraHeaders'
import { collectMachineHealth } from '@/utils/machineHealth'
import { inspectCursorChatStore } from '@/cursor/cursorChatStoreStatus'
import { homedir } from 'node:os'
import { OneShotPromptRequestSchema, SideQuestionMachineRequestSchema, type CursorChatStoreStatus, type OneShotPromptRpcResult, type SideQuestionRpcResult } from '@hapi/protocol/apiTypes'
import { answerSideQuestionRpc } from '@/claude/sideQuestion'
import { answerOneShotRpc } from '@/claude/oneShot'
import { getAgentQuotasResponse } from '@/agent/agentQuotas'
import {
    recordAccountCooldown,
    selectHealthyAccountForLaunch,
    SYSTEM_DEFAULT_ACCOUNT_ID
} from '@/agent/accountPool'

type MachineRpcHandlers = {
    spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>
    stopSession: (sessionId: string) => Promise<'stopped' | 'already_gone' | 'still_alive'>
    requestShutdown: () => void
    removeWorktree: (options: RemoveWorktreeRequest) => Promise<RemoveWorktreeResponse>
}

interface PathExistsRequest {
    paths: string[]
}

interface ListMachineDirectoryRequest {
    path: string
    includeHidden?: boolean
}

interface CreateMachineDirectoryRequest {
    path: string
}

interface CursorChatStoreStatusRequest {
    workspacePath: string
    cursorSessionId: string
    homeDir?: string
}

export function normalizeWindowsDriveRoot(path: string): string {
    return /^[A-Za-z]:$/.test(path) ? `${path}\\` : path
}

function canonicalRealpathSync(path: string): string {
    return normalizeWindowsDriveRoot(realpathSync.native(path))
}

function normalizeWorkspaceRoots(paths?: string[]): string[] | undefined {
    if (!paths?.length) {
        return undefined
    }

    const normalized = Array.from(new Set(paths.map((path) => {
        try {
            return canonicalRealpathSync(path)
        } catch {
            return normalizeWindowsDriveRoot(resolvePath(path))
        }
    })))

    return normalized.length > 0 ? normalized : undefined
}

function workspaceRootsEqual(left?: string[], right?: string[]): boolean {
    const normalizedLeft = left ?? []
    const normalizedRight = right ?? []
    if (normalizedLeft.length !== normalizedRight.length) {
        return false
    }

    return normalizedLeft.every((value, index) => value === normalizedRight[index])
}

function formatWorkspaceRoots(paths?: string[]): string {
    return paths?.length ? paths.join(', ') : '(none)'
}

function handleAccountHotSwapProbe(params: unknown): AccountHotSwapProbeResponse {
    const parsed = AccountHotSwapProbeRequestSchema.safeParse(params)
    if (!parsed.success) {
        return {
            canHotSwap: false,
            targetAccountId: null,
            autoHotSwap: false,
            allCoolingDown: false,
            earliestResetAtMs: null
        }
    }
    const { provider, currentAccountId, excludeAccountIds, resetsAtMs, reason } = parsed.data
    const currentId = currentAccountId?.trim() || SYSTEM_DEFAULT_ACCOUNT_ID
    if (typeof resetsAtMs === 'number' && Number.isFinite(resetsAtMs)) {
        recordAccountCooldown(provider, currentId, resetsAtMs, reason)
    }
    const excludeSet = new Set<string>([currentId, ...(excludeAccountIds ?? [])])
    const selection = selectHealthyAccountForLaunch({
        provider,
        excludeAccountIds: [...excludeSet],
        requireHotSwap: true
    })
    const targetAccountId = selection.accountId && !excludeSet.has(selection.accountId)
        ? selection.accountId
        : null
    return {
        canHotSwap: targetAccountId !== null,
        targetAccountId,
        autoHotSwap: selection.autoHotSwap,
        allCoolingDown: selection.allCoolingDown,
        earliestResetAtMs: selection.earliestResetAtMs
    }
}

function extractSpawnAccountParams(params: Record<string, unknown> | null | undefined): Pick<
    SpawnSessionOptions,
    'accountId' | 'excludeAccountId' | 'hotSwapAccount'
> {
    if (!params) return {}
    const accountId = typeof params.accountId === 'string' && params.accountId.trim().length > 0
        ? params.accountId.trim()
        : undefined
    const excludeAccountId = typeof params.excludeAccountId === 'string' && params.excludeAccountId.trim().length > 0
        ? params.excludeAccountId.trim()
        : undefined
    const hotSwapAccount = params.hotSwapAccount === true ? true : undefined
    return { accountId, excludeAccountId, hotSwapAccount }
}

export class ApiMachineClient {
    private socket!: Socket<ServerToClientEvents, ClientToServerEvents>
    private keepAliveInterval: NodeJS.Timeout | null = null
    private keepAliveStartTimeout: ReturnType<typeof setTimeout> | null = null
    private rpcHandlerManager: RpcHandlerManager

    private readonly normalizedWorkspaceRoots: string[] | undefined

    constructor(
        private readonly token: string,
        private readonly machine: Machine,
        private readonly workspaceRoots?: string[]
    ) {
        // Realpath roots once so all subsequent comparisons are against
        // canonical, symlink-resolved locations. Falls back to lexical
        // resolution if realpath fails so we still get protection.
        this.normalizedWorkspaceRoots = normalizeWorkspaceRoots(workspaceRoots)

        this.rpcHandlerManager = new RpcHandlerManager({
            scopePrefix: this.machine.id,
            logger: (msg, data) => logger.debug(msg, data)
        })

        registerCommonHandlers(this.rpcHandlerManager, getInvokedCwd())

        this.rpcHandlerManager.registerHandler<AgentQuotasRequest, AgentQuotasResponse>(
            RPC_METHODS.AgentQuotas,
            async (params) => await getAgentQuotasResponse({ refresh: params?.refresh === true })
        )

        this.rpcHandlerManager.registerHandler<unknown, AccountHotSwapProbeResponse>(
            RPC_METHODS.AccountHotSwapProbe,
            async (params) => handleAccountHotSwapProbe(params)
        )

        this.rpcHandlerManager.registerHandler<PathExistsRequest, PathExistsResponse>(RPC_METHODS.PathExists, async (params) => {
            const rawPaths = Array.isArray(params?.paths) ? params.paths : []
            const uniquePaths = Array.from(new Set(rawPaths.filter((path): path is string => typeof path === 'string')))
            const exists: Record<string, boolean> = {}

            await Promise.all(uniquePaths.map(async (path) => {
                const trimmed = path.trim()
                if (!trimmed) return
                try {
                    const stats = await stat(trimmed)
                    exists[trimmed] = stats.isDirectory()
                } catch {
                    exists[trimmed] = false
                }
            }))

            return { exists }
        })

        // /btw for any Claude session on this machine. The hub asks here
        // first: this process is replaced on every deploy, a session process
        // is not. Same directory gate as spawn (assistants live in the home dir).
        this.rpcHandlerManager.registerHandler<unknown, SideQuestionRpcResult>(RPC_METHODS.SideQuestion, async (params) => {
            const parsed = SideQuestionMachineRequestSchema.safeParse(params)
            if (!parsed.success) {
                throw new Error('Invalid side question')
            }
            const cwd = await this.resolveForWorkspaceCheck(parsed.data.cwd)
            const assistantRoot = await this.resolveForWorkspaceCheck(join(configuration.happyHomeDir, 'assistant'))
            if (!this.isWithinWorkspaceRoots(cwd) && !cwd.startsWith(assistantRoot + sep)) {
                return { error: 'Session directory is outside this machine\'s workspace roots', code: 'side_question_outside_roots' }
            }
            return await answerSideQuestionRpc({
                nativeSessionId: parsed.data.nativeSessionId,
                question: parsed.data.question,
                cwd,
                model: parsed.data.model
            })
        })

        // Tool-less, session-less prompt (bug report triage): runs in a temp
        // dir, so no workspace-root check applies.
        this.rpcHandlerManager.registerHandler<unknown, OneShotPromptRpcResult>(RPC_METHODS.OneShotPrompt, async (params) => {
            const parsed = OneShotPromptRequestSchema.safeParse(params)
            if (!parsed.success) {
                throw new Error('Invalid one-shot prompt')
            }
            return await answerOneShotRpc(parsed.data)
        })

        this.rpcHandlerManager.registerHandler<CursorChatStoreStatusRequest, CursorChatStoreStatus>(
            RPC_METHODS.CursorChatStoreStatus,
            async (params) => {
                const recordedHome = typeof params?.homeDir === 'string' ? params.homeDir.trim() : ''
                return await inspectCursorChatStore({
                    home: recordedHome || homedir(),
                    workspacePath: typeof params?.workspacePath === 'string' ? params.workspacePath : '',
                    cursorSessionId: typeof params?.cursorSessionId === 'string' ? params.cursorSessionId : ''
                })
            }
        )

        // A new project starts as an empty folder, and making one used to mean a
        // terminal. Same fence as browsing: the runner creates only where it would
        // list. One level only — the picker always asks from inside an existing
        // folder, and a typo that spawned a whole chain would be hard to undo.
        this.rpcHandlerManager.registerHandler<CreateMachineDirectoryRequest, MachineCreateDirectoryResponse>(RPC_METHODS.CreateMachineDirectory, async (params) => {
            if (!this.normalizedWorkspaceRoots?.length) {
                return { success: false, error: 'Workspace browsing is not enabled for this machine' }
            }

            const rawPath = typeof params?.path === 'string' ? params.path.trim() : ''
            if (!rawPath) {
                return { success: false, error: 'Path is required' }
            }

            const targetPath = await this.resolveForWorkspaceCheck(rawPath)
            if (!this.isWithinWorkspaceRoots(targetPath)) {
                return { success: false, error: 'Path is outside workspace roots' }
            }

            try {
                await mkdir(targetPath)
                return { success: true, path: targetPath }
            } catch (error) {
                const code = (error as NodeJS.ErrnoException | null)?.code
                if (code === 'EEXIST') {
                    return { success: false, error: 'A file or folder with that name already exists' }
                }
                if (code === 'ENOENT') {
                    return { success: false, error: 'Parent folder does not exist' }
                }
                return { success: false, error: error instanceof Error ? error.message : 'Failed to create directory' }
            }
        })

        this.rpcHandlerManager.registerHandler<ListMachineDirectoryRequest, MachineListDirectoryResponse>(RPC_METHODS.ListMachineDirectory, async (params) => {
            if (!this.normalizedWorkspaceRoots?.length) {
                return { success: false, error: 'Workspace browsing is not enabled for this machine' }
            }

            const rawPath = typeof params?.path === 'string' ? params.path.trim() : ''
            if (!rawPath) {
                return { success: false, error: 'Path is required' }
            }

            const includeHidden = params?.includeHidden === true

            const targetPath = await this.resolveForWorkspaceCheck(rawPath)
            if (!this.isWithinWorkspaceRoots(targetPath)) {
                return { success: false, error: 'Path is outside workspace roots' }
            }

            try {
                const dirStat = await stat(targetPath)
                if (!dirStat.isDirectory()) {
                    return { success: false, error: 'Path is not a directory' }
                }

                const dirEntries = await readdir(targetPath, { withFileTypes: true })
                const entries: MachineDirectoryEntry[] = []

                await Promise.all(dirEntries.map(async (entry) => {
                    if (!includeHidden && entry.name.startsWith('.')) return

                    const fullPath = join(targetPath, entry.name)
                    let type: 'file' | 'directory' | 'other' = 'other'
                    let size: number | undefined
                    let modified: number | undefined
                    let isGitRepo = false

                    if (entry.isDirectory()) {
                        type = 'directory'
                        try {
                            const gitStat = await stat(join(fullPath, '.git'))
                            isGitRepo = gitStat.isDirectory() || gitStat.isFile()
                        } catch {
                            // not a git repo
                        }
                    } else if (entry.isFile()) {
                        type = 'file'
                    }

                    if (!entry.isSymbolicLink()) {
                        try {
                            const stats = await stat(fullPath)
                            size = stats.size
                            modified = stats.mtime.getTime()
                        } catch {
                            // ignore stat errors
                        }
                    }

                    entries.push({ name: entry.name, type, size, modified, isGitRepo })
                }))

                entries.sort((a, b) => {
                    if (a.type === 'directory' && b.type !== 'directory') return -1
                    if (a.type !== 'directory' && b.type === 'directory') return 1
                    return a.name.localeCompare(b.name)
                })

                return { success: true, entries }
            } catch (error) {
                return { success: false, error: error instanceof Error ? error.message : 'Failed to list directory' }
            }
        })

        // OpenCode model discovery spawns an `opencode acp` subprocess scoped to the
        // requested cwd, so it must obey the same workspace-root containment as
        // `list-directory` and `spawn-happy-session`. Re-register the handler that
        // `registerCommonHandlers` installed unguarded with a guarded version that
        // resolves symlinks and rejects paths outside the configured root before
        // delegating to the lower-level probe. This intentionally overwrites the
        // earlier registration on the same scoped method name.
        this.rpcHandlerManager.registerHandler<ListOpencodeModelsForCwdRequest, ListOpencodeModelsForCwdResponse>(
            RPC_METHODS.ListOpencodeModelsForCwd,
            async (params) => {
                const rawCwd = typeof params?.cwd === 'string' ? params.cwd.trim() : ''
                if (!rawCwd) {
                    return { success: false, error: 'cwd is required' }
                }

                const resolvedCwd = await this.resolveForWorkspaceCheck(rawCwd)
                if (!this.isWithinWorkspaceRoots(resolvedCwd)) {
                    return { success: false, error: 'Path is outside workspace roots' }
                }

                return await listOpencodeModelsForCwd(resolvedCwd)
            }
        )

        this.rpcHandlerManager.registerHandler<ListGrokModelsForCwdRequest, ListGrokModelsForCwdResponse>(
            RPC_METHODS.ListGrokModelsForCwd,
            async (params) => {
                const rawCwd = typeof params?.cwd === 'string' ? params.cwd.trim() : ''
                if (!rawCwd) return { success: false, error: 'cwd is required' }

                const resolvedCwd = await this.resolveForWorkspaceCheck(rawCwd)
                if (!this.isWithinWorkspaceRoots(resolvedCwd)) {
                    return { success: false, error: 'Path is outside workspace roots' }
                }

                return await listGrokModelsForCwd(resolvedCwd)
            }
        )

        this.rpcHandlerManager.registerHandler<ListCopilotModelsForCwdRequest, ListCopilotModelsForCwdResponse>(
            RPC_METHODS.ListCopilotModelsForCwd,
            async (params) => {
                const rawCwd = typeof params?.cwd === 'string' ? params.cwd.trim() : ''
                if (!rawCwd) return { success: false, error: 'cwd is required' }

                const resolvedCwd = await this.resolveForWorkspaceCheck(rawCwd)
                if (!this.isWithinWorkspaceRoots(resolvedCwd)) {
                    return { success: false, error: 'Path is outside workspace roots' }
                }

                return await listCopilotModelsForCwd(resolvedCwd)
            }
        )

        this.rpcHandlerManager.registerHandler<unknown, ListCodexSessionsRpcResponse>(
            RPC_METHODS.ListCodexSessions,
            async (params) => {
                const parsed = ListCodexSessionsRpcRequestSchema.safeParse(params)
                if (!parsed.success) return { success: false, error: 'Invalid Codex sessions request' }
                const rawCwd = typeof parsed.data.cwd === 'string' ? parsed.data.cwd.trim() : ''
                if (rawCwd) {
                    const resolvedCwd = await this.resolveForWorkspaceCheck(rawCwd)
                    if (!this.isWithinWorkspaceRoots(resolvedCwd)) {
                        return { success: false, error: 'Path is outside workspace roots' }
                    }
                }
                if (parsed.data.sessionIds) {
                    const found = await listLocalCodexSessionsWithMessagesByIds(new Set(parsed.data.sessionIds))
                    const sessions = []
                    for (const session of found) {
                        if (await this.isLocalSessionWithinWorkspaceRoots(session)) sessions.push(session)
                    }
                    return { success: true, sessions }
                }
                // Both checks run inside the scan, so sessions outside the roots
                // do not use up the listing's limit. Codex files rollouts by
                // date, not directory, so the user's roots cannot narrow what
                // is read — only what is kept.
                const userRoots = parsed.data.userRoots
                if (userRoots && userRoots.length === 0) return { success: true, sessions: [] }
                const sessions = await listLocalCodexSessionSummaries({
                    accept: async (session) => (!userRoots || isSessionOwnedByUser(session.cwd, userRoots))
                        && await this.isLocalSessionWithinWorkspaceRoots(session)
                })
                return { success: true, sessions }
            }
        )

        this.rpcHandlerManager.registerHandler<unknown, ArchiveCodexSessionRpcResponse>(
            RPC_METHODS.ArchiveCodexSession,
            async (params) => {
                const parsed = ArchiveCodexSessionRpcRequestSchema.safeParse(params)
                if (!parsed.success) return { success: false, error: 'Invalid Codex archive request' }
                const sessionId = parsed.data.sessionId.trim()
                return await archiveLocalCodexSession(sessionId, {
                    canArchive: (session) => this.isLocalSessionWithinWorkspaceRoots(session)
                })
            }
        )

        this.rpcHandlerManager.registerHandler<unknown, ListPiSessionsRpcResponse>(
            RPC_METHODS.ListPiSessions,
            async (params) => {
                const parsed = ListPiSessionsRpcRequestSchema.safeParse(params)
                if (!parsed.success) return { success: false, error: 'Invalid Pi sessions request' }
                const rawCwd = typeof parsed.data.cwd === 'string' ? parsed.data.cwd.trim() : ''
                if (rawCwd) {
                    const resolvedCwd = await this.resolveForWorkspaceCheck(rawCwd)
                    if (!this.isWithinWorkspaceRoots(resolvedCwd)) {
                        return { success: false, error: 'Path is outside workspace roots' }
                    }
                }
                const requestedIds = parsed.data.sessionIds ? new Set(parsed.data.sessionIds) : null
                const allSessions = requestedIds
                    ? listLocalPiSessionsWithMessagesByIds(requestedIds)
                    : listLocalPiSessionSummaries()
                const sessions = []
                for (const session of allSessions) {
                    if (await this.isLocalSessionWithinWorkspaceRoots(session)) sessions.push(session)
                }
                return { success: true, sessions }
            }
        )

        this.rpcHandlerManager.registerHandler<unknown, ListClaudeSessionsRpcResponse>(
            RPC_METHODS.ListClaudeSessions,
            async (params) => {
                const parsed = ListClaudeSessionsRpcRequestSchema.safeParse(params)
                if (!parsed.success) return { success: false, error: 'Invalid Claude sessions request' }
                const rawCwd = typeof parsed.data.cwd === 'string' ? parsed.data.cwd.trim() : ''
                if (rawCwd) {
                    const resolvedCwd = await this.resolveForWorkspaceCheck(rawCwd)
                    if (!this.isWithinWorkspaceRoots(resolvedCwd)) {
                        return { success: false, error: 'Path is outside workspace roots' }
                    }
                }
                if (parsed.data.sessionIds) {
                    const ids = new Set(parsed.data.sessionIds)
                    if (parsed.data.cursor && ids.size !== 1) {
                        return { success: false, error: 'A transcript cursor applies to exactly one session' }
                    }
                    let found: Awaited<ReturnType<typeof listLocalClaudeSessionsWithMessagesByIds>>
                    try {
                        found = await listLocalClaudeSessionsWithMessagesByIds(ids, rawCwd || null, parsed.data.cursor)
                    } catch (error) {
                        return { success: false, error: error instanceof Error ? error.message : 'Failed to read the Claude transcript' }
                    }
                    const sessions = []
                    for (const session of found) {
                        if (await this.isLocalSessionWithinWorkspaceRoots(session)) sessions.push(session)
                    }
                    return { success: true, sessions }
                }
                // The listing applies both checks itself (see `accept`), so its
                // result needs no second pass. The user's roots, when given,
                // also pick which project directories are read at all.
                const userRoots = parsed.data.userRoots
                if (userRoots && userRoots.length === 0) return { success: true, sessions: [] }
                const sessions = await listLocalClaudeSessionSummaries(
                    undefined,
                    rawCwd || null,
                    async (session) => (!userRoots || isSessionOwnedByUser(session.cwd, userRoots))
                        && await this.isLocalSessionWithinWorkspaceRoots(session),
                    userRoots ?? this.normalizedWorkspaceRoots
                )
                return { success: true, sessions }
            }
        )
        this.rpcHandlerManager.registerHandler<unknown, ListAgySessionsRpcResponse>(
            RPC_METHODS.ListAgySessions,
            async (params) => {
                const parsed = ListAgySessionsRpcRequestSchema.safeParse(params)
                if (!parsed.success) return { success: false, error: 'Invalid agy sessions request' }
                if (parsed.data.sessionIds) {
                    const ids = new Set(parsed.data.sessionIds)
                    if (parsed.data.cursor && ids.size !== 1) {
                        return { success: false, error: 'A transcript cursor applies to exactly one session' }
                    }
                    let found: Awaited<ReturnType<typeof listLocalAgySessionsWithMessagesByIds>>
                    try {
                        found = await listLocalAgySessionsWithMessagesByIds(ids, parsed.data.cursor)
                    } catch (error) {
                        return { success: false, error: error instanceof Error ? error.message : 'Failed to read the agy conversation' }
                    }
                    const sessions = []
                    for (const session of found) {
                        if (await this.isLocalSessionWithinWorkspaceRoots(session)) sessions.push(session)
                    }
                    return { success: true, sessions }
                }
                // Same visibility rule as Claude and Codex, applied inside the
                // scan so hidden sessions do not use up the limit.
                const userRoots = parsed.data.userRoots
                if (userRoots && userRoots.length === 0) return { success: true, sessions: [] }
                const sessions = await listLocalAgySessionSummaries({
                    accept: async (session) => (!userRoots || isSessionOwnedByUser(session.cwd, userRoots))
                        && await this.isLocalSessionWithinWorkspaceRoots(session)
                })
                return { success: true, sessions }
            }
        )
    }

    private async isLocalSessionWithinWorkspaceRoots(session: { cwd?: string | null }): Promise<boolean> {
        if (!this.normalizedWorkspaceRoots?.length) return true
        const cwd = session.cwd?.trim()
        if (!cwd) return false
        const resolvedCwd = await this.resolveForWorkspaceCheck(cwd)
        return this.isWithinWorkspaceRoots(resolvedCwd)
    }

    /**
     * Where a workspace user's assistant runs, and which of the directories
     * the hub asked for it may reach. The id becomes a path segment, so it is
     * held to a plain token; an add-dir outside the workspace roots is dropped
     * the same way a spawn directory outside them is refused. So is one this
     * machine does not have: a person's directories are registered once for
     * every machine, and the assistant may run on any of them.
     */
    private async resolveAssistantSpawn(raw: unknown): Promise<
        { directory: string; workspaceUserId: string; addDirs: string[] } | null | 'invalid'
    > {
        if (raw === undefined || raw === null) return null
        if (typeof raw !== 'object') return 'invalid'
        const { workspaceUserId, addDirs } = raw as { workspaceUserId?: unknown; addDirs?: unknown }
        if (typeof workspaceUserId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(workspaceUserId)) {
            return 'invalid'
        }
        const allowed: string[] = []
        for (const dir of Array.isArray(addDirs) ? addDirs : []) {
            if (typeof dir !== 'string' || !isAbsolute(dir)) continue
            const resolved = await this.resolveForWorkspaceCheck(dir)
            if (!this.isWithinWorkspaceRoots(resolved) || allowed.includes(resolved)) continue
            const isDirectory = await stat(resolved).then((entry) => entry.isDirectory(), () => false)
            if (!isDirectory) {
                logger.debug(`[API MACHINE] Assistant add-dir not on this machine, skipped: ${dir}`)
                continue
            }
            allowed.push(resolved)
        }
        return {
            directory: join(configuration.happyHomeDir, 'assistant', workspaceUserId),
            workspaceUserId,
            addDirs: allowed
        }
    }

    private isWithinWorkspaceRoots(absolutePath: string): boolean {
        if (!this.normalizedWorkspaceRoots?.length) return true
        return this.normalizedWorkspaceRoots.some((workspaceRoot) => {
            const rel = relative(workspaceRoot, absolutePath)
            return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
        })
    }

    /**
     * Canonicalize a path for workspace-root containment checks. Resolves
     * symlinks via realpath so a symlink such as `/safe/out -> /etc` cannot
     * be used to escape the configured root with a lexical-only check.
     *
     * If the path doesn't exist (e.g. a session is being spawned in a
     * directory we'll create), walks up to the nearest existing ancestor
     * and realpaths *that*, joining the missing tail back on. This way the
     * check still runs against the real on-disk location once any
     * intermediate symlink in the parent chain has been resolved.
     */
    private async resolveForWorkspaceCheck(path: string): Promise<string> {
        const absolute = resolvePath(path)
        try {
            return normalizeWindowsDriveRoot(await realpath(absolute))
        } catch {
            const missing: string[] = []
            let cursor = absolute
            while (cursor !== dirname(cursor)) {
                missing.unshift(basename(cursor))
                cursor = dirname(cursor)
                try {
                    return join(normalizeWindowsDriveRoot(await realpath(cursor)), ...missing)
                } catch {
                    // keep walking to the nearest existing parent
                }
            }
            return normalizeWindowsDriveRoot(absolute)
        }
    }

    setRPCHandlers({ spawnSession, stopSession, requestShutdown, removeWorktree }: MachineRpcHandlers): void {
        this.rpcHandlerManager.registerHandler(RPC_METHODS.SpawnHappySession, async (params: any) => {
            const { sessionId, existingSessionId, resumeSessionId, machineId, approvedNewDirectoryCreation, agent, model, effort, modelReasoningEffort, yolo, permissionMode, serviceTier, collaborationMode, copilotAgentMode, token, worktreeName, worktreeBaseRef, startingMode, forkSession, sandbox, pilotHandoff, taskMemoryIndex, goalLead } = params || {}
            let { directory, sessionType } = params || {}

            const assistant = await this.resolveAssistantSpawn(params?.assistant)
            if (assistant === 'invalid') {
                return { type: 'error', errorMessage: 'Invalid assistant spawn request' }
            }
            if (assistant) {
                // The hub does not choose where an assistant lives, so a path it
                // sends is ignored rather than checked against the roots.
                directory = assistant.directory
                sessionType = 'simple'
            }

            if (!directory) {
                throw new Error('Directory is required')
            }

            if (!assistant) {
                const resolvedDirectory = await this.resolveForWorkspaceCheck(directory)
                if (!this.isWithinWorkspaceRoots(resolvedDirectory)) {
                    return { type: 'error', errorMessage: 'Directory is outside this machine\'s workspace roots' }
                }
            }

            const result = await spawnSession({
                directory,
                assistant: assistant ? { workspaceUserId: assistant.workspaceUserId, addDirs: assistant.addDirs } : undefined,
                sessionId,
                existingSessionId,
                resumeSessionId,
                machineId,
                approvedNewDirectoryCreation,
                agent,
                model,
                effort,
                modelReasoningEffort,
                yolo,
                permissionMode,
                serviceTier,
                collaborationMode,
                copilotAgentMode,
                token,
                sessionType,
                worktreeName,
                worktreeBaseRef,
                startingMode,
                forkSession: forkSession === true,
                sandbox: sandbox === 'bugfix' ? 'bugfix' : undefined,
                pilotHandoff: pilotHandoff === true ? true : undefined,
                taskMemoryIndex: typeof taskMemoryIndex === 'string' ? taskMemoryIndex : undefined,
                goalLead: typeof goalLead === 'string' && goalLead.length > 0 ? goalLead : undefined,
                ...extractSpawnAccountParams(params)
            })

            switch (result.type) {
                case 'success':
                    return { type: 'success', sessionId: result.sessionId }
                case 'requestToApproveDirectoryCreation':
                    return { type: 'requestToApproveDirectoryCreation', directory: result.directory }
                case 'error':
                    return { type: 'error', errorMessage: result.errorMessage }
            }
        })

        this.rpcHandlerManager.registerHandler(RPC_METHODS.StopSession, async (params: any) => {
            const { sessionId } = params || {}
            if (!sessionId) {
                throw new Error('Session ID is required')
            }

            const status = await stopSession(sessionId)
            return { status }
        })

        this.rpcHandlerManager.registerHandler(RPC_METHODS.StopRunner, () => {
            setTimeout(() => requestShutdown(), 100)
            return { message: 'Runner stop request acknowledged' }
        })

        // Task worktree teardown. Machine-scoped rather than session-scoped on
        // purpose: a task's worktree usually outlives the session that made it,
        // so requiring a live session would mean it could never be cleaned up.
        this.rpcHandlerManager.registerHandler<RemoveWorktreeRequest, RemoveWorktreeResponse>(
            RPC_METHODS.RemoveWorktree,
            async (params) => {
                const parsed = RemoveWorktreeRequestSchema.safeParse(params)
                if (!parsed.success) {
                    return { outcome: 'error', message: 'Invalid remove-worktree request' }
                }

                // Same workspace-root gate spawn uses: the hub may ask for any
                // path, and only the runner knows which ones it is willing to
                // touch on this machine.
                const resolved = await this.resolveForWorkspaceCheck(parsed.data.worktreePath)
                if (!this.isWithinWorkspaceRoots(resolved)) {
                    return { outcome: 'error', message: 'Worktree is outside this machine\'s workspace roots' }
                }

                return await removeWorktree(parsed.data)
            }
        )
    }

    async updateMachineMetadata(handler: (metadata: MachineMetadata | null) => MachineMetadata): Promise<void> {
        await backoff(async () => {
            const updated = handler(this.machine.metadata)

            const answer = await this.socket.emitWithAck('machine-update-metadata', {
                machineId: this.machine.id,
                metadata: updated,
                expectedVersion: this.machine.metadataVersion
            }) as unknown

            applyVersionedAck(answer, {
                valueKey: 'metadata',
                parseValue: (value) => {
                    const parsed = MachineMetadataSchema.safeParse(value)
                    return parsed.success ? parsed.data : null
                },
                applyValue: (value) => {
                    this.machine.metadata = value
                },
                applyVersion: (version) => {
                    this.machine.metadataVersion = version
                },
                logInvalidValue: (context, version) => {
                    const suffix = context === 'success' ? 'ack' : 'version-mismatch ack'
                    logger.debug(`[API MACHINE] Ignoring invalid metadata value from ${suffix}`, { version })
                },
                invalidResponseMessage: 'Invalid machine-update-metadata response',
                errorMessage: 'Machine metadata update failed',
                versionMismatchMessage: 'Metadata version mismatch'
            })
        })
    }

    async updateRunnerState(handler: (state: RunnerState | null) => RunnerState): Promise<void> {
        await backoff(async () => {
            const updated = handler(this.machine.runnerState)

            const answer = await this.socket.emitWithAck('machine-update-state', {
                machineId: this.machine.id,
                runnerState: updated,
                expectedVersion: this.machine.runnerStateVersion
            }) as unknown

            applyVersionedAck(answer, {
                valueKey: 'runnerState',
                parseValue: (value) => {
                    const parsed = RunnerStateSchema.safeParse(value)
                    return parsed.success ? parsed.data : null
                },
                applyValue: (value) => {
                    this.machine.runnerState = value
                },
                applyVersion: (version) => {
                    this.machine.runnerStateVersion = version
                },
                logInvalidValue: (context, version) => {
                    const suffix = context === 'success' ? 'ack' : 'version-mismatch ack'
                    logger.debug(`[API MACHINE] Ignoring invalid runnerState value from ${suffix}`, { version })
                },
                invalidResponseMessage: 'Invalid machine-update-state response',
                errorMessage: 'Machine state update failed',
                versionMismatchMessage: 'Runner state version mismatch'
            })
        })
    }

    /**
     * Tell the hub a runner-owned child died without the CLI's normal
     * session-end handshake. Best effort: the hub also has the child socket
     * and its keep-alive expiry as a backstop if this frame is lost.
     */
    reportSessionChildExited(payload: {
        sid: string
        pid: number
        processStartMarker?: string
        time?: number
        exitCode?: number | null
        signal?: string | null
        reason?: 'oom' | 'sigkill' | 'error'
        detail?: string
    }): void {
        if (!this.socket) return
        this.socket.emit('session-child-exited', {
            machineId: this.machine.id,
            sid: payload.sid,
            pid: payload.pid,
            ...(payload.processStartMarker ? { processStartMarker: payload.processStartMarker } : {}),
            time: payload.time ?? Date.now(),
            ...(payload.exitCode !== undefined ? { exitCode: payload.exitCode } : {}),
            ...(payload.signal !== undefined ? { signal: payload.signal } : {}),
            ...(payload.reason ? { reason: payload.reason } : {}),
            ...(payload.detail ? { detail: payload.detail } : {})
        })
    }

    connect(): void {
        this.socket = io(`${configuration.apiUrl}/cli`, {
            transports: ['websocket'],
            auth: {
                token: this.token,
                clientType: 'machine-scoped' as const,
                machineId: this.machine.id
            },
            path: '/socket.io/',
            reconnection: true,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000,
            ...buildSocketIoExtraHeaderOptions()
        })

        this.socket.on('connect', () => {
            logger.debug('[API MACHINE] Connected to bot')
            this.rpcHandlerManager.onSocketConnect(this.socket)
            this.updateRunnerState((state) => ({
                ...(state ?? {}),
                status: 'running',
                pid: process.pid,
                httpPort: this.machine.runnerState?.httpPort,
                startedAt: Date.now(),
                capabilities: { ...RUNNER_CAPABILITIES }
            })).catch((error) => {
                logger.debug('[API MACHINE] Failed to update runner state on connect', error)
            })

            const hubWorkspaceRoots = this.machine.metadata?.workspaceRoots
            const desiredWorkspaceRoots = this.workspaceRoots
            if (!workspaceRootsEqual(desiredWorkspaceRoots, hubWorkspaceRoots)) {
                if (desiredWorkspaceRoots?.length) {
                    console.log(`[dugong] Syncing workspace roots to hub: ${formatWorkspaceRoots(desiredWorkspaceRoots)} (current hub value: ${formatWorkspaceRoots(hubWorkspaceRoots)})`)
                } else {
                    console.log(`[dugong] Clearing workspace roots on hub (was: ${formatWorkspaceRoots(hubWorkspaceRoots)})`)
                }
                this.updateMachineMetadata((current) => {
                    const base = current ?? this.machine.metadata
                    if (!base) {
                        return { workspaceRoots: desiredWorkspaceRoots } as MachineMetadata
                    }
                    if (desiredWorkspaceRoots?.length) {
                        return { ...base, workspaceRoots: desiredWorkspaceRoots }
                    }
                    const { workspaceRoots: _workspaceRoots, ...rest } = base
                    return rest as MachineMetadata
                }).then(() => {
                    console.log(`[dugong] Workspace roots synced: ${formatWorkspaceRoots(this.machine.metadata?.workspaceRoots)}`)
                }).catch((error) => {
                    console.error('[dugong] Failed to sync workspace roots:', error instanceof Error ? error.message : error)
                })
            } else if (desiredWorkspaceRoots?.length) {
                console.log(`[dugong] Workspace roots already up to date on hub: ${formatWorkspaceRoots(desiredWorkspaceRoots)}`)
            }

            this.startKeepAlive()
        })

        this.socket.on('disconnect', () => {
            logger.debug('[API MACHINE] Disconnected from bot')
            this.rpcHandlerManager.onSocketDisconnect()
            this.stopKeepAlive()
        })

        this.socket.on('rpc-request', async (data: { method: string; params: string }, callback: (response: string) => void) => {
            callback(await this.rpcHandlerManager.handleRequest(data))
        })

        this.socket.on('update', (data: Update) => {
            if (data.body.t !== 'update-machine') {
                return
            }

            const update = data.body as UpdateMachineBody
            if (update.machineId !== this.machine.id) {
                return
            }

            if (update.metadata) {
                const parsed = MachineMetadataSchema.safeParse(update.metadata.value)
                if (parsed.success) {
                    this.machine.metadata = parsed.data
                } else {
                    logger.debug('[API MACHINE] Ignoring invalid metadata update', { version: update.metadata.version })
                }
                this.machine.metadataVersion = update.metadata.version
            }

            if (update.runnerState) {
                const next = update.runnerState.value
                if (next == null) {
                    this.machine.runnerState = null
                } else {
                    const parsed = RunnerStateSchema.safeParse(next)
                    if (parsed.success) {
                        this.machine.runnerState = parsed.data
                    } else {
                        logger.debug('[API MACHINE] Ignoring invalid runnerState update', { version: update.runnerState.version })
                    }
                }
                this.machine.runnerStateVersion = update.runnerState.version
            }
        })

        this.socket.on('connect_error', (error) => {
            logger.debug(`[API MACHINE] Connection error: ${error.message}`)
        })

        this.socket.on('error', (payload) => {
            logger.debug('[API MACHINE] Socket error:', payload)
        })
    }

    private startKeepAlive(): void {
        this.stopKeepAlive()
        const diskPath = () => this.machine.metadata?.workspaceRoots?.[0] ?? homedir()
        const emitAlive = () => {
            this.socket.emit('machine-alive', {
                machineId: this.machine.id,
                time: Date.now(),
                health: collectMachineHealth(Date.now(), { diskPath: diskPath() })
            })
            const installedCliMtimeMs = getInstalledCliMtimeMs()
            if (
                typeof installedCliMtimeMs === 'number'
                && this.machine.metadata
                && this.machine.metadata.installedCliMtimeMs !== installedCliMtimeMs
            ) {
                void this.updateMachineMetadata((current) => ({
                    ...(current ?? this.machine.metadata!),
                    installedCliMtimeMs,
                })).catch((error) => {
                    logger.debug('[API MACHINE] Failed to refresh installedCliMtimeMs', error)
                })
            }
        }
        // Prime CPU sampling so the first heartbeat already includes CPU %.
        collectMachineHealth()
        this.keepAliveStartTimeout = setTimeout(() => {
            this.keepAliveStartTimeout = null
            emitAlive()
            this.keepAliveInterval = setInterval(emitAlive, 20_000)
        }, 50)
    }

    private stopKeepAlive(): void {
        if (this.keepAliveStartTimeout) {
            clearTimeout(this.keepAliveStartTimeout)
            this.keepAliveStartTimeout = null
        }
        if (this.keepAliveInterval) {
            clearInterval(this.keepAliveInterval)
            this.keepAliveInterval = null
        }
    }

    shutdown(): void {
        this.stopKeepAlive()
        if (this.socket) {
            this.socket.close()
        }
    }
}
