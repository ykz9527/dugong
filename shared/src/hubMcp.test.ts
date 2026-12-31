import { describe, expect, it } from 'bun:test'
import {
    ASSISTANT_ALWAYS_ASK_TOOLS,
    ASSISTANT_CONFIRM_TOOLS,
    AssistantToolGoalCreateSchema,
    AssistantToolTaskCreateSchema,
    AssistantToolTaskHandoffAgentSchema,
    AssistantToolTaskHandoffRejectSchema,
    AssistantToolTaskPrMergeSchema,
    AssistantToolTaskPrOpenSchema,
    AssistantToolTaskScheduleSetSchema,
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

    it('enforces confirm-first vs always-ask boundaries for full-site control tools', () => {
        // Read-only schedule query runs without confirmation.
        expect((ASSISTANT_CONFIRM_TOOLS as readonly string[]).includes('task_schedule_list')).toBe(false)
        expect(isAssistantGrantableTool('mcp__dugong__task_schedule_list')).toBe(false)
        expect(isAssistantAlwaysAskTool('mcp__dugong__task_schedule_list')).toBe(false)

        // Grantable write tools require confirmation first and may be granted.
        const grantableWriteTools = [
            'goal_create',
            'task_schedule_set',
            'task_handoff_accept',
            'task_handoff_reject',
            'task_pr_open',
            'task_handoff_agent'
        ] as const
        for (const name of grantableWriteTools) {
            expect(ASSISTANT_CONFIRM_TOOLS).toContain(name)
            expect(isAssistantGrantableTool(`mcp__dugong__${name}`)).toBe(true)
            expect(isAssistantAlwaysAskTool(`mcp__dugong__${name}`)).toBe(false)
        }

        // High-risk irreversible PR merge is strictly always-ask (never permanently grantable).
        expect(ASSISTANT_CONFIRM_TOOLS).toContain('task_pr_merge')
        expect(ASSISTANT_ALWAYS_ASK_TOOLS).toContain('task_pr_merge')
        expect(isAssistantAlwaysAskTool('mcp__dugong__task_pr_merge')).toBe(true)
        expect(isAssistantAlwaysAskTool('mcp__hapi__task_pr_merge')).toBe(true)
        expect(isAssistantGrantableTool('mcp__dugong__task_pr_merge')).toBe(false)
        expect(assistantRequestToolId('task_pr_merge', { serverName: 'dugong' })).toBe('mcp__dugong__task_pr_merge')

        // Strict schema checks.
        expect(AssistantToolGoalCreateSchema.safeParse({ workdir: '/work/demo', text: 'Ship v2' }).success).toBe(true)
        expect(AssistantToolGoalCreateSchema.safeParse({ workdir: '/work/demo', text: '   ' }).success).toBe(false)
        expect(AssistantToolGoalCreateSchema.safeParse({ workdir: '/work/demo', text: 'Ship', grantLevel: 4 }).success).toBe(false)

        expect(AssistantToolTaskScheduleSetSchema.safeParse({ taskId: 't-1' }).success).toBe(false)
        expect(AssistantToolTaskScheduleSetSchema.safeParse({ taskId: 't-1', remove: true }).success).toBe(true)
        expect(AssistantToolTaskScheduleSetSchema.safeParse({ taskId: 't-1', cron: '0 9 * * *', tz: 'Asia/Shanghai' }).success).toBe(true)

        expect(AssistantToolTaskHandoffRejectSchema.safeParse({ taskId: 't-1', reason: '   ' }).success).toBe(false)
        expect(AssistantToolTaskHandoffRejectSchema.safeParse({ taskId: 't-1', reason: 'Add edge case tests' }).success).toBe(true)

        expect(AssistantToolTaskPrOpenSchema.safeParse({ taskId: 't-1', draft: true }).success).toBe(true)
        expect(AssistantToolTaskPrMergeSchema.safeParse({ taskId: 't-1', method: 'squash' }).success).toBe(true)
        expect(AssistantToolTaskPrMergeSchema.safeParse({ taskId: 't-1', method: 'fast-forward' }).success).toBe(false)
        expect(AssistantToolTaskHandoffAgentSchema.safeParse({ taskId: 't-1', targetFlavor: 'codex' }).success).toBe(true)
    })
})
