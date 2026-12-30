import { describe, expect, it } from 'bun:test'
import {
    ASSISTANT_CONFIRM_TOOLS,
    AssistantToolTaskCreateSchema,
    assistantRequestToolId,
    isAssistantAlwaysAskTool,
    isAssistantGrantableTool
} from './assistant'
import { canonicalHubMcpToolId, hubMcpToolName } from './hubMcp'

describe('hub MCP tool ids', () => {
    it('reads ids recorded under the old server name as today\'s', () => {
        expect(canonicalHubMcpToolId('mcp__hapi__ping_peer')).toBe('mcp__dugong__ping_peer')
        expect(canonicalHubMcpToolId('mcp__github__hapi__x')).toBe('mcp__github__hapi__x')
        expect(hubMcpToolName('mcp__hapi__change_title')).toBe('change_title')
        expect(hubMcpToolName('mcp__dugong__change_title')).toBe('change_title')
        expect(hubMcpToolName('Bash')).toBeNull()
    })

    it('keeps the assistant\'s rules for a session started before the rename', () => {
        expect(isAssistantGrantableTool('mcp__hapi__ping_peer')).toBe(true)
        expect(isAssistantAlwaysAskTool('mcp__hapi__peer_respond')).toBe(true)
        expect(assistantRequestToolId('mcp__hapi__task_start', {})).toBe('mcp__dugong__task_start')
        expect(assistantRequestToolId('task_start', { serverName: 'hapi' })).toBe('mcp__dugong__task_start')
        expect(assistantRequestToolId('task_start', { serverName: 'github' })).toBeNull()
    })

    it('treats task_create as a confirm-first grantable assistant tool with a strict schema', () => {
        expect(ASSISTANT_CONFIRM_TOOLS).toContain('task_create')
        expect(isAssistantGrantableTool('mcp__dugong__task_create')).toBe(true)
        expect(isAssistantAlwaysAskTool('mcp__dugong__task_create')).toBe(false)
        expect(assistantRequestToolId('task_create', { serverName: 'dugong' })).toBe('mcp__dugong__task_create')

        expect(AssistantToolTaskCreateSchema.safeParse({ prompt: 'Fix login redirect' }).success).toBe(true)
        expect(AssistantToolTaskCreateSchema.safeParse({ prompt: '   ' }).success).toBe(false)
        expect(AssistantToolTaskCreateSchema.safeParse({ prompt: 'Fix', flavor: 'invalid-flavor' }).success).toBe(false)
    })
})
