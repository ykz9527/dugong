import { useCallback, useEffect, useMemo, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import { getAppSessionSseSubscription } from '@/lib/appSseSubscriptions'
import { clearMessageWindow, syncTailMessages } from '@/lib/message-window-store'
import { queryKeys } from '@/lib/query-keys'
import { reconcileQueuedStateAfterConnect } from '@/lib/queued-state-reconciliation'
import type { SyncEvent } from '@/types/api'
import { useSSE } from './useSSE'
import { useVisibilityReporter } from './useVisibilityReporter'

/**
 * Session-scoped SSE subscription (`scope: 'full'`) with unified reconnect recovery:
 * - On non-resumed `connection-changed` (`resumed: false`), pulls missed tail messages
 *   and reconciles queued local messages, and invalidates session detail on reconnects.
 * - Handles `messages-invalidated` by clearing and reloading the message window.
 * - Reports tab visibility so hub-dropped subscriptions trigger immediate reconnect.
 */
export function useSessionSSE(options: {
    api: ApiClient | null
    token: string
    baseUrl: string
    sessionId: string | null
    enabled?: boolean
}): { subscriptionId: string | null; reconnect: (reason: string) => void } {
    const { api, token, baseUrl, sessionId } = options
    const queryClient = useQueryClient()
    const connectedSessionIdRef = useRef<string | null>(null)
    const disconnectedSessionIdRef = useRef<string | null>(null)

    useEffect(() => {
        connectedSessionIdRef.current = null
        disconnectedSessionIdRef.current = null
    }, [sessionId])

    const subscription = useMemo(
        () => getAppSessionSseSubscription(sessionId),
        [sessionId]
    )
    const streamEnabled = (options.enabled ?? true) && Boolean(api && token && subscription)

    const handleConnect = useCallback((info: { resumed: boolean }) => {
        if (!api || !sessionId) {
            return
        }
        const isReconnect = connectedSessionIdRef.current === sessionId
            || disconnectedSessionIdRef.current === sessionId
        connectedSessionIdRef.current = sessionId
        disconnectedSessionIdRef.current = null

        // A resumed connection replayed missed events for this session, so
        // both the message window and session detail are already up to date.
        if (info.resumed) {
            return
        }

        void reconcileQueuedStateAfterConnect(api, sessionId).catch((error) => {
            console.error('Failed to reconcile session messages after SSE connect:', error)
        })
        if (isReconnect) {
            void queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) }).catch((error) => {
                console.error('Failed to invalidate session detail after SSE reconnect:', error)
            })
        }
    }, [api, queryClient, sessionId])

    const handleDisconnect = useCallback(() => {
        if (sessionId) {
            disconnectedSessionIdRef.current = sessionId
        }
    }, [sessionId])

    const handleEvent = useCallback((event: SyncEvent) => {
        if (event.type !== 'messages-invalidated') {
            return
        }
        if (!api || event.sessionId !== sessionId) {
            return
        }
        clearMessageWindow(event.sessionId)
        void syncTailMessages(api, event.sessionId)
    }, [api, sessionId])

    const { subscriptionId, reconnect } = useSSE({
        enabled: streamEnabled,
        token,
        baseUrl,
        subscription: subscription ?? undefined,
        scope: 'full',
        onConnect: handleConnect,
        onDisconnect: handleDisconnect,
        onEvent: handleEvent
    })

    useVisibilityReporter({
        api,
        subscriptionId,
        enabled: streamEnabled && typeof api?.setVisibility === 'function',
        onSubscriptionLost: () => reconnect('subscription-lost')
    })

    return { subscriptionId, reconnect }
}
