import { describe, expect, it } from 'vitest'
import type { AgentReasoningBlock, ChatBlock, ToolCallBlock } from '@/chat/types'
import {
    buildVisibleChatBlocks,
    getToolGroupActionKind,
    getToolGroupItems,
    isEligibleForToolGrouping,
    isToolGroupBlock
} from '@/chat/toolGroups'

function makeToolBlock(
    id: string,
    name: string,
    input: unknown = {},
    overrides: Partial<ToolCallBlock> = {}
): ToolCallBlock {
    return {
        kind: 'tool-call',
        id,
        localId: null,
        createdAt: 1,
        invokedAt: null,
        tool: {
            id,
            name,
            state: 'completed',
            input,
            createdAt: 1,
            startedAt: 1,
            completedAt: 2,
            execStartedAt: null,
            execCompletedAt: null,
            description: null,
            result: null,
            permission: undefined,
        },
        children: [],
        ...overrides,
    }
}

function makeTextBlock(id: string, text = 'note'): ChatBlock {
    return {
        kind: 'agent-text',
        id,
        localId: null,
        createdAt: 1,
        text,
    }
}

function makeReasoningBlock(id: string, text = 'Inspecting state'): AgentReasoningBlock {
    return {
        kind: 'agent-reasoning',
        id,
        localId: null,
        createdAt: 1,
        text,
    }
}

describe('getToolGroupActionKind', () => {
    it('classifies tools across Claude, Codex, and agy flavors', () => {
        expect(getToolGroupActionKind(makeToolBlock('read-1', 'Read'))).toBe('read')
        expect(getToolGroupActionKind(makeToolBlock('agy-read', 'view_file'))).toBe('read')
        expect(getToolGroupActionKind(makeToolBlock('grep-1', 'Grep'))).toBe('search')
        expect(getToolGroupActionKind(makeToolBlock('agy-find', 'Find by name'))).toBe('search')
        expect(getToolGroupActionKind(makeToolBlock('bash-1', 'Bash'))).toBe('command')
        expect(getToolGroupActionKind(makeToolBlock('shell-1', 'run_shell_command'))).toBe('command')
        expect(getToolGroupActionKind(makeToolBlock('codex-exec', 'exec_command'))).toBe('command')
        expect(getToolGroupActionKind(makeToolBlock('codex-shell', 'shell'))).toBe('command')
        expect(getToolGroupActionKind(makeToolBlock('edit-1', 'Edit'))).toBe('mutation')
        expect(getToolGroupActionKind(makeToolBlock('patch-1', 'apply_patch'))).toBe('mutation')
        expect(getToolGroupActionKind(makeToolBlock('agy-edit', 'Multi replace file content'))).toBe('mutation')
        expect(getToolGroupActionKind(makeToolBlock('agy-web', 'Read url content'))).toBe('web')
        expect(getToolGroupActionKind(makeToolBlock('mcp-1', 'mcp__github__list_issues'))).toBe('other')
    })

    it('classifies CodexBash by structured command_actions when purely exploration', () => {
        const read = makeToolBlock('cb-read', 'CodexBash', {
            command: 'cat package.json',
            command_actions: [{ type: 'read', command: 'cat package.json', name: 'package.json', path: '/repo/package.json' }]
        })
        const search = makeToolBlock('cb-search', 'CodexBash', {
            command: 'rg foo src',
            command_actions: [{ type: 'search', command: 'rg foo src', query: 'foo', path: 'src' }]
        })
        const git = makeToolBlock('cb-git', 'CodexBash', {
            command: 'git log --oneline',
            command_actions: [{ type: 'unknown', command: 'git log --oneline' }]
        })

        expect(getToolGroupActionKind(read)).toBe('read')
        expect(getToolGroupActionKind(search)).toBe('search')
        expect(getToolGroupActionKind(git)).toBe('command')
    })
})

describe('isEligibleForToolGrouping', () => {
    it('excludes interactive, subagent, and plan cards while allowing general CodexBash', () => {
        expect(isEligibleForToolGrouping(makeToolBlock('read-1', 'Read'))).toBe(true)
        expect(isEligibleForToolGrouping(makeToolBlock('codex-git', 'CodexBash', {
            command: 'git show HEAD',
            command_actions: [{ type: 'unknown', command: 'git show HEAD' }]
        }))).toBe(true)
        expect(isEligibleForToolGrouping(makeToolBlock('task-1', 'Task'))).toBe(false)
        expect(isEligibleForToolGrouping(makeToolBlock('agent-1', 'Agent'))).toBe(false)
        expect(isEligibleForToolGrouping(makeToolBlock('plan-1', 'update_plan'))).toBe(false)
        expect(isEligibleForToolGrouping(makeToolBlock('ask-1', 'AskUserQuestion'))).toBe(false)
        expect(isEligibleForToolGrouping(makeToolBlock('perm-1', 'Bash', {}, {
            tool: {
                id: 'perm-1',
                name: 'Bash',
                state: 'pending',
                input: {},
                createdAt: 1,
                startedAt: null,
                completedAt: null,
                execStartedAt: null,
                execCompletedAt: null,
                description: null,
                permission: {
                    id: 'perm-1',
                    status: 'pending'
                }
            }
        }))).toBe(false)
    })

    it('keeps completed permissioned execution cards eligible for grouping', () => {
        expect(isEligibleForToolGrouping(makeToolBlock('approved-1', 'Bash', {}, {
            tool: {
                id: 'approved-1',
                name: 'Bash',
                state: 'completed',
                input: {},
                createdAt: 1,
                startedAt: 1,
                completedAt: 2,
                execStartedAt: null,
                execCompletedAt: null,
                description: null,
                permission: {
                    id: 'approved-1',
                    status: 'approved'
                }
            }
        }))).toBe(true)

        expect(isEligibleForToolGrouping(makeToolBlock('denied-1', 'Edit', {}, {
            tool: {
                id: 'denied-1',
                name: 'Edit',
                state: 'error',
                input: {},
                createdAt: 1,
                startedAt: 1,
                completedAt: 2,
                execStartedAt: null,
                execCompletedAt: null,
                description: null,
                permission: {
                    id: 'denied-1',
                    status: 'denied',
                    reason: 'blocked'
                }
            }
        }))).toBe(true)
    })

    it('keeps Codex permission milestones standalone after completion', () => {
        expect(isEligibleForToolGrouping(makeToolBlock('codex-perm-1', 'CodexPermission', {}, {
            tool: {
                id: 'codex-perm-1',
                name: 'CodexPermission',
                state: 'completed',
                input: { tool: 'shell_command' },
                createdAt: 1,
                startedAt: 1,
                completedAt: 2,
                execStartedAt: null,
                execCompletedAt: null,
                description: null,
                permission: {
                    id: 'codex-perm-1',
                    status: 'approved'
                }
            }
        }))).toBe(false)
    })
})

describe('buildVisibleChatBlocks', () => {
    it('keeps 1 or 2 pure tool calls standalone and folds at 3 or more', () => {
        const twoTools = buildVisibleChatBlocks([
            makeToolBlock('read-1', 'Read', { file_path: 'src/a.ts' }),
            makeToolBlock('edit-1', 'Edit', { file_path: 'src/a.ts' }),
        ], { hasMoreMessages: false })

        expect(twoTools).toHaveLength(2)
        expect(twoTools.every((block) => !isToolGroupBlock(block))).toBe(true)

        const threeTools = buildVisibleChatBlocks([
            makeToolBlock('read-1', 'Read', { file_path: 'src/a.ts' }),
            makeToolBlock('bash-1', 'Bash', { command: 'bun test' }),
            makeToolBlock('edit-1', 'Edit', { file_path: 'src/a.ts' }),
        ], { hasMoreMessages: false })

        expect(threeTools).toHaveLength(1)
        expect(isToolGroupBlock(threeTools[0])).toBe(true)
        if (!isToolGroupBlock(threeTools[0])) throw new Error('expected tool group')
        expect(threeTools[0].tools.map((tool) => tool.id)).toEqual(['read-1', 'bash-1', 'edit-1'])
        expect(threeTools[0].defaultOpen).toBe(false)
        expect(threeTools[0].summary.fileTargets).toEqual(['src/a.ts'])
        expect(threeTools[0].summary.commandTargets).toEqual(['bun test'])
    })

    it('folds mixed Codex exploration and general CodexBash commands together with interleaved reasoning', () => {
        const read = makeToolBlock('codex-read', 'CodexBash', {
            command: 'cat package.json',
            command_actions: [{ type: 'read', command: 'cat package.json', name: 'package.json', path: '/repo/package.json' }]
        })
        const gitLog = makeToolBlock('codex-git', 'CodexBash', {
            command: 'git log --oneline',
            command_actions: [{ type: 'unknown', command: 'git log --oneline' }]
        })
        const reasoning = makeReasoningBlock('r-1', 'Checking commit history')
        const gitShow = makeToolBlock('codex-show', 'CodexBash', {
            command: 'git show 2fa9cdd2',
            command_actions: [{ type: 'unknown', command: 'git show 2fa9cdd2' }]
        })
        const search = makeToolBlock('codex-search', 'CodexBash', {
            command: 'rg nativeTitle web/src',
            command_actions: [{ type: 'search', command: 'rg nativeTitle web/src', query: 'nativeTitle', path: 'web/src' }]
        })

        const visible = buildVisibleChatBlocks([read, gitLog, reasoning, gitShow, search], { hasMoreMessages: false })

        expect(visible).toHaveLength(1)
        expect(isToolGroupBlock(visible[0])).toBe(true)
        if (!isToolGroupBlock(visible[0])) throw new Error('expected tool group')
        expect(visible[0].tools.map((tool) => tool.id)).toEqual(['codex-read', 'codex-git', 'codex-show', 'codex-search'])
        expect(getToolGroupItems(visible[0]).map((item) => item.id)).toEqual([
            'codex-read',
            'codex-git',
            'r-1',
            'codex-show',
            'codex-search'
        ])
        expect(visible[0].summary.countsByKind).toEqual({
            read: 1,
            search: 1,
            command: 2,
            mutation: 0,
            web: 0,
            other: 0
        })
        expect(visible[0].summary.reasoningCount).toBe(1)
    })

    it('folds 2 tool calls when interleaved with reasoning, while leaving pure reasoning or 1-tool runs standalone', () => {
        const pureReasoning = buildVisibleChatBlocks([
            makeReasoningBlock('r-only', 'Just thinking'),
            makeTextBlock('reply', 'Here is the answer')
        ], { hasMoreMessages: false })
        expect(pureReasoning).toHaveLength(2)
        expect(pureReasoning.every((block) => !isToolGroupBlock(block))).toBe(true)

        const oneToolWithReasoning = buildVisibleChatBlocks([
            makeReasoningBlock('r-1', 'Let me read'),
            makeToolBlock('read-1', 'Read', { file_path: 'a.ts' }),
            makeTextBlock('reply', 'Done')
        ], { hasMoreMessages: false })
        expect(oneToolWithReasoning).toHaveLength(3)
        expect(oneToolWithReasoning.every((block) => !isToolGroupBlock(block))).toBe(true)

        const twoToolsWithReasoning = buildVisibleChatBlocks([
            makeReasoningBlock('r-1', 'Step 1'),
            makeToolBlock('bash-1', 'Bash', { command: 'ls' }),
            makeReasoningBlock('r-2', 'Step 2'),
            makeToolBlock('bash-2', 'Bash', { command: 'pwd' }),
            makeReasoningBlock('r-3', 'Summarizing'),
            makeTextBlock('reply', 'Final answer')
        ], { hasMoreMessages: false })

        expect(twoToolsWithReasoning).toHaveLength(2)
        expect(isToolGroupBlock(twoToolsWithReasoning[0])).toBe(true)
        expect(twoToolsWithReasoning[1].kind).toBe('agent-text')
        if (!isToolGroupBlock(twoToolsWithReasoning[0])) throw new Error('expected tool group')
        expect(twoToolsWithReasoning[0].tools.map((t) => t.id)).toEqual(['bash-1', 'bash-2'])
        expect(getToolGroupItems(twoToolsWithReasoning[0]).map((i) => i.id)).toEqual([
            'r-1', 'bash-1', 'r-2', 'bash-2', 'r-3'
        ])
    })

    it('absorbs CodexReasoning into activity groups and preserves its heading without counting it as a tool', () => {
        const reasoning = makeToolBlock('reasoning-1', 'CodexReasoning', { title: 'Inspecting authentication' })
        const visible = buildVisibleChatBlocks([
            reasoning,
            makeToolBlock('read-1', 'Read', { file_path: 'auth.ts' }),
            makeToolBlock('read-2', 'Read', { file_path: 'session.ts' }),
        ], { hasMoreMessages: false })

        expect(visible).toHaveLength(1)
        expect(isToolGroupBlock(visible[0])).toBe(true)
        if (!isToolGroupBlock(visible[0])) throw new Error('expected tool group')
        expect(visible[0].activityTitle).toBe('Inspecting authentication')
        expect(visible[0].tools.map((t) => t.id)).toEqual(['read-1', 'read-2'])
        expect(visible[0].summary.totalTools).toBe(2)
        expect(visible[0].summary.reasoningCount).toBe(1)
    })

    it('opens all tool groups by default when the collapse preference is disabled', () => {
        const visible = buildVisibleChatBlocks([
            makeToolBlock('bash-1', 'Bash', { command: 'ls' }),
            makeToolBlock('bash-2', 'Bash', { command: 'pwd' }),
            makeToolBlock('bash-3', 'Bash', { command: 'git status' }),
        ], { hasMoreMessages: false, codexExplorationCollapsed: false })

        expect(isToolGroupBlock(visible[0]) && visible[0].defaultOpen).toBe(true)
    })

    it('marks streamingReasoning only on a tail group whose last item is reasoning while session is thinking', () => {
        const blocks: ChatBlock[] = [
            makeToolBlock('t1', 'Read', { file_path: 'a.ts' }),
            makeToolBlock('t2', 'Read', { file_path: 'b.ts' }),
            makeReasoningBlock('r1', 'Synthesizing answer'),
        ]

        const active = buildVisibleChatBlocks(blocks, { hasMoreMessages: false, isSessionThinking: true })
        expect(isToolGroupBlock(active[0]) && active[0].streamingReasoning).toBe(true)

        const idle = buildVisibleChatBlocks(blocks, { hasMoreMessages: false, isSessionThinking: false })
        expect(isToolGroupBlock(idle[0]) && idle[0].streamingReasoning).toBe(false)

        const nonTail = buildVisibleChatBlocks([...blocks, makeTextBlock('final', 'Done')], {
            hasMoreMessages: false,
            isSessionThinking: true
        })
        expect(isToolGroupBlock(nonTail[0]) && nonTail[0].streamingReasoning).toBe(false)
    })

    it('marks the tail group of a running turn live, and closes a group where the agent went on', () => {
        const blocks: ChatBlock[] = [
            makeToolBlock('t1', 'Bash', { command: 'ls' }),
            makeToolBlock('t2', 'Bash', { command: 'pwd' }),
            makeToolBlock('t3', 'Bash', { command: 'git status' }),
        ]
        const live = buildVisibleChatBlocks(blocks, { hasMoreMessages: false, isSessionThinking: true })
        expect(isToolGroupBlock(live[0]) && live[0].live).toBe(true)
        expect(isToolGroupBlock(live[0]) && live[0].closedAt).toBeNull()

        const reply = { ...makeTextBlock('final', 'Done'), createdAt: 9_000 }
        const closed = buildVisibleChatBlocks([...blocks, reply], { hasMoreMessages: false, isSessionThinking: true })
        expect(isToolGroupBlock(closed[0]) && closed[0].live).toBe(false)
        expect(isToolGroupBlock(closed[0]) && closed[0].closedAt).toBe(9_000)

        // A user message is the next turn, not the end of this step.
        const user: ChatBlock = { kind: 'user-text', id: 'u1', localId: null, createdAt: 90_000, text: 'next' }
        const nextTurn = buildVisibleChatBlocks([...blocks, user], { hasMoreMessages: false, isSessionThinking: false })
        expect(isToolGroupBlock(nextTurn[0]) && nextTurn[0].closedAt).toBeNull()
    })

    it('keeps failed tools inside the group and counts errors', () => {
        const failed = makeToolBlock('bash-2', 'Bash', { command: 'bun test' })
        failed.tool.state = 'error'
        const visible = buildVisibleChatBlocks([
            makeToolBlock('read-1', 'Read', { file_path: 'a.ts' }),
            failed,
            makeToolBlock('edit-1', 'Edit', { file_path: 'a.ts' }),
        ], { hasMoreMessages: false })

        expect(visible).toHaveLength(1)
        expect(isToolGroupBlock(visible[0]) && visible[0].summary.errorCount).toBe(1)
    })

    it('splits groups on assistant text, interactive cards, and pending permissions', () => {
        const interactive = makeToolBlock('ask-1', 'request_user_input')
        const pendingPerm = makeToolBlock('perm-pending', 'Bash', { command: 'rm -rf tmp' })
        pendingPerm.tool.state = 'pending'
        pendingPerm.tool.permission = { id: 'perm-pending', status: 'pending' }

        const visible = buildVisibleChatBlocks([
            makeToolBlock('r1', 'Read', { file_path: 'a.ts' }),
            makeToolBlock('r2', 'Read', { file_path: 'b.ts' }),
            makeToolBlock('r3', 'Read', { file_path: 'c.ts' }),
            makeTextBlock('text-1', 'located the issue'),
            makeToolBlock('e1', 'Edit', { file_path: 'a.ts' }),
            makeToolBlock('e2', 'Edit', { file_path: 'b.ts' }),
            makeToolBlock('e3', 'Edit', { file_path: 'c.ts' }),
            interactive,
            pendingPerm,
            makeToolBlock('b1', 'Bash', { command: 'ls' }),
            makeToolBlock('b2', 'Bash', { command: 'pwd' }),
            makeToolBlock('b3', 'Bash', { command: 'git status' }),
        ], { hasMoreMessages: false })

        expect(visible).toHaveLength(6)
        expect(isToolGroupBlock(visible[0])).toBe(true)
        expect(visible[1].kind).toBe('agent-text')
        expect(isToolGroupBlock(visible[2])).toBe(true)
        expect(visible[3]).toBe(interactive)
        expect(visible[4]).toBe(pendingPerm)
        expect(isToolGroupBlock(visible[5])).toBe(true)
    })

    it('marks only the oldest visible grouped run as needing older history', () => {
        const visible = buildVisibleChatBlocks([
            makeToolBlock('read-1', 'Read', { file_path: 'src/a.ts' }),
            makeToolBlock('bash-1', 'Bash', { command: 'bun test' }),
            makeToolBlock('grep-1', 'Grep', { pattern: 'foo' }),
            makeTextBlock('text-1'),
            makeToolBlock('edit-1', 'Edit', { file_path: 'src/a.ts' }),
            makeToolBlock('write-1', 'Write', { file_path: 'src/b.ts' }),
            makeToolBlock('bash-2', 'Bash', { command: 'bun test' }),
        ], { hasMoreMessages: true })

        expect(isToolGroupBlock(visible[0]) && visible[0].needsOlderHistory).toBe(true)
        expect(isToolGroupBlock(visible[2]) && visible[2].needsOlderHistory).toBe(false)
    })

    it('does not mark groups after leading non-tool or standalone blocks as needing older history', () => {
        const visible = buildVisibleChatBlocks([
            makeTextBlock('text-1', 'prepended assistant note'),
            makeToolBlock('read-1', 'Read', { file_path: 'src/a.ts' }),
            makeToolBlock('bash-1', 'Bash', { command: 'bun test' }),
            makeToolBlock('edit-1', 'Edit', { file_path: 'src/a.ts' }),
        ], { hasMoreMessages: true })

        expect(visible[0].kind).toBe('agent-text')
        expect(isToolGroupBlock(visible[1]) && visible[1].needsOlderHistory).toBe(false)
    })

    it('reuses a previous group id when tools are prepended or appended', () => {
        const previousPrepend = buildVisibleChatBlocks([
            makeToolBlock('read-2', 'Read', { file_path: 'src/b.ts' }),
            makeToolBlock('bash-2', 'Bash', { command: 'bun test' }),
            makeToolBlock('edit-2', 'Edit', { file_path: 'src/b.ts' }),
        ], { hasMoreMessages: true })

        const nextPrepend = buildVisibleChatBlocks([
            makeToolBlock('read-1', 'Read', { file_path: 'src/a.ts' }),
            makeToolBlock('read-2', 'Read', { file_path: 'src/b.ts' }),
            makeToolBlock('bash-2', 'Bash', { command: 'bun test' }),
            makeToolBlock('edit-2', 'Edit', { file_path: 'src/b.ts' }),
        ], {
            hasMoreMessages: false,
            previousGroups: previousPrepend.filter(isToolGroupBlock)
        })

        expect(isToolGroupBlock(previousPrepend[0]) && isToolGroupBlock(nextPrepend[0]) && previousPrepend[0].id === nextPrepend[0].id).toBe(true)

        const previousAppend = buildVisibleChatBlocks([
            makeToolBlock('read-1', 'Read', { file_path: 'src/a.ts' }),
            makeToolBlock('bash-1', 'Bash', { command: 'bun test' }),
            makeToolBlock('grep-1', 'Grep', { pattern: 'foo' }),
        ], { hasMoreMessages: false })

        const nextAppend = buildVisibleChatBlocks([
            makeToolBlock('read-1', 'Read', { file_path: 'src/a.ts' }),
            makeToolBlock('bash-1', 'Bash', { command: 'bun test' }),
            makeToolBlock('grep-1', 'Grep', { pattern: 'foo' }),
            makeToolBlock('edit-1', 'Edit', { file_path: 'src/a.ts' }),
        ], {
            hasMoreMessages: false,
            previousGroups: previousAppend.filter(isToolGroupBlock)
        })

        expect(isToolGroupBlock(previousAppend[0]) && isToolGroupBlock(nextAppend[0]) && previousAppend[0].id === nextAppend[0].id).toBe(true)
    })

    it('keeps a trailing unrecovered failed tool call standalone after the collapsed group in a settled turn', () => {
        const failed = makeToolBlock('bash-3', 'Bash', { command: 'bun run test' }, { createdAt: 30 })
        failed.tool.state = 'error'
        const visible = buildVisibleChatBlocks([
            makeToolBlock('read-1', 'Read', { file_path: 'src/a.ts' }, { createdAt: 10 }),
            makeToolBlock('grep-2', 'Grep', { pattern: 'foo' }, { createdAt: 20 }),
            failed,
        ], { hasMoreMessages: false, isSessionThinking: false })

        expect(visible).toHaveLength(2)
        expect(isToolGroupBlock(visible[0])).toBe(true)
        if (!isToolGroupBlock(visible[0])) throw new Error('expected tool group')
        expect(visible[0].tools.map((tool) => tool.id)).toEqual(['read-1', 'grep-2'])
        expect(visible[0].summary.errorCount).toBe(0)
        expect(visible[0].closedAt).toBe(30)
        expect(visible[0].live).toBe(false)
        expect(visible[1]).toBe(failed)
    })

    it('keeps only the final unrecovered failed tool visible when earlier failures or trailing reasoning exist', () => {
        const firstFail = makeToolBlock('bash-2', 'Bash', { command: 'bun test a' })
        firstFail.tool.state = 'error'
        const lastFail = makeToolBlock('bash-3', 'Bash', { command: 'bun test b' })
        lastFail.tool.state = 'error'
        const trailingThought = makeReasoningBlock('r-after', 'Reviewing failure output')

        const visible = buildVisibleChatBlocks([
            makeToolBlock('read-1', 'Read', { file_path: 'src/a.ts' }),
            firstFail,
            lastFail,
            trailingThought,
        ], { hasMoreMessages: false, isSessionThinking: false })

        expect(visible).toHaveLength(3)
        expect(isToolGroupBlock(visible[0])).toBe(true)
        if (!isToolGroupBlock(visible[0])) throw new Error('expected tool group')
        expect(visible[0].tools.map((tool) => tool.id)).toEqual(['read-1', 'bash-2'])
        expect(visible[0].summary.errorCount).toBe(1)
        expect(visible[1]).toBe(lastFail)
        expect(visible[2]).toBe(trailingThought)
    })

    it('still folds a trailing failed tool while the turn is running or when recovered by later prose/tools', () => {
        const failed = makeToolBlock('bash-3', 'Bash', { command: 'bun run test' })
        failed.tool.state = 'error'
        const run = [
            makeToolBlock('read-1', 'Read', { file_path: 'src/a.ts' }),
            makeToolBlock('grep-2', 'Grep', { pattern: 'foo' }),
            failed,
        ]

        const whileRunning = buildVisibleChatBlocks(run, {
            hasMoreMessages: false,
            isSessionThinking: true
        })
        expect(whileRunning).toHaveLength(1)
        expect(isToolGroupBlock(whileRunning[0]) && whileRunning[0].live).toBe(true)
        expect(isToolGroupBlock(whileRunning[0]) && whileRunning[0].tools.map((t) => t.id)).toEqual(['read-1', 'grep-2', 'bash-3'])

        // Settling reuses the live group's id while peeling the trailing failure out.
        const settled = buildVisibleChatBlocks(run, {
            hasMoreMessages: false,
            isSessionThinking: false,
            previousGroups: whileRunning.filter(isToolGroupBlock)
        })
        expect(settled).toHaveLength(2)
        expect(isToolGroupBlock(settled[0]) && isToolGroupBlock(whileRunning[0]) && settled[0].id === whileRunning[0].id).toBe(true)
        expect(settled[1]).toBe(failed)

        // Recovered by assistant prose.
        const withReply = buildVisibleChatBlocks([...run, makeTextBlock('reply-1', 'Tests failed due to missing env var.')], {
            hasMoreMessages: false,
            isSessionThinking: false
        })
        expect(withReply).toHaveLength(2)
        expect(isToolGroupBlock(withReply[0]) && withReply[0].tools.map((t) => t.id)).toEqual(['read-1', 'grep-2', 'bash-3'])
        expect(withReply[1].kind).toBe('agent-text')

        // Earlier settled turn keeps its trailing failure visible even while a new turn is running.
        const nextTurnUser: ChatBlock = { kind: 'user-text', id: 'u-next', localId: null, createdAt: 100, text: 'Try fixing it' }
        const multiTurn = buildVisibleChatBlocks([
            ...run,
            nextTurnUser,
            makeToolBlock('read-next', 'Read', { file_path: 'src/b.ts' })
        ], { hasMoreMessages: false, isSessionThinking: true })
        expect(multiTurn).toHaveLength(4)
        expect(isToolGroupBlock(multiTurn[0]) && multiTurn[0].tools.map((t) => t.id)).toEqual(['read-1', 'grep-2'])
        expect(multiTurn[1]).toBe(failed)
        expect(multiTurn[2]).toBe(nextTurnUser)
    })

    it('keeps user-canceled, user-aborted, and user-stopped-turn failed tool calls folded', () => {
        const canceledPerm = makeToolBlock('bash-canceled', 'Bash', { command: 'rm -rf tmp' })
        canceledPerm.tool.state = 'error'
        canceledPerm.tool.permission = { id: 'bash-canceled', status: 'canceled' }

        const abortedPerm = makeToolBlock('bash-abort', 'Bash', { command: 'rm -rf tmp' })
        abortedPerm.tool.state = 'error'
        abortedPerm.tool.permission = { id: 'bash-abort', status: 'denied', decision: 'abort' }

        const interruptedResult = makeToolBlock('bash-int', 'Bash', { command: 'sleep 60' })
        interruptedResult.tool.state = 'error'
        interruptedResult.tool.result = '[Request interrupted by user for tool use]'

        const plainFailed = makeToolBlock('bash-fail', 'Bash', { command: 'bun test' })
        plainFailed.tool.state = 'error'

        const abortEvent: ChatBlock = {
            kind: 'agent-event',
            id: 'evt-abort',
            createdAt: 50,
            event: { type: 'message', message: 'Turn aborted' }
        }

        const prefix = [
            makeToolBlock('read-1', 'Read', { file_path: 'src/a.ts' }),
            makeToolBlock('grep-2', 'Grep', { pattern: 'foo' }),
        ]

        expect(buildVisibleChatBlocks([...prefix, canceledPerm], { hasMoreMessages: false })).toHaveLength(1)
        expect(buildVisibleChatBlocks([...prefix, abortedPerm], { hasMoreMessages: false })).toHaveLength(1)
        expect(buildVisibleChatBlocks([...prefix, interruptedResult], { hasMoreMessages: false })).toHaveLength(1)

        const abortedTurn = buildVisibleChatBlocks([...prefix, plainFailed, abortEvent], { hasMoreMessages: false })
        expect(abortedTurn).toHaveLength(2)
        expect(isToolGroupBlock(abortedTurn[0]) && abortedTurn[0].tools.map((t) => t.id)).toEqual(['read-1', 'grep-2', 'bash-fail'])
        expect(abortedTurn[1]).toBe(abortEvent)
    })

    describe('hideSilentProactiveTurns', () => {
        function makeUserBlock(id: string, text: string, createdAt = 1, overrides: Partial<Extract<ChatBlock, { kind: 'user-text' }>> = {}): ChatBlock {
            return {
                kind: 'user-text',
                id,
                localId: null,
                createdAt,
                text,
                ...overrides
            }
        }

        it('hides single and consecutive silent proactive patrol turns including markdown/punctuation HEARTBEAT_OK and reasoning', () => {
            const blocks: ChatBlock[] = [
                makeUserBlock('u-1', '看看今天的任务进展', 1),
                makeTextBlock('a-1', '一切正常，没有阻塞。'),
                makeUserBlock('p-1', '[dugong:proactive-pulse] 事件巡检（1 条信号）\n## 新触发事件\n- task_pr_mergeable', 10),
                makeTextBlock('hb-1', 'HEARTBEAT_OK'),
                makeUserBlock('p-2', '[dugong:proactive-pulse] 周期心跳巡检\n## 当前摘要', 20),
                makeReasoningBlock('r-2', '检查摘要后暂无需要拍板的事项'),
                makeTextBlock('hb-2', '**HEARTBEAT_OK**'),
                makeUserBlock('p-3', '[dugong:proactive-pulse] 事件巡检（2 条信号）', 30),
                makeToolBlock('cr-3', 'CodexReasoning', { title: 'Checking digest' }),
                makeTextBlock('hb-3', 'HEARTBEAT_OK。'),
                makeUserBlock('p-4', '[dugong:proactive-pulse] 周期心跳巡检', 40),
                makeTextBlock('hb-4', '  `HEARTBEAT_OK`.  '),
                makeUserBlock('p-5', '[dugong:proactive-pulse] 周期心跳巡检', 50),
                makeTextBlock('hb-5', '**HEARTBEAT_OK** ✓'),
                makeUserBlock('u-2', '帮我合并 PR #42', 60),
                makeTextBlock('a-2', '好的，已提交合并提案。')
            ]

            const visible = buildVisibleChatBlocks(blocks, {
                hasMoreMessages: false,
                isSessionThinking: false,
                hideSilentProactiveTurns: true
            })

            expect(visible.map((block) => block.id)).toEqual(['u-1', 'a-1', 'u-2', 'a-2'])
        })

        it('keeps proactive turns that invoke tools (propose_action or investigation tools) even if ending with HEARTBEAT_OK', () => {
            const blocks: ChatBlock[] = [
                makeUserBlock('p-proposal', '[dugong:proactive-pulse] 事件巡检（1 条信号）', 10),
                makeToolBlock('tc-propose', 'mcp__dugong__propose_action', { title: '合并 PR #18' }),
                makeTextBlock('hb-after-propose', 'HEARTBEAT_OK'),
                makeUserBlock('p-inspect', '[dugong:proactive-pulse] 周期心跳巡检', 20),
                makeToolBlock('tc-read', 'Read', { file_path: '/home/user/repo/README.md' }),
                makeTextBlock('hb-after-read', 'HEARTBEAT_OK')
            ]

            const visible = buildVisibleChatBlocks(blocks, {
                hasMoreMessages: false,
                isSessionThinking: false,
                hideSilentProactiveTurns: true
            })

            expect(visible.map((block) => block.id)).toEqual([
                'p-proposal',
                'tc-propose',
                'hb-after-propose',
                'p-inspect',
                'tc-read',
                'hb-after-read'
            ])
        })

        it('keeps proactive turns with substantive text, alerts, errors, images, or user attachments', () => {
            const errorEvent: ChatBlock = {
                kind: 'agent-event',
                id: 'evt-err',
                createdAt: 31,
                event: { type: 'error', message: 'Upstream timeout' }
            }
            const generatedImage: ChatBlock = {
                kind: 'generated-image',
                id: 'img-1',
                localId: null,
                createdAt: 41,
                imageId: 'img-1',
                fileName: 'report.png',
                mimeType: 'image/png'
            }
            const blocks: ChatBlock[] = [
                makeUserBlock('p-prose', '[dugong:proactive-pulse] 事件巡检（1 条信号）', 10),
                makeTextBlock('a-prose', '发现任务 #7 已卡死 45 分钟，建议切换模型续跑。'),
                makeTextBlock('hb-tail', 'HEARTBEAT_OK'),
                makeUserBlock('p-mixed', '[dugong:proactive-pulse] 周期心跳巡检', 20),
                makeTextBlock('a-mixed', 'HEARTBEAT_OK，但有两个 PR 冲突需要关注'),
                makeUserBlock('p-err', '[dugong:proactive-pulse] 周期心跳巡检', 30),
                errorEvent,
                makeUserBlock('p-img', '[dugong:proactive-pulse] 周期心跳巡检', 40),
                generatedImage,
                makeUserBlock('p-att', '[dugong:proactive-pulse] 周期心跳巡检', 50, {
                    attachments: [{
                        id: 'att-1',
                        filename: 'log.txt',
                        mimeType: 'text/plain',
                        size: 12,
                        path: '/home/user/repo/log.txt'
                    }]
                }),
                makeTextBlock('hb-att', 'HEARTBEAT_OK')
            ]

            const visible = buildVisibleChatBlocks(blocks, {
                hasMoreMessages: false,
                isSessionThinking: false,
                hideSilentProactiveTurns: true
            })

            expect(visible.map((block) => block.id)).toEqual([
                'p-prose',
                'a-prose',
                'hb-tail',
                'p-mixed',
                'a-mixed',
                'p-err',
                'evt-err',
                'p-img',
                'img-1',
                'p-att',
                'hb-att'
            ])
        })

        it('handles in-flight patrols without flicker and reveals immediately once substantive output arrives', () => {
            const base: ChatBlock[] = [
                makeUserBlock('u-1', '早上好', 1),
                makeTextBlock('a-1', '早上好！'),
                makeUserBlock('p-live', '[dugong:proactive-pulse] 周期心跳巡检', 10)
            ]

            // Just dispatched / still thinking: keep hidden to avoid an empty patrol pill flicker.
            expect(buildVisibleChatBlocks(base, {
                hasMoreMessages: false,
                isSessionThinking: true,
                hideSilentProactiveTurns: true
            }).map((b) => b.id)).toEqual(['u-1', 'a-1'])

            // Streaming partial HEARTBEAT_OK prefix while thinking: stays hidden.
            expect(buildVisibleChatBlocks([
                ...base,
                makeReasoningBlock('r-live', 'Checking open proposals'),
                makeTextBlock('stream-1', '**HEART')
            ], {
                hasMoreMessages: false,
                isSessionThinking: true,
                hideSilentProactiveTurns: true
            }).map((b) => b.id)).toEqual(['u-1', 'a-1'])

            // If a turn settles with no text reply (e.g. disconnected/empty turn) or only reasoning, preserve it.
            expect(buildVisibleChatBlocks(base, {
                hasMoreMessages: false,
                isSessionThinking: false,
                hideSilentProactiveTurns: true
            }).map((b) => b.id)).toEqual(['u-1', 'a-1', 'p-live'])

            expect(buildVisibleChatBlocks([
                ...base,
                makeReasoningBlock('r-only', 'Thinking cut off before reply')
            ], {
                hasMoreMessages: false,
                isSessionThinking: false,
                hideSilentProactiveTurns: true
            }).map((b) => b.id)).toEqual(['u-1', 'a-1', 'p-live', 'r-only'])

            // A historical empty proactive pulse followed by a newer user turn without HEARTBEAT_OK is also preserved.
            expect(buildVisibleChatBlocks([
                ...base,
                makeUserBlock('u-after', '刚才巡检怎么没回复？', 20)
            ], {
                hasMoreMessages: false,
                isSessionThinking: true,
                hideSilentProactiveTurns: true
            }).map((b) => b.id)).toEqual(['u-1', 'a-1', 'p-live', 'u-after'])

            // If a turn settles with a truncated non-HEARTBEAT_OK string, preserve it.
            expect(buildVisibleChatBlocks([
                ...base,
                makeTextBlock('stream-1', '**HEART')
            ], {
                hasMoreMessages: false,
                isSessionThinking: false,
                hideSilentProactiveTurns: true
            }).map((b) => b.id)).toEqual(['u-1', 'a-1', 'p-live', 'stream-1'])

            // As soon as substantive text or a tool call arrives while thinking, reveal the entire turn.
            expect(buildVisibleChatBlocks([
                ...base,
                makeToolBlock('tc-live', 'mcp__dugong__propose_action', { title: '重启卡死任务' })
            ], {
                hasMoreMessages: false,
                isSessionThinking: true,
                hideSilentProactiveTurns: true
            }).map((b) => b.id)).toEqual(['u-1', 'a-1', 'p-live', 'tc-live'])
        })

        it('never hides normal user messages, other assistant system notices, or turns when disabled', () => {
            const blocks: ChatBlock[] = [
                makeUserBlock('u-normal', '没有事的时候你会回复什么？', 1),
                makeTextBlock('a-normal', 'HEARTBEAT_OK'),
                makeUserBlock('u-answer', '[dugong:answer-changed] 合并策略 → squash', 10),
                makeTextBlock('a-answer', 'HEARTBEAT_OK'),
                makeUserBlock('u-context', '<task-context>task-1</task-context>\n检查一下', 20),
                makeTextBlock('a-context', 'HEARTBEAT_OK'),
                makeUserBlock('u-curate', '[dugong:curate-memory]\n整理记忆', 30),
                makeTextBlock('a-curate', 'HEARTBEAT_OK'),
                makeUserBlock('p-silent', '[dugong:proactive-pulse] 周期心跳巡检', 40),
                makeTextBlock('a-silent', 'HEARTBEAT_OK')
            ]

            const filtered = buildVisibleChatBlocks(blocks, {
                hasMoreMessages: false,
                isSessionThinking: false,
                hideSilentProactiveTurns: true
            })
            expect(filtered.map((b) => b.id)).toEqual([
                'u-normal',
                'a-normal',
                'u-answer',
                'a-answer',
                'u-context',
                'a-context',
                'u-curate',
                'a-curate'
            ])

            // Default behavior (regular coding sessions) keeps everything untouched.
            const unfiltered = buildVisibleChatBlocks(blocks, {
                hasMoreMessages: false,
                isSessionThinking: false
            })
            expect(unfiltered).toHaveLength(blocks.length)
        })
    })
})
