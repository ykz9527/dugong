import { beforeEach, describe, expect, it, vi } from 'vitest'

type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>

const harness = vi.hoisted(() => ({
    tools: new Map<string, ToolHandler>(),
    configs: new Map<string, Record<string, unknown>>(),
    callTool: vi.fn(async (_request: unknown) => ({
        content: [{ type: 'text', text: 'forwarded' }],
        isError: false
    }))
}))

vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
    McpServer: class {
        registerTool(name: string, config: Record<string, unknown>, handler: ToolHandler): void {
            harness.tools.set(name, handler)
            harness.configs.set(name, config)
        }

        async connect(): Promise<void> {}
    }
}))

vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({
    StdioServerTransport: class {}
}))

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
    Client: class {
        async connect(): Promise<void> {}

        async callTool(request: unknown): Promise<unknown> {
            return harness.callTool(request)
        }
    }
}))

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
    StreamableHTTPClientTransport: class {
        constructor(_url: URL) {}
    }
}))

import { runHappyMcpStdioBridge } from './happyMcpStdioBridge'

describe('runHappyMcpStdioBridge tool forwarding', () => {
    beforeEach(() => {
        harness.tools.clear()
        harness.configs.clear()
        harness.callTool.mockClear()
    })

    it('describes every tool without the product\'s former names', async () => {
        await runHappyMcpStdioBridge(['--url', 'http://127.0.0.1:43006', '--tools', [
            'change_title', 'display_image', 'display_video', 'display_media', 'list_peers', 'ping_peer', 'inspect_peer',
            'submit_handoff', 'memory_read', 'report_progress', 'skill_lookup'
        ].join(',')])

        expect(harness.configs.size).toBe(11)
        for (const config of harness.configs.values()) {
            expect(JSON.stringify([config.title, config.description])).not.toMatch(/hapi|pitwall/i)
        }
    })

    it('describes display_image as user output rather than image input', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'display_image'
        ])

        const description = harness.configs.get('display_image')?.description
        expect(description).toContain('human user')
        expect(description).toContain('does not provide image input to the model')
        expect(description).toContain('cannot be used to read, inspect, or analyze image contents')
    })

    it('registers and forwards skill_lookup when the HTTP server enables it', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,display_image,display_video,display_media,skill_lookup'
        ])

        expect([...harness.tools.keys()]).toEqual([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
            'skill_lookup'
        ])

        const handler = harness.tools.get('skill_lookup')
        expect(handler).toBeDefined()
        await expect(handler?.({ name: 'review' })).resolves.toEqual({
            content: [{ type: 'text', text: 'forwarded' }],
            isError: false
        })
        expect(harness.callTool).toHaveBeenCalledWith({
            name: 'skill_lookup',
            arguments: { name: 'review' }
        })
    })

    it('keeps skill_lookup hidden when the upstream HTTP server does not enable it', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,display_image,display_video'
        ])

        expect([...harness.tools.keys()]).toEqual(['change_title', 'display_image', 'display_video'])
    })

    it('forwards display_media arguments unchanged', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'display_media'
        ])

        const handler = harness.tools.get('display_media')
        await expect(handler?.({ path: '/tmp/sample.wav', title: 'sample.wav' })).resolves.toEqual({
            content: [{ type: 'text', text: 'forwarded' }],
            isError: false
        })
        expect(harness.callTool).toHaveBeenCalledWith({
            name: 'display_media',
            arguments: { path: '/tmp/sample.wav', title: 'sample.wav' }
        })
    })

    it('registers ping_peer when included in --tools', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,display_image,display_video,display_media,ping_peer'
        ])

        expect([...harness.tools.keys()]).toEqual([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
            'ping_peer'
        ])
    })

    it('registers inspect_peer when included in --tools', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,display_image,display_video,display_media,ping_peer,inspect_peer'
        ])

        expect([...harness.tools.keys()]).toEqual([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
            'ping_peer',
            'inspect_peer'
        ])
    })
    it('registers list_peers when included in --tools', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,display_image,display_video,display_media,list_peers,ping_peer,inspect_peer'
        ])

        expect([...harness.tools.keys()]).toEqual([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
            'ping_peer',
            'inspect_peer',
            'list_peers',
        ])
    })

    it('registers and forwards all goal-lead tools with goal-lead goal_get schema', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            [
                'display_image',
                'inspect_peer',
                'goal_get',
                'goal_brief_write',
                'goal_task_create',
                'goal_task_message',
                'goal_task_answer',
                'goal_pr_merge',
                'goal_deploy',
                'goal_ask_owner',
                'goal_ready',
            ].join(',')
        ])

        expect([...harness.tools.keys()]).toEqual([
            'display_image',
            'inspect_peer',
            'goal_get',
            'goal_brief_write',
            'goal_task_create',
            'goal_task_message',
            'goal_task_answer',
            'goal_pr_merge',
            'goal_deploy',
            'goal_ask_owner',
            'goal_ready',
        ])

        // Goal-lead `goal_get` takes no arguments (must not collide with assistant's `{ goalId }`).
        const goalGetSchema = harness.configs.get('goal_get')?.inputSchema as { safeParse: (v: unknown) => { success: boolean } }
        expect(goalGetSchema.safeParse({}).success).toBe(true)

        const createHandler = harness.tools.get('goal_task_create')
        await expect(createHandler?.({
            title: 'Slide 1',
            prompt: 'Build slide 1 in track-a/',
            isolation: 'simple',
        })).resolves.toEqual({
            content: [{ type: 'text', text: 'forwarded' }],
            isError: false,
        })
        expect(harness.callTool).toHaveBeenCalledWith({
            name: 'goal_task_create',
            arguments: {
                title: 'Slide 1',
                prompt: 'Build slide 1 in track-a/',
                isolation: 'simple',
            },
        })
    })

    it('keeps assistant goal_get schema when assistant tools are passed without goal-lead tools', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'goal_list,goal_get'
        ])

        expect([...harness.tools.keys()]).toEqual(['goal_list', 'goal_get'])
        const goalGetSchema = harness.configs.get('goal_get')?.inputSchema as { safeParse: (v: unknown) => { success: boolean } }
        expect(goalGetSchema.safeParse({}).success).toBe(false)
        expect(goalGetSchema.safeParse({ goalId: 'goal-1' }).success).toBe(true)
    })

})
