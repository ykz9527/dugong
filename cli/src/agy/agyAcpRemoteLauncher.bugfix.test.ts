import { describe, expect, it, vi } from 'vitest'
import type { ApiClient, ApiSessionClient } from '@/lib'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import type { AcpSdkBackend } from '@/agent/backends/acp'
import type { SpawnSpec } from '@/sandbox/bugfix'
import { AgySession } from './session'
import { AgyAcpRemoteLauncher } from './agyAcpRemoteLauncher'
import type { AgyMode } from './types'

function makeSession(sandbox: 'bugfix' | null): AgySession {
    const client = {
        sessionId: 'hub-bugfix-1',
        updateAgentState: vi.fn(),
        updateMetadata: vi.fn(),
        sendAgentMessage: vi.fn(),
        sendUserMessage: vi.fn(),
        sendSessionEvent: vi.fn(),
        emitSessionReady: vi.fn(),
        keepAlive: vi.fn(),
        rpcHandlerManager: {
            registerHandler: vi.fn(),
            unregisterHandler: vi.fn()
        }
    } as unknown as ApiSessionClient

    return new AgySession({
        api: {} as ApiClient,
        client,
        path: '/tmp/bugfix-wt',
        logPath: '/tmp/bugfix.log',
        sessionId: null,
        messageQueue: new MessageQueue2<AgyMode>(() => 'h'),
        onModeChange: vi.fn(),
        startedBy: 'runner',
        permissionMode: 'always-proceed',
        sandbox
    })
}

describe('AgyAcpRemoteLauncher bugfix sandbox', () => {
    it('fails closed when prepareSandbox rejects and never starts the backend', async () => {
        const session = makeSession('bugfix')
        const stopServer = vi.fn()
        const buildMcpBridge = vi.fn(async () => ({
            server: { url: 'http://127.0.0.1:43123/', stop: stopServer },
            mcpServers: { dugong: { command: 'dugong', args: ['mcp', '--url', 'http://127.0.0.1:43123/', '--tools', 'bug_report_progress'] } }
        }))
        const prepareSandbox = vi.fn(async () => {
            throw new Error('bwrap unavailable')
        })
        const createBackend = vi.fn(() => ({}) as AcpSdkBackend)

        const launcher = new AgyAcpRemoteLauncher(session, {
            buildMcpBridge,
            prepareSandbox,
            createBackend
        })

        await expect(launcher.launch()).rejects.toThrow('bwrap unavailable')
        expect(buildMcpBridge).toHaveBeenCalledWith(session.client, { enableChangeTitle: false, bugfix: true })
        expect(prepareSandbox).toHaveBeenCalledWith({
            cwd: '/tmp/bugfix-wt',
            loopbackPorts: [43123],
            flavor: 'agy'
        })
        expect(createBackend).not.toHaveBeenCalled()
        expect(stopServer).toHaveBeenCalledOnce()
    })

    it('passes the bugfix system prompt append and closes the sandbox on exit', async () => {
        const session = makeSession('bugfix')
        const stopServer = vi.fn()
        const closeSandbox = vi.fn()
        const newSession = vi.fn(async () => {
            session.queue.close()
            return 'agy-conv-1'
        })
        const backend = {
            initialize: vi.fn(async () => {}),
            supportsAntigravitySystemPromptAppend: vi.fn(() => true),
            supportsSessionResume: vi.fn(() => false),
            newSession,
            getAvailableCommands: vi.fn(() => []),
            getSessionModelsMetadata: vi.fn(() => ({ availableModels: [], currentModelId: 'gemini-4-neon-high' })),
            setAvailableCommandsUpdateListener: vi.fn(),
            setUserMessageChunkListener: vi.fn(),
            setSessionInfoUpdateListener: vi.fn(),
            onStderrError: vi.fn(),
            onPermissionRequest: vi.fn(),
            onFormElicitation: vi.fn(),
            refreshSessionInfo: vi.fn(async () => {}),
            isTransportAlive: vi.fn(() => true),
            disconnect: vi.fn(async () => {})
        } as unknown as AcpSdkBackend

        const launcher = new AgyAcpRemoteLauncher(session, {
            buildMcpBridge: vi.fn(async () => ({
                server: { url: 'http://127.0.0.1:43124/', stop: stopServer },
                mcpServers: { dugong: { command: 'dugong', args: ['mcp', '--url', 'http://127.0.0.1:43124/', '--tools', 'bug_report_progress'] } }
            })),
            prepareSandbox: vi.fn(async () => ({
                wrap: (spec: SpawnSpec) => spec,
                agyBrainDir: '/tmp/bugfix-brain',
                close: closeSandbox
            })),
            createBackend: vi.fn(() => backend)
        })

        const reason = await launcher.launch()
        expect(reason).toBe('exit')
        expect(newSession).toHaveBeenCalledWith(
            expect.objectContaining({
                meta: {
                    antigravity: {
                        systemPrompt: {
                            append: expect.stringContaining('mcp_dugong_bug_report_progress')
                        }
                    }
                }
            }),
            expect.anything()
        )
        expect(closeSandbox).toHaveBeenCalledOnce()
        expect(stopServer).toHaveBeenCalledOnce()
    })

    it('injects the agy goal-lead system prompt when DUGONG_GOAL_LEAD is set', async () => {
        const previous = process.env.DUGONG_GOAL_LEAD
        process.env.DUGONG_GOAL_LEAD = 'goal-99:secret'
        try {
            const session = makeSession(null)
            const stopServer = vi.fn()
            const newSession = vi.fn(async (_config: { meta?: { antigravity?: { systemPrompt?: { append?: string } } } }) => {
                session.queue.close()
                return 'agy-conv-goal'
            })
            const backend = {
                initialize: vi.fn(async () => {}),
                supportsAntigravitySystemPromptAppend: vi.fn(() => true),
                supportsSessionResume: vi.fn(() => false),
                newSession,
                getAvailableCommands: vi.fn(() => []),
                getSessionModelsMetadata: vi.fn(() => ({ availableModels: [], currentModelId: 'gemini-4-neon-xhigh' })),
                setAvailableCommandsUpdateListener: vi.fn(),
                setUserMessageChunkListener: vi.fn(),
                setSessionInfoUpdateListener: vi.fn(),
                onStderrError: vi.fn(),
                onPermissionRequest: vi.fn(),
                onFormElicitation: vi.fn(),
                refreshSessionInfo: vi.fn(async () => {}),
                isTransportAlive: vi.fn(() => true),
                disconnect: vi.fn(async () => {})
            } as unknown as AcpSdkBackend

            const launcher = new AgyAcpRemoteLauncher(session, {
                buildMcpBridge: vi.fn(async () => ({
                    server: { url: 'http://127.0.0.1:43125/', stop: stopServer },
                    mcpServers: { dugong: { command: 'dugong', args: ['mcp', '--url', 'http://127.0.0.1:43125/', '--tools', 'goal_get,goal_task_create'] } }
                })),
                createBackend: vi.fn(() => backend)
            })

            const reason = await launcher.launch()
            expect(reason).toBe('exit')
            const meta = newSession.mock.calls[0]?.[0]?.meta
            expect(meta?.antigravity?.systemPrompt?.append).toContain('# Running on agy (goal lead)')
            expect(meta?.antigravity?.systemPrompt?.append).toContain('mcp_dugong_goal_task_create')
            expect(stopServer).toHaveBeenCalledOnce()
        } finally {
            if (previous === undefined) delete process.env.DUGONG_GOAL_LEAD
            else process.env.DUGONG_GOAL_LEAD = previous
        }
    })
})
