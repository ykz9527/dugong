import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ApiSessionClient } from '@/api/apiSession'
import { AwaitedBackgroundTasks } from '@/api/awaitedBackgroundTasks'
import { runHappyMcpStdioBridge } from '@/codex/happyMcpStdioBridge'
import { startHappyServer, toClaudeAllowedHapiMcpTools } from './startHappyServer'
import * as hubSkillLookup from './hubSkillLookup'
import * as pingPeerMod from '@/modules/pingPeer/pingPeer'

type ToolResult = {
    content?: Array<{ type: string; text?: string }>
    isError?: boolean
}

describe('startHappyServer skill_lookup', () => {
    const originalHome = process.env.HOME
    let sandboxDir: string
    let workingDirectory: string
    let client: Client | null
    let stopServer: (() => void) | null
    let sendAgentMessage: ReturnType<typeof vi.fn>

    beforeEach(async () => {
        sandboxDir = await mkdtemp(join(tmpdir(), 'hapi-skill-mcp-'))
        workingDirectory = join(sandboxDir, 'repo')
        process.env.HOME = join(sandboxDir, 'home')
        await mkdir(join(workingDirectory, '.git'), { recursive: true })
        await mkdir(process.env.HOME, { recursive: true })
        client = null
        stopServer = null
    })

    afterEach(async () => {
        await client?.close()
        stopServer?.()
        if (originalHome === undefined) {
            delete process.env.HOME
        } else {
            process.env.HOME = originalHome
        }
        await rm(sandboxDir, { recursive: true, force: true })
    })

    let awaited: AwaitedBackgroundTasks

    async function connect(enableSkillLookup = true): Promise<Client> {
        sendAgentMessage = vi.fn()
        awaited = new AwaitedBackgroundTasks()
        const sessionClient = {
            sessionId: 'sess-1',
            updateMetadata: vi.fn(),
            sendAgentMessage,
            sendClaudeSessionMessage: vi.fn(),
            awaitedBackgroundTasks: awaited
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, enableSkillLookup
            ? {
                skillLookup: {
                    workingDirectory,
                    flavor: 'opencode'
                }
            }
            : {})
        stopServer = server.stop

        client = new Client(
            { name: 'hapi-skill-lookup-test', version: '1.0.0' },
            { capabilities: {} }
        )
        await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
        return client
    }

    it('returns a discovered SKILL.md body', async () => {
        const skillDir = join(workingDirectory, '.agents', 'skills', 'review')
        await mkdir(skillDir, { recursive: true })
        await writeFile(join(skillDir, 'SKILL.md'), [
            '---',
            'name: review',
            'description: Review changes safely',
            '---',
            '',
            '# Review instructions',
            '',
            'Inspect the diff before editing.'
        ].join('\n'))

        const mcp = await connect()
        const result = await mcp.callTool({
            name: 'skill_lookup',
            arguments: { name: 'review' }
        }) as ToolResult

        expect(result.isError).toBe(false)
        expect(result.content?.[0]?.text).toContain('Skill: review')
        expect(result.content?.[0]?.text).toContain('Description: Review changes safely')
        expect(result.content?.[0]?.text).toContain('# Review instructions')
    })

    it('returns a tool error for an unknown skill', async () => {
        const hubSpy = vi.spyOn(hubSkillLookup, 'resolveHubSkill').mockResolvedValueOnce(null)
        try {
            const mcp = await connect()
            const result = await mcp.callTool({
                name: 'skill_lookup',
                arguments: { name: 'missing' }
            }) as ToolResult

            expect(result.isError).toBe(true)
            expect(result.content?.[0]?.text).toContain('Skill not found: missing')
            expect(hubSpy).toHaveBeenCalledWith('sess-1', 'missing')
        } finally {
            hubSpy.mockRestore()
        }
    })

    it('falls back to Hub team/personal skill repos when no local skill matches', async () => {
        const hubSpy = vi.spyOn(hubSkillLookup, 'resolveHubSkill').mockResolvedValueOnce({
            name: 'team-tdd',
            description: 'Team TDD flow',
            body: '# Team TDD\nWrite failing test first.',
            source: 'team',
            repoName: 'superpowers'
        })
        try {
            const mcp = await connect()
            const result = await mcp.callTool({
                name: 'skill_lookup',
                arguments: { name: 'team-tdd' }
            }) as ToolResult

            expect(result.isError).toBe(false)
            expect(result.content?.[0]?.text).toContain('Skill: team-tdd')
            expect(result.content?.[0]?.text).toContain('Source: team (superpowers)')
            expect(result.content?.[0]?.text).toContain('Write failing test first.')
            expect(hubSpy).toHaveBeenCalledWith('sess-1', 'team-tdd')
        } finally {
            hubSpy.mockRestore()
        }
    })

    it('does not expose the fallback tool to native-skill sessions', async () => {
        const mcp = await connect(false)
        const tools = await mcp.listTools()

        expect(tools.tools.map((tool) => tool.name)).toEqual([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
            'ping_peer',
            'inspect_peer',
            'list_peers',
            'await_background_task',
            'submit_handoff',
            'memory_read',
            'report_progress'
        ])
    })

    it('describes display_image as user output rather than image input', async () => {
        const mcp = await connect(false)
        const tools = await mcp.listTools()
        const displayImage = tools.tools.find((tool) => tool.name === 'display_image')

        expect(displayImage?.description).toContain('human user')
        expect(displayImage?.description).toContain('does not provide image input to the model')
        expect(displayImage?.description).toContain('cannot be used to read, inspect, or analyze image contents')
    })

    it('displays audio through display_media and emits a generated media message', async () => {
        const path = join(sandboxDir, 'sample.wav')
        await writeFile(path, Buffer.from('RIFFxxxxWAVE'))
        const mcp = await connect(false)

        const result = await mcp.callTool({
            name: 'display_media',
            arguments: { path, title: 'sample.wav' }
        }) as ToolResult

        expect(result.isError).toBe(false)
        expect(result.content?.[0]?.text).toContain('Displayed media: sample.wav')
        expect(sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'generated-image',
            fileName: 'sample.wav',
            mimeType: 'audio/wav',
            source: { ingress: 'mcp', toolName: 'display_media' }
        }))
    })

    it('preserves the source extension when display_media title omits one', async () => {
        const path = join(sandboxDir, 'plan-a.zip')
        await writeFile(path, Buffer.from([0x50, 0x4b, 0x03, 0x04]))
        const mcp = await connect(false)

        const result = await mcp.callTool({
            name: 'display_media',
            arguments: { path, title: 'Cursor Plan A Markdown 导出' }
        }) as ToolResult

        expect(result.isError).toBe(false)
        expect(result.content?.[0]?.text).toContain('Displayed media: Cursor Plan A Markdown 导出.zip')
        expect(sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'generated-image',
            fileName: 'Cursor Plan A Markdown 导出.zip',
            mimeType: 'application/octet-stream',
            source: { ingress: 'mcp', toolName: 'display_media' }
        }))
    })

    it('declares a background task the agent is waiting on', async () => {
        const mcp = await connect(false)
        awaited.onSnapshot(['b1x2y3'])

        const result = await mcp.callTool({ name: 'await_background_task', arguments: { taskId: 'b1x2y3' } }) as ToolResult
        expect(result.isError).toBe(false)
        expect(awaited.count()).toBe(1)

        const missing = await mcp.callTool({ name: 'await_background_task', arguments: {} }) as ToolResult
        expect(missing.isError).toBe(true)
    })

    it('does not expose change_title when native ACP titles are enabled', async () => {
        const sessionClient = {
            updateMetadata: vi.fn(),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, { enableChangeTitle: false })
        stopServer = server.stop
        const mcp = new Client({ name: 'hapi-test', version: '1.0.0' })
        client = mcp

        await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)))
        const tools = await mcp.listTools()

        expect(server.toolNames).toEqual(['display_image', 'display_video', 'display_media', 'list_peers', 'ping_peer', 'inspect_peer', 'await_background_task', 'submit_handoff', 'memory_read', 'report_progress'])
        // The schemas agents read must not carry the product's former names.
        expect(JSON.stringify(tools.tools)).not.toMatch(/hapi|pitwall/i)
        expect(tools.tools.map((tool) => tool.name)).toEqual([
            'display_image',
            'display_video',
            'display_media',
            'ping_peer',
            'inspect_peer',
            'list_peers',
            'await_background_task',
            'submit_handoff',
            'memory_read',
            'report_progress'
        ])
    })

    it('forwards callerSessionId on MCP list_peers, inspect_peer, and ping_peer calls', async () => {
        const listSpy = vi.spyOn(pingPeerMod, 'listPeerSessions').mockResolvedValueOnce([
            { id: 'sess-1', active: true, updatedAt: 20, metadata: { name: 'Self', flavor: 'codex' } },
            { id: 'peer-2', active: true, updatedAt: 10, metadata: { name: 'Peer', flavor: 'claude' } }
        ])
        const inspectSpy = vi.spyOn(pingPeerMod, 'inspectPeer').mockResolvedValueOnce({
            sessionId: 'peer-2',
            name: 'Peer',
            active: true,
            thinking: false,
            flavor: 'claude',
            path: '/home/lee/proj',
            lifecycleState: null,
            updatedAt: 10,
            messages: []
        })
        const pingSpy = vi.spyOn(pingPeerMod, 'pingPeer').mockResolvedValueOnce({
            sessionId: 'peer-2',
            name: 'Peer',
            resumed: false
        })

        try {
            const mcp = await connect(false)
            const listRes = await mcp.callTool({ name: 'list_peers', arguments: { limit: 10 } }) as ToolResult
            expect(listRes.isError).toBe(false)
            expect(listSpy).toHaveBeenCalledWith(expect.objectContaining({ callerSessionId: 'sess-1' }))

            const inspectRes = await mcp.callTool({ name: 'inspect_peer', arguments: { sessionIdPrefix: 'peer-2', messageLimit: 5 } }) as ToolResult
            expect(inspectRes.isError).toBe(false)
            expect(inspectSpy).toHaveBeenCalledWith({
                sessionIdPrefix: 'peer-2',
                messageLimit: 5,
                callerSessionId: 'sess-1'
            })

            const pingRes = await mcp.callTool({ name: 'ping_peer', arguments: { sessionIdPrefix: 'peer-2', message: 'hello' } }) as ToolResult
            expect(pingRes.isError).toBe(false)
            expect(pingSpy).toHaveBeenCalledWith({
                sessionIdPrefix: 'peer-2',
                message: 'hello',
                callerSessionId: 'sess-1'
            })
        } finally {
            listSpy.mockRestore()
            inspectSpy.mockRestore()
            pingSpy.mockRestore()
        }
    })

    it('gives a bug fix card the progress tool and nothing that reads host files or reaches other sessions', async () => {
        const sessionClient = {
            sessionId: 'fix-session',
            updateMetadata: vi.fn(),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, { bugfix: true })
        stopServer = server.stop
        const mcp = new Client({ name: 'hapi-test', version: '1.0.0' })
        client = mcp

        await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)))
        const tools = await mcp.listTools()

        expect(server.toolNames).toEqual(['change_title', 'await_background_task', 'bug_report_progress'])
        expect(tools.tools.map((tool) => tool.name).sort()).toEqual(['await_background_task', 'bug_report_progress', 'change_title'])
    })

    it('exposes goal-lead MCP tools (with optional isolation) for agy/non-Claude goal leads when DUGONG_GOAL_LEAD is set', async () => {
        const previous = process.env.DUGONG_GOAL_LEAD
        process.env.DUGONG_GOAL_LEAD = 'goal-agy-1:marker'
        try {
            const sessionClient = {
                sessionId: 'agy-lead-session',
                updateMetadata: vi.fn(),
                sendAgentMessage: vi.fn(),
                sendClaudeSessionMessage: vi.fn()
            } as unknown as ApiSessionClient
            const server = await startHappyServer(sessionClient, {
                enableChangeTitle: false,
                skillLookup: { workingDirectory, flavor: 'agy' }
            })
            stopServer = server.stop
            const mcp = new Client({ name: 'hapi-agy-goal-lead-test', version: '1.0.0' })
            client = mcp

            await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)))
            const tools = await mcp.listTools()
            const names = tools.tools.map((tool) => tool.name)

            expect(names).toEqual(expect.arrayContaining([
                'goal_get',
                'goal_brief_write',
                'goal_task_create',
                'goal_task_message',
                'goal_task_answer',
                'goal_pr_merge',
                'goal_deploy',
                'goal_ask_owner',
                'goal_ready',
                'inspect_peer'
            ]))
            expect(names).not.toContain('submit_handoff')
            expect(names).not.toContain('memory_read')
            expect(names).not.toContain('report_progress')
            expect(names).not.toContain('change_title')
            const createTool = tools.tools.find((tool) => tool.name === 'goal_task_create')
            expect(createTool?.inputSchema.properties).toHaveProperty('isolation')
        } finally {
            if (previous === undefined) delete process.env.DUGONG_GOAL_LEAD
            else process.env.DUGONG_GOAL_LEAD = previous
        }
    })

    it('exposes all assistant MCP tools via tools/list over both HTTP and the stdio bridge', async () => {
        const sessionClient = {
            sessionId: 'assistant-session',
            updateMetadata: vi.fn(),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, {
            enableChangeTitle: false,
            skillLookup: { workingDirectory, flavor: 'agy' },
            assistant: true
        })
        stopServer = server.stop

        const expectedTools = [
            'display_image',
            'list_peers',
            'inspect_peer',
            'ping_peer',
            'skill_lookup',
            'memory_list',
            'memory_read',
            'memory_write',
            'memory_delete',
            'task_list',
            'task_get',
            'task_create',
            'task_move',
            'task_start',
            'task_cancel',
            'task_schedule_list',
            'task_schedule_set',
            'task_handoff_accept',
            'task_handoff_reject',
            'task_pr_open',
            'task_pr_merge',
            'task_handoff_agent',
            'goal_list',
            'goal_get',
            'goal_create',
            'peer_respond',
            'question_add',
            'question_list',
            'question_withdraw',
            'propose_action'
        ]

        const expectedTaskCreateProperties = [
            'prompt',
            'workdir',
            'title',
            'machineId',
            'isolation',
            'flavor',
            'model',
            'permissionMode',
            'start'
        ]

        // 1. Direct HTTP MCP server (Claude)
        const httpClient = new Client({ name: 'hapi-assistant-http-test', version: '1.0.0' })
        client = httpClient
        await httpClient.connect(new StreamableHTTPClientTransport(new URL(server.url)))
        const httpTools = await httpClient.listTools()
        expect(httpTools.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(expectedTools))
        expect(httpTools.tools.find((tool) => tool.name === 'peer_respond')?.inputSchema.properties).toHaveProperty('answers')
        const httpTaskCreate = httpTools.tools.find((tool) => tool.name === 'task_create')
        expect(httpTaskCreate?.inputSchema.required).toContain('prompt')
        for (const prop of expectedTaskCreateProperties) {
            expect(httpTaskCreate?.inputSchema.properties).toHaveProperty(prop)
        }

        // 2. STDIO MCP bridge (agy / Codex)
        const [bridgeClientTransport, bridgeServerTransport] = InMemoryTransport.createLinkedPair()
        await runHappyMcpStdioBridge(
            ['--url', server.url, '--tools', server.toolNames.join(',')],
            { transport: bridgeServerTransport }
        )
        const bridgeClient = new Client({ name: 'hapi-assistant-stdio-test', version: '1.0.0' })
        try {
            await bridgeClient.connect(bridgeClientTransport)
            const bridgeTools = await bridgeClient.listTools()
            expect(bridgeTools.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(expectedTools))
            expect(bridgeTools.tools.find((tool) => tool.name === 'peer_respond')?.inputSchema.properties).toHaveProperty('answers')
            const bridgeTaskCreate = bridgeTools.tools.find((tool) => tool.name === 'task_create')
            expect(bridgeTaskCreate?.inputSchema.required).toContain('prompt')
            for (const prop of expectedTaskCreateProperties) {
                expect(bridgeTaskCreate?.inputSchema.properties).toHaveProperty(prop)
            }
        } finally {
            await bridgeClient.close()
        }
    })
})

describe('toClaudeAllowedHapiMcpTools', () => {
    it('keeps local-path and peer tools registered but out of Claude --allowedTools', () => {
        expect(toClaudeAllowedHapiMcpTools([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
            'list_peers',
            'ping_peer',
            'inspect_peer',
            'skill_lookup',
            'await_background_task'
        ])).toEqual([
            'mcp__dugong__change_title',
            'mcp__dugong__display_image',
            'mcp__dugong__list_peers',
            'mcp__dugong__skill_lookup',
            'mcp__dugong__await_background_task'
        ])
        expect(toClaudeAllowedHapiMcpTools(['display_video'])).not.toContain('mcp__dugong__display_video')
        expect(toClaudeAllowedHapiMcpTools(['display_media'])).not.toContain('mcp__dugong__display_media')
    })

    it('lets a task assistant look at sessions freely but asks before it acts on other work', () => {
        const allowed = toClaudeAllowedHapiMcpTools([
            'inspect_peer', 'list_peers', 'memory_list', 'memory_read', 'memory_write', 'memory_delete',
            'task_list', 'task_get', 'task_schedule_list', 'goal_list', 'goal_get', 'propose_action',
            'ping_peer', 'task_create', 'task_move', 'task_start', 'task_cancel', 'task_schedule_set',
            'task_handoff_accept', 'task_handoff_reject', 'task_pr_open', 'task_pr_merge',
            'task_handoff_agent', 'goal_create', 'peer_respond'
        ], { assistant: true })
        expect(allowed).toEqual([
            'mcp__dugong__inspect_peer', 'mcp__dugong__list_peers',
            'mcp__dugong__memory_list', 'mcp__dugong__memory_read', 'mcp__dugong__memory_write', 'mcp__dugong__memory_delete',
            'mcp__dugong__task_list', 'mcp__dugong__task_get', 'mcp__dugong__task_schedule_list',
            'mcp__dugong__goal_list', 'mcp__dugong__goal_get', 'mcp__dugong__propose_action'
        ])
    })
})
