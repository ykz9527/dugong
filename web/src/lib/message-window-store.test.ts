import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage, MessagesResponse } from '@/types/api'
import {
    HISTORY_WINDOW_SIZE,
    VISIBLE_WINDOW_SIZE,
    activateMessageWindow,
    appendOptimisticMessage,
    clearMessageWindow,
    fetchOlderMessages,
    getMessageWindowState,
    getQueuedReconcileCandidateLocalIds,
    ingestIncomingMessages,
    loadTurnWindow,
    markMessagesConsumed,
    reconcileQueuedLocalIds,
    removeOptimisticMessage,
    setMessageViewMode,
    syncTailMessages,
    updateMessageStatus,
} from '@/lib/message-window-store'

const touchedSessions = new Set<string>()

function sessionId(name: string): string {
    const id = `message-window-v2-${name}`
    touchedSessions.add(id)
    return id
}

function makeUserMessage(props: {
    id: string
    seq?: number | null
    localId?: string | null
    createdAt?: number
    invokedAt?: number | null
    status?: DecryptedMessage['status']
    scheduledAt?: number | null
}): DecryptedMessage {
    return {
        id: props.id,
        seq: props.seq ?? null,
        localId: props.localId ?? null,
        content: {
            role: 'user',
            content: { type: 'text', text: props.id }
        },
        createdAt: props.createdAt ?? 1_000,
        invokedAt: props.invokedAt,
        scheduledAt: props.scheduledAt,
        status: props.status,
        originalText: props.id
    } as DecryptedMessage
}

function makeAgentMessage(props: {
    id: string
    seq: number
    at: number
    invokedAt?: number | null
}): DecryptedMessage {
    return {
        id: props.id,
        seq: props.seq,
        localId: null,
        content: {
            role: 'agent',
            content: {
                type: 'codex',
                data: { type: 'message', message: props.id }
            }
        },
        createdAt: props.at,
        invokedAt: props.invokedAt !== undefined ? props.invokedAt : props.at
    } as DecryptedMessage
}

function makeHiddenAgentMessage(props: { id: string; seq: number; at: number }): DecryptedMessage {
    return {
        id: props.id,
        seq: props.seq,
        localId: null,
        content: {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'system', isMeta: true }
            }
        },
        createdAt: props.at,
        invokedAt: props.at
    } as DecryptedMessage
}

function makeReasoningMessage(id: string, streamId: string, seq: number, at: number, live = true): DecryptedMessage {
    return {
        id,
        seq,
        localId: null,
        content: {
            role: 'agent',
            content: {
                type: 'codex',
                data: { type: 'reasoning', message: id, id: streamId, ...(live ? { live: true } : {}) }
            }
        },
        createdAt: at,
        invokedAt: at
    } as DecryptedMessage
}

function makeAgentRunMessage(id: string, seq: number, at: number): DecryptedMessage {
    return {
        id,
        seq,
        localId: null,
        content: {
            role: 'agent',
            content: {
                type: 'codex',
                data: {
                    type: 'agent-run-update',
                    cardId: 'card-1',
                    agentId: 'agent-1',
                    status: 'running',
                    activity: id
                }
            }
        },
        createdAt: at,
        invokedAt: at
    } as DecryptedMessage
}

function latestResponse(
    messages: DecryptedMessage[],
    options: {
        epoch?: number
        hasMore?: boolean
        reset?: boolean
        nextBeforeAt?: number | null
        nextBeforeSeq?: number | null
        snapshotHeadAt?: number | null
        snapshotHeadSeq?: number | null
    } = {}
): MessagesResponse {
    const newest = [...messages]
        .filter((message) => typeof message.seq === 'number')
        .sort((left, right) => (left.invokedAt ?? left.createdAt) - (right.invokedAt ?? right.createdAt))
        .at(-1)
    return {
        messages,
        page: {
            direction: 'latest',
            limit: 200,
            epoch: options.epoch ?? 0,
            reset: options.reset ?? false,
            nextBeforeAt: options.nextBeforeAt ?? null,
            nextBeforeSeq: options.nextBeforeSeq ?? null,
            nextAfterAt: null,
            nextAfterSeq: null,
            snapshotHeadAt: options.snapshotHeadAt
                ?? (newest ? newest.invokedAt ?? newest.createdAt : null),
            snapshotHeadSeq: options.snapshotHeadSeq
                ?? (typeof newest?.seq === 'number' ? newest.seq : null),
            hasMore: options.hasMore ?? false
        }
    }
}

function afterResponse(
    messages: DecryptedMessage[],
    options: {
        epoch?: number
        hasMore?: boolean
        nextAfterAt: number
        nextAfterSeq: number
        snapshotHeadAt: number
        snapshotHeadSeq: number
    }
): MessagesResponse {
    return {
        messages,
        page: {
            direction: 'after',
            limit: 200,
            epoch: options.epoch ?? 0,
            reset: false,
            nextBeforeAt: null,
            nextBeforeSeq: null,
            nextAfterAt: options.nextAfterAt,
            nextAfterSeq: options.nextAfterSeq,
            snapshotHeadAt: options.snapshotHeadAt,
            snapshotHeadSeq: options.snapshotHeadSeq,
            hasMore: options.hasMore ?? false
        }
    }
}

function beforeResponse(
    messages: DecryptedMessage[],
    options: {
        epoch?: number
        hasMore?: boolean
        nextBeforeAt: number | null
        nextBeforeSeq: number | null
    }
): MessagesResponse {
    return {
        messages,
        page: {
            direction: 'before',
            limit: 200,
            epoch: options.epoch ?? 0,
            reset: false,
            nextBeforeAt: options.nextBeforeAt,
            nextBeforeSeq: options.nextBeforeSeq,
            nextAfterAt: null,
            nextAfterSeq: null,
            snapshotHeadAt: null,
            snapshotHeadSeq: null,
            hasMore: options.hasMore ?? false
        }
    }
}

function createApi(getMessages: ApiClient['getMessages']): ApiClient {
    return { getMessages } as ApiClient
}

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise
        reject = rejectPromise
    })
    return { promise, resolve, reject }
}

afterEach(() => {
    for (const id of touchedSessions) {
        clearMessageWindow(id)
    }
    touchedSessions.clear()
    sessionStorage.clear()
    vi.restoreAllMocks()
})

describe('message tail synchronization', () => {
    it('renders a persisted window immediately, then requests the latest tail on re-entry', async () => {
        const id = sessionId('reentry')
        const cached = makeAgentMessage({ id: 'cached', seq: 40, at: 40_000 })
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [cached],
            hasMore: true,
            oldestPositionAt: 40_000,
            oldestPositionSeq: 40,
            newestPositionAt: 40_000,
            newestPositionSeq: 40,
            epoch: 3
        }))

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['cached'])
        setMessageViewMode(id, 'history')
        activateMessageWindow(id)
        expect(getMessageWindowState(id).viewMode).toBe('tail')

        const latest = makeAgentMessage({ id: 'latest', seq: 2_040, at: 2_040_000 })
        const getMessages = vi.fn(async () => latestResponse([latest], {
            epoch: 3,
            hasMore: true,
            nextBeforeAt: 1_841_000,
            nextBeforeSeq: 1_841
        }))
        await syncTailMessages(createApi(getMessages), id)

        expect(getMessages).toHaveBeenCalledWith(id, { limit: 30 })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['latest'])
        expect(getMessageWindowState(id).hasMore).toBe(true)
        expect('pending' in getMessageWindowState(id)).toBe(false)
    })

    it('opens on the newest 30 rows, desktop and phone alike', async () => {
        // Enough to clear a tool-heavy final turn; older rows page in behind it.
        for (const narrow of [false, true]) {
            const id = sessionId(`first-page-${narrow}`)
            vi.stubGlobal('matchMedia', (query: string) => ({ matches: narrow && query === '(max-width: 640px)' }))
            try {
                const latest = makeAgentMessage({ id: 'latest', seq: 60, at: 60_000 })
                const getMessages = vi.fn(async () => latestResponse([latest], { hasMore: true, nextBeforeAt: 59_000, nextBeforeSeq: 59 }))
                await syncTailMessages(createApi(getMessages), id)

                expect(getMessages).toHaveBeenCalledWith(id, { limit: 30 })
                expect(getMessageWindowState(id).hasMore).toBe(true)
            } finally {
                vi.unstubAllGlobals()
            }
        }
    })

    it('preserves queued rows while replacing stale server rows on re-entry', async () => {
        const id = sessionId('reentry-queued')
        const cached = makeAgentMessage({ id: 'cached', seq: 40, at: 4_000 })
        const queued = makeUserMessage({
            id: 'local-1',
            localId: 'local-1',
            createdAt: 4_100,
            invokedAt: null,
            status: 'queued'
        })
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [cached, queued],
            hasMore: true,
            oldestPositionAt: 4_000,
            oldestPositionSeq: 40,
            newestPositionAt: 4_000,
            newestPositionSeq: 40,
            epoch: 3
        }))

        activateMessageWindow(id)
        const latest = makeAgentMessage({ id: 'latest', seq: 2_000, at: 200_000 })
        const getMessages = vi.fn(async () => latestResponse([latest], { epoch: 3 }))
        await syncTailMessages(createApi(getMessages), id)

        expect(getMessages).toHaveBeenCalledWith(id, { limit: 30 })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'local-1',
            'latest'
        ])
        expect(getMessageWindowState(id).messages).toContainEqual(expect.objectContaining({
            id: 'local-1',
            status: 'queued'
        }))
    })

    it('keeps incremental synchronization for non-activation refreshes', async () => {
        const id = sessionId('incremental-refresh')
        const cached = makeAgentMessage({ id: 'cached', seq: 40, at: 40_000 })
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [cached],
            hasMore: true,
            oldestPositionAt: 40_000,
            oldestPositionSeq: 40,
            newestPositionAt: 40_000,
            newestPositionSeq: 40,
            epoch: 3
        }))

        const latest = makeAgentMessage({ id: 'latest', seq: 41, at: 41_000 })
        const getMessages = vi.fn(async () => afterResponse([latest], {
            epoch: 3,
            nextAfterAt: 41_000,
            nextAfterSeq: 41,
            snapshotHeadAt: 41_000,
            snapshotHeadSeq: 41
        }))
        await syncTailMessages(createApi(getMessages), id)

        expect(getMessages).toHaveBeenCalledWith(id, {
            afterAt: 40_000,
            afterSeq: 40,
            untilAt: null,
            untilSeq: null,
            epoch: 3,
            limit: 200
        })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'cached',
            'latest'
        ])
    })

    it('preserves SSE rows that arrive while the latest snapshot is in flight', async () => {
        const id = sessionId('latest-sse-race')
        const response = deferred<MessagesResponse>()
        const getMessages = vi.fn(async () => await response.promise)
        const syncing = syncTailMessages(createApi(getMessages), id)

        ingestIncomingMessages(id, [
            makeAgentMessage({ id: 'concurrent', seq: 2, at: 2_000 })
        ])
        response.resolve(latestResponse([
            makeAgentMessage({ id: 'snapshot', seq: 1, at: 1_000 })
        ], { epoch: 1 }))
        await syncing

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'snapshot',
            'concurrent'
        ])
        expect(getMessageWindowState(id).newestSeq).toBe(2)
    })

    it('reconciles an optimistic send echoed by an in-flight latest response', async () => {
        const id = sessionId('latest-optimistic-echo')
        const response = deferred<MessagesResponse>()
        const syncing = syncTailMessages(createApi(vi.fn(async () => await response.promise)), id)
        appendOptimisticMessage(id, makeUserMessage({
            id: 'local-1',
            localId: 'local-1',
            createdAt: 1_000,
            invokedAt: null,
            status: 'sending'
        }))

        response.resolve(latestResponse([
            makeUserMessage({
                id: 'server-1',
                seq: 1,
                localId: 'local-1',
                createdAt: 1_000,
                invokedAt: null
            })
        ], { epoch: 1 }))
        await syncing

        expect(getMessageWindowState(id).messages).toEqual([
            expect.objectContaining({
                id: 'server-1',
                localId: 'local-1',
                status: 'sending'
            })
        ])
    })

    it('uses the oldest retained row after a latest and SSE merge trims the window', async () => {
        const id = sessionId('latest-sse-trim-cursor')
        const response = deferred<MessagesResponse>()
        const getMessages = vi.fn()
            .mockImplementationOnce(async () => await response.promise)
            .mockResolvedValueOnce(beforeResponse([], {
                epoch: 1,
                hasMore: false,
                nextBeforeAt: null,
                nextBeforeSeq: null
            }))
        const api = createApi(getMessages)
        const syncing = syncTailMessages(api, id)

        ingestIncomingMessages(id, Array.from({ length: 450 }, (_, index) => {
            const seq = index + 201
            return makeAgentMessage({ id: `concurrent-${seq}`, seq, at: seq })
        }))
        response.resolve(latestResponse(
            Array.from({ length: 200 }, (_, index) => {
                const seq = index + 1
                return makeAgentMessage({ id: `snapshot-${seq}`, seq, at: seq })
            }),
            {
                epoch: 1,
                hasMore: false,
                nextBeforeAt: 1,
                nextBeforeSeq: 1
            }
        ))
        await syncing

        await fetchOlderMessages(api, id)

        expect(getMessages.mock.calls[1]?.[1]).toEqual({
            beforeAt: 251,
            beforeSeq: 251,
            limit: 200
        })
    })

    it('commits each forward page before the next page resolves', async () => {
        const id = sessionId('page-commit')
        const initial = makeAgentMessage({ id: 'initial', seq: 1, at: 1_000 })
        const firstDelta = makeAgentMessage({ id: 'delta-1', seq: 2, at: 2_000 })
        const secondDelta = makeAgentMessage({ id: 'delta-2', seq: 3, at: 3_000 })
        const secondPage = deferred<MessagesResponse>()
        let call = 0
        const getMessages = vi.fn(async () => {
            call += 1
            if (call === 1) return latestResponse([initial], { epoch: 1 })
            if (call === 2) {
                return afterResponse([firstDelta], {
                    epoch: 1,
                    nextAfterAt: 2_000,
                    nextAfterSeq: 2,
                    snapshotHeadAt: 3_000,
                    snapshotHeadSeq: 3,
                    hasMore: true
                })
            }
            return await secondPage.promise
        })
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        const syncing = syncTailMessages(api, id)
        await vi.waitFor(() => {
            expect(getMessageWindowState(id).messages.map((message) => message.id)).toContain('delta-1')
            expect(getMessages).toHaveBeenCalledTimes(3)
        })
        expect(getMessageWindowState(id).isSyncingTail).toBe(true)

        secondPage.resolve(afterResponse([secondDelta], {
            epoch: 1,
            nextAfterAt: 3_000,
            nextAfterSeq: 3,
            snapshotHeadAt: 3_000,
            snapshotHeadSeq: 3
        }))
        await syncing

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'initial',
            'delta-1',
            'delta-2'
        ])
    })

    it('keeps the newest SSE cursor when a forward page finishes behind it', async () => {
        const id = sessionId('forward-sse-cursor')
        const initial = makeAgentMessage({ id: 'initial', seq: 10, at: 1_000 })
        const stalePage = deferred<MessagesResponse>()
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([initial], { epoch: 5 }))
            .mockImplementationOnce(async () => await stalePage.promise)
            .mockResolvedValueOnce(afterResponse([], {
                epoch: 5,
                nextAfterAt: 1_200,
                nextAfterSeq: 12,
                snapshotHeadAt: 1_200,
                snapshotHeadSeq: 12
            }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        const syncing = syncTailMessages(api, id)
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(2))
        ingestIncomingMessages(id, [
            makeAgentMessage({ id: 'concurrent', seq: 12, at: 1_200 })
        ])
        stalePage.resolve(afterResponse([
            makeAgentMessage({ id: 'page', seq: 11, at: 1_100 })
        ], {
            epoch: 5,
            nextAfterAt: 1_100,
            nextAfterSeq: 11,
            snapshotHeadAt: 1_100,
            snapshotHeadSeq: 11
        }))
        await syncing

        await syncTailMessages(api, id)

        expect(getMessages.mock.calls[2]?.[1]).toEqual({
            afterAt: 1_200,
            afterSeq: 12,
            untilAt: null,
            untilSeq: null,
            epoch: 5,
            limit: 200
        })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'initial',
            'page',
            'concurrent'
        ])
    })

    it('invalidates an in-flight incremental request when re-entry prioritizes latest', async () => {
        const id = sessionId('reentry-in-flight')
        const cached = makeAgentMessage({ id: 'cached', seq: 40, at: 40_000 })
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [cached],
            hasMore: true,
            oldestPositionAt: 40_000,
            oldestPositionSeq: 40,
            newestPositionAt: 40_000,
            newestPositionSeq: 40,
            epoch: 3
        }))

        const staleResponse = deferred<MessagesResponse>()
        const latest = makeAgentMessage({ id: 'latest', seq: 2_040, at: 2_040_000 })
        const getMessages = vi.fn()
            .mockImplementationOnce(async () => await staleResponse.promise)
            .mockResolvedValueOnce(latestResponse([latest], { epoch: 3 }))
        const api = createApi(getMessages)
        const initialSync = syncTailMessages(api, id)
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(1))

        activateMessageWindow(id)
        const reentrySync = syncTailMessages(api, id)
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(2))
        expect(getMessages.mock.calls[1]?.[1]).toEqual({ limit: 30 })
        staleResponse.resolve(afterResponse([
            makeAgentMessage({ id: 'stale-page', seq: 41, at: 41_000 })
        ], {
            epoch: 3,
            nextAfterAt: 41_000,
            nextAfterSeq: 41,
            snapshotHeadAt: 2_040_000,
            snapshotHeadSeq: 2_040,
            hasMore: true
        }))

        await initialSync
        await reentrySync

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['latest'])
    })

    it('deduplicates SSE and REST delivery while preserving the authoritative invocation timestamp', async () => {
        const id = sessionId('dedupe')
        const initial = makeAgentMessage({ id: 'initial', seq: 1, at: 1_000 })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([initial], { epoch: 2 }))
            .mockResolvedValueOnce(afterResponse([
                makeAgentMessage({ id: 'same', seq: 2, at: 1_500, invokedAt: null })
            ], {
                epoch: 2,
                nextAfterAt: 2_000,
                nextAfterSeq: 2,
                snapshotHeadAt: 2_000,
                snapshotHeadSeq: 2
            }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        ingestIncomingMessages(id, [makeAgentMessage({ id: 'same', seq: 2, at: 1_500, invokedAt: 2_000 })])
        await syncTailMessages(api, id)

        const matches = getMessageWindowState(id).messages.filter((message) => message.id === 'same')
        expect(matches).toHaveLength(1)
        expect(matches[0]?.invokedAt).toBe(2_000)
    })

    it('does not advance the tail cursor from an out-of-band consumed update', async () => {
        const id = sessionId('consumed-cursor-gap')
        const queued = makeUserMessage({
            id: 'queued',
            seq: 1,
            localId: 'local-1',
            createdAt: 1_000,
            invokedAt: null,
            status: 'queued'
        })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([queued], { epoch: 1 }))
            .mockResolvedValueOnce(afterResponse([
                makeAgentMessage({ id: 'missed', seq: 2, at: 2_000 })
            ], {
                epoch: 1,
                nextAfterAt: 3_000,
                nextAfterSeq: 1,
                snapshotHeadAt: 3_000,
                snapshotHeadSeq: 1
            }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        markMessagesConsumed(id, ['local-1'], 3_000)
        await syncTailMessages(api, id)

        expect(getMessages.mock.calls[1]?.[1]).toEqual({
            afterAt: 1_000,
            afterSeq: 1,
            untilAt: null,
            untilSeq: null,
            epoch: 1,
            limit: 200
        })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'missed',
            'queued'
        ])
    })

    it('runs a guaranteed trailing request after an in-flight synchronization', async () => {
        const id = sessionId('trailing')
        const firstRequest = deferred<MessagesResponse>()
        const secondRequest = deferred<MessagesResponse>()
        const getMessages = vi.fn()
            .mockImplementationOnce(async () => await firstRequest.promise)
            .mockImplementationOnce(async () => await secondRequest.promise)
        const api = createApi(getMessages)

        const first = syncTailMessages(api, id)
        const trailing = syncTailMessages(api, id, { ensureAfterCurrent: true })
        expect(getMessages).toHaveBeenCalledTimes(1)

        firstRequest.resolve(latestResponse([
            makeAgentMessage({ id: 'first', seq: 1, at: 1_000 })
        ], { epoch: 1 }))
        await first
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(2))

        let trailingResolved = false
        void trailing.then(() => {
            trailingResolved = true
        })
        await Promise.resolve()
        expect(trailingResolved).toBe(false)

        secondRequest.resolve(afterResponse([], {
            epoch: 1,
            nextAfterAt: 1_000,
            nextAfterSeq: 1,
            snapshotHeadAt: 1_000,
            snapshotHeadSeq: 1
        }))
        await trailing
        expect(trailingResolved).toBe(true)
    })

    it('replaces stale server rows on epoch reset and preserves a not-yet-echoed optimistic send', async () => {
        const id = sessionId('epoch-reset')
        const old = makeAgentMessage({ id: 'old', seq: 1, at: 1_000 })
        const fresh = makeAgentMessage({ id: 'fresh', seq: 2, at: 2_000 })
        const optimistic = makeUserMessage({
            id: 'local-1',
            localId: 'local-1',
            createdAt: 1_500,
            invokedAt: null,
            status: 'sending'
        })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([old], { epoch: 1 }))
            .mockResolvedValueOnce(latestResponse([fresh], { epoch: 2, reset: true }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)
        appendOptimisticMessage(id, optimistic)

        await syncTailMessages(api, id)

        const state = getMessageWindowState(id)
        expect(state.messages.map((message) => message.id)).toEqual(['local-1', 'fresh'])
        expect(state.epoch).toBe(2)
    })

    it('preserves concurrent SSE and optimistic rows while applying an epoch reset', async () => {
        const id = sessionId('epoch-reset-sse-race')
        const old = makeAgentMessage({ id: 'old', seq: 1, at: 1_000 })
        const reset = deferred<MessagesResponse>()
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([old], { epoch: 1 }))
            .mockImplementationOnce(async () => await reset.promise)
        const api = createApi(getMessages)
        await syncTailMessages(api, id)
        appendOptimisticMessage(id, makeUserMessage({
            id: 'local-reset',
            localId: 'local-reset',
            createdAt: 1_500,
            invokedAt: null,
            status: 'sending'
        }))

        const syncing = syncTailMessages(api, id)
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(2))
        ingestIncomingMessages(id, [
            makeAgentMessage({ id: 'concurrent', seq: 3, at: 3_000 })
        ])
        reset.resolve(latestResponse([
            makeAgentMessage({ id: 'fresh', seq: 2, at: 2_000 })
        ], { epoch: 2, reset: true }))
        await syncing

        const state = getMessageWindowState(id)
        expect(state.messages.map((message) => message.id)).toEqual([
            'local-reset',
            'fresh',
            'concurrent'
        ])
        expect(state.epoch).toBe(2)
        expect(state.newestSeq).toBe(3)
    })

    it('removes earlier HTTP pages when the epoch resets later in the same catch-up', async () => {
        const id = sessionId('mid-catch-up-reset')
        const reset = deferred<MessagesResponse>()
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([
                makeAgentMessage({ id: 'initial', seq: 1, at: 1_000 })
            ], { epoch: 1 }))
            .mockResolvedValueOnce(afterResponse([
                makeAgentMessage({ id: 'stale-page', seq: 2, at: 2_000 })
            ], {
                epoch: 1,
                nextAfterAt: 2_000,
                nextAfterSeq: 2,
                snapshotHeadAt: 3_000,
                snapshotHeadSeq: 3,
                hasMore: true
            }))
            .mockImplementationOnce(async () => await reset.promise)
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        const syncing = syncTailMessages(api, id)
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(3))
        ingestIncomingMessages(id, [
            makeAgentMessage({ id: 'concurrent', seq: 11, at: 11_000 })
        ])
        reset.resolve(latestResponse([
            makeAgentMessage({ id: 'fresh', seq: 10, at: 10_000 })
        ], { epoch: 2, reset: true }))
        await syncing

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'fresh',
            'concurrent'
        ])
        expect(getMessageWindowState(id).epoch).toBe(2)
    })

    it('invalidates an old request when the window is cleared and reloaded', async () => {
        const id = sessionId('clear-generation')
        const stale = deferred<MessagesResponse>()
        const getMessages = vi.fn()
            .mockImplementationOnce(async () => await stale.promise)
            .mockResolvedValueOnce(latestResponse([
                makeAgentMessage({ id: 'fresh', seq: 2, at: 2_000 })
            ], { epoch: 0 }))
        const api = createApi(getMessages)

        const oldSync = syncTailMessages(api, id)
        clearMessageWindow(id)
        await syncTailMessages(api, id)
        stale.reject(new Error('stale failure'))
        await oldSync

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['fresh'])
        expect(getMessageWindowState(id).warning).toBeNull()
    })

    it('does not backfill older pages during the latest-tail request', async () => {
        const id = sessionId('no-cold-backfill')
        const traceRows = Array.from({ length: 200 }, (_, index) =>
            makeAgentRunMessage(`trace-${index}`, index + 101, index + 10_000)
        )
        const getMessages = vi.fn(async () => latestResponse(traceRows, {
            epoch: 0,
            hasMore: true,
            nextBeforeAt: 10_000,
            nextBeforeSeq: 101
        }))

        await syncTailMessages(createApi(getMessages), id)

        expect(getMessages).toHaveBeenCalledTimes(1)
        expect(getMessageWindowState(id).hasMore).toBe(true)
    })
})

describe('history view and older pagination', () => {
    it('appends while reading history, then compacts at the tail', () => {
        const id = sessionId('history-unseen')
        const initial = Array.from({ length: VISIBLE_WINDOW_SIZE }, (_, index) =>
            makeAgentMessage({ id: `initial-${index}`, seq: index + 1, at: index + 1 })
        )
        ingestIncomingMessages(id, initial)
        setMessageViewMode(id, 'history')

        ingestIncomingMessages(id, [
            makeAgentMessage({ id: 'new-1', seq: 401, at: 401 }),
            makeAgentMessage({ id: 'new-2', seq: 402, at: 402 })
        ])

        expect(getMessageWindowState(id).viewMode).toBe('history')
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toContain('new-2')

        setMessageViewMode(id, 'tail')
        const state = getMessageWindowState(id)
        expect(state.viewMode).toBe('tail')
        expect(state.messages).toHaveLength(VISIBLE_WINDOW_SIZE)
        expect(state.messages.at(-1)?.id).toBe('new-2')
    })

    it('keeps rows dropped during tail compaction available to older pagination', async () => {
        const id = sessionId('tail-compaction-cursor')
        ingestIncomingMessages(id, Array.from({ length: VISIBLE_WINDOW_SIZE }, (_, index) => {
            const seq = index + 1
            return makeAgentMessage({ id: `initial-${seq}`, seq, at: seq })
        }))
        setMessageViewMode(id, 'history')
        ingestIncomingMessages(id, [
            makeAgentMessage({ id: 'new-401', seq: 401, at: 401 }),
            makeAgentMessage({ id: 'new-402', seq: 402, at: 402 })
        ])

        setMessageViewMode(id, 'tail')
        expect(getMessageWindowState(id).hasMore).toBe(true)

        const getMessages = vi.fn(async () => beforeResponse([
            makeAgentMessage({ id: 'initial-1', seq: 1, at: 1 }),
            makeAgentMessage({ id: 'initial-2', seq: 2, at: 2 })
        ], {
            epoch: 0,
            hasMore: false,
            nextBeforeAt: 1,
            nextBeforeSeq: 1
        }))
        await fetchOlderMessages(createApi(getMessages), id)

        expect(getMessages).toHaveBeenCalledWith(id, {
            beforeAt: 3,
            beforeSeq: 3,
            limit: 200
        })
        expect(getMessageWindowState(id).messages).toHaveLength(VISIBLE_WINDOW_SIZE + 2)
    })

    it('falls back to a latest request after the bounded history window overflows', async () => {
        const id = sessionId('history-overflow')
        const initial = makeAgentMessage({ id: 'initial', seq: 1, at: 1 })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([initial], { epoch: 1 }))
            .mockResolvedValueOnce(latestResponse([
                makeAgentMessage({ id: 'latest', seq: 1_000, at: 1_000 })
            ], { epoch: 1 }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)
        setMessageViewMode(id, 'history')

        ingestIncomingMessages(id, Array.from({ length: HISTORY_WINDOW_SIZE + 10 }, (_, index) =>
            makeAgentMessage({ id: `overflow-${index}`, seq: index + 2, at: index + 2 })
        ))
        expect(getMessageWindowState(id).messages).toHaveLength(HISTORY_WINDOW_SIZE)

        setMessageViewMode(id, 'tail')
        await syncTailMessages(api, id)

        expect(getMessages.mock.calls[1]?.[1]).toEqual({ limit: 30 })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toContain('latest')
    })

    it('loads exactly one raw older page with the paired composite cursor', async () => {
        const id = sessionId('older-page')
        const latest = makeAgentMessage({ id: 'latest', seq: 10, at: 10_000 })
        const older = makeAgentMessage({ id: 'older', seq: 9, at: 9_000 })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([latest], {
                epoch: 4,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            }))
            .mockResolvedValueOnce(beforeResponse([older], {
                epoch: 4,
                hasMore: false,
                nextBeforeAt: 9_000,
                nextBeforeSeq: 9
            }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)
        await fetchOlderMessages(api, id)

        expect(getMessages).toHaveBeenCalledTimes(2)
        expect(getMessages.mock.calls[1]?.[1]).toEqual({
            beforeAt: 10_000,
            beforeSeq: 10,
            limit: 200
        })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['older', 'latest'])
    })

    it('advances the tail revision for live messages but not older-page loads', async () => {
        const id = sessionId('tail-revision')
        const latest = makeAgentMessage({ id: 'latest', seq: 10, at: 10_000 })
        const older = makeAgentMessage({ id: 'older', seq: 9, at: 9_000 })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([latest], {
                epoch: 4,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            }))
            .mockResolvedValueOnce(beforeResponse([older], {
                epoch: 4,
                hasMore: false,
                nextBeforeAt: 9_000,
                nextBeforeSeq: 9
            }))
        const api = createApi(getMessages)

        await syncTailMessages(api, id)
        const afterTailSync = getMessageWindowState(id).tailRevision
        setMessageViewMode(id, 'history')
        await fetchOlderMessages(api, id)

        expect(getMessageWindowState(id).tailRevision).toBe(afterTailSync)

        ingestIncomingMessages(id, [
            makeAgentMessage({ id: 'new-live', seq: 11, at: 11_000 })
        ])

        expect(getMessageWindowState(id).tailRevision).toBe(afterTailSync + 1)
    })

    it('leaves the window unchanged when the final older-page apply check rejects', async () => {
        const id = sessionId('older-page-apply-rejected')
        const latest = makeAgentMessage({ id: 'latest', seq: 10, at: 10_000 })
        const older = makeAgentMessage({ id: 'older', seq: 9, at: 9_000 })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([latest], {
                epoch: 4,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            }))
            .mockResolvedValueOnce(beforeResponse([older], {
                epoch: 4,
                hasMore: false,
                nextBeforeAt: 9_000,
                nextBeforeSeq: 9
            }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)
        const before = getMessageWindowState(id)

        const onBeforeApply = vi.fn(() => false)
        const outcome = await fetchOlderMessages(api, id, { onBeforeApply })

        expect(onBeforeApply).toHaveBeenCalledWith(before.historyVersion + 1)
        expect(outcome).toEqual({ kind: 'stopped', reason: 'invalidated' })
        expect(getMessageWindowState(id)).toMatchObject({
            messages: [latest],
            isLoadingMore: false,
            historyVersion: before.historyVersion
        })
    })

    it('advances through hidden older rows without retaining them in the visible window', async () => {
        const id = sessionId('hidden-older-page')
        const latest = makeAgentMessage({ id: 'latest', seq: 10, at: 10_000 })
        const hidden = makeHiddenAgentMessage({ id: 'hidden', seq: 9, at: 9_000 })
        const older = makeAgentMessage({ id: 'older', seq: 8, at: 8_000 })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([latest], {
                epoch: 4,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            }))
            .mockResolvedValueOnce(beforeResponse([hidden], {
                epoch: 4,
                hasMore: true,
                nextBeforeAt: 9_000,
                nextBeforeSeq: 9
            }))
            .mockResolvedValueOnce(beforeResponse([older], {
                epoch: 4,
                hasMore: false,
                nextBeforeAt: 8_000,
                nextBeforeSeq: 8
            }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        const hiddenOutcome = await fetchOlderMessages(api, id)
        expect(hiddenOutcome).toMatchObject({
            kind: 'applied',
            addedRenderableCount: 0
        })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['latest'])

        const visibleOutcome = await fetchOlderMessages(api, id)
        expect(visibleOutcome).toMatchObject({
            kind: 'applied',
            addedRenderableCount: 1
        })
        expect(getMessages.mock.calls[2]?.[1]).toMatchObject({
            beforeAt: 9_000,
            beforeSeq: 9
        })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['older', 'latest'])
    })

    it('discards an older response invalidated by a concurrent epoch reset', async () => {
        const id = sessionId('older-reset-race')
        const older = deferred<MessagesResponse>()
        const getMessages = vi.fn(async (_sessionId: string, options?: Parameters<ApiClient['getMessages']>[1]) => {
            if (options?.beforeAt !== undefined) {
                return await older.promise
            }
            if (options?.afterAt !== undefined) {
                return latestResponse([
                    makeAgentMessage({ id: 'fresh', seq: 20, at: 20_000 })
                ], { epoch: 2, reset: true })
            }
            return latestResponse([
                makeAgentMessage({ id: 'initial', seq: 10, at: 10_000 })
            ], {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            })
        }) as ApiClient['getMessages']
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        const loadingOlder = fetchOlderMessages(api, id)
        await vi.waitFor(() => expect(getMessageWindowState(id).isLoadingMore).toBe(true))
        await syncTailMessages(api, id)
        expect(getMessageWindowState(id)).toMatchObject({
            epoch: 2,
            isLoadingMore: false
        })

        older.resolve(beforeResponse([
            makeAgentMessage({ id: 'stale-older', seq: 9, at: 9_000 })
        ], {
            epoch: 1,
            hasMore: false,
            nextBeforeAt: 9_000,
            nextBeforeSeq: 9
        }))
        expect(await loadingOlder).toEqual({ kind: 'stopped', reason: 'invalidated' })

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['fresh'])
        expect(getMessageWindowState(id).epoch).toBe(2)
    })

    it('treats an invalidated older request rejection as a stopped load', async () => {
        const id = sessionId('older-rejection-after-reset')
        const older = deferred<MessagesResponse>()
        const getMessages = vi.fn(async (_sessionId: string, options?: Parameters<ApiClient['getMessages']>[1]) => {
            if (options?.beforeAt !== undefined) {
                return await older.promise
            }
            if (options?.afterAt !== undefined) {
                return latestResponse([
                    makeAgentMessage({ id: 'fresh', seq: 20, at: 20_000 })
                ], { epoch: 2, reset: true })
            }
            return latestResponse([
                makeAgentMessage({ id: 'initial', seq: 10, at: 10_000 })
            ], {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            })
        }) as ApiClient['getMessages']
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        const loadingOlder = fetchOlderMessages(api, id)
        await vi.waitFor(() => expect(getMessageWindowState(id).isLoadingMore).toBe(true))
        await syncTailMessages(api, id)

        older.reject(new Error('stale transport failure'))

        expect(await loadingOlder).toEqual({ kind: 'stopped', reason: 'invalidated' })
        expect(getMessageWindowState(id).warning).toBeNull()
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['fresh'])
    })

    it('rejects an older page that resolves after a reset request starts but before it applies', async () => {
        const id = sessionId('older-before-reset-response')
        const older = deferred<MessagesResponse>()
        const reset = deferred<MessagesResponse>()
        const getMessages = vi.fn(async (_sessionId: string, options?: Parameters<ApiClient['getMessages']>[1]) => {
            if (options?.beforeAt !== undefined) {
                return await older.promise
            }
            if (options?.afterAt !== undefined) {
                return await reset.promise
            }
            return latestResponse([
                makeAgentMessage({ id: 'initial', seq: 10, at: 10_000 })
            ], {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            })
        }) as ApiClient['getMessages']
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        const loadingOlder = fetchOlderMessages(api, id)
        await vi.waitFor(() => expect(getMessageWindowState(id).isLoadingMore).toBe(true))
        const syncing = syncTailMessages(api, id)
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(3))

        older.resolve(beforeResponse([
            makeAgentMessage({ id: 'stale-older', seq: 9, at: 9_000 })
        ], {
            epoch: 1,
            hasMore: false,
            nextBeforeAt: 9_000,
            nextBeforeSeq: 9
        }))
        expect(await loadingOlder).toEqual({ kind: 'stopped', reason: 'invalidated' })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['initial'])

        reset.resolve(latestResponse([
            makeAgentMessage({ id: 'fresh', seq: 20, at: 20_000 })
        ], { epoch: 2, reset: true }))
        await syncing

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['fresh'])
        expect(getMessageWindowState(id).epoch).toBe(2)
    })

    it('ends the current coverage run when an older page discovers a new epoch', async () => {
        const id = sessionId('older-epoch-mismatch')
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([
                makeAgentMessage({ id: 'initial', seq: 10, at: 10_000 })
            ], {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            }))
            .mockResolvedValueOnce(beforeResponse([], {
                epoch: 2,
                hasMore: false,
                nextBeforeAt: null,
                nextBeforeSeq: null
            }))
            .mockResolvedValueOnce(latestResponse([
                makeAgentMessage({ id: 'fresh', seq: 20, at: 20_000 })
            ], { epoch: 2 }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        const loadedOlderPage = await fetchOlderMessages(api, id)

        expect(loadedOlderPage).toEqual({ kind: 'stopped', reason: 'epoch-reset' })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['fresh'])
        expect(getMessageWindowState(id).epoch).toBe(2)
    })

    it('protects regular conversation rows from an agent-run flood', () => {
        const id = sessionId('agent-run-budget')
        const root = makeUserMessage({ id: 'root', seq: 1, invokedAt: 1, createdAt: 1 })
        ingestIncomingMessages(id, [
            root,
            ...Array.from({ length: VISIBLE_WINDOW_SIZE + 1 }, (_, index) =>
                makeAgentRunMessage(`run-${index}`, index + 2, index + 2)
            )
        ])

        expect(getMessageWindowState(id).messages.some((message) => message.id === 'root')).toBe(true)
    })

    it('keeps the Agent tool call whose sidechain rows survive the trim', async () => {
        const id = sessionId('subagent-parent')
        const claudeOutput = (msgId: string, seq: number, data: Record<string, unknown>) => ({
            id: msgId,
            seq,
            localId: null,
            content: { role: 'agent', content: { type: 'output', data } },
            createdAt: seq,
            invokedAt: seq
        } as DecryptedMessage)
        const parent = claudeOutput('agent-call', 1, {
            type: 'assistant',
            uuid: 'agent-call',
            message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_agent', name: 'Agent', input: { prompt: 'work' } }] }
        })
        const sidechain = Array.from({ length: VISIBLE_WINDOW_SIZE + 5 }, (_, index) => claudeOutput(`side-${index}`, index + 2, {
            type: 'assistant',
            uuid: `side-${index}`,
            isSidechain: true,
            parentToolUseId: 'toolu_agent',
            message: { role: 'assistant', content: [{ type: 'text', text: `step ${index}` }] }
        }))
        ingestIncomingMessages(id, [parent, ...sidechain])

        const state = getMessageWindowState(id)
        expect(state.messages[0]?.id).toBe('agent-call')
        expect(state.messages).toHaveLength(VISIBLE_WINDOW_SIZE + 1)

        // Paging older resumes at the window edge, not at the pinned parent.
        setMessageViewMode(id, 'history')
        const getMessages = vi.fn().mockResolvedValue(beforeResponse(
            [parent, ...sidechain.slice(0, 5)],
            { nextBeforeAt: null, nextBeforeSeq: null }
        ))
        await fetchOlderMessages(createApi(getMessages), id)
        expect(getMessages.mock.calls[0]?.[1]).toMatchObject({ beforeSeq: 7 })
        expect(getMessageWindowState(id).messages).toHaveLength(VISIBLE_WINDOW_SIZE + 6)

        // Compacting back to the tail and trimming again keeps both invariants.
        setMessageViewMode(id, 'tail')
        ingestIncomingMessages(id, [claudeOutput('side-next', VISIBLE_WINDOW_SIZE + 7, {
            type: 'assistant',
            uuid: 'side-next',
            isSidechain: true,
            parentToolUseId: 'toolu_agent',
            message: { role: 'assistant', content: [{ type: 'text', text: 'next step' }] }
        })])
        const compacted = getMessageWindowState(id)
        expect(compacted.messages[0]?.id).toBe('agent-call')
        expect(compacted.messages[1]?.seq).toBe(8)
        expect(compacted.messages).toHaveLength(VISIBLE_WINDOW_SIZE + 1)

        await fetchOlderMessages(createApi(getMessages), id)
        expect(getMessages.mock.calls[1]?.[1]).toMatchObject({ beforeSeq: 8 })
    })

    it('keeps older pages backfilled in tail mode when live SSE messages arrive', async () => {
        const id = sessionId('tail-backfill-sse-preserves-older')
        const makeRange = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => {
            const seq = from + index
            return makeAgentMessage({ id: `row-${seq}`, seq, at: seq * 10 })
        })
        const inFlightOlder = deferred<MessagesResponse>()
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse(makeRange(1001, 1030), {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 10_010,
                nextBeforeSeq: 1001,
                snapshotHeadAt: 10_300,
                snapshotHeadSeq: 1030
            }))
            .mockResolvedValueOnce(beforeResponse(makeRange(801, 1000), {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 8_010,
                nextBeforeSeq: 801
            }))
            .mockResolvedValueOnce(beforeResponse(makeRange(601, 800), {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 6_010,
                nextBeforeSeq: 601
            }))
            .mockImplementationOnce(async () => await inFlightOlder.promise)
            .mockResolvedValueOnce(beforeResponse(makeRange(201, 400), {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 2_010,
                nextBeforeSeq: 201
            }))

        const api = createApi(getMessages)
        await syncTailMessages(api, id)
        await fetchOlderMessages(api, id)
        await fetchOlderMessages(api, id)
        expect(getMessageWindowState(id).messages).toHaveLength(430)

        // Live SSE arrives while page 3 (beforeSeq: 601) is in flight: must not
        // evict rows at the older edge and open a hole before page 3 lands.
        const loadingPage3 = fetchOlderMessages(api, id)
        await vi.waitFor(() => expect(getMessageWindowState(id).isLoadingMore).toBe(true))
        ingestIncomingMessages(id, [makeAgentMessage({ id: 'row-1031', seq: 1031, at: 10_310 })])
        inFlightOlder.resolve(beforeResponse(makeRange(401, 600), {
            epoch: 1,
            hasMore: true,
            nextBeforeAt: 4_010,
            nextBeforeSeq: 401
        }))
        await loadingPage3

        // Subsequent live SSE in tail mode must not snap the backfilled 631-row
        // window back down to VISIBLE_WINDOW_SIZE (400) and reset beforeSeq.
        ingestIncomingMessages(id, [makeAgentMessage({ id: 'row-1032', seq: 1032, at: 10_320 })])

        const state = getMessageWindowState(id)
        expect(state.viewMode).toBe('tail')
        expect(state.oldestSeq).toBe(401)
        expect(state.newestSeq).toBe(1032)
        expect(state.messages).toHaveLength(632)

        await fetchOlderMessages(api, id)
        expect(getMessages.mock.calls[4]?.[1]).toEqual({
            beforeAt: 4_010,
            beforeSeq: 401,
            limit: 200
        })
    })

    it('switches to history mode and ignores live SSE once older pagination evicts the tail', async () => {
        const id = sessionId('older-evicts-tail-ignores-live-sse')
        const makeRange = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => {
            const seq = from + index
            return makeAgentMessage({ id: `row-${seq}`, seq, at: seq * 10 })
        })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse(makeRange(1001, 1030), {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 10_010,
                nextBeforeSeq: 1001,
                snapshotHeadAt: 10_300,
                snapshotHeadSeq: 1030
            }))
            .mockResolvedValueOnce(beforeResponse(makeRange(801, 1000), {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 8_010,
                nextBeforeSeq: 801
            }))
            .mockResolvedValueOnce(beforeResponse(makeRange(601, 800), {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 6_010,
                nextBeforeSeq: 601
            }))
            .mockResolvedValueOnce(beforeResponse(makeRange(401, 600), {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 4_010,
                nextBeforeSeq: 401
            }))
            .mockResolvedValueOnce(beforeResponse(makeRange(201, 400), {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 2_010,
                nextBeforeSeq: 201
            }))
            .mockResolvedValueOnce(beforeResponse(makeRange(1, 200), {
                epoch: 1,
                hasMore: false,
                nextBeforeAt: 10,
                nextBeforeSeq: 1
            }))

        const api = createApi(getMessages)
        await syncTailMessages(api, id)
        // Four older pages exceed OLDER_LOAD_WINDOW_SIZE (800), evicting the newest rows.
        await fetchOlderMessages(api, id)
        await fetchOlderMessages(api, id)
        await fetchOlderMessages(api, id)
        await fetchOlderMessages(api, id)

        expect(getMessageWindowState(id).viewMode).toBe('history')
        expect(getMessageWindowState(id).oldestSeq).toBe(201)
        expect(getMessageWindowState(id).newestSeq).toBe(1000)

        // Live SSE must not splice across the evicted 1001..1030 gap or reset beforeSeq.
        ingestIncomingMessages(id, [
            makeAgentMessage({ id: 'row-1031', seq: 1031, at: 10_310 }),
            makeAgentMessage({ id: 'row-1032', seq: 1032, at: 10_320 })
        ])

        expect(getMessageWindowState(id).oldestSeq).toBe(201)
        expect(getMessageWindowState(id).newestSeq).toBe(1000)

        await fetchOlderMessages(api, id)
        expect(getMessages.mock.calls[5]?.[1]).toEqual({
            beforeAt: 2_010,
            beforeSeq: 201,
            limit: 200
        })
    })
})

describe('optimistic and queued-message operations', () => {
    it('replaces an optimistic row by localId and updates status in the canonical collection', () => {
        const id = sessionId('optimistic-replace')
        appendOptimisticMessage(id, makeUserMessage({
            id: 'local-1',
            localId: 'local-1',
            invokedAt: null,
            status: 'sending'
        }))
        ingestIncomingMessages(id, [makeUserMessage({
            id: 'server-1',
            seq: 1,
            localId: 'local-1',
            invokedAt: null
        })])
        updateMessageStatus(id, 'local-1', 'sent')

        expect(getMessageWindowState(id).messages).toHaveLength(1)
        expect(getMessageWindowState(id).messages[0]).toMatchObject({
            id: 'server-1',
            status: 'sent'
        })
    })

    it('marks queued rows consumed and reorders them by invoked position', () => {
        const id = sessionId('consumed')
        ingestIncomingMessages(id, [
            makeUserMessage({
                id: 'queued',
                seq: 1,
                localId: 'local-1',
                createdAt: 1_000,
                invokedAt: null,
                status: 'queued'
            }),
            makeAgentMessage({ id: 'agent', seq: 2, at: 2_000 })
        ])

        const beforeConsumed = getMessageWindowState(id).tailRevision
        markMessagesConsumed(id, ['local-1'], 3_000)

        expect(getMessageWindowState(id).messages.at(-1)).toMatchObject({
            id: 'queued',
            status: 'sent',
            invokedAt: 3_000
        })
        expect(getMessageWindowState(id).tailRevision).toBe(beforeConsumed + 1)
    })

    it('reconciles queued candidates without a secondary pending collection', () => {
        const id = sessionId('queued-reconcile')
        ingestIncomingMessages(id, [
            makeUserMessage({ id: 'stale', seq: 1, localId: 'local-stale', invokedAt: null }),
            makeUserMessage({ id: 'queued', seq: 2, localId: 'local-queued', invokedAt: null }),
            makeUserMessage({
                id: 'local-optimistic',
                localId: 'local-optimistic',
                invokedAt: null,
                status: 'sending'
            })
        ])
        updateMessageStatus(id, 'local-optimistic', 'queued')

        expect(new Set(getQueuedReconcileCandidateLocalIds(id))).toEqual(new Set([
            'local-stale',
            'local-queued',
            'local-optimistic'
        ]))
        reconcileQueuedLocalIds(
            id,
            ['local-stale', 'local-queued', 'local-optimistic'],
            ['local-queued']
        )

        // The stored row the hub no longer knows was cancelled; the local send
        // the hub never stored stays as a failed row the person can retry.
        expect(Object.fromEntries(
            getMessageWindowState(id).messages.map((message) => [message.id, message.status ?? null])
        )).toEqual({
            queued: null,
            'local-optimistic': 'failed'
        })
        expect(getQueuedReconcileCandidateLocalIds(id)).toEqual(['local-queued'])
    })

    it('does not put the queued clock back on a message the CLI already consumed', () => {
        const id = sessionId('late-queued-status')
        appendOptimisticMessage(id, makeUserMessage({
            id: 'local-late',
            localId: 'local-late',
            invokedAt: null,
            status: 'sending'
        }))
        markMessagesConsumed(id, ['local-late'], 2_000)
        // The POST response arrives after the consumed event, while the
        // composer still believed the session was busy.
        updateMessageStatus(id, 'local-late', 'queued')

        expect(getMessageWindowState(id).messages).toMatchObject([
            { id: 'local-late', invokedAt: 2_000, status: 'sent' }
        ])
    })

    it('removes a queued or optimistic row by localId idempotently', () => {
        const id = sessionId('remove')
        appendOptimisticMessage(id, makeUserMessage({
            id: 'local-1',
            localId: 'local-1',
            invokedAt: null,
            status: 'queued'
        }))

        removeOptimisticMessage(id, 'local-1')
        removeOptimisticMessage(id, 'local-1')

        expect(getMessageWindowState(id).messages).toEqual([])
    })
})

describe('catching up after a long absence', () => {
    it('fetches the latest page instead of paging through every missed message', async () => {
        const id = sessionId('far-behind')
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([makeAgentMessage({ id: 'old-tail', seq: 10, at: 10 })], { epoch: 1 }))
            .mockResolvedValueOnce(afterResponse(
                Array.from({ length: 200 }, (_, index) => makeAgentMessage({ id: `missed-${index}`, seq: 11 + index, at: 11 + index })),
                { epoch: 1, hasMore: true, nextAfterAt: 210, nextAfterSeq: 210, snapshotHeadAt: 3_000, snapshotHeadSeq: 3_000 }
            ))
            .mockResolvedValueOnce(latestResponse(
                [makeAgentMessage({ id: 'newest', seq: 3_000, at: 3_000 })],
                { epoch: 1, hasMore: true, nextBeforeAt: 3_000, nextBeforeSeq: 3_000 }
            ))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)
        await syncTailMessages(api, id, { ensureAfterCurrent: true })

        expect(getMessages).toHaveBeenCalledTimes(3)
        expect(getMessages.mock.calls[2]?.[1]).toEqual({ limit: 30 })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['newest'])
        expect(getMessageWindowState(id).hasMore).toBe(true)
    })
})

describe('opening one turn from the outline', () => {
    function rows(from: number, to: number): DecryptedMessage[] {
        return Array.from({ length: to - from + 1 }, (_, index) =>
            makeAgentMessage({ id: `row-${from + index}`, seq: from + index, at: (from + index) * 10 })
        )
    }

    it('reads back from the next turn until the target turn is loaded', async () => {
        const id = sessionId('open-turn')
        const getMessages = vi.fn()
            .mockResolvedValueOnce(beforeResponse(rows(301, 499), {
                hasMore: true, nextBeforeAt: 3_010, nextBeforeSeq: 301
            }))
            .mockResolvedValueOnce(beforeResponse(rows(101, 300), {
                hasMore: true, nextBeforeAt: 1_010, nextBeforeSeq: 101
            }))
        appendOptimisticMessage(id, makeUserMessage({
            id: 'local-waiting', localId: 'local-waiting', createdAt: 9_000, invokedAt: null, status: 'queued'
        }))

        const opened = await loadTurnWindow(createApi(getMessages), id, { at: 2_000, seq: 200 }, { at: 5_000, seq: 500 })

        expect(opened).toBe(true)
        expect(getMessages.mock.calls.map((call) => call[1])).toEqual([
            { beforeAt: 5_000, beforeSeq: 500, limit: 200 },
            { beforeAt: 3_010, beforeSeq: 301, limit: 200 }
        ])
        const state = getMessageWindowState(id)
        expect(state.viewMode).toBe('history')
        expect(state.oldestSeq).toBe(101)
        expect(state.newestSeq).toBe(499)
        expect(state.hasMore).toBe(true)
        // Queued sends stay pinned, as in every other window.
        expect(state.messages.some((message) => message.id === 'local-waiting')).toBe(true)
    })

    it('keeps the opened turn while live rows arrive and the connection resyncs', async () => {
        const id = sessionId('open-turn-live')
        const getMessages = vi.fn().mockResolvedValueOnce(beforeResponse(rows(1, 900).slice(-200), {
            hasMore: true, nextBeforeAt: 7_010, nextBeforeSeq: 701
        }))
        const api = createApi(getMessages)
        await loadTurnWindow(api, id, { at: 8_000, seq: 800 }, { at: 9_010, seq: 901 })
        const opened = getMessageWindowState(id).messages.map((message) => message.id)

        ingestIncomingMessages(id, [makeAgentMessage({ id: 'live', seq: 5_000, at: 50_000 })])
        await syncTailMessages(api, id, { ensureAfterCurrent: true })

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(opened)
        expect(getMessages).toHaveBeenCalledTimes(1)
    })

    it('does not trim a long history window below its size for a live row', () => {
        const id = sessionId('history-no-shrink')
        ingestIncomingMessages(id, rows(1, 400))
        setMessageViewMode(id, 'history')
        ingestIncomingMessages(id, rows(401, 700))
        expect(getMessageWindowState(id).messages).toHaveLength(HISTORY_WINDOW_SIZE)

        ingestIncomingMessages(id, [makeAgentMessage({ id: 'one-more', seq: 701, at: 7_010 })])

        // Already cut off from the latest rows: the live row stays out and the
        // history on screen stays whole.
        expect(getMessageWindowState(id).messages).toHaveLength(HISTORY_WINDOW_SIZE)
        expect(getMessageWindowState(id).messages.at(0)?.id).toBe('row-1')
    })
})

describe('V2 persistence boundary', () => {
    it('ignores the V1 pending-buffer state entirely', () => {
        const id = sessionId('ignore-v1')
        sessionStorage.setItem(`hapi:message-window:v1:${id}`, JSON.stringify({
            messages: [makeAgentMessage({ id: 'legacy', seq: 1, at: 1 })],
            pending: []
        }))

        expect(getMessageWindowState(id).messages).toEqual([])
    })

    it('hydrates V2 sending rows as queued reconciliation candidates', () => {
        const id = sessionId('hydrate-sending')
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [makeUserMessage({
                id: 'local-1',
                localId: 'local-1',
                invokedAt: null,
                status: 'sending'
            })],
            hasMore: false,
            oldestPositionAt: null,
            oldestPositionSeq: null,
            newestPositionAt: null,
            newestPositionSeq: null,
            epoch: null
        }))

        expect(getMessageWindowState(id).messages[0]?.status).toBe('queued')
        expect(getQueuedReconcileCandidateLocalIds(id)).toEqual(['local-1'])
    })

    it('replaces a stale copy with only the unsent rows when the window is over quota', async () => {
        const id = sessionId('over-quota')
        const key = `hapi:message-window:v2:${id}`
        sessionStorage.setItem(key, JSON.stringify({ messages: [makeAgentMessage({ id: 'stale', seq: 1, at: 1 })], hasMore: false, epoch: 0 }))
        const realSetItem = Storage.prototype.setItem
        const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
            if (v.length > 2_000) throw new DOMException('quota', 'QuotaExceededError')
            return realSetItem.call(this, k, v)
        })
        try {
            ingestIncomingMessages(id, [
                ...Array.from({ length: 50 }, (_, index) => makeAgentMessage({ id: `row-${index}`, seq: index + 2, at: index + 2 })),
                makeUserMessage({ id: 'local-unsent', localId: 'local-unsent', createdAt: 100, invokedAt: null, status: 'queued' })
            ])
            // Persistence is throttled; leaving the page flushes it at once.
            window.dispatchEvent(new Event('pagehide'))

            const saved = JSON.parse(sessionStorage.getItem(key) ?? 'null') as { messages: Array<{ id: string }>; newestPositionAt: unknown }
            expect(saved.messages.map((message) => message.id)).toEqual(['local-unsent'])
            expect(saved.newestPositionAt).toBeNull()
        } finally {
            setItem.mockRestore()
        }
    })
})


describe('reasoning snapshot compaction', () => {
    it('keeps only the newest snapshot of each stream', () => {
        const id = sessionId('reasoning-compaction')
        const snapshots = Array.from({ length: 5 }, (_, index) =>
            makeReasoningMessage(`snap-${index}`, 'stream-1', index + 1, index + 1)
        )
        const others = [
            makeUserMessage({ id: 'user-1', seq: 10, invokedAt: 10, createdAt: 10 }),
            makeUserMessage({ id: 'user-2', seq: 11, invokedAt: 11, createdAt: 11 })
        ]
        ingestIncomingMessages(id, [...snapshots, ...others])

        expect(getMessageWindowState(id).messages.map((message) => message.id))
            .toEqual(['snap-4', 'user-1', 'user-2'])
    })

    it('keeps the newest snapshot of every stream independently', () => {
        const id = sessionId('reasoning-multi-stream')
        ingestIncomingMessages(id, [
            makeReasoningMessage('a-1', 'stream-a', 1, 1),
            makeReasoningMessage('a-2', 'stream-a', 2, 2),
            makeReasoningMessage('b-1', 'stream-b', 3, 3),
            makeReasoningMessage('b-2', 'stream-b', 4, 4)
        ])

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['a-2', 'b-2'])
    })

    it('leaves messages without a reasoning stream untouched', () => {
        const id = sessionId('reasoning-unrelated')
        const messages = [
            makeUserMessage({ id: 'user-1', seq: 1, invokedAt: 1, createdAt: 1 }),
            makeAgentRunMessage('run-1', 2, 2),
            makeAgentRunMessage('run-2', 3, 3)
        ]
        ingestIncomingMessages(id, messages)

        expect(getMessageWindowState(id).messages).toHaveLength(3)
    })

    it('spends the window budget on conversation rather than duplicate snapshots', () => {
        const id = sessionId('reasoning-window-budget')
        // A session already carrying a flood of stored snapshots: without
        // compaction they consume the whole window and the conversation that
        // surrounds them falls out of it.
        const flood = Array.from({ length: VISIBLE_WINDOW_SIZE }, (_, index) =>
            makeReasoningMessage(`flood-${index}`, 'stream-1', index + 1, index + 1)
        )
        const conversation = Array.from({ length: 50 }, (_, index) =>
            makeUserMessage({
                id: `talk-${index}`,
                seq: VISIBLE_WINDOW_SIZE + index + 1,
                invokedAt: VISIBLE_WINDOW_SIZE + index + 1,
                createdAt: VISIBLE_WINDOW_SIZE + index + 1
            })
        )
        ingestIncomingMessages(id, [...flood, ...conversation])

        const kept = getMessageWindowState(id).messages
        for (const message of conversation) {
            expect(kept.some((candidate) => candidate.id === message.id)).toBe(true)
        }
        expect(kept.filter((message) => message.id.startsWith('flood-'))).toHaveLength(1)
    })

    // The seq bounds are a view over what the window currently holds; the
    // cursor that drives older-page requests is the server's own
    // `nextBefore*`, which compaction never touches. Pinning the bounds keeps
    // that distinction honest if the two are ever conflated.
    it('derives its seq bounds from the surviving rows', () => {
        const id = sessionId('reasoning-bounds')
        ingestIncomingMessages(id, [
            makeReasoningMessage('snap-1', 'stream-1', 1, 1),
            makeReasoningMessage('snap-2', 'stream-1', 2, 2),
            makeUserMessage({ id: 'user-1', seq: 3, invokedAt: 3, createdAt: 3 })
        ])

        const state = getMessageWindowState(id)
        expect(state.oldestSeq).toBe(2)
        expect(state.newestSeq).toBe(3)
    })
})

describe('live SSE seq gap detection and self-healing', () => {
    it('keeps the cursor pinned before a seq jump (8710 -> 8745) and heals missed messages via tail sync', async () => {
        vi.useFakeTimers()
        try {
            const id = sessionId('seq-gap-heal-8710-8745')
            const msg8710 = makeAgentMessage({ id: 'msg-8710', seq: 8710, at: 8_710_000 })
            const msg8712 = makeAgentMessage({ id: 'msg-8712-result', seq: 8712, at: 8_712_000 })
            const msg8744 = makeAgentMessage({ id: 'msg-8744-report', seq: 8744, at: 8_744_000 })
            const msg8745 = makeAgentMessage({ id: 'msg-8745-user', seq: 8745, at: 8_745_000 })

            const getMessages = vi.fn()
                .mockResolvedValueOnce(latestResponse([msg8710], { epoch: 1 }))
                .mockResolvedValueOnce(afterResponse([msg8712, msg8744, msg8745], {
                    epoch: 1,
                    nextAfterAt: 8_745_000,
                    nextAfterSeq: 8745,
                    snapshotHeadAt: 8_745_000,
                    snapshotHeadSeq: 8745
                }))
                .mockResolvedValueOnce(afterResponse([], {
                    epoch: 1,
                    nextAfterAt: 8_746_000,
                    nextAfterSeq: 8746,
                    snapshotHeadAt: 8_746_000,
                    snapshotHeadSeq: 8746
                }))
            const api = createApi(getMessages)
            await syncTailMessages(api, id)

            // Live SSE jumps straight from 8710 to 8745 without delivering 8711..8744.
            ingestIncomingMessages(id, [msg8745])
            expect(getMessageWindowState(id).messages.map((m) => m.id)).toEqual([
                'msg-8710',
                'msg-8745-user'
            ])

            // Debounced gap heal queries strictly from the pre-gap cursor (8710), not 8745.
            await vi.advanceTimersByTimeAsync(60)
            expect(getMessages).toHaveBeenCalledTimes(2)
            expect(getMessages.mock.calls[1]?.[1]).toEqual({
                afterAt: 8_710_000,
                afterSeq: 8710,
                untilAt: null,
                untilSeq: null,
                epoch: 1,
                limit: 200
            })
            expect(getMessageWindowState(id).messages.map((m) => m.id)).toEqual([
                'msg-8710',
                'msg-8712-result',
                'msg-8744-report',
                'msg-8745-user'
            ])

            // Next contiguous SSE message (8746) does not trigger any further gap heal.
            ingestIncomingMessages(id, [makeAgentMessage({ id: 'msg-8746', seq: 8746, at: 8_746_000 })])
            await vi.advanceTimersByTimeAsync(5_000)
            expect(getMessages).toHaveBeenCalledTimes(2)

            // Explicit tail sync now advances from 8746.
            await syncTailMessages(api, id)
            expect(getMessages.mock.calls[2]?.[1]).toEqual({
                afterAt: 8_746_000,
                afterSeq: 8746,
                untilAt: null,
                untilSeq: null,
                epoch: 1,
                limit: 200
            })
        } finally {
            vi.useRealTimers()
        }
    })

    it('coalesces a burst of post-gap SSE frames into one gap-heal request and rolls cursor forward', async () => {
        vi.useFakeTimers()
        try {
            const id = sessionId('seq-gap-burst')
            const getMessages = vi.fn()
                .mockResolvedValueOnce(latestResponse([makeAgentMessage({ id: 'm-10', seq: 10, at: 10_000 })], { epoch: 2 }))
                .mockResolvedValueOnce(afterResponse([
                    makeAgentMessage({ id: 'm-11', seq: 11, at: 11_000 }),
                    makeAgentMessage({ id: 'm-12', seq: 12, at: 12_000 })
                ], {
                    epoch: 2,
                    nextAfterAt: 12_000,
                    nextAfterSeq: 12,
                    snapshotHeadAt: 12_000,
                    snapshotHeadSeq: 12
                }))
                .mockResolvedValueOnce(afterResponse([], {
                    epoch: 2,
                    nextAfterAt: 14_000,
                    nextAfterSeq: 14,
                    snapshotHeadAt: 14_000,
                    snapshotHeadSeq: 14
                }))
            const api = createApi(getMessages)
            await syncTailMessages(api, id)

            // 12, 13, 14 arrive back-to-back while 11 was missed.
            ingestIncomingMessages(id, [makeAgentMessage({ id: 'm-12', seq: 12, at: 12_000 })])
            ingestIncomingMessages(id, [makeAgentMessage({ id: 'm-13', seq: 13, at: 13_000 })])
            ingestIncomingMessages(id, [makeAgentMessage({ id: 'm-14', seq: 14, at: 14_000 })])

            await vi.advanceTimersByTimeAsync(60)
            expect(getMessages).toHaveBeenCalledTimes(2)
            expect(getMessageWindowState(id).messages.map((m) => m.id)).toEqual([
                'm-10',
                'm-11',
                'm-12',
                'm-13',
                'm-14'
            ])

            // 13 and 14 were contiguous with 12, so the cursor rolled forward to 14 with no follow-up fetch.
            await vi.advanceTimersByTimeAsync(5_000)
            expect(getMessages).toHaveBeenCalledTimes(2)

            await syncTailMessages(api, id)
            expect(getMessages.mock.calls[2]?.[1]).toEqual({
                afterAt: 14_000,
                afterSeq: 14,
                untilAt: null,
                untilSeq: null,
                epoch: 2,
                limit: 200
            })
        } finally {
            vi.useRealTimers()
        }
    })

    it('settles cleanly without looping when skipped seqs naturally do not exist on the server', async () => {
        vi.useFakeTimers()
        try {
            const id = sessionId('seq-gap-deleted-server-rows')
            const msg10 = makeAgentMessage({ id: 'm-10', seq: 10, at: 10_000 })
            const msg15 = makeAgentMessage({ id: 'm-15', seq: 15, at: 15_000 })
            const getMessages = vi.fn()
                .mockResolvedValueOnce(latestResponse([msg10], { epoch: 1 }))
                // Rows 11..14 were retired on the hub (e.g. live reasoning snapshots); only 15 exists.
                .mockResolvedValueOnce(afterResponse([msg15], {
                    epoch: 1,
                    nextAfterAt: 15_000,
                    nextAfterSeq: 15,
                    snapshotHeadAt: 15_000,
                    snapshotHeadSeq: 15
                }))
            const api = createApi(getMessages)
            await syncTailMessages(api, id)

            ingestIncomingMessages(id, [msg15])
            await vi.advanceTimersByTimeAsync(60)
            expect(getMessages).toHaveBeenCalledTimes(2)

            // No repeated retries, and subsequent contiguous seq 16 causes zero extra fetches.
            await vi.advanceTimersByTimeAsync(10_000)
            ingestIncomingMessages(id, [makeAgentMessage({ id: 'm-16', seq: 16, at: 16_000 })])
            await vi.advanceTimersByTimeAsync(10_000)
            expect(getMessages).toHaveBeenCalledTimes(2)
        } finally {
            vi.useRealTimers()
        }
    })

    it('bounds retries and never loops infinitely if the server head stays behind an ahead SSE seq', async () => {
        vi.useFakeTimers()
        try {
            const id = sessionId('seq-gap-bounded-retries')
            const msg10 = makeAgentMessage({ id: 'm-10', seq: 10, at: 10_000 })
            const stagnantAfter = afterResponse([], {
                epoch: 1,
                nextAfterAt: 10_000,
                nextAfterSeq: 10,
                snapshotHeadAt: 10_000,
                snapshotHeadSeq: 10
            })
            const getMessages = vi.fn()
                .mockResolvedValueOnce(latestResponse([msg10], { epoch: 1 }))
                .mockResolvedValue(stagnantAfter)
            const api = createApi(getMessages)
            await syncTailMessages(api, id)

            // Attempt 1 triggered by seq 15
            ingestIncomingMessages(id, [makeAgentMessage({ id: 'm-15', seq: 15, at: 15_000 })])
            await vi.advanceTimersByTimeAsync(60)
            expect(getMessages).toHaveBeenCalledTimes(2)

            // Stagnant result does not self-loop in finish()
            await vi.advanceTimersByTimeAsync(10_000)
            expect(getMessages).toHaveBeenCalledTimes(2)

            // Another SSE jump after cooldown allows at most one retry (Attempt 2)
            ingestIncomingMessages(id, [makeAgentMessage({ id: 'm-16', seq: 16, at: 16_000 })])
            await vi.advanceTimersByTimeAsync(2_100)
            expect(getMessages).toHaveBeenCalledTimes(3)

            // Further SSE messages at the same stagnant anchor never trigger a 3rd automatic attempt
            ingestIncomingMessages(id, [makeAgentMessage({ id: 'm-17', seq: 17, at: 17_000 })])
            await vi.advanceTimersByTimeAsync(10_000)
            ingestIncomingMessages(id, [makeAgentMessage({ id: 'm-18', seq: 18, at: 18_000 })])
            await vi.advanceTimersByTimeAsync(10_000)
            expect(getMessages).toHaveBeenCalledTimes(3)
        } finally {
            vi.useRealTimers()
        }
    })

    it('cancels a scheduled gap heal when out-of-order SSE fills the gap in time', async () => {
        vi.useFakeTimers()
        try {
            const id = sessionId('seq-gap-ooo-self-close')
            const getMessages = vi.fn()
                .mockResolvedValueOnce(latestResponse([makeAgentMessage({ id: 'm-10', seq: 10, at: 10_000 })], { epoch: 1 }))
                .mockResolvedValueOnce(afterResponse([], {
                    epoch: 1,
                    nextAfterAt: 12_000,
                    nextAfterSeq: 12,
                    snapshotHeadAt: 12_000,
                    snapshotHeadSeq: 12
                }))
            const api = createApi(getMessages)
            await syncTailMessages(api, id)

            ingestIncomingMessages(id, [makeAgentMessage({ id: 'm-12', seq: 12, at: 12_000 })])
            await vi.advanceTimersByTimeAsync(20)
            ingestIncomingMessages(id, [makeAgentMessage({ id: 'm-11', seq: 11, at: 11_000 })])
            await vi.advanceTimersByTimeAsync(5_000)

            expect(getMessages).toHaveBeenCalledTimes(1)

            await syncTailMessages(api, id)
            expect(getMessages.mock.calls[1]?.[1]).toEqual({
                afterAt: 12_000,
                afterSeq: 12,
                untilAt: null,
                untilSeq: null,
                epoch: 1,
                limit: 200
            })
        } finally {
            vi.useRealTimers()
        }
    })

    it('does not false-trigger gap healing when a queued user message is invoked with a lower seq than newer agent rows', async () => {
        vi.useFakeTimers()
        try {
            const id = sessionId('seq-gap-queued-invoked-order')
            const queuedUser = makeUserMessage({
                id: 'u-101',
                seq: 101,
                localId: 'local-101',
                createdAt: 1_050,
                invokedAt: null,
                status: 'queued'
            })
            const agent102 = makeAgentMessage({ id: 'a-102', seq: 102, at: 1_100 })
            const agent103 = makeAgentMessage({ id: 'a-103', seq: 103, at: 1_150 })
            const invokedUser = makeUserMessage({
                id: 'u-101',
                seq: 101,
                localId: 'local-101',
                createdAt: 1_050,
                invokedAt: 1_200,
                status: 'sent'
            })

            const getMessages = vi.fn()
                .mockResolvedValueOnce(latestResponse([queuedUser, agent102, agent103], {
                    epoch: 1,
                    snapshotHeadAt: 1_150,
                    snapshotHeadSeq: 103
                }))
                .mockResolvedValueOnce(afterResponse([invokedUser], {
                    epoch: 1,
                    nextAfterAt: 1_200,
                    nextAfterSeq: 101,
                    snapshotHeadAt: 1_200,
                    snapshotHeadSeq: 101
                }))
            const api = createApi(getMessages)
            await syncTailMessages(api, id)
            await syncTailMessages(api, id)

            // Display cursor is now (1200, seq=101), but confirmedMaxSeq stayed 103,
            // so agent reply seq=104 is contiguous and must not trigger gap healing.
            ingestIncomingMessages(id, [makeAgentMessage({ id: 'a-104', seq: 104, at: 1_250 })])
            await vi.advanceTimersByTimeAsync(5_000)

            expect(getMessages).toHaveBeenCalledTimes(2)
        } finally {
            vi.useRealTimers()
        }
    })
})
