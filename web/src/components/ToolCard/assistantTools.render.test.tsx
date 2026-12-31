import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AssistantGrant } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import type { ToolCallBlock } from '@/chat/types'
import { AssistantMemoryTab } from '@/components/Assistant/AssistantMemoryTab'
import { PermissionFooter } from '@/components/ToolCard/PermissionFooter'
import { getToolViewComponent } from '@/components/ToolCard/views/_all'
import { I18nProvider } from '@/lib/i18n-context'
import en from '@/lib/locales/en'
import zhCN from '@/lib/locales/zh-CN'

afterEach(() => {
    cleanup()
    localStorage.clear()
})

function makeBlock(toolName: string, input: unknown, result: unknown = null): ToolCallBlock {
    return {
        kind: 'tool-call',
        id: 'tc-1',
        localId: null,
        createdAt: 1,
        children: [],
        tool: {
            id: 'tc-1',
            name: toolName,
            state: result ? 'completed' : 'pending',
            input,
            createdAt: 1,
            startedAt: 1,
            completedAt: result ? 2 : null,
            execStartedAt: null,
            execCompletedAt: null,
            description: null,
            result,
            permission: { id: 'req-1', status: 'pending' }
        }
    }
}

describe('task_create confirmation preview and grant settings UI', () => {
    it('renders title/prompt, directory, and start mode in the confirmation preview for both Claude/agy and Codex', () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        const claudeInput = {
            title: '修复登录跳转',
            prompt: '检查 OAuth 回调并补充回归测试',
            workdir: '/home/user/demo',
            start: true
        }
        const ClaudeView = getToolViewComponent('mcp__dugong__task_create', claudeInput)
        if (!ClaudeView) throw new Error('Expected TaskCreateView for Claude/agy')

        const { unmount } = render(
            <I18nProvider>
                <ClaudeView block={makeBlock('mcp__dugong__task_create', claudeInput)} metadata={null} surface="inline" />
            </I18nProvider>
        )
        expect(screen.getByText('创建后立即启动')).toBeTruthy()
        expect(screen.getByText('/home/user/demo')).toBeTruthy()
        expect(screen.getByText('修复登录跳转')).toBeTruthy()
        expect(screen.getByText('检查 OAuth 回调并补充回归测试')).toBeTruthy()
        unmount()

        const codexInput = {
            serverName: 'dugong',
            toolParams: {
                prompt: '整理发布清单',
                workdir: '/home/user/docs',
                start: false
            }
        }
        const CodexView = getToolViewComponent('task_create', codexInput)
        if (!CodexView) throw new Error('Expected TaskCreateView for Codex')

        render(
            <I18nProvider>
                <CodexView
                    block={makeBlock(
                        'task_create',
                        codexInput,
                        [{ type: 'text', text: JSON.stringify({ task: { id: 't-1', sessionPath: '/sessions/s-42' } }) }]
                    )}
                    metadata={null}
                    surface="inline"
                />
            </I18nProvider>
        )
        expect(screen.getByText('仅加入待办')).toBeTruthy()
        expect(screen.getByText('/home/user/docs')).toBeTruthy()
        expect(screen.getByText('整理发布清单')).toBeTruthy()
        const link = screen.getByRole('link', { name: '打开会话' })
        expect(link.getAttribute('href')).toBe('/sessions/s-42')
    })

    it('offers "allow and remember" on task_create permission footer and lists/revokes it in grants', () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        expect(zhCN['assistant.tool.task_create']).toBe('新建任务')
        expect(en['assistant.tool.task_create']).toBe('Create task')

        const api = {
            approvePermission: vi.fn(async () => {}),
            denyPermission: vi.fn(async () => {})
        } as unknown as ApiClient

        const { unmount } = render(
            <I18nProvider>
                <PermissionFooter
                    api={api}
                    sessionId="s-assistant"
                    metadata={{ path: '/home/user', host: 'h', flavor: 'claude', role: 'assistant' }}
                    tool={makeBlock('mcp__dugong__task_create', { prompt: 'Run tests' }).tool}
                    disabled={false}
                    onDone={() => {}}
                />
            </I18nProvider>
        )
        expect(screen.getByRole('button', { name: zhCN['tool.allowAndRemember'] })).toBeTruthy()
        unmount()

        const revokeGrant = vi.fn(async () => {})
        const grant: AssistantGrant = {
            id: 'grant-1',
            workspaceUserId: 'u-1',
            tool: 'mcp__dugong__task_create',
            createdAt: 1
        }
        render(
            <I18nProvider>
                <AssistantMemoryTab
                    workspaceUserId="u-1"
                    task={null}
                    memories={[]}
                    grants={[grant]}
                    actions={{
                        isPending: false,
                        error: null,
                        create: vi.fn(),
                        update: vi.fn(),
                        remove: vi.fn(),
                        undo: vi.fn(),
                        revokeGrant
                    } as never}
                    seenAt={0}
                    onOpenSource={() => {}}
                />
            </I18nProvider>
        )
        expect(screen.getByText('新建任务')).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: zhCN['assistant.grants.revoke'] }))
        expect(revokeGrant).toHaveBeenCalledWith('grant-1')
    })

    it('never offers "allow and remember" for task_pr_merge and renders GoalCreateView confirmation preview', () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        expect(zhCN['assistant.tool.task_pr_merge']).toBe('合并 PR')
        expect(en['assistant.tool.task_pr_merge']).toBe('Merge pull request')

        const api = {
            approvePermission: vi.fn(async () => {}),
            denyPermission: vi.fn(async () => {})
        } as unknown as ApiClient

        const { unmount } = render(
            <I18nProvider>
                <PermissionFooter
                    api={api}
                    sessionId="s-assistant"
                    metadata={{ path: '/workspace/demo', host: 'h', flavor: 'claude', role: 'assistant' }}
                    tool={makeBlock('mcp__dugong__task_pr_merge', { taskId: 't-1', method: 'squash' }).tool}
                    disabled={false}
                    onDone={() => {}}
                />
            </I18nProvider>
        )
        expect(screen.queryByRole('button', { name: zhCN['tool.allowAndRemember'] })).toBeNull()
        unmount()

        const goalInput = {
            workdir: '/workspace/demo',
            title: '重构支付链路',
            text: '拆分订单与结算模块并补齐单测',
            isolation: 'worktree',
            grantLevel: 2
        }
        const GoalView = getToolViewComponent('mcp__dugong__goal_create', goalInput)
        if (!GoalView) throw new Error('Expected GoalCreateView for goal_create')
        render(
            <I18nProvider>
                <GoalView
                    block={makeBlock(
                        'mcp__dugong__goal_create',
                        goalInput,
                        [{ type: 'text', text: JSON.stringify({ id: 'goal-7', goalPath: '/sessions/goals/goal-7' }) }]
                    )}
                    metadata={null}
                    surface="inline"
                />
            </I18nProvider>
        )
        expect(screen.getByText('worktree · L2')).toBeTruthy()
        expect(screen.getByText('/workspace/demo')).toBeTruthy()
        expect(screen.getByText('重构支付链路')).toBeTruthy()
        expect(screen.getByText('拆分订单与结算模块并补齐单测')).toBeTruthy()
        expect(screen.getByRole('link', { name: '打开目标' }).getAttribute('href')).toBe('/sessions/goals/goal-7')
    })
})
