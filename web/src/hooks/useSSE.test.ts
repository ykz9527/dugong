import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@/types/api'
import type { Session } from '@/types/api'
import type { Task } from '@hapi/protocol'
import type { TaskListResponse } from '@hapi/protocol/apiTypes'
import { SSE_RECONNECT_INVALIDATION_KEYS } from '@/App'
import { setActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import { queryKeys } from '@/lib/query-keys'
import {
    applySessionDetailPatch,
    canApplyVersionedSummaryPatch,
    isGlobalScopedMessageStreamEvent,
    isNewerVersionedPatch,
    isMachineKeepAliveOnly,
    isRenderIrrelevantPatch,
    isRenderIrrelevantSessionPatch,
    isToastInActiveWorkspaceScope,
    sessionBelongsInList,
    shouldInvalidateSessionListForEvent,
    HIDDEN_STREAM_RELEASE_MS,
    useSSE
} from './useSSE'

class FakeEventSource {
    static instances: FakeEventSource[] = []
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSED = 2
    readonly url: string
    readyState = FakeEventSource.CONNECTING
    onopen: (() => void) | null = null
    onmessage: ((event: MessageEvent<string>) => void) | null = null
    onerror: ((error: unknown) => void) | null = null

    constructor(url: string) {
        this.url = url
        FakeEventSource.instances.push(this)
    }

    close(): void {
        this.readyState = FakeEventSource.CLOSED
    }

    simulateOpen(): void {
        this.readyState = FakeEventSource.OPEN
        this.onopen?.()
    }

    simulateMessage(data: unknown): void {
        this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent<string>)
    }
}

function renderUseSSE(options?: { onDisconnect?: (reason: string) => void; queryClient?: QueryClient }) {
    const queryClient = options?.queryClient ?? new QueryClient()
    const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children)
    return renderHook(() => useSSE({
        enabled: true,
        token: 'test-token',
        baseUrl: 'http://hub.test',
        subscription: { all: true },
        onEvent: () => {},
        onDisconnect: options?.onDisconnect
    }), { wrapper })
}

describe('useSSE connection liveness (mobile suspend/resume)', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.useRealTimers()
    })

    it('reconnects on visibility resume when a heartbeat interval was missed', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        expect(FakeEventSource.instances).toHaveLength(1)
        act(() => { FakeEventSource.instances[0]?.simulateOpen() })

        // Silence for 70s: more than one 30s heartbeat missed, but below the
        // 90s watchdog threshold. A resume from background must not trust
        // this connection.
        act(() => { vi.advanceTimersByTime(70_000) })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })

        expect(onDisconnect).toHaveBeenCalledWith('visibility-recovery')
        expect(FakeEventSource.instances[0]?.readyState).toBe(FakeEventSource.CLOSED)

        // First reconnect attempt is immediate (jitter only)
        act(() => { vi.advanceTimersByTime(600) })
        expect(FakeEventSource.instances).toHaveLength(2)

        unmount()
    })

    it('reconnects on request when the hub has dropped the subscription', () => {
        const queryClient = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)
        const { result, unmount } = renderHook(() => useSSE({
            enabled: true,
            token: 'test-token',
            baseUrl: 'http://hub.test',
            subscription: { all: true },
            onEvent: () => {}
        }), { wrapper })
        act(() => { FakeEventSource.instances[0]?.simulateOpen() })

        act(() => { result.current.reconnect('subscription-lost') })
        expect(FakeEventSource.instances[0]?.readyState).toBe(FakeEventSource.CLOSED)

        act(() => { vi.advanceTimersByTime(600) })
        expect(FakeEventSource.instances).toHaveLength(2)
        unmount()
    })

    it('gives the connection back while the tab stays hidden, and resumes on return', () => {
        let visibility: DocumentVisibilityState = 'visible'
        const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState')
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
        const setVisibility = (next: DocumentVisibilityState) => {
            visibility = next
            act(() => { document.dispatchEvent(new Event('visibilitychange')) })
        }
        try {
            const { unmount } = renderUseSSE()
            const first = FakeEventSource.instances[0]!
            act(() => {
                first.simulateOpen()
                first.onmessage?.({ data: JSON.stringify({ type: 'heartbeat', data: {} }), lastEventId: '42' } as MessageEvent<string>)
            })

            // A quick look at another tab keeps the stream.
            setVisibility('hidden')
            act(() => { vi.advanceTimersByTime(HIDDEN_STREAM_RELEASE_MS - 1_000) })
            setVisibility('visible')
            expect(first.readyState).toBe(FakeEventSource.OPEN)

            // Hidden for the full delay: the browser connection is freed.
            setVisibility('hidden')
            act(() => { vi.advanceTimersByTime(HIDDEN_STREAM_RELEASE_MS) })
            expect(first.readyState).toBe(FakeEventSource.CLOSED)
            expect(FakeEventSource.instances).toHaveLength(1)

            // Back in view: one new stream, picking up after the last event.
            setVisibility('visible')
            expect(FakeEventSource.instances).toHaveLength(2)
            expect(new URL(FakeEventSource.instances[1]!.url).searchParams.get('lastEventId')).toBe('42')
            unmount()
        } finally {
            if (descriptor) delete (document as { visibilityState?: unknown }).visibilityState
        }
    })

    it('keeps a fresh connection on visibility resume', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        act(() => { FakeEventSource.instances[0]?.simulateOpen() })
        act(() => { vi.advanceTimersByTime(20_000) })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })

        expect(onDisconnect).not.toHaveBeenCalled()
        expect(FakeEventSource.instances).toHaveLength(1)

        unmount()
    })

    it('abandons a connection attempt that does not open in time', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        expect(FakeEventSource.instances).toHaveLength(1)
        // never opens (e.g. request hung on a dead pooled socket)
        act(() => { vi.advanceTimersByTime(10_100) })

        expect(onDisconnect).toHaveBeenCalledWith('connect-timeout')
        expect(FakeEventSource.instances[0]?.readyState).toBe(FakeEventSource.CLOSED)

        act(() => { vi.advanceTimersByTime(600) })
        expect(FakeEventSource.instances).toHaveLength(2)

        unmount()
    })

    it('does not time out a connection that opens promptly', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        act(() => { FakeEventSource.instances[0]?.simulateOpen() })
        act(() => { vi.advanceTimersByTime(30_000) })

        expect(onDisconnect).not.toHaveBeenCalled()
        expect(FakeEventSource.instances).toHaveLength(1)

        unmount()
    })

    it('abandons a hung reconnect attempt even after a prior reconnect request', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        act(() => { FakeEventSource.instances[0]?.simulateOpen() })
        // First cycle: transport error while the source is up routes through
        // requestReconnect, which is one-shot per EventSource instance.
        act(() => { FakeEventSource.instances[0]?.onerror?.({}) })
        expect(onDisconnect).toHaveBeenCalledWith('transport-error')

        act(() => { vi.advanceTimersByTime(600) })
        expect(FakeEventSource.instances).toHaveLength(2)

        // Second cycle never opens — the connect deadline must still fire
        // (force path) instead of being swallowed by the one-shot guard.
        act(() => { vi.advanceTimersByTime(10_100) })
        expect(onDisconnect).toHaveBeenCalledWith('connect-timeout')
        expect(FakeEventSource.instances[1]?.readyState).toBe(FakeEventSource.CLOSED)

        unmount()
    })
})

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
    return {
        id: 'session-1',
        active: true,
        thinking: false,
        activeAt: 1_000,
        updatedAt: 2_000,
        metadata: null,
        metadataVersion: 0,
        agentStateVersion: 0,
        todosUpdatedAt: 0,
        todoProgress: null,
        pendingRequestsCount: 0,
        pendingRequestKinds: [],
        pendingRequests: [],
        backgroundTaskCount: 0,
        futureScheduledMessageCount: 0,
        nextScheduledAt: null,
        model: null,
        effort: null,
        ...overrides
    } as SessionSummary
}

describe('session list refetches from live session updates', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.useRealTimers()
    })

    function setup() {
        const queryClient = new QueryClient()
        // A loaded list that does not have the session being updated.
        queryClient.setQueryData(['sessions'], { sessions: [] })
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
        const { unmount } = renderUseSSE({ queryClient })
        act(() => { FakeEventSource.instances[0]?.simulateOpen() })
        const listRefetches = () => invalidate.mock.calls.filter(
            ([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(['sessions'])
        ).length
        const update = (data: unknown) => {
            act(() => { FakeEventSource.instances[0]?.simulateMessage({ type: 'session-updated', sessionId: 'elsewhere', data }) })
        }
        return { listRefetches, update, unmount }
    }

    it('ignores churn from a session the list leaves out', () => {
        const { listRefetches, update, unmount } = setup()
        for (let i = 0; i < 20; i++) {
            update({ thinking: i % 2 === 0, activeAt: 1_000 + i })
            update({ metadata: { version: i + 1, value: { path: '/assistant/home', host: 'h', role: 'assistant' } } })
            act(() => { vi.advanceTimersByTime(300) })
        }
        expect(listRefetches()).toBe(0)
        unmount()
    })

    it('refetches at most once a second for a session that belongs in the list', () => {
        const { listRefetches, update, unmount } = setup()
        for (let i = 0; i < 10; i++) {
            update({ metadata: { version: i + 1, value: { path: '/repo', host: 'h' } } })
            act(() => { vi.advanceTimersByTime(50) })
        }
        expect(listRefetches()).toBe(1)
        act(() => { vi.advanceTimersByTime(1_000) })
        expect(listRefetches()).toBe(2)
        unmount()
    })
})

describe('sessionBelongsInList', () => {
    it('leaves out assistant sessions and other people\'s directories', () => {
        expect(sessionBelongsInList({ path: '/home/a/repo', role: 'assistant' }, null)).toBe(false)
        expect(sessionBelongsInList({ path: '/home/b/repo' }, ['/home/a'])).toBe(false)
        expect(sessionBelongsInList({ path: '/tmp/wt', worktree: { basePath: '/home/a/repo' } }, ['/home/a'])).toBe(true)
        expect(sessionBelongsInList({ path: '/anywhere' }, null)).toBe(true)
        expect(sessionBelongsInList(undefined, null)).toBe(false)
    })
})

describe('canApplyVersionedSummaryPatch (PR #897 review, HAPI Bot 2026-07-23 Major)', () => {
    it('allows non-versioned patches without a detail cache', () => {
        expect(canApplyVersionedSummaryPatch({}, false)).toBe(true)
        expect(canApplyVersionedSummaryPatch({ metadata: undefined, agentState: undefined }, false)).toBe(true)
    })

    it('refuses metadata/agentState/todos summary patches when detail version source is missing', () => {
        expect(
            canApplyVersionedSummaryPatch(
                { metadata: { version: 1, value: null } },
                false
            )
        ).toBe(false)
        expect(
            canApplyVersionedSummaryPatch(
                { agentState: { version: 1, value: null } },
                false
            )
        ).toBe(false)
        expect(
            canApplyVersionedSummaryPatch(
                { todos: { version: 1, value: [] } },
                false
            )
        ).toBe(false)
    })

    it('allows teamState-only patches without detail (summary no-op)', () => {
        expect(
            canApplyVersionedSummaryPatch(
                { teamState: { version: 1, value: null } },
                false
            )
        ).toBe(true)
    })

    it('allows versioned summary patches when detail is present', () => {
        expect(
            canApplyVersionedSummaryPatch(
                { metadata: { version: 2, value: null } },
                true
            )
        ).toBe(true)
        expect(
            canApplyVersionedSummaryPatch(
                { todos: { version: 2, value: [] } },
                true
            )
        ).toBe(true)
    })
})

describe('isNewerVersionedPatch (PR #897 review, HAPI Bot 2026-06-16 Major)', () => {
    // Pin the version-monotonicity contract for structured metadata /
    // agentState patches. Without this gate, an SSE reconnect that replays
    // a buffered older patch after a fresh REST refetch would regress the
    // cache (e.g. drop a newer resume id / pending request). Mirrors the
    // hub's CLI room handler check (`incoming.version > currentVersion`).
    it('accepts a strictly newer patch', () => {
        expect(isNewerVersionedPatch(5, 4)).toBe(true)
    })

    it('rejects an older patch (the bug case: stale buffered patch on reconnect)', () => {
        expect(isNewerVersionedPatch(4, 5)).toBe(false)
    })

    it('rejects a same-version patch (idempotent / duplicate replay)', () => {
        expect(isNewerVersionedPatch(5, 5)).toBe(false)
    })

    it('accepts the first write into a freshly-cached session (currentVersion=0)', () => {
        expect(isNewerVersionedPatch(1, 0)).toBe(true)
    })
})

describe('useSSE scope handling', () => {
    it('invalidates the global session list when message ownership changes', () => {
        expect(shouldInvalidateSessionListForEvent('global', 'messages-invalidated')).toBe(true)
        expect(shouldInvalidateSessionListForEvent('full', 'messages-invalidated')).toBe(false)
    })

    it('treats message stream events as global-scoped skips', () => {
        expect(isGlobalScopedMessageStreamEvent('global', 'message-received')).toBe(true)
        expect(isGlobalScopedMessageStreamEvent('global', 'messages-consumed')).toBe(true)
        expect(isGlobalScopedMessageStreamEvent('global', 'message-cancelled')).toBe(true)
        expect(isGlobalScopedMessageStreamEvent('global', 'scheduled-matured')).toBe(true)
    })

    it('does not skip session lifecycle events on the global connection', () => {
        expect(isGlobalScopedMessageStreamEvent('global', 'session-updated')).toBe(false)
        expect(isGlobalScopedMessageStreamEvent('global', 'session-added')).toBe(false)
        expect(isGlobalScopedMessageStreamEvent('global', 'session-removed')).toBe(false)
    })

    it('processes message stream events on full-scoped connections', () => {
        expect(isGlobalScopedMessageStreamEvent('full', 'message-received')).toBe(false)
    })
})

describe('isToastInActiveWorkspaceScope', () => {
    const roots = ['/home/alice/dugong']

    it('drops a toast for work owned by somebody else', () => {
        expect(isToastInActiveWorkspaceScope(['/home/bob/dugong'], roots)).toBe(false)
    })

    it('keeps a toast for the selected user, matching either the repo or its worktree', () => {
        expect(isToastInActiveWorkspaceScope(['/home/alice/dugong/web'], roots)).toBe(true)
        expect(isToastInActiveWorkspaceScope(
            ['/home/alice/dugong-worktrees/0903', '/home/alice/dugong'],
            roots
        )).toBe(true)
    })

    it('keeps every toast when nobody is filtering', () => {
        expect(isToastInActiveWorkspaceScope(['/home/bob/dugong'], null)).toBe(true)
    })

    it('keeps a toast from a hub too old to send paths', () => {
        expect(isToastInActiveWorkspaceScope(undefined, roots)).toBe(true)
        expect(isToastInActiveWorkspaceScope([], roots)).toBe(true)
    })
})

describe('isMachineKeepAliveOnly', () => {
    const machine = {
        id: 'm1',
        namespace: 'default',
        seq: 1,
        createdAt: 1,
        updatedAt: 10,
        active: true,
        activeAt: 10,
        metadata: null,
        metadataVersion: 1,
        runnerState: null,
        runnerStateVersion: 1,
        health: null
    }

    it('ignores keep-alive timestamps', () => {
        expect(isMachineKeepAliveOnly(machine, { ...machine, activeAt: 30, updatedAt: 30 })).toBe(true)
    })

    it('sees any other change', () => {
        expect(isMachineKeepAliveOnly(machine, { ...machine, activeAt: 30, runnerStateVersion: 2 })).toBe(false)
    })
})

describe('isRenderIrrelevantPatch', () => {
    it('treats a keep-alive that only moves activeAt as irrelevant', () => {
        const current = makeSummary({ activeAt: 1_000 })
        const next = makeSummary({ activeAt: 11_000 })

        expect(isRenderIrrelevantPatch(current, next)).toBe(true)
    })

    it('treats an identical summary as irrelevant', () => {
        expect(isRenderIrrelevantPatch(makeSummary(), makeSummary())).toBe(true)
    })

    it.each([
        ['active', { active: false }],
        ['thinking', { thinking: true }],
        ['updatedAt', { updatedAt: 9_999 }],
        ['backgroundTaskCount', { backgroundTaskCount: 3 }],
        ['model', { model: 'opus' }],
        ['modelReasoningEffort', { modelReasoningEffort: 'high' }],
        ['effort', { effort: 'medium' }],
        ['pendingRequestsCount', { pendingRequestsCount: 2 }],
        ['metadata.path', { metadata: { path: '/other', name: undefined } }],
        ['metadata.flavor', { metadata: { path: '/tmp', flavor: 'claude' as const } }],
        ['metadata.machineId', { metadata: { path: '/tmp', machineId: 'Teemo' } }],
        ['metadata.worktree.branch', {
            metadata: {
                path: '/tmp',
                worktree: {
                    basePath: '/tmp',
                    branch: 'feat/x',
                    name: 'x',
                    worktreePath: '/tmp/x'
                }
            }
        }]
    ] as Array<[string, Partial<SessionSummary>]>)('reports %s changes as relevant', (_field, change) => {
        const current = makeSummary()
        const next = makeSummary({ ...change, activeAt: 11_000 })

        expect(isRenderIrrelevantPatch(current, next)).toBe(false)
    })
})

describe('isRenderIrrelevantSessionPatch', () => {
    const session = {
        id: 'session-1',
        active: true,
        thinking: false,
        activeAt: 1_000,
        updatedAt: 2_000,
        model: 'opus',
        effort: null,
        permissionMode: 'default',
        serviceTier: null
    } as unknown as Session

    it('treats a sub-minute activeAt keep-alive as irrelevant', () => {
        // Relative age stays in the `just now` bucket until 60s; accepting
        // every ~10s heartbeat would thrash the full chat tree for no visible change.
        expect(isRenderIrrelevantSessionPatch(session, {
            active: true,
            thinking: false,
            activeAt: 11_000,
            model: 'opus',
            effort: null,
            permissionMode: 'default',
            serviceTier: null
        })).toBe(true)
    })

    it('treats an activeAt move of at least one minute as render-relevant', () => {
        // Live sessions need the cached stamp to advance so the header does
        // not flip from `just now` to `1m ago` while keep-alives continue.
        expect(isRenderIrrelevantSessionPatch(session, {
            active: true,
            thinking: false,
            activeAt: 1_000 + 60_000,
            model: 'opus',
            effort: null,
            permissionMode: 'default',
            serviceTier: null
        })).toBe(false)
    })

    it('reports a changed field as relevant even alongside a new activeAt', () => {
        expect(isRenderIrrelevantSessionPatch(session, {
            thinking: true,
            activeAt: 11_000
        })).toBe(false)
    })

    it('reports a field the session does not carry yet as relevant', () => {
        // scratchlistUpdatedAt is absent from the cached session, so the patch
        // genuinely adds information and must not be dropped.
        expect(isRenderIrrelevantSessionPatch(session, {
            activeAt: 11_000,
            scratchlistUpdatedAt: 5_000
        })).toBe(false)
    })

    it('treats an empty patch as irrelevant', () => {
        expect(isRenderIrrelevantSessionPatch(session, {})).toBe(true)
    })
})

describe('applySessionDetailPatch (PR #897 review, Copilot keep-alive)', () => {
    const session = {
        id: 'session-1',
        active: true,
        thinking: false,
        activeAt: 1_000,
        updatedAt: 2_000,
        model: 'gpt-5',
        effort: null,
        permissionMode: 'default',
        collaborationMode: undefined,
        copilotAgentMode: 'interactive',
        serviceTier: null,
        metadataVersion: 1,
        agentStateVersion: 1,
        todosUpdatedAt: 0,
        teamStateUpdatedAt: 0
    } as unknown as Session

    it('applies a copilotAgentMode keep-alive change to the detail session', () => {
        // Hub emits copilotAgentMode from markSessionActive keep-alives. The
        // field-by-field mapper must copy it — otherwise detailPatched=true
        // suppresses invalidation and SessionChat keeps the stale mode.
        const next = applySessionDetailPatch(session, {
            active: true,
            thinking: false,
            activeAt: 11_000,
            copilotAgentMode: 'plan'
        })
        expect(next).not.toBeNull()
        expect(next?.copilotAgentMode).toBe('plan')
        expect(next?.activeAt).toBe(11_000)
    })

    it('returns null for a keep-alive that only repeats the current Copilot mode', () => {
        expect(applySessionDetailPatch(session, {
            active: true,
            thinking: false,
            activeAt: 11_000,
            copilotAgentMode: 'interactive'
        })).toBeNull()
    })

    it('applies the mode the agent process is actually running under', () => {
        // Without this the composer and every permission request keep showing
        // the chosen mode as live, which is the whole reason the hub reports
        // the running one separately.
        const next = applySessionDetailPatch(session, {
            active: true,
            thinking: true,
            permissionMode: 'auto',
            activePermissionMode: 'default'
        })
        expect(next?.permissionMode).toBe('auto')
        expect(next?.activePermissionMode).toBe('default')
    })

    it('clears the running mode when the hub says the process is gone', () => {
        // The hub says it with null; ignoring that would leave the UI warning
        // about a switch queued behind a turn that ended.
        const running = { ...session, activePermissionMode: 'default' } as unknown as Session
        const next = applySessionDetailPatch(running, { active: false, activePermissionMode: null })
        expect(next?.activePermissionMode).toBeUndefined()
    })

    it('applies, deduplicates, and clears usageLimitContinue and queuePause patches', () => {
        const scheduled = applySessionDetailPatch(session, {
            usageLimitContinue: { resetsAt: 1_770_000_300_000, rateLimitType: 'five_hour' },
            queuePause: { reason: 'failed', pausedAt: 1_770_000_000_000, pausedAtSeq: 8 }
        })
        expect(scheduled?.usageLimitContinue).toEqual({ resetsAt: 1_770_000_300_000, rateLimitType: 'five_hour' })
        expect(scheduled?.queuePause).toEqual({ reason: 'failed', pausedAt: 1_770_000_000_000, pausedAtSeq: 8 })

        // Identical values should keep object identity (no redundant re-render).
        expect(applySessionDetailPatch(scheduled!, {
            usageLimitContinue: { resetsAt: 1_770_000_300_000, rateLimitType: 'five_hour' },
            queuePause: { reason: 'failed', pausedAt: 1_770_000_000_000, pausedAtSeq: 8 }
        })).toBeNull()

        // Explicit null clears both fields.
        const cleared = applySessionDetailPatch(scheduled!, {
            usageLimitContinue: null,
            queuePause: null
        })
        expect(cleared?.usageLimitContinue).toBeNull()
        expect(cleared?.queuePause).toBeNull()
    })
})

describe('task-updated SSE sync and reconnect resync', () => {
    beforeEach(() => {
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })

    afterEach(() => {
        vi.unstubAllGlobals()
    })

    it('resyncs tasks and bug reports alongside sessions on non-resumed SSE reconnects', () => {
        expect(SSE_RECONNECT_INVALIDATION_KEYS).toContainEqual(queryKeys.sessions)
        expect(SSE_RECONNECT_INVALIDATION_KEYS).toContainEqual(['session'])
        expect(SSE_RECONNECT_INVALIDATION_KEYS).toContainEqual(queryKeys.tasks)
        expect(SSE_RECONNECT_INVALIDATION_KEYS).toContainEqual(queryKeys.bugReports)
    })

    it('invalidates bug-report queries without touching tasks on bug-reports-updated SSE events', () => {
        vi.useFakeTimers()
        setActiveWorkspaceUserId('u-alice')
        try {
            const queryClient = new QueryClient()
            const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
            const { unmount } = renderUseSSE({ queryClient })
            const source = FakeEventSource.instances[0]!
            act(() => {
                source.simulateOpen()
                source.simulateMessage({
                    type: 'bug-reports-updated',
                    namespace: 'default',
                    reportId: 'rep-2',
                    reporterId: 'u-alice'
                })
                vi.advanceTimersByTime(32)
            })
            expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.bugReports })
            expect(invalidate).not.toHaveBeenCalledWith({ queryKey: queryKeys.tasks })
            unmount()
        } finally {
            vi.useRealTimers()
            setActiveWorkspaceUserId(null)
        }
    })

    it('patches cached task lists immediately on task-updated move and delete events', () => {
        const queryClient = new QueryClient()
        const listKey = queryKeys.taskList('all:any:archived:everyone')
        const baseTask: Task = {
            id: 'task-live-1',
            namespace: 'default',
            title: 'Live card',
            prompt: 'Check real-time sidebar updates',
            column: 'review',
            machineId: 'm1',
            workdir: '/repo',
            isolation: 'worktree',
            worktreeName: null,
            baseRef: 'main',
            branch: null,
            worktreePath: null,
            spawn: { flavor: 'claude', permissionMode: 'default' },
            currentSessionId: 'sess-1',
            lastRunId: null,
            lastRunStatus: null,
            lastError: null,
            pullRequest: null,
            archivedAt: null,
            createdAt: 1,
            updatedAt: 10,
            seq: 1
        }
        queryClient.setQueryData<TaskListResponse>(listKey, {
            tasks: [baseTask],
            counts: { review: 1 }
        })

        const { unmount } = renderUseSSE({ queryClient })
        const source = FakeEventSource.instances[0]!
        act(() => {
            source.simulateOpen()
            source.simulateMessage({
                type: 'task-updated',
                taskId: baseTask.id,
                namespace: 'default',
                data: { ...baseTask, column: 'running', updatedAt: 20, seq: 2 }
            })
        })

        expect(queryClient.getQueryData<TaskListResponse>(listKey)?.tasks[0]?.column).toBe('running')
        expect(queryClient.getQueryData<TaskListResponse>(listKey)?.counts).toEqual({ review: 0, running: 1 })

        act(() => {
            source.simulateMessage({
                type: 'task-updated',
                taskId: baseTask.id,
                namespace: 'default',
                data: null
            })
        })

        expect(queryClient.getQueryData<TaskListResponse>(listKey)?.tasks).toEqual([])
        expect(queryClient.getQueryData<TaskListResponse>(listKey)?.counts).toEqual({ review: 0, running: 0 })
        unmount()
    })

    it('patches and invalidates usageQuotas on usage-muted-sign-ins-updated SSE events', () => {
        const queryClient = new QueryClient()
        queryClient.setQueryData(queryKeys.usageQuotas, {
            machines: [],
            mutedSignIns: [],
            updatedAt: 100
        })
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries')

        const { unmount } = renderUseSSE({ queryClient })
        const source = FakeEventSource.instances[0]!
        act(() => {
            source.simulateOpen()
            source.simulateMessage({
                type: 'usage-muted-sign-ins-updated',
                namespace: 'default',
                mutedSignIns: ['m1:claude']
            })
        })

        expect(queryClient.getQueryData<{ mutedSignIns: string[] }>(queryKeys.usageQuotas)?.mutedSignIns).toEqual(['m1:claude'])
        expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.usageQuotas })
        unmount()
    })

    it('invalidates taskQueuePulse on non-keep-alive machine-updated events without firing on keep-alive ticks', () => {
        vi.useFakeTimers()
        try {
            const queryClient = new QueryClient()
            const machine = {
                id: 'm1',
                namespace: 'default',
                seq: 1,
                createdAt: 100,
                updatedAt: 100,
                active: true,
                activeAt: 100,
                metadata: { host: 'box-1', platform: 'linux', happyCliVersion: '0.1.0' },
                metadataVersion: 1,
                runnerState: null,
                runnerStateVersion: 0
            }
            queryClient.setQueryData(queryKeys.machines, { machines: [machine] })
            const invalidate = vi.spyOn(queryClient, 'invalidateQueries')

            const { unmount } = renderUseSSE({ queryClient })
            const source = FakeEventSource.instances[0]!
            act(() => {
                source.simulateOpen()
                // Keep-alive-only machine update should NOT invalidate queue pulse.
                source.simulateMessage({
                    type: 'machine-updated',
                    machineId: 'm1',
                    data: { ...machine, activeAt: 200, updatedAt: 200 }
                })
                vi.advanceTimersByTime(50)
            })
            expect(invalidate).not.toHaveBeenCalledWith({ queryKey: queryKeys.taskQueuePulseAll })

            act(() => {
                // Machine going offline MUST invalidate queue pulse.
                source.simulateMessage({
                    type: 'machine-updated',
                    machineId: 'm1',
                    data: { ...machine, active: false, activeAt: 300, updatedAt: 300 }
                })
                vi.advanceTimersByTime(50)
            })
            expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.taskQueuePulseAll })
            unmount()
        } finally {
            vi.useRealTimers()
        }
    })
})
