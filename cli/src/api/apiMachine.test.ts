import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { addManagedAccount, listProviderAccounts, setActiveAccount } from '@/agent/accountPool'

const ioMock = vi.hoisted(() => vi.fn())
const listOpencodeModelsForCwdMock = vi.hoisted(() => vi.fn())
const listGrokModelsForCwdMock = vi.hoisted(() => vi.fn())
const listCopilotModelsForCwdMock = vi.hoisted(() => vi.fn())
const inspectCursorChatStoreMock = vi.hoisted(() => vi.fn())
const answerSideQuestionRpcMock = vi.hoisted(() => vi.fn())

vi.mock('socket.io-client', () => ({
    io: ioMock
}))

vi.mock('@/api/auth', () => ({
    getAuthToken: () => 'cli-token'
}))

vi.mock('../modules/common/opencodeModels', () => ({
    listOpencodeModelsForCwd: listOpencodeModelsForCwdMock
}))

vi.mock('../modules/common/grokModels', () => ({
    listGrokModelsForCwd: listGrokModelsForCwdMock
}))

vi.mock('../modules/common/copilotModels', () => ({
    listCopilotModelsForCwd: listCopilotModelsForCwdMock
}))

vi.mock('@/cursor/cursorChatStoreStatus', () => ({
    inspectCursorChatStore: inspectCursorChatStoreMock
}))

vi.mock('@/claude/sideQuestion', () => ({
    answerSideQuestionRpc: answerSideQuestionRpcMock
}))

import { ApiMachineClient, normalizeWindowsDriveRoot } from './apiMachine'
import type { Machine } from './types'

function makeMachine(id: string): Machine {
    return {
        id,
        namespace: 'default',
        seq: 1,
        createdAt: 0,
        updatedAt: 0,
        active: true,
        activeAt: 0,
        metadata: null,
        metadataVersion: 0,
        runnerState: null,
        runnerStateVersion: 0
    }
}

describe('normalizeWindowsDriveRoot', () => {
    it('restores the trailing separator when Windows realpath returns a bare drive', () => {
        expect(normalizeWindowsDriveRoot('C:')).toBe('C:\\')
        expect(normalizeWindowsDriveRoot('D:')).toBe('D:\\')
    })

    it('leaves non-drive-root paths unchanged', () => {
        expect(normalizeWindowsDriveRoot('C:\\Users')).toBe('C:\\Users')
        expect(normalizeWindowsDriveRoot('/tmp/workspace')).toBe('/tmp/workspace')
    })
})

async function callListOpencodeModels(client: ApiMachineClient, machineId: string, cwd: string): Promise<unknown> {
    // Reach into the private rpc handler manager to dispatch a request.
    // Mirrors how the on-socket 'rpc-request' listener invokes handleRequest.
    const manager = (client as unknown as { rpcHandlerManager: { handleRequest: (req: { method: string; params: string }) => Promise<string> } }).rpcHandlerManager
    const raw = await manager.handleRequest({
        method: `${machineId}:listOpencodeModelsForCwd`,
        params: JSON.stringify({ cwd })
    })
    return JSON.parse(raw) as unknown
}

async function callListGrokModels(client: ApiMachineClient, machineId: string, cwd: string): Promise<unknown> {
    const manager = (client as unknown as { rpcHandlerManager: { handleRequest: (req: { method: string; params: string }) => Promise<string> } }).rpcHandlerManager
    const raw = await manager.handleRequest({
        method: `${machineId}:listGrokModelsForCwd`,
        params: JSON.stringify({ cwd })
    })
    return JSON.parse(raw) as unknown
}

async function callListCopilotModels(client: ApiMachineClient, machineId: string, cwd: string): Promise<unknown> {
    const manager = (client as unknown as { rpcHandlerManager: { handleRequest: (req: { method: string; params: string }) => Promise<string> } }).rpcHandlerManager
    const raw = await manager.handleRequest({
        method: `${machineId}:listCopilotModelsForCwd`,
        params: JSON.stringify({ cwd })
    })
    return JSON.parse(raw) as unknown
}

async function callCursorChatStoreStatus(
    client: ApiMachineClient,
    machineId: string,
    params: { workspacePath: string; cursorSessionId: string; homeDir?: string }
): Promise<unknown> {
    const manager = (client as unknown as { rpcHandlerManager: { handleRequest: (req: { method: string; params: string }) => Promise<string> } }).rpcHandlerManager
    const raw = await manager.handleRequest({
        method: `${machineId}:cursor-chat-store-status`,
        params: JSON.stringify(params)
    })
    return JSON.parse(raw) as unknown
}

async function callListCodexSessions(client: ApiMachineClient, machineId: string, params: { cwd?: string | null; sessionIds?: string[] }): Promise<unknown> {
    const manager = (client as unknown as { rpcHandlerManager: { handleRequest: (req: { method: string; params: string }) => Promise<string> } }).rpcHandlerManager
    const raw = await manager.handleRequest({
        method: `${machineId}:listCodexSessions`,
        params: JSON.stringify(params)
    })
    return JSON.parse(raw) as unknown
}

async function callListPiSessions(client: ApiMachineClient, machineId: string, params: { cwd?: string | null; sessionIds?: string[] }): Promise<unknown> {
    const manager = (client as unknown as { rpcHandlerManager: { handleRequest: (req: { method: string; params: string }) => Promise<string> } }).rpcHandlerManager
    const raw = await manager.handleRequest({
        method: `${machineId}:listPiSessions`,
        params: JSON.stringify(params)
    })
    return JSON.parse(raw) as unknown
}

async function callArchiveCodexSession(client: ApiMachineClient, machineId: string, sessionId: string): Promise<unknown> {
    const manager = (client as unknown as { rpcHandlerManager: { handleRequest: (req: { method: string; params: string }) => Promise<string> } }).rpcHandlerManager
    const raw = await manager.handleRequest({
        method: `${machineId}:archiveCodexSession`,
        params: JSON.stringify({ sessionId })
    })
    return JSON.parse(raw) as unknown
}

function writeCodexTranscript(codexHome: string, fileName: string, payload: Record<string, unknown>, userText: string): string {
    const sessionDir = join(codexHome, 'sessions', '2026', '06', '29')
    mkdirSync(sessionDir, { recursive: true })
    const file = join(sessionDir, fileName)
    writeFileSync(file, [
        JSON.stringify({ type: 'session_meta', payload }),
        JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: userText }] } })
    ].join('\n'))
    return file
}

function writePiTranscript(sessionsRoot: string, fileName: string, sessionId: string, cwd: string, userText: string): string {
    const sessionDir = join(sessionsRoot, '--project--')
    mkdirSync(sessionDir, { recursive: true })
    const file = join(sessionDir, fileName)
    writeFileSync(file, [
        JSON.stringify({ type: 'session', version: 3, id: sessionId, cwd }),
        JSON.stringify({ type: 'message', id: `${sessionId}-user`, parentId: null, message: { role: 'user', content: userText } })
    ].join('\n'))
    return file
}

describe('ApiMachineClient cursor-chat-store-status handler', () => {
    beforeEach(() => {
        inspectCursorChatStoreMock.mockReset()
        inspectCursorChatStoreMock.mockResolvedValue({ onDisk: false, store: null })
    })

    it('inspects stores under the recorded session owner home', async () => {
        const machine = makeMachine('cursor-store-machine')
        const client = new ApiMachineClient('cli-token', machine)

        try {
            await callCursorChatStoreStatus(client, machine.id, {
                workspacePath: '/work/project',
                cursorSessionId: 'cursor-session',
                homeDir: '  /home/recorded-owner  '
            })

            expect(inspectCursorChatStoreMock).toHaveBeenCalledWith({
                home: '/home/recorded-owner',
                workspacePath: '/work/project',
                cursorSessionId: 'cursor-session'
            })
        } finally {
            client.shutdown()
        }
    })

    it('falls back to the CLI process home for old or whitespace-only homeDir metadata', async () => {
        const machine = makeMachine('cursor-store-fallback-machine')
        const client = new ApiMachineClient('cli-token', machine)

        try {
            await callCursorChatStoreStatus(client, machine.id, {
                workspacePath: '/work/project',
                cursorSessionId: 'cursor-session-old'
            })
            await callCursorChatStoreStatus(client, machine.id, {
                workspacePath: '/work/project',
                cursorSessionId: 'cursor-session-empty',
                homeDir: '   '
            })

            expect(inspectCursorChatStoreMock).toHaveBeenNthCalledWith(1, {
                home: homedir(),
                workspacePath: '/work/project',
                cursorSessionId: 'cursor-session-old'
            })
            expect(inspectCursorChatStoreMock).toHaveBeenNthCalledWith(2, {
                home: homedir(),
                workspacePath: '/work/project',
                cursorSessionId: 'cursor-session-empty'
            })
        } finally {
            client.shutdown()
        }
    })
})

describe('ApiMachineClient listOpencodeModelsForCwd handler', () => {
    let workspaceRoot: string

    beforeEach(() => {
        ioMock.mockReset()
        listOpencodeModelsForCwdMock.mockReset()
        listGrokModelsForCwdMock.mockReset()
        workspaceRoot = mkdtempSync(join(tmpdir(), 'hapi-machine-ws-'))
    })

    afterEach(() => {
        rmSync(workspaceRoot, { recursive: true, force: true })
    })

    it('rejects cwd outside the workspace root with the standard error shape', async () => {
        const machine = makeMachine('machine-1')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])

        const outsideCwd = mkdtempSync(join(tmpdir(), 'hapi-outside-'))
        try {
            const result = await callListOpencodeModels(client, machine.id, outsideCwd)
            expect(result).toEqual({ success: false, error: 'Path is outside workspace roots' })
            expect(listOpencodeModelsForCwdMock).not.toHaveBeenCalled()
        } finally {
            rmSync(outsideCwd, { recursive: true, force: true })
            client.shutdown()
        }
    })

    it('rejects empty cwd with cwd-required error', async () => {
        const machine = makeMachine('machine-2')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])

        try {
            const result = await callListOpencodeModels(client, machine.id, '')
            expect(result).toEqual({ success: false, error: 'cwd is required' })
            expect(listOpencodeModelsForCwdMock).not.toHaveBeenCalled()
        } finally {
            client.shutdown()
        }
    })

    it('forwards a workspace-internal cwd to listOpencodeModelsForCwd', async () => {
        const machine = makeMachine('machine-3')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])

        const innerDir = join(workspaceRoot, 'inner-project')
        mkdirSync(innerDir)

        listOpencodeModelsForCwdMock.mockResolvedValueOnce({
            success: true,
            availableModels: [{ modelId: 'a/b' }],
            currentModelId: 'a/b'
        })

        try {
            const result = await callListOpencodeModels(client, machine.id, innerDir)
            expect(result).toEqual({
                success: true,
                availableModels: [{ modelId: 'a/b' }],
                currentModelId: 'a/b'
            })
            expect(listOpencodeModelsForCwdMock).toHaveBeenCalledTimes(1)
            // The handler should pass the resolved (realpath'd) cwd to the lower layer.
            expect(listOpencodeModelsForCwdMock).toHaveBeenCalledWith(expect.stringContaining('inner-project'))
        } finally {
            client.shutdown()
        }
    })

    it('accepts cwd inside any configured workspace root', async () => {
        const machine = makeMachine('machine-4')
        const secondWorkspaceRoot = mkdtempSync(join(tmpdir(), 'hapi-machine-ws-2-'))
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot, secondWorkspaceRoot])

        listOpencodeModelsForCwdMock.mockResolvedValueOnce({
            success: true,
            availableModels: [{ modelId: 'x/y' }],
            currentModelId: 'x/y'
        })

        try {
            const result = await callListOpencodeModels(client, machine.id, secondWorkspaceRoot)
            expect(result).toEqual({
                success: true,
                availableModels: [{ modelId: 'x/y' }],
                currentModelId: 'x/y'
            })
            // The handler realpaths the cwd (security: prevents symlink escape),
            // so on macOS /var/folders/... resolves to /private/var/folders/...
            expect(listOpencodeModelsForCwdMock).toHaveBeenCalledWith(realpathSync.native(secondWorkspaceRoot))
        } finally {
            rmSync(secondWorkspaceRoot, { recursive: true, force: true })
            client.shutdown()
        }
    })
})

describe('ApiMachineClient listCopilotModelsForCwd handler', () => {
    let workspaceRoot: string

    beforeEach(() => {
        ioMock.mockReset()
        listCopilotModelsForCwdMock.mockReset()
        workspaceRoot = mkdtempSync(join(tmpdir(), 'hapi-copilot-machine-ws-'))
    })

    afterEach(() => {
        rmSync(workspaceRoot, { recursive: true, force: true })
    })

    it('rejects cwd outside workspace roots before running the Copilot model probe', async () => {
        const machine = makeMachine('copilot-machine-1')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])
        const outsideCwd = mkdtempSync(join(tmpdir(), 'hapi-copilot-outside-'))

        try {
            expect(await callListCopilotModels(client, machine.id, outsideCwd)).toEqual({
                success: false,
                error: 'Path is outside workspace roots'
            })
            expect(listCopilotModelsForCwdMock).not.toHaveBeenCalled()
        } finally {
            rmSync(outsideCwd, { recursive: true, force: true })
            client.shutdown()
        }
    })

    it('forwards a resolved workspace cwd to the Copilot model probe', async () => {
        const machine = makeMachine('copilot-machine-2')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])
        listCopilotModelsForCwdMock.mockResolvedValueOnce({
            success: true,
            availableModels: [{ modelId: 'gpt-5.6' }],
            currentModelId: 'gpt-5.6'
        })

        try {
            expect(await callListCopilotModels(client, machine.id, workspaceRoot)).toEqual({
                success: true,
                availableModels: [{ modelId: 'gpt-5.6' }],
                currentModelId: 'gpt-5.6'
            })
            expect(listCopilotModelsForCwdMock).toHaveBeenCalledWith(realpathSync.native(workspaceRoot))
        } finally {
            client.shutdown()
        }
    })
})

describe('ApiMachineClient listGrokModelsForCwd handler', () => {
    let workspaceRoot: string

    beforeEach(() => {
        ioMock.mockReset()
        listGrokModelsForCwdMock.mockReset()
        workspaceRoot = mkdtempSync(join(tmpdir(), 'hapi-grok-machine-ws-'))
    })

    afterEach(() => {
        rmSync(workspaceRoot, { recursive: true, force: true })
    })

    it('rejects cwd outside workspace roots before running grok models', async () => {
        const machine = makeMachine('grok-machine-1')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])
        const outsideCwd = mkdtempSync(join(tmpdir(), 'hapi-grok-outside-'))

        try {
            expect(await callListGrokModels(client, machine.id, outsideCwd)).toEqual({
                success: false,
                error: 'Path is outside workspace roots'
            })
            expect(listGrokModelsForCwdMock).not.toHaveBeenCalled()
        } finally {
            rmSync(outsideCwd, { recursive: true, force: true })
            client.shutdown()
        }
    })

    it('forwards a workspace cwd to the Grok model probe', async () => {
        const machine = makeMachine('grok-machine-2')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])
        listGrokModelsForCwdMock.mockResolvedValueOnce({
            success: true,
            availableModels: [{ modelId: 'grok-4.5' }],
            currentModelId: 'grok-4.5'
        })

        try {
            expect(await callListGrokModels(client, machine.id, workspaceRoot)).toEqual({
                success: true,
                availableModels: [{ modelId: 'grok-4.5' }],
                currentModelId: 'grok-4.5'
            })
            expect(listGrokModelsForCwdMock).toHaveBeenCalledWith(realpathSync.native(workspaceRoot))
        } finally {
            client.shutdown()
        }
    })
})

describe('ApiMachineClient Codex transcript handlers', () => {
    const originalCodexHome = process.env.CODEX_HOME
    let workspaceRoot: string
    let outsideRoot: string
    let codexHome: string

    beforeEach(() => {
        ioMock.mockReset()
        listOpencodeModelsForCwdMock.mockReset()
        workspaceRoot = mkdtempSync(join(tmpdir(), 'hapi-codex-allowed-'))
        outsideRoot = mkdtempSync(join(tmpdir(), 'hapi-codex-outside-'))
        codexHome = mkdtempSync(join(tmpdir(), 'hapi-codex-home-'))
        process.env.CODEX_HOME = codexHome
    })

    afterEach(() => {
        if (originalCodexHome === undefined) delete process.env.CODEX_HOME
        else process.env.CODEX_HOME = originalCodexHome
        rmSync(workspaceRoot, { recursive: true, force: true })
        rmSync(outsideRoot, { recursive: true, force: true })
        rmSync(codexHome, { recursive: true, force: true })
    })

    it('filters listed Codex sessions to workspace roots', async () => {
        writeCodexTranscript(codexHome, 'allowed.jsonl', {
            id: 'allowed-session-id',
            cwd: workspaceRoot
        }, 'allowed prompt')
        writeCodexTranscript(codexHome, 'outside.jsonl', {
            id: 'outside-session-id',
            cwd: outsideRoot
        }, 'outside prompt')

        const machine = makeMachine('codex-machine-1')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])

        try {
            const result = await callListCodexSessions(client, machine.id, {})

            expect(result).toMatchObject({ success: true })
            const sessions = (result as { sessions: Array<{ id: string }> }).sessions
            expect(sessions.map((session) => session.id)).toEqual(['allowed-session-id'])
        } finally {
            client.shutdown()
        }
    })

    it('filters import-by-sessionId Codex sessions to workspace roots before returning message bodies', async () => {
        writeCodexTranscript(codexHome, 'allowed.jsonl', {
            id: 'allowed-session-id',
            cwd: workspaceRoot
        }, 'allowed prompt')
        writeCodexTranscript(codexHome, 'outside.jsonl', {
            id: 'outside-session-id',
            cwd: outsideRoot
        }, 'outside prompt')

        const machine = makeMachine('codex-machine-2')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])

        try {
            const result = await callListCodexSessions(client, machine.id, {
                sessionIds: ['allowed-session-id', 'outside-session-id']
            })

            expect(result).toMatchObject({ success: true })
            const sessions = (result as { sessions: Array<{ id: string; messages?: unknown[] }> }).sessions
            expect(sessions.map((session) => session.id)).toEqual(['allowed-session-id'])
            expect(sessions[0]?.messages).toHaveLength(1)
        } finally {
            client.shutdown()
        }
    })

    it('rejects archive for Codex sessions outside workspace roots', async () => {
        const outsideFile = writeCodexTranscript(codexHome, 'outside.jsonl', {
            id: 'outside-session-id',
            cwd: outsideRoot
        }, 'outside prompt')

        const machine = makeMachine('codex-machine-3')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])

        try {
            const result = await callArchiveCodexSession(client, machine.id, 'outside-session-id')

            expect(result).toEqual({ success: false, error: 'Codex session is outside workspace roots' })
            expect(existsSync(outsideFile)).toBe(true)
        } finally {
            client.shutdown()
        }
    })

})

describe('ApiMachineClient Pi transcript handlers', () => {
    const originalPiSessions = process.env.PI_CODING_AGENT_SESSION_DIR
    let workspaceRoot: string
    let outsideRoot: string
    let piSessions: string

    beforeEach(() => {
        ioMock.mockReset()
        workspaceRoot = mkdtempSync(join(tmpdir(), 'hapi-pi-allowed-'))
        outsideRoot = mkdtempSync(join(tmpdir(), 'hapi-pi-outside-'))
        piSessions = mkdtempSync(join(tmpdir(), 'hapi-pi-sessions-'))
        process.env.PI_CODING_AGENT_SESSION_DIR = piSessions
    })

    afterEach(() => {
        if (originalPiSessions === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
        else process.env.PI_CODING_AGENT_SESSION_DIR = originalPiSessions
        rmSync(workspaceRoot, { recursive: true, force: true })
        rmSync(outsideRoot, { recursive: true, force: true })
        rmSync(piSessions, { recursive: true, force: true })
    })

    it('filters Pi summaries and full transcripts to workspace roots', async () => {
        writePiTranscript(piSessions, 'allowed.jsonl', 'allowed-pi-session', workspaceRoot, 'allowed')
        writePiTranscript(piSessions, 'outside.jsonl', 'outside-pi-session', outsideRoot, 'outside')
        const machine = makeMachine('pi-machine-1')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])

        try {
            const summaries = await callListPiSessions(client, machine.id, {}) as { success: true; sessions: Array<{ id: string }> }
            expect(summaries.sessions.map((session) => session.id)).toEqual(['allowed-pi-session'])

            const full = await callListPiSessions(client, machine.id, {
                sessionIds: ['allowed-pi-session', 'outside-pi-session']
            }) as { success: true; sessions: Array<{ id: string; messages: unknown[] }> }
            expect(full.sessions.map((session) => session.id)).toEqual(['allowed-pi-session'])
            expect(full.sessions[0]?.messages).toHaveLength(1)
        } finally {
            client.shutdown()
        }
    })
})

describe('ApiMachineClient SpawnHappySession handler', () => {
    let workspaceRoot: string

    beforeEach(() => {
        ioMock.mockReset()
        workspaceRoot = mkdtempSync(join(tmpdir(), 'hapi-machine-spawn-'))
    })

    afterEach(() => {
        rmSync(workspaceRoot, { recursive: true, force: true })
    })

    async function callSpawnHappySession(
        client: ApiMachineClient,
        machineId: string,
        params: Record<string, unknown>
    ): Promise<unknown> {
        const manager = (client as unknown as {
            rpcHandlerManager: { handleRequest: (req: { method: string; params: string }) => Promise<string> }
        }).rpcHandlerManager
        const raw = await manager.handleRequest({
            method: `${machineId}:spawn-happy-session`,
            params: JSON.stringify(params)
        })
        return JSON.parse(raw) as unknown
    }

    it('forwards collaborationMode and serviceTier to spawnSession', async () => {
        const machine = makeMachine('machine-spawn-1')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])
        const spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'session-1' }))

        client.setRPCHandlers({
            spawnSession,
            stopSession: vi.fn(async () => 'stopped' as const),
            requestShutdown: vi.fn(),
            removeWorktree: vi.fn(async () => ({ outcome: 'removed' as const, branch: 'skipped' as const }))
        })

        try {
            const result = await callSpawnHappySession(client, machine.id, {
                directory: workspaceRoot,
                agent: 'codex',
                serviceTier: 'fast',
                collaborationMode: 'plan'
            })

            expect(result).toEqual({ type: 'success', sessionId: 'session-1' })
            expect(spawnSession).toHaveBeenCalledWith(expect.objectContaining({
                directory: workspaceRoot,
                agent: 'codex',
                serviceTier: 'fast',
                collaborationMode: 'plan'
            }))
        } finally {
            client.shutdown()
        }
    })

    it('forwards the hub\'s pilot handoff, memory index and goal-lead marks', async () => {
        const machine = makeMachine('machine-spawn-2')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])
        const spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'session-1' }))

        client.setRPCHandlers({
            spawnSession,
            stopSession: vi.fn(async () => 'stopped' as const),
            requestShutdown: vi.fn(),
            removeWorktree: vi.fn(async () => ({ outcome: 'removed' as const, branch: 'skipped' as const }))
        })

        try {
            await callSpawnHappySession(client, machine.id, {
                directory: workspaceRoot,
                agent: 'claude',
                pilotHandoff: true,
                taskMemoryIndex: '- note',
                goalLead: 'goal-1'
            })
            expect(spawnSession).toHaveBeenCalledWith(expect.objectContaining({
                pilotHandoff: true,
                taskMemoryIndex: '- note',
                goalLead: 'goal-1'
            }))
        } finally {
            client.shutdown()
        }
    })
})

describe('ApiMachineClient assistant spawn', () => {
    let workspaceRoot: string

    beforeEach(() => {
        ioMock.mockReset()
        workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), 'hapi-machine-assistant-')))
    })

    afterEach(() => {
        rmSync(workspaceRoot, { recursive: true, force: true })
    })

    it('passes on only the person\'s directories this machine has', async () => {
        const present = join(workspaceRoot, 'repo')
        mkdirSync(present)
        const file = join(workspaceRoot, 'notes.txt')
        writeFileSync(file, '')
        const machine = makeMachine('machine-assistant-1')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])
        const spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'session-1' }))
        client.setRPCHandlers({
            spawnSession,
            stopSession: vi.fn(async () => 'stopped' as const),
            requestShutdown: vi.fn(),
            removeWorktree: vi.fn(async () => ({ outcome: 'removed' as const, branch: 'skipped' as const }))
        })

        try {
            const manager = (client as unknown as {
                rpcHandlerManager: { handleRequest: (req: { method: string; params: string }) => Promise<string> }
            }).rpcHandlerManager
            const raw = await manager.handleRequest({
                method: `${machine.id}:spawn-happy-session`,
                params: JSON.stringify({
                    directory: '(assistant)',
                    agent: 'claude',
                    assistant: { workspaceUserId: 'wu-1', addDirs: [present, join(workspaceRoot, 'missing'), file] }
                })
            })

            expect(JSON.parse(raw)).toEqual({ type: 'success', sessionId: 'session-1' })
            expect(spawnSession).toHaveBeenCalledWith(expect.objectContaining({
                assistant: { workspaceUserId: 'wu-1', addDirs: [present] }
            }))
        } finally {
            client.shutdown()
        }
    })
})

describe('ApiMachineClient keepAlive lifecycle', () => {
    beforeEach(() => {
        vi.useFakeTimers()
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it('clears priming timeout on shutdown before first machine-alive emit', () => {
        const machine = makeMachine('machine-keepalive')
        const client = new ApiMachineClient('cli-token', machine)
        const emit = vi.fn()
        ;(client as unknown as { socket: { emit: typeof emit; close: () => void } }).socket = {
            emit,
            close: vi.fn(),
        } as never

        const priv = client as unknown as {
            startKeepAlive: () => void
            keepAliveInterval: NodeJS.Timeout | null
            keepAliveStartTimeout: ReturnType<typeof setTimeout> | null
        }

        priv.startKeepAlive()
        client.shutdown()
        vi.advanceTimersByTime(100)

        expect(emit).not.toHaveBeenCalled()
        expect(priv.keepAliveInterval).toBeNull()
        expect(priv.keepAliveStartTimeout).toBeNull()
    })

    it('clears running keepAlive interval on shutdown', () => {
        const machine = makeMachine('machine-keepalive-2')
        const client = new ApiMachineClient('cli-token', machine)
        const emit = vi.fn()
        ;(client as unknown as { socket: { emit: typeof emit; close: () => void } }).socket = {
            emit,
            close: vi.fn(),
        } as never

        const priv = client as unknown as {
            startKeepAlive: () => void
            keepAliveInterval: NodeJS.Timeout | null
        }

        priv.startKeepAlive()
        vi.advanceTimersByTime(50)
        expect(emit).toHaveBeenCalledTimes(1)

        client.shutdown()
        vi.advanceTimersByTime(20_000)

        expect(emit).toHaveBeenCalledTimes(1)
        expect(priv.keepAliveInterval).toBeNull()
    })
})

describe('ApiMachineClient list-directory handler', () => {
    let workspaceRoot: string

    beforeEach(() => {
        ioMock.mockReset()
        workspaceRoot = mkdtempSync(join(tmpdir(), 'hapi-machine-ls-'))
        mkdirSync(join(workspaceRoot, 'visible-dir'))
        mkdirSync(join(workspaceRoot, '.hidden-dir'))
        writeFileSync(join(workspaceRoot, 'plain.txt'), 'x')
        writeFileSync(join(workspaceRoot, '.hidden-file'), 'x')
    })

    afterEach(() => {
        rmSync(workspaceRoot, { recursive: true, force: true })
    })

    async function callListDirectory(client: ApiMachineClient, machineId: string, params: { path: string; includeHidden?: boolean }): Promise<unknown> {
        const manager = (client as unknown as { rpcHandlerManager: { handleRequest: (req: { method: string; params: string }) => Promise<string> } }).rpcHandlerManager
        const raw = await manager.handleRequest({
            method: `${machineId}:list-directory`,
            params: JSON.stringify(params)
        })
        return JSON.parse(raw) as unknown
    }

    function entryNames(result: unknown): string[] {
        const entries = (result as { success: boolean; entries?: { name: string }[] }).entries ?? []
        return entries.map((entry) => entry.name).sort()
    }

    it('filters dot-prefixed entries by default', async () => {
        const machine = makeMachine('machine-ls-1')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])

        try {
            const result = await callListDirectory(client, machine.id, { path: workspaceRoot })
            expect((result as { success: boolean }).success).toBe(true)
            expect(entryNames(result)).toEqual(['plain.txt', 'visible-dir'])
        } finally {
            client.shutdown()
        }
    })

    it('includes dot-prefixed entries when includeHidden is true', async () => {
        const machine = makeMachine('machine-ls-2')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])

        try {
            const result = await callListDirectory(client, machine.id, { path: workspaceRoot, includeHidden: true })
            expect((result as { success: boolean }).success).toBe(true)
            expect(entryNames(result)).toEqual(['.hidden-dir', '.hidden-file', 'plain.txt', 'visible-dir'])
        } finally {
            client.shutdown()
        }
    })
})

describe('ApiMachineClient create-directory handler', () => {
    let workspaceRoot: string

    beforeEach(() => {
        ioMock.mockReset()
        workspaceRoot = mkdtempSync(join(tmpdir(), 'hapi-machine-mkdir-'))
        mkdirSync(join(workspaceRoot, 'taken'))
    })

    afterEach(() => {
        rmSync(workspaceRoot, { recursive: true, force: true })
    })

    async function callCreateDirectory(client: ApiMachineClient, machineId: string, path: string): Promise<{ success: boolean; path?: string; error?: string }> {
        const manager = (client as unknown as { rpcHandlerManager: { handleRequest: (req: { method: string; params: string }) => Promise<string> } }).rpcHandlerManager
        const raw = await manager.handleRequest({
            method: `${machineId}:create-directory`,
            params: JSON.stringify({ path })
        })
        return JSON.parse(raw) as { success: boolean; path?: string; error?: string }
    }

    it('creates a folder inside the workspace roots', async () => {
        const machine = makeMachine('machine-mkdir-1')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])

        try {
            const target = join(workspaceRoot, 'fresh')
            const result = await callCreateDirectory(client, machine.id, target)
            expect(result.success).toBe(true)
            expect(result.path).toBe(join(realpathSync(workspaceRoot), 'fresh'))
            expect(existsSync(target)).toBe(true)
        } finally {
            client.shutdown()
        }
    })

    it('refuses a folder outside the workspace roots', async () => {
        const machine = makeMachine('machine-mkdir-2')
        const client = new ApiMachineClient('cli-token', machine, [join(workspaceRoot, 'taken')])

        try {
            const target = join(workspaceRoot, 'escaped')
            const result = await callCreateDirectory(client, machine.id, target)
            expect(result.success).toBe(false)
            expect(result.error).toBe('Path is outside workspace roots')
            expect(existsSync(target)).toBe(false)
        } finally {
            client.shutdown()
        }
    })

    it('reports a name that is already taken and will not nest', async () => {
        const machine = makeMachine('machine-mkdir-3')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])

        try {
            const taken = await callCreateDirectory(client, machine.id, join(workspaceRoot, 'taken'))
            expect(taken.success).toBe(false)
            expect(taken.error).toMatch(/already exists/)

            const nested = await callCreateDirectory(client, machine.id, join(workspaceRoot, 'missing', 'child'))
            expect(nested.success).toBe(false)
            expect(nested.error).toBe('Parent folder does not exist')
            expect(existsSync(join(workspaceRoot, 'missing'))).toBe(false)
        } finally {
            client.shutdown()
        }
    })
})

describe('ApiMachineClient connect runner-state advertisement', () => {
    beforeEach(() => {
        ioMock.mockReset()
    })

    it('advertises piExistingSessionResume with the running state on connect', async () => {
        const machine = makeMachine('capability-machine')
        let connectHandler: () => void = () => {}
        const emitWithAck = vi.fn().mockResolvedValue({
            result: 'success',
            version: 2,
            runnerState: { status: 'running', capabilities: { piExistingSessionResume: true } }
        })
        const socket = {
            on: vi.fn((event: string, handler: () => void) => {
                if (event === 'connect') connectHandler = handler
            }),
            emit: vi.fn(),
            emitWithAck,
            close: vi.fn()
        }
        ioMock.mockReturnValue(socket)

        const client = new ApiMachineClient('cli-token', machine)
        try {
            client.connect()
            connectHandler()
            await vi.waitFor(() => {
                expect(emitWithAck).toHaveBeenCalled()
            })
            expect(emitWithAck).toHaveBeenCalledWith('machine-update-state', expect.objectContaining({
                runnerState: expect.objectContaining({
                    status: 'running',
                    capabilities: expect.objectContaining({ piExistingSessionResume: true })
                })
            }))
        } finally {
            client.shutdown()
        }
    })
})

describe('ApiMachineClient side-question handler', () => {
    let workspaceRoot: string

    beforeEach(() => {
        ioMock.mockReset()
        answerSideQuestionRpcMock.mockReset()
        workspaceRoot = mkdtempSync(join(tmpdir(), 'hapi-machine-btw-'))
    })

    afterEach(() => {
        rmSync(workspaceRoot, { recursive: true, force: true })
    })

    async function ask(client: ApiMachineClient, machineId: string, params: unknown): Promise<unknown> {
        const manager = (client as unknown as { rpcHandlerManager: { handleRequest: (req: { method: string; params: string }) => Promise<string> } }).rpcHandlerManager
        return JSON.parse(await manager.handleRequest({ method: `${machineId}:side-question`, params: JSON.stringify(params) })) as unknown
    }

    it('answers from a fork of the named session in its own directory', async () => {
        const machine = makeMachine('machine-btw-1')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])
        answerSideQuestionRpcMock.mockResolvedValueOnce({ answer: 'Half done.' })

        try {
            const result = await ask(client, machine.id, {
                question: 'How far?',
                nativeSessionId: 'native-1',
                cwd: workspaceRoot,
                model: 'claude-opus-5-5'
            })
            expect(result).toEqual({ answer: 'Half done.' })
            expect(answerSideQuestionRpcMock).toHaveBeenCalledWith({
                nativeSessionId: 'native-1',
                question: 'How far?',
                cwd: realpathSync(workspaceRoot),
                model: 'claude-opus-5-5'
            })
        } finally {
            client.shutdown()
        }
    })

    it('refuses a directory outside the workspace roots', async () => {
        const machine = makeMachine('machine-btw-2')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])
        const outside = mkdtempSync(join(tmpdir(), 'hapi-outside-'))

        try {
            const result = await ask(client, machine.id, { question: 'How far?', nativeSessionId: 'native-1', cwd: outside })
            expect(result).toEqual({ error: 'Session directory is outside this machine\'s workspace roots', code: 'side_question_outside_roots' })
            expect(answerSideQuestionRpcMock).not.toHaveBeenCalled()
        } finally {
            rmSync(outside, { recursive: true, force: true })
            client.shutdown()
        }
    })
})


describe('ApiMachineClient child-exit notices', () => {
    beforeEach(() => {
        ioMock.mockReset()
    })

    it('reports a dead child on the machine socket with its process generation', () => {
        const machine = makeMachine('machine-child-exit')
        const socket = {
            on: vi.fn(),
            emit: vi.fn(),
            emitWithAck: vi.fn().mockResolvedValue({ result: 'success', version: 1 }),
            close: vi.fn()
        }
        ioMock.mockReturnValue(socket)

        const client = new ApiMachineClient('cli-token', machine)
        try {
            client.connect()
            client.reportSessionChildExited({
                sid: 'session-1',
                pid: 4321,
                processStartMarker: 'Mon Jan  1 00:00:00 2024'
            })

            expect(socket.emit).toHaveBeenCalledWith('session-child-exited', {
                machineId: machine.id,
                sid: 'session-1',
                pid: 4321,
                processStartMarker: 'Mon Jan  1 00:00:00 2024',
                time: expect.any(Number)
            })

            client.reportSessionChildExited({
                sid: 'session-oom',
                pid: 4322,
                processStartMarker: 'Mon Jan  1 00:01:00 2024',
                time: 1_700_000_001_000,
                exitCode: null,
                signal: 'SIGKILL',
                reason: 'oom',
                detail: 'systemd oom-kill, scope=dugong-session-session-oom-abcdef.scope'
            })

            expect(socket.emit).toHaveBeenCalledWith('session-child-exited', {
                machineId: machine.id,
                sid: 'session-oom',
                pid: 4322,
                processStartMarker: 'Mon Jan  1 00:01:00 2024',
                time: 1_700_000_001_000,
                exitCode: null,
                signal: 'SIGKILL',
                reason: 'oom',
                detail: 'systemd oom-kill, scope=dugong-session-session-oom-abcdef.scope'
            })
        } finally {
            client.shutdown()
        }
    })
})

describe('ApiMachineClient account hot-swap RPC and spawn forwarding', () => {
    it('probes healthy backup accounts, records cooldowns, and forwards hot-swap spawn options', async () => {
        const root = mkdtempSync(join(tmpdir(), 'dugong-apimachine-hs-'))
        const dugongHome = join(root, 'dugong-home')
        const hostHome = join(root, 'host-home')
        const workspaceRoot = join(root, 'workspace')
        mkdirSync(workspaceRoot, { recursive: true })
        mkdirSync(hostHome, { recursive: true })

        const prevDugongHome = process.env.DUGONG_HOME
        const prevHome = process.env.HOME
        process.env.DUGONG_HOME = dugongHome
        process.env.HOME = hostHome

        const baseDir = join(dugongHome, 'accounts')
        const machine = makeMachine('machine-account-hs')
        const client = new ApiMachineClient('cli-token', machine, [workspaceRoot])

        try {
            const a1 = addManagedAccount({ provider: 'codex', label: 'Primary', id: 'acct-1', baseDir, hostHomeDir: hostHome })
            const a2 = addManagedAccount({ provider: 'codex', label: 'Backup', id: 'acct-2', baseDir, hostHomeDir: hostHome })
            writeFileSync(join(a1.account.homeDir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'tok-1' } }), 'utf8')
            writeFileSync(join(a2.account.homeDir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'tok-2' } }), 'utf8')
            setActiveAccount('codex', 'acct-1', { baseDir, hostHomeDir: hostHome })

            const rpcManager = (client as unknown as {
                rpcHandlerManager: { handleRequest: (req: { method: string; params: string }) => Promise<string> }
            }).rpcHandlerManager

            const futureMs = Date.now() + 300_000
            const probe1 = JSON.parse(await rpcManager.handleRequest({
                method: `${machine.id}:${RPC_METHODS.AccountHotSwapProbe}`,
                params: JSON.stringify({
                    provider: 'codex',
                    currentAccountId: 'acct-1',
                    excludeAccountIds: ['acct-1'],
                    resetsAtMs: futureMs,
                    reason: 'five_hour'
                })
            }))
            expect(probe1).toEqual({
                canHotSwap: true,
                targetAccountId: 'acct-2',
                autoHotSwap: true,
                allCoolingDown: false,
                earliestResetAtMs: null
            })
            const acct1Entry = listProviderAccounts({ provider: 'codex', baseDir, hostHomeDir: hostHome })
                .providers[0]?.accounts.find((a) => a.id === 'acct-1')
            expect(acct1Entry?.cooldownUntilMs).toBe(futureMs)

            // Now exhaust acct-2 as well -> probe reports allCoolingDown with no target.
            const probe2 = JSON.parse(await rpcManager.handleRequest({
                method: `${machine.id}:${RPC_METHODS.AccountHotSwapProbe}`,
                params: JSON.stringify({
                    provider: 'codex',
                    currentAccountId: 'acct-2',
                    excludeAccountIds: ['acct-1', 'acct-2'],
                    resetsAtMs: futureMs + 60_000,
                    reason: 'five_hour'
                })
            }))
            expect(probe2).toMatchObject({
                canHotSwap: false,
                targetAccountId: null,
                allCoolingDown: true
            })

            // Verify SpawnHappySession forwards accountId / excludeAccountId / hotSwapAccount.
            const spawnSpy = vi.fn().mockResolvedValue({ type: 'success', sessionId: 'sess-swapped' })
            client.setRPCHandlers({
                spawnSession: spawnSpy,
                stopSession: vi.fn().mockResolvedValue('stopped'),
                requestShutdown: vi.fn(),
                removeWorktree: vi.fn().mockResolvedValue({ outcome: 'removed' })
            })
            await rpcManager.handleRequest({
                method: `${machine.id}:${RPC_METHODS.SpawnHappySession}`,
                params: JSON.stringify({
                    directory: workspaceRoot,
                    agent: 'codex',
                    accountId: 'acct-2',
                    excludeAccountId: 'acct-1',
                    hotSwapAccount: true
                })
            })
            expect(spawnSpy).toHaveBeenCalledWith(expect.objectContaining({
                accountId: 'acct-2',
                excludeAccountId: 'acct-1',
                hotSwapAccount: true
            }))
        } finally {
            if (prevDugongHome === undefined) delete process.env.DUGONG_HOME
            else process.env.DUGONG_HOME = prevDugongHome
            if (prevHome === undefined) delete process.env.HOME
            else process.env.HOME = prevHome
            client.shutdown()
            rmSync(root, { recursive: true, force: true })
        }
    })
})
