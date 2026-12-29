import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react'
import { Outlet, useLocation, useMatchRoute, useRouter } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { getTelegramWebApp, isTelegramApp } from '@/hooks/useTelegram'
import { initializeChatSurfaceColors } from '@/hooks/useChatSurfaceColors'
import { initializeTheme } from '@/hooks/useTheme'
import { initializeThemeColors } from '@/hooks/useThemeColors'
import { useAuth } from '@/hooks/useAuth'
import { useAuthSource } from '@/hooks/useAuthSource'
import { useServerUrl } from '@/hooks/useServerUrl'
import { useSSE } from '@/hooks/useSSE'
import { useConsoleOpenSessionId } from '@/lib/consoleChrome'
import { useWorkspaceUserScopeSync } from '@/hooks/useWorkspaceUserScope'
import { useFuePreferencesSync } from '@/lib/use-fue'
import { useReconnectingState } from '@/hooks/useReconnectingState'
import { useSyncingState } from '@/hooks/useSyncingState'
import { usePushNotifications } from '@/hooks/usePushNotifications'
import { useViewportHeight } from '@/hooks/useViewportHeight'
import { useVisibilityReporter } from '@/hooks/useVisibilityReporter'
import { queryKeys } from '@/lib/query-keys'
import { AppContextProvider } from '@/lib/app-context'
import { clearMessageWindow, syncTailMessages } from '@/lib/message-window-store'
import { useAppGoBack } from '@/hooks/useAppGoBack'
import { useTranslation } from '@/lib/use-translation'
import { VoiceProvider } from '@/lib/voice-context'
import { requireHubUrlForLogin } from '@/lib/runtime-config'
import { getAppGlobalSseSubscription, getAppSessionSseSubscription } from '@/lib/appSseSubscriptions'
import { reconcileQueuedStateAfterConnect } from '@/lib/queued-state-reconciliation'
import { LoginPrompt } from '@/components/LoginPrompt'
import { ForcePasswordChangeScreen } from '@/components/ForcePasswordChangeScreen'
import { setActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import { InstallPrompt } from '@/components/InstallPrompt'
import { OfflineBanner } from '@/components/OfflineBanner'
import { PwaUpdateBanner, PwaUpdateBannerWithStatusOffset } from '@/components/PwaUpdateBanner'
import { SyncingBanner } from '@/components/SyncingBanner'
import { ReconnectingBanner } from '@/components/ReconnectingBanner'
import { BugReportHost } from '@/components/BugReport/BugReportHost'
import { VoiceErrorBanner } from '@/components/VoiceErrorBanner'
import { RunnerVersionSkewBanner } from '@/components/RunnerVersionSkewBanner'
import { LoadingState } from '@/components/LoadingState'
import { ToastContainer } from '@/components/ToastContainer'
import { PwaUpdateProvider } from '@/lib/pwa-update-context'
import { ToastProvider, useToast } from '@/lib/toast-context'
import type { SyncEvent } from '@/types/api'

type ToastEvent = Extract<SyncEvent, { type: 'toast' }>

const REQUIRE_SERVER_URL = requireHubUrlForLogin()

/**
 * Query prefixes that must resync after a non-resumed global SSE connect
 * (initial load, tab hidden >15s past the hub replay ring, or hub restart).
 *
 * Tasks share the global SSE stream (`task-updated`), so leaving `queryKeys.tasks`
 * out freezes the left sidebar on pre-gap lanes until a manual page refresh.
 */
export const SSE_RECONNECT_INVALIDATION_KEYS = [
    queryKeys.sessions,
    ['session'] as const,
    queryKeys.tasks,
    queryKeys.bugReports
] as const

function withPwaBanner(content: ReactNode) {
    return (
        <>
            <PwaUpdateBanner />
            {content}
        </>
    )
}

export function App(props: { workspaceLayout?: ComponentType } = {}) {
    return (
        <ToastProvider>
            <PwaUpdateProvider>
                <AppInner workspaceLayout={props.workspaceLayout} />
            </PwaUpdateProvider>
        </ToastProvider>
    )
}

function AppInner(props: { workspaceLayout?: ComponentType }) {
    const { t } = useTranslation()
    const { serverUrl, baseUrl, setServerUrl, clearServerUrl } = useServerUrl()
    const {
        authSource,
        isLoading: isAuthSourceLoading,
        activationToken,
        setSessionAuth,
        updateStoredSessionUser,
        setAccessToken,
        clearAuth,
        clearActivationToken
    } = useAuthSource(baseUrl)
    const {
        token,
        authUser,
        api,
        isLoading: isAuthLoading,
        error: authError,
        needsBinding,
        bind,
        updateAuthUser
    } = useAuth(authSource, baseUrl, {
        onSessionInvalid: clearAuth,
        onAuthUserUpdated: updateStoredSessionUser
    })
    const [titleSuggestionAvailable, setTitleSuggestionAvailable] = useState(false)
    const goBack = useAppGoBack()
    const pathname = useLocation({ select: (location) => location.pathname })
    const matchRoute = useMatchRoute()
    const router = useRouter()
    const { addToast } = useToast()

    useEffect(() => {
        let cancelled = false
        setTitleSuggestionAvailable(false)
        if (!api) return () => { cancelled = true }

        void api.getHealth()
            .then((health) => {
                if (!cancelled) {
                    setTitleSuggestionAvailable(health.capabilities?.titleSuggestion === true)
                }
            })
            .catch(() => {
                if (!cancelled) setTitleSuggestionAvailable(false)
            })

        return () => {
            cancelled = true
        }
    }, [api])

    useEffect(() => {
        const tg = getTelegramWebApp()
        tg?.ready()
        tg?.expand()
        initializeTheme()
        initializeThemeColors()
        initializeChatSurfaceColors()
    }, [])

    // Track visual viewport height for mobile keyboard avoidance (see useViewportHeight.ts)
    useViewportHeight()

    useEffect(() => {
        const preventDefault = (event: Event) => {
            event.preventDefault()
        }

        const onWheel = (event: WheelEvent) => {
            if (event.ctrlKey) {
                event.preventDefault()
            }
        }

        const onKeyDown = (event: KeyboardEvent) => {
            const modifier = event.ctrlKey || event.metaKey
            if (!modifier) return
            if (event.key === '+' || event.key === '-' || event.key === '=' || event.key === '0') {
                event.preventDefault()
            }
        }

        document.addEventListener('gesturestart', preventDefault as EventListener, { passive: false })
        document.addEventListener('gesturechange', preventDefault as EventListener, { passive: false })
        document.addEventListener('gestureend', preventDefault as EventListener, { passive: false })

        window.addEventListener('wheel', onWheel, { passive: false })
        window.addEventListener('keydown', onKeyDown)

        return () => {
            document.removeEventListener('gesturestart', preventDefault as EventListener)
            document.removeEventListener('gesturechange', preventDefault as EventListener)
            document.removeEventListener('gestureend', preventDefault as EventListener)

            window.removeEventListener('wheel', onWheel)
            window.removeEventListener('keydown', onKeyDown)
        }
    }, [])

    useEffect(() => {
        const tg = getTelegramWebApp()
        const backButton = tg?.BackButton
        if (!backButton) return

        if (pathname === '/' || pathname === '/sessions') {
            backButton.offClick(goBack)
            backButton.hide()
            return
        }

        backButton.show()
        backButton.onClick(goBack)
        return () => {
            backButton.offClick(goBack)
            backButton.hide()
        }
    }, [goBack, pathname])
    const queryClient = useQueryClient()
    const sessionMatch = matchRoute({ to: '/sessions/$sessionId' })
    const consoleSessionId = useConsoleOpenSessionId()
    const selectedSessionId = sessionMatch && sessionMatch.sessionId !== 'new' ? sessionMatch.sessionId : consoleSessionId
    const { isSyncing, startSync, endSync } = useSyncingState()
    const {
        isReconnecting: sseDisconnected,
        reason: sseDisconnectReason,
        reportConnect: reportSseConnect,
        reportDisconnect: reportSseDisconnect
    } = useReconnectingState()
    const syncTokenRef = useRef(0)
    const isFirstConnectRef = useRef(true)
    const baseUrlRef = useRef(baseUrl)
    const pushPromptedRef = useRef(false)
    const { isSupported: isPushSupported, permission: pushPermission, requestPermission, subscribe } = usePushNotifications(api)

    useEffect(() => {
        if (baseUrlRef.current === baseUrl) {
            return
        }
        baseUrlRef.current = baseUrl
        isFirstConnectRef.current = true
        syncTokenRef.current = 0
        queryClient.clear()
    }, [baseUrl, queryClient])

    // Clean up URL params after successful auth (for direct access or activation links)
    useEffect(() => {
        if (!token || !api) return
        const { pathname, search, hash, state } = router.history.location
        const searchParams = new URLSearchParams(search)
        if (!searchParams.has('server') && !searchParams.has('hub') && !searchParams.has('token') && !searchParams.has('activate')) {
            return
        }
        searchParams.delete('server')
        searchParams.delete('hub')
        searchParams.delete('token')
        searchParams.delete('activate')
        const nextSearch = searchParams.toString()
        const nextHref = `${pathname}${nextSearch ? `?${nextSearch}` : ''}${hash}`
        router.history.replace(nextHref, state)
    }, [token, api, router])

    // Non-admin members are locked to their own workspace user id.
    useEffect(() => {
        if (!authUser) return
        if (authUser.role !== 'admin') {
            setActiveWorkspaceUserId(authUser.workspaceUserId)
        }
    }, [authUser])

    const handleLogout = useCallback(async () => {
        try {
            await api?.logout()
        } catch {
            // Best-effort server revoke; always clear local state
        }
        setActiveWorkspaceUserId(null)
        clearAuth()
        queryClient.clear()
    }, [api, clearAuth, queryClient])

    useEffect(() => {
        if (!api || !token) {
            pushPromptedRef.current = false
            return
        }
        if (isTelegramApp() || !isPushSupported) {
            return
        }
        if (pushPromptedRef.current) {
            return
        }
        pushPromptedRef.current = true

        const run = async () => {
            if (pushPermission === 'granted') {
                await subscribe()
                return
            }
            if (pushPermission === 'default') {
                const granted = await requestPermission()
                if (granted) {
                    await subscribe()
                }
            }
        }

        void run()
    }, [api, isPushSupported, pushPermission, requestPermission, subscribe, token])

    const handleSseConnect = useCallback((info: { resumed: boolean }) => {
        // Clear disconnected state on successful connection
        reportSseConnect()

        // The hub replayed every event missed during the gap, so the caches
        // are already consistent - the full refetch below would only re-download
        // what the replay just delivered. First connects and long gaps arrive
        // with resumed=false and take the resync path.
        if (info.resumed && !isFirstConnectRef.current) {
            return
        }

        // Increment token to track this specific connection
        const token = ++syncTokenRef.current

        // Only force show banner on first connect (page load)
        // Subsequent connects (session switches) use non-forced mode
        // which only shows banner when returning from background
        if (isFirstConnectRef.current) {
            isFirstConnectRef.current = false
            startSync({ force: true })
        } else {
            startSync()
        }
        const invalidations = SSE_RECONNECT_INVALIDATION_KEYS.map((queryKey) =>
            queryClient.invalidateQueries({ queryKey })
        )
        const refreshMessages = (selectedSessionId && api)
            ? syncTailMessages(api, selectedSessionId)
            : Promise.resolve()
        Promise.all([...invalidations, refreshMessages])
            .catch((error) => {
                console.error('Failed to invalidate queries on SSE connect:', error)
            })
            .finally(() => {
                // Only end sync if this is still the latest connection
                if (syncTokenRef.current === token) {
                    endSync()
                }
            })
    }, [api, queryClient, selectedSessionId, startSync, endSync, reportSseConnect])

    const handleSseDisconnect = useCallback((reason: string) => {
        // Only show reconnecting banner if we've already connected once
        if (!isFirstConnectRef.current) {
            reportSseDisconnect(reason)
        }
    }, [reportSseDisconnect])

    const handleSseEvent = useCallback((event: SyncEvent) => {
        if (event.type !== 'messages-invalidated') {
            return
        }
        if (!api || event.sessionId !== selectedSessionId) {
            return
        }
        clearMessageWindow(event.sessionId)
        void syncTailMessages(api, event.sessionId)
    }, [api, selectedSessionId])

    const handleSessionSseConnect = useCallback((info: { resumed: boolean }) => {
        if (!api || !selectedSessionId) {
            return
        }
        // A resumed connection replayed messages-consumed/message events for
        // this session, so the queued-state snapshot cannot have drifted.
        if (info.resumed) {
            return
        }
        void reconcileQueuedStateAfterConnect(api, selectedSessionId).catch((error) => {
            console.error('Failed to reconcile queued state after SSE connect:', error)
        })
    }, [api, selectedSessionId])

    const translateIncomingToast = useCallback((title: string, body: string): { title: string; body: string } => {
        const normalizedTitle = title.trim()
        const normalizedBody = body.trim()

        if (normalizedTitle === 'Ready for input') {
            const waitingMatch = normalizedBody.match(/^(.+)\s+is waiting in\s+(.+)$/i)
            if (waitingMatch) {
                const agent = waitingMatch[1]?.trim() ?? ''
                const sessionName = waitingMatch[2]?.trim() ?? ''
                return {
                    title: t('toast.ready.title'),
                    body: t('toast.ready.body', { agent, session: sessionName })
                }
            }
            return {
                title: t('toast.ready.title'),
                body: normalizedBody
            }
        }

        if (normalizedTitle === 'Permission Request') {
            return {
                title: t('toast.permission.title'),
                body: normalizedBody
            }
        }

        if (normalizedTitle === 'Task completed') {
            return {
                title: t('toast.task.completed'),
                body: normalizedBody
            }
        }

        if (normalizedTitle === 'Task failed') {
            return {
                title: t('toast.task.failed'),
                body: normalizedBody
            }
        }

        return { title, body }
    }, [t])

    const handleToast = useCallback((event: ToastEvent) => {
        const localized = translateIncomingToast(event.data.title, event.data.body)
        addToast({
            title: localized.title,
            body: localized.body,
            sessionId: event.data.sessionId,
            url: event.data.url
        })
    }, [addToast, translateIncomingToast])

    const globalEventSubscription = useMemo(() => getAppGlobalSseSubscription(), [])
    const sessionEventSubscription = useMemo(
        () => getAppSessionSseSubscription(selectedSessionId),
        [selectedSessionId]
    )
    const sseEnabled = Boolean(api && token)
    const showReconnectingBanner = sseDisconnected && !isSyncing

    // Mirrors the selected user's root paths where the SSE handler can read
    // them synchronously; must sit above the subscriptions themselves.
    useWorkspaceUserScopeSync(api)
    useFuePreferencesSync(api, authUser)

    const { subscriptionId: globalSubscriptionId, reconnect: reconnectGlobalSse } = useSSE({
        enabled: sseEnabled,
        token: token ?? '',
        baseUrl,
        subscription: globalEventSubscription,
        scope: 'global',
        onConnect: handleSseConnect,
        onDisconnect: handleSseDisconnect,
        onEvent: () => {},
        onToast: handleToast
    })

    const { subscriptionId: sessionSubscriptionId, reconnect: reconnectSessionSse } = useSSE({
        enabled: sseEnabled && Boolean(sessionEventSubscription),
        token: token ?? '',
        baseUrl,
        subscription: sessionEventSubscription ?? undefined,
        scope: 'full',
        onConnect: handleSessionSseConnect,
        onEvent: handleSseEvent
    })

    useVisibilityReporter({
        api,
        subscriptionId: globalSubscriptionId,
        enabled: sseEnabled,
        onSubscriptionLost: () => reconnectGlobalSse('subscription-lost')
    })

    useVisibilityReporter({
        api,
        subscriptionId: sessionSubscriptionId,
        onSubscriptionLost: () => reconnectSessionSse('subscription-lost'),
        enabled: sseEnabled && Boolean(sessionEventSubscription)
    })

    // Loading auth source
    if (isAuthSourceLoading) {
        return withPwaBanner(
            <div className="h-full flex items-center justify-center p-4">
                <LoadingState label={t('loading')} className="text-sm" />
            </div>,
        )
    }

    // Activation link or unauthenticated browser
    if (activationToken || !authSource) {
        return withPwaBanner(
            <LoginPrompt
                activationToken={activationToken}
                onSessionLogin={setSessionAuth}
                onLogin={setAccessToken}
                onClearActivation={() => {
                    clearActivationToken()
                    const { pathname, search, hash, state } = router.history.location
                    const params = new URLSearchParams(search)
                    params.delete('activate')
                    const nextSearch = params.toString()
                    router.history.replace(`${pathname}${nextSearch ? `?${nextSearch}` : ''}${hash}`, state)
                }}
                baseUrl={baseUrl}
                serverUrl={serverUrl}
                setServerUrl={setServerUrl}
                clearServerUrl={clearServerUrl}
                requireServerUrl={REQUIRE_SERVER_URL}
            />,
        )
    }

    if (needsBinding) {
        return withPwaBanner(
            <LoginPrompt
                mode="bind"
                onBind={bind}
                baseUrl={baseUrl}
                serverUrl={serverUrl}
                setServerUrl={setServerUrl}
                clearServerUrl={clearServerUrl}
                requireServerUrl={REQUIRE_SERVER_URL}
                error={authError ?? undefined}
            />,
        )
    }

    // Authenticating (also covers the gap before useAuth effect starts)
    if (isAuthLoading || (authSource && !token && !authError)) {
        return withPwaBanner(
            <div className="h-full flex items-center justify-center p-4">
                <LoadingState label={t('authorizing')} className="text-sm" />
            </div>,
        )
    }

    // Auth error
    if (authError || !token || !api) {
        if (authSource.type === 'accessToken' || authSource.type === 'session') {
            return withPwaBanner(
                <LoginPrompt
                    onSessionLogin={setSessionAuth}
                    onLogin={setAccessToken}
                    baseUrl={baseUrl}
                    serverUrl={serverUrl}
                    setServerUrl={setServerUrl}
                    clearServerUrl={clearServerUrl}
                    requireServerUrl={REQUIRE_SERVER_URL}
                    error={authError ?? t('login.error.authFailed')}
                />,
            )
        }

        // Telegram auth failed
        return withPwaBanner(
            <div className="p-4 space-y-3">
                <div className="text-base font-semibold">{t('login.title')}</div>
                <div className="text-sm text-red-600">
                    {authError ?? t('login.error.authFailed')}
                </div>
                <div className="text-xs text-[var(--app-hint)]">
                    Open this page from Telegram using the bot's "Open App" button (not "Open in browser").
                </div>
            </div>,
        )
    }

    if (authUser?.mustChangePassword) {
        return withPwaBanner(
            <ForcePasswordChangeScreen
                api={api}
                user={authUser}
                onChanged={updateAuthUser}
                onLogout={handleLogout}
            />,
        )
    }

    const inWorkspace = pathname === '/sessions'
        || pathname.startsWith('/sessions/')
        || pathname === '/console'
        || pathname.startsWith('/console/')
    const WorkspaceLayout = props.workspaceLayout
    const isAdmin = authUser ? authUser.role === 'admin' : undefined

    return (
        <AppContextProvider
            value={{
                api,
                token,
                baseUrl,
                authUser,
                isAdmin,
                logout: handleLogout,
                updateAuthUser,
                openUserManagement: () => { void router.navigate({ to: '/settings/connections', hash: 'users' }) },
                openAccountSettings: () => { void router.navigate({ to: '/settings/general', hash: 'account' }) },
                titleSuggestionAvailable
            }}
        >
            <VoiceProvider>
                <PwaUpdateBannerWithStatusOffset
                    isSyncing={isSyncing}
                    isReconnecting={showReconnectingBanner}
                />
                <SyncingBanner isSyncing={isSyncing} />
                <ReconnectingBanner
                    isReconnecting={showReconnectingBanner}
                    reason={sseDisconnectReason}
                />
                <VoiceErrorBanner />
                <OfflineBanner
                    isHubConnected={globalSubscriptionId !== null}
                    isReconnecting={showReconnectingBanner}
                />
                <RunnerVersionSkewBanner />
                <div className="h-full min-h-0 flex flex-col">
                    {inWorkspace && WorkspaceLayout ? <WorkspaceLayout /> : <Outlet />}
                </div>
                <ToastContainer />
                <InstallPrompt />
                <BugReportHost api={api} />
            </VoiceProvider>
        </AppContextProvider>
    )
}
