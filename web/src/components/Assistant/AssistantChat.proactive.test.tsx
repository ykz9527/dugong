// @vitest-environment jsdom
import { useAuiState } from '@assistant-ui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { AppContextProvider } from '@/lib/app-context'
import { I18nProvider } from '@/lib/i18n-context'
import { clearMessageWindow } from '@/lib/message-window-store'
import type { DecryptedMessage, MessagesResponse } from '@/types/api'
import { AssistantChat } from './AssistantChat'

type CapturedThreadSnapshot = {
    unseenCount: number
    messageIds: string[]
    onViewModeChange: (mode: 'tail' | 'history') => void
}

const capturedSnapshots: CapturedThreadSnapshot[] = []

vi.mock('@/components/AssistantChat/HappyThread', () => ({
    HappyThread: (props: {
        unseenCount: number
        onViewModeChange: (mode: 'tail' | 'history') => void
    }) => {
        const messages = useAuiState((s) => s.thread.messages)
        capturedSnapshots.push({
            unseenCount: props.unseenCount,
            messageIds: messages.map((m) => m.id),
            onViewModeChange: props.onViewModeChange
        })
        return <div data-testid="mock-happy-thread" />
    }
}))

class FakeEventSource {
    static instances: FakeEventSource[] = []
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSED = 2

    url: string
    readyState = FakeEventSource.CONNECTING
    onopen: (() => void) | null = null
    onmessage: ((event: MessageEvent<string>) => void) | null = null
    onerror: ((error: unknown) => void) | null = null

    constructor(url: string) {
        this.url = url
        FakeEventSource.instances.push(this)
    }

    close() {
        this.readyState = FakeEventSource.CLOSED
    }

    simulateOpen() {
        this.readyState = FakeEventSource.OPEN
        this.onopen?.()
    }

    simulateMessage(payload: unknown, lastEventId = '') {
        this.onmessage?.({
            data: JSON.stringify(payload),
            lastEventId
        } as MessageEvent<string>)
    }
}

function makeAssistantSession(id: string) {
    return {
        id,
        seq: 1,
        createdAt: 1_000,
        updatedAt: 1_000,
        active: true,
        activeAt: 1_000,
        thinking: false,
        thinkingAt: 0,
        metadata: {
            path: '/home/user/assistant',
            host: 'dev-host',
            flavor: 'claude',
            machineId: 'm-1',
            role: 'assistant'
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        permissionMode: 'default',
        model: null,
        effort: null,
        modelReasoningEffort: null,
        backgroundTaskCount: 0,
        backgroundAgentCount: 0
    }
}

function makeUserMessage(id: string, seq: number, at: number, text: string): DecryptedMessage {
    return {
        id,
        seq,
        localId: null,
        content: {
            role: 'user',
            content: { type: 'text', text }
        },
        createdAt: at,
        invokedAt: at
    } as DecryptedMessage
}

function makeAgentTextMessage(id: string, seq: number, at: number, text: string): DecryptedMessage {
    return {
        id,
        seq,
        localId: null,
        content: {
            role: 'agent',
            content: {
                type: 'codex',
                data: { type: 'message', message: text }
            }
        },
        createdAt: at,
        invokedAt: at
    } as DecryptedMessage
}

function makeProposeActionMessage(id: string, seq: number, at: number, callId: string): DecryptedMessage {
    return {
        id,
        seq,
        localId: null,
        content: {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    uuid: `uuid-${id}`,
                    message: {
                        role: 'assistant',
                        content: [{
                            type: 'tool_use',
                            id: callId,
                            name: 'mcp__dugong__propose_action',
                            input: { title: '合并已通过 CI 的 PR #19' }
                        }]
                    }
                }
            }
        },
        createdAt: at,
        invokedAt: at
    } as DecryptedMessage
}

function makePageResponse(messages: DecryptedMessage[], direction: 'latest' | 'after' = 'latest'): MessagesResponse {
    const last = messages[messages.length - 1]
    const headAt = last ? (last.invokedAt ?? last.createdAt) : null
    const headSeq = last?.seq ?? null
    return {
        messages,
        page: {
            direction,
            limit: direction === 'latest' ? 30 : 200,
            epoch: 1,
            reset: false,
            nextBeforeAt: null,
            nextBeforeSeq: null,
            nextAfterAt: direction === 'after' ? headAt : null,
            nextAfterSeq: direction === 'after' ? headSeq : null,
            snapshotHeadAt: headAt,
            snapshotHeadSeq: headSeq,
            hasMore: false
        }
    }
}

function renderAssistantChat(api: ApiClient, sessionId: string) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } }
    })
    return render(
        <QueryClientProvider client={queryClient}>
            <AppContextProvider value={{ api, token: 'test-token', baseUrl: 'http://localhost' }}>
                <I18nProvider>
                    <AssistantChat
                        api={api}
                        workspaceUserId="user-1"
                        sessionId={sessionId}
                        onSessionId={() => {}}
                        onSessionGone={() => {}}
                        contextTaskId={null}
                    />
                </I18nProvider>
            </AppContextProvider>
        </QueryClientProvider>
    )
}

describe('AssistantChat silent proactive patrol filtering', () => {
    const sessionId = 's-assistant-proactive'

    beforeEach(() => {
        capturedSnapshots.length = 0
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
        clearMessageWindow(sessionId)
    })

    afterEach(() => {
        cleanup()
        clearMessageWindow(sessionId)
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
    })

    it('hides silent proactive rounds from thread messages and keeps unseenCount at 0 while preserving actionable rounds', async () => {
        const initialMessages: DecryptedMessage[] = [
            makeUserMessage('u-1', 1, 1_000, '总结下当前进度'),
            makeAgentTextMessage('a-1', 2, 2_000, '所有任务运行正常。'),
            makeUserMessage('p-silent-1', 3, 3_000, '[dugong:proactive-pulse] 周期心跳巡检\n无异常'),
            makeAgentTextMessage('hb-1', 4, 4_000, '**HEARTBEAT_OK**'),
            makeUserMessage('p-silent-2', 5, 5_000, '[dugong:proactive-pulse] 事件巡检（1 条信号）'),
            makeAgentTextMessage('hb-2', 6, 6_000, 'HEARTBEAT_OK。'),
            makeUserMessage('u-answer', 7, 7_000, '[dugong:answer-changed] 是否合并 → 合并'),
            makeAgentTextMessage('a-answer', 8, 8_000, '好的，已按最新决定处理。')
        ]

        const getMessages = vi.fn()
            .mockResolvedValueOnce(makePageResponse(initialMessages, 'latest'))
            .mockResolvedValue(makePageResponse([], 'after'))

        const api = {
            getMessages,
            getSession: vi.fn(async () => ({ session: makeAssistantSession(sessionId) })),
            setVisibility: vi.fn(async () => ({ ok: true })),
            getScratchlist: vi.fn(async () => ({ entries: [] })),
            getMachines: vi.fn(async () => ({ machines: [] }))
        } as unknown as ApiClient

        renderAssistantChat(api, sessionId)

        await waitFor(() => {
            expect(capturedSnapshots.at(-1)?.messageIds).toEqual([
                'user-text:u-1',
                'agent-text:a-1:0',
                'user-text:u-answer',
                'agent-text:a-answer:0'
            ])
        })
        expect(capturedSnapshots.at(-1)?.unseenCount).toBe(0)

        // User scrolls away from the bottom into history mode.
        act(() => {
            capturedSnapshots.at(-1)!.onViewModeChange('history')
        })

        const source = FakeEventSource.instances[0]!
        // A new silent proactive patrol arrives over SSE -> stays hidden and unseenCount stays 0.
        act(() => {
            source.simulateOpen()
            source.simulateMessage({
                type: 'message-received',
                namespace: 'default',
                sessionId,
                message: makeUserMessage('p-silent-3', 9, 9_000, '[dugong:proactive-pulse] 事件巡检（1 条信号）')
            }, 'ep1:9:ns')
            source.simulateMessage({
                type: 'message-received',
                namespace: 'default',
                sessionId,
                message: makeAgentTextMessage('hb-3', 10, 10_000, 'HEARTBEAT_OK')
            }, 'ep1:10:ns')
        })

        await waitFor(() => {
            expect(capturedSnapshots.at(-1)?.unseenCount).toBe(0)
            expect(capturedSnapshots.at(-1)?.messageIds).toEqual([
                'user-text:u-1',
                'agent-text:a-1:0',
                'user-text:u-answer',
                'agent-text:a-answer:0'
            ])
        })

        // An actionable proactive patrol with propose_action + trailing HEARTBEAT_OK arrives -> shown and counted.
        act(() => {
            source.simulateMessage({
                type: 'message-received',
                namespace: 'default',
                sessionId,
                message: makeUserMessage('p-action', 11, 11_000, '[dugong:proactive-pulse] 事件巡检（1 条信号）')
            }, 'ep1:11:ns')
            source.simulateMessage({
                type: 'message-received',
                namespace: 'default',
                sessionId,
                message: makeProposeActionMessage('a-propose', 12, 12_000, 'tool-propose-1')
            }, 'ep1:12:ns')
            source.simulateMessage({
                type: 'message-received',
                namespace: 'default',
                sessionId,
                message: makeAgentTextMessage('hb-after-propose', 13, 13_000, 'HEARTBEAT_OK')
            }, 'ep1:13:ns')
        })

        await waitFor(() => {
            expect(capturedSnapshots.at(-1)?.unseenCount).toBe(2)
            expect(capturedSnapshots.at(-1)?.messageIds).toEqual([
                'user-text:u-1',
                'agent-text:a-1:0',
                'user-text:u-answer',
                'agent-text:a-answer:0',
                'user-text:p-action',
                'tool-call:tool-propose-1'
            ])
        })
    })
})
