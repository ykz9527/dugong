// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { AppContextProvider } from '@/lib/app-context'
import { I18nProvider } from '@/lib/i18n-context'
import { clearMessageWindow, getMessageWindowState } from '@/lib/message-window-store'
import type { DecryptedMessage, MessagesResponse } from '@/types/api'
import { AssistantChat } from './AssistantChat'

const capturedThreadProps: Array<{
    forceScrollToken: number
    unseenCount: number
    rawMessagesCount: number
    onViewModeChange: (mode: 'tail' | 'history') => void
}> = []

vi.mock('@/components/AssistantChat/HappyThread', () => ({
    HappyThread: (props: {
        forceScrollToken: number
        unseenCount: number
        rawMessagesCount: number
        onViewModeChange: (mode: 'tail' | 'history') => void
    }) => {
        capturedThreadProps.push(props)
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
            flavor: 'agy',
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

function makeAgentMessage(id: string, seq: number, at: number): DecryptedMessage {
    return {
        id,
        seq,
        localId: null,
        content: {
            role: 'agent',
            content: {
                type: 'codex',
                data: { type: 'message', message: id }
            }
        },
        createdAt: at,
        invokedAt: at
    } as DecryptedMessage
}

function makePageResponse(
    messages: DecryptedMessage[],
    options: {
        direction: 'latest' | 'after'
        epoch?: number
        nextAfterAt?: number | null
        nextAfterSeq?: number | null
        snapshotHeadAt?: number | null
        snapshotHeadSeq?: number | null
    }
): MessagesResponse {
    const last = messages[messages.length - 1]
    const headAt = options.snapshotHeadAt !== undefined ? options.snapshotHeadAt : (last ? (last.invokedAt ?? last.createdAt) : null)
    const headSeq = options.snapshotHeadSeq !== undefined ? options.snapshotHeadSeq : (last?.seq ?? null)
    return {
        messages,
        page: {
            direction: options.direction,
            limit: options.direction === 'latest' ? 30 : 200,
            epoch: options.epoch ?? 0,
            reset: false,
            nextBeforeAt: null,
            nextBeforeSeq: null,
            nextAfterAt: options.direction === 'after' ? (options.nextAfterAt ?? headAt) : null,
            nextAfterSeq: options.direction === 'after' ? (options.nextAfterSeq ?? headSeq) : null,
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

describe('AssistantChat SSE reconnect catch-up', () => {
    const sessionId = 's-assistant-reconnect'

    beforeEach(() => {
        capturedThreadProps.length = 0
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
        clearMessageWindow(sessionId)
    })

    afterEach(() => {
        cleanup()
        clearMessageWindow(sessionId)
        vi.useRealTimers()
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
    })

    it('pulls missed assistant messages and refreshes session state after a non-resumed SSE reconnect', async () => {
        const msg8710 = makeAgentMessage('msg-8710', 8710, 8_710_000)
        const msg8712 = makeAgentMessage('msg-8712-tool-result', 8712, 8_712_000)
        const msg8744 = makeAgentMessage('msg-8744-final-report', 8744, 8_744_000)

        const getMessages = vi.fn()
            .mockResolvedValueOnce(makePageResponse([msg8710], { direction: 'latest', epoch: 1 }))
            .mockResolvedValueOnce(makePageResponse([], {
                direction: 'after',
                epoch: 1,
                nextAfterAt: 8_710_000,
                nextAfterSeq: 8710,
                snapshotHeadAt: 8_710_000,
                snapshotHeadSeq: 8710
            }))
            .mockResolvedValueOnce(makePageResponse([msg8712, msg8744], {
                direction: 'after',
                epoch: 1,
                nextAfterAt: 8_744_000,
                nextAfterSeq: 8744,
                snapshotHeadAt: 8_744_000,
                snapshotHeadSeq: 8744
            }))
        const getSession = vi.fn(async () => ({ session: makeAssistantSession(sessionId) }))
        const setVisibility = vi.fn(async () => ({ ok: true }))
        const api = {
            getMessages,
            getSession,
            setVisibility,
            getScratchlist: vi.fn(async () => ({ entries: [] })),
            getMachines: vi.fn(async () => ({ machines: [] }))
        } as unknown as ApiClient

        renderAssistantChat(api, sessionId)

        // Initial load + initial SSE handshake
        await waitFor(() => {
            expect(getMessages).toHaveBeenCalledTimes(1)
            expect(getSession).toHaveBeenCalledTimes(1)
            expect(FakeEventSource.instances).toHaveLength(1)
        })

        const firstSource = FakeEventSource.instances[0]!
        expect(new URL(firstSource.url).searchParams.get('sessionId')).toBe(sessionId)

        act(() => {
            firstSource.simulateOpen()
            firstSource.simulateMessage({
                type: 'connection-changed',
                data: { status: 'connected', subscriptionId: 'sub-1', resume: 'gap', serverTime: 8_710_000 }
            })
            firstSource.simulateMessage({
                type: 'message-received',
                namespace: 'default',
                sessionId,
                message: msg8710
            }, 'ep1:100:ns')
        })

        await waitFor(() => {
            expect(getMessages).toHaveBeenCalledTimes(2)
        })

        // Simulate SSE disconnect and reconnect after replay buffer eviction (resume: 'gap')
        vi.useFakeTimers()
        act(() => {
            firstSource.onerror?.(new Event('error'))
            vi.advanceTimersByTime(1_000)
        })
        vi.useRealTimers()

        expect(FakeEventSource.instances).toHaveLength(2)
        const reconnectedSource = FakeEventSource.instances[1]!
        expect(new URL(reconnectedSource.url).searchParams.get('lastEventId')).toBe('ep1:100:ns')

        act(() => {
            reconnectedSource.simulateOpen()
            reconnectedSource.simulateMessage({
                type: 'connection-changed',
                data: { status: 'connected', subscriptionId: 'sub-2', resume: 'gap', serverTime: 8_744_500 }
            })
        })

        await waitFor(() => {
            expect(getMessages).toHaveBeenCalledTimes(3)
            expect(getSession).toHaveBeenCalledTimes(2)
        })

        expect(getMessages.mock.calls[2]).toEqual([
            sessionId,
            {
                afterAt: 8_710_000,
                afterSeq: 8710,
                untilAt: null,
                untilSeq: null,
                epoch: 1,
                limit: 200
            }
        ])
        expect(getMessageWindowState(sessionId).messages.map((m) => m.id)).toEqual([
            'msg-8710',
            'msg-8712-tool-result',
            'msg-8744-final-report'
        ])
    })

    it('skips REST catch-up when the SSE reconnect resumes cleanly (resume: ok)', async () => {
        const msg10 = makeAgentMessage('msg-10', 10, 10_000)
        const getMessages = vi.fn()
            .mockResolvedValueOnce(makePageResponse([msg10], { direction: 'latest', epoch: 1 }))
            .mockResolvedValueOnce(makePageResponse([], {
                direction: 'after',
                epoch: 1,
                nextAfterAt: 10_000,
                nextAfterSeq: 10,
                snapshotHeadAt: 10_000,
                snapshotHeadSeq: 10
            }))
        const getSession = vi.fn(async () => ({ session: makeAssistantSession(sessionId) }))
        const api = {
            getMessages,
            getSession,
            setVisibility: vi.fn(async () => ({ ok: true })),
            getScratchlist: vi.fn(async () => ({ entries: [] })),
            getMachines: vi.fn(async () => ({ machines: [] }))
        } as unknown as ApiClient

        renderAssistantChat(api, sessionId)

        await waitFor(() => {
            expect(getMessages).toHaveBeenCalledTimes(1)
            expect(FakeEventSource.instances).toHaveLength(1)
        })

        const firstSource = FakeEventSource.instances[0]!
        act(() => {
            firstSource.simulateOpen()
            firstSource.simulateMessage({
                type: 'connection-changed',
                data: { status: 'connected', subscriptionId: 'sub-1', resume: 'gap', serverTime: 10_000 }
            })
            firstSource.simulateMessage({
                type: 'message-received',
                namespace: 'default',
                sessionId,
                message: msg10
            }, 'ep1:50:ns')
        })

        await waitFor(() => {
            expect(getMessages).toHaveBeenCalledTimes(2)
        })
        const sessionCallsBeforeReconnect = getSession.mock.calls.length

        vi.useFakeTimers()
        act(() => {
            firstSource.onerror?.(new Event('error'))
            vi.advanceTimersByTime(1_000)
        })
        vi.useRealTimers()

        const reconnectedSource = FakeEventSource.instances[1]!
        act(() => {
            reconnectedSource.simulateOpen()
            reconnectedSource.simulateMessage({
                type: 'connection-changed',
                data: { status: 'connected', subscriptionId: 'sub-2', resume: 'ok', serverTime: 11_000 }
            })
        })

        await new Promise((resolve) => setTimeout(resolve, 30))
        expect(getMessages).toHaveBeenCalledTimes(2)
        expect(getSession).toHaveBeenCalledTimes(sessionCallsBeforeReconnect)
    })

    it('clears and reloads the message window when receiving messages-invalidated', async () => {
        const msg1 = makeAgentMessage('msg-1', 1, 1_000)
        const msgFresh = makeAgentMessage('msg-fresh', 2, 2_000)
        const getMessages = vi.fn()
            .mockResolvedValueOnce(makePageResponse([msg1], { direction: 'latest', epoch: 1 }))
            .mockResolvedValueOnce(makePageResponse([msgFresh], { direction: 'latest', epoch: 2 }))
        const api = {
            getMessages,
            getSession: vi.fn(async () => ({ session: makeAssistantSession(sessionId) })),
            setVisibility: vi.fn(async () => ({ ok: true })),
            getScratchlist: vi.fn(async () => ({ entries: [] })),
            getMachines: vi.fn(async () => ({ machines: [] }))
        } as unknown as ApiClient

        renderAssistantChat(api, sessionId)

        await waitFor(() => {
            expect(getMessages).toHaveBeenCalledTimes(1)
            expect(FakeEventSource.instances).toHaveLength(1)
        })

        const source = FakeEventSource.instances[0]!
        act(() => {
            source.simulateOpen()
            source.simulateMessage({
                type: 'messages-invalidated',
                namespace: 'default',
                sessionId
            }, 'ep1:60:ns')
        })

        await waitFor(() => {
            expect(getMessages).toHaveBeenCalledTimes(2)
            expect(getMessageWindowState(sessionId).messages.map((m) => m.id)).toEqual(['msg-fresh'])
        })
    })

    it('tracks real unseenCount while browsing history and clears it on returning to tail', async () => {
        const msg1: DecryptedMessage = {
            id: 'msg-1',
            seq: 1,
            localId: null,
            content: {
                role: 'user',
                content: { type: 'text', text: 'summarize status' }
            },
            createdAt: 1_000,
            invokedAt: 1_000
        } as DecryptedMessage
        const msg2 = makeAgentMessage('msg-2', 2, 2_000)
        const getMessages = vi.fn()
            .mockResolvedValueOnce(makePageResponse([msg1], { direction: 'latest', epoch: 1 }))
            .mockResolvedValue(makePageResponse([], {
                direction: 'after',
                epoch: 1,
                nextAfterAt: 2_000,
                nextAfterSeq: 2,
                snapshotHeadAt: 2_000,
                snapshotHeadSeq: 2
            }))
        const api = {
            getMessages,
            getSession: vi.fn(async () => ({ session: makeAssistantSession(sessionId) })),
            setVisibility: vi.fn(async () => ({ ok: true })),
            getScratchlist: vi.fn(async () => ({ entries: [] })),
            getMachines: vi.fn(async () => ({ machines: [] }))
        } as unknown as ApiClient

        renderAssistantChat(api, sessionId)

        await waitFor(() => {
            expect(getMessages).toHaveBeenCalledTimes(1)
            expect(FakeEventSource.instances).toHaveLength(1)
            expect(capturedThreadProps.at(-1)?.rawMessagesCount).toBe(1)
        })
        expect(capturedThreadProps.at(-1)?.unseenCount).toBe(0)

        // Enter history mode as if the user scrolled away from the bottom.
        act(() => {
            capturedThreadProps.at(-1)!.onViewModeChange('history')
        })

        // A new assistant reply arrives over SSE while in history mode.
        const source = FakeEventSource.instances[0]!
        act(() => {
            source.simulateOpen()
            source.simulateMessage({
                type: 'message-received',
                namespace: 'default',
                sessionId,
                message: msg2
            }, 'ep1:2:ns')
        })

        await waitFor(() => {
            expect(capturedThreadProps.at(-1)?.unseenCount).toBe(1)
        })

        // Returning to tail clears the unseen badge.
        act(() => {
            capturedThreadProps.at(-1)!.onViewModeChange('tail')
        })
        await waitFor(() => {
            expect(capturedThreadProps.at(-1)?.unseenCount).toBe(0)
        })
    })
})
