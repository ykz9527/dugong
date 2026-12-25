import { Suspense, lazy, useCallback, useEffect, useMemo, useRef } from 'react'
import { usePageEnter } from '@/lib/use-page-enter'
import { useQueryClient } from '@tanstack/react-query'
import {
    Navigate,
    Outlet,
    createRootRoute,
    createRoute,
    createRouter,
    redirect,
    useLocation,
    useMatchRoute,
    useNavigate,
    useParams,
    lazyRouteComponent,
    useSearch,
} from '@tanstack/react-router'
import { getScrollRestorationKey } from '@/lib/scrollRestorationKey'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { App } from '@/App'
import { SessionView, loadSessionChat } from '@/components/SessionView'
import { SidebarHeader } from '@/components/SidebarHeader'
import { RouteErrorFallback } from '@/components/RouteErrorFallback'
import { recordClientEvent } from '@/lib/errorRing'
import { GitHubStarButton, GitHubStarIcon, STAR_INVITE_AFTER_MS, StarInvite, firstUseAt } from '@/components/GitHubStar'
import { useFue } from '@/lib/use-fue'
import { FueDot } from '@/components/Fue'
import { BugReportIcon } from '@/components/BugReport/BugReportIcon'
import { countAttentionDeployRuns, summarizeAdminBugReports } from '@/components/BugReport/bugReportStatus'
import { openBugReport, useBugReporterId } from '@/lib/bugReportOpener'
import { TaskSwitcher, countAttentionTasks } from '@/components/Tasks/TaskSwitcher'
import { useNewTaskDialog } from '@/components/Tasks/useNewTaskDialog'
import { LoadingState } from '@/components/LoadingState'
import { useAppContext } from '@/lib/app-context'
import { useAppGoBack } from '@/hooks/useAppGoBack'
import { isTelegramApp } from '@/hooks/useTelegram'
import { useSidebarResize } from '@/hooks/useSidebarResize'
import { AssistantHeaderButton, AssistantHost, useIsSplitLayout } from '@/components/Assistant/AssistantHost'
import { useBugReportList, useDeployRuns } from '@/hooks/queries/useBugReports'
import { useMachines } from '@/hooks/queries/useMachines'
import { useSession } from '@/hooks/queries/useSession'
import { useSessions } from '@/hooks/queries/useSessions'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { useTasks } from '@/hooks/queries/useTasks'
import { queryKeys } from '@/lib/query-keys'
import { ConsoleChromeProvider, parseConsoleSearch, useConsoleOpenSessionId, type ConsoleChrome } from '@/lib/consoleChrome'
import { useTranslation } from '@/lib/use-translation'
import { initializeSessionLastSeen, markSessionSeen } from '@/lib/sessionLastSeen'
import { useSessionBrowserTitle } from '@/hooks/useSessionBrowserTitle'
import { getSupersedingSessionId, prepareFollowSupersedingSession, shouldFollowSupersedingSession } from '@/routes/sessions/followSupersedingSession'
import { setSharePendingTransfer } from '@/lib/sharePendingState'
import { deleteShareTransfer, parseShareSearch } from '@/lib/shareTransfer'

const NewSession = lazy(() => import('@/components/NewSession').then((m) => ({ default: m.NewSession })))
const WorkspaceBrowser = lazy(() => import('@/components/WorkspaceBrowser').then((m) => ({ default: m.WorkspaceBrowser })))

function usePrefetchSessionChat(): void {
    useEffect(() => {
        const idle = window.requestIdleCallback ?? ((cb: () => void) => window.setTimeout(cb, 1500))
        const cancel = window.cancelIdleCallback ?? window.clearTimeout
        const handle = idle(() => { void loadSessionChat() })
        return () => cancel(handle)
    }, [])
}

function ChunkFallback() {
    return (
        <div className="flex h-full flex-1 items-center justify-center p-4">
            <LoadingState className="text-sm" />
        </div>
    )
}

// Routes off the main path load on first visit, keeping them (and what only
// they import) out of the entry chunk every device downloads and parses.
const FilesPage = lazyRouteComponent(() => import('@/routes/sessions/files'))
const FilePage = lazyRouteComponent(() => import('@/routes/sessions/file'))
const TerminalPage = lazyRouteComponent(() => import('@/routes/sessions/terminal'))
const SettingsLayout = lazyRouteComponent(() => import('@/routes/settings/layout'))
const SettingsHubPage = lazyRouteComponent(() => import('@/routes/settings'))
const SettingsGeneralPage = lazyRouteComponent(() => import('@/routes/settings/general'))
const SettingsDisplayPage = lazyRouteComponent(() => import('@/routes/settings/display'))
const SettingsChatPage = lazyRouteComponent(() => import('@/routes/settings/chat'))
const SettingsVoicePage = lazyRouteComponent(() => import('@/routes/settings/voice'))
const SettingsVoiceVoicesPage = lazyRouteComponent(() => import('@/routes/settings/voice-voices'))
const SettingsVoiceAdvancedPage = lazyRouteComponent(() => import('@/routes/settings/voice-advanced'))
const SettingsMachinesPage = lazyRouteComponent(() => import('@/routes/settings/machines'))
const SettingsAboutPage = lazyRouteComponent(() => import('@/routes/settings/about'))
const SettingsUsersPage = lazyRouteComponent(() => import('@/routes/settings/users'))
const SettingsGitHostPage = lazyRouteComponent(() => import('@/routes/settings/git-host'))
const SettingsWeixinPage = lazyRouteComponent(() => import('@/routes/settings/weixin'))
const SettingsStoragePage = lazyRouteComponent(() => import('@/routes/settings/storage'))
const SettingsUsagePage = lazyRouteComponent(() => import('@/routes/settings/usage'))
const SettingsTrustPage = lazyRouteComponent(() => import('@/routes/settings/trust'))
const SettingsSkillsPage = lazyRouteComponent(() => import('@/routes/settings/skills'))
const SettingsBugReportsPage = lazyRouteComponent(() => import('@/routes/settings/bug-reports'))
const ConsoleLayout = lazyRouteComponent(() => import('@/routes/console/layout'))
const ConsoleDispatchPage = lazyRouteComponent(() => import('@/routes/console'))
const ConsoleReportsPage = lazyRouteComponent(() => import('@/routes/console/reports'))
const ConsoleAutomationPage = lazyRouteComponent(() => import('@/routes/console/automation'))
const ConsoleKnowledgePage = lazyRouteComponent(() => import('@/routes/console/knowledge'))
const ConsoleTriggersPage = lazyRouteComponent(() => import('@/routes/console/triggers'))
const ConsoleGardenerPage = lazyRouteComponent(() => import('@/routes/console/gardener'))
const SharePage = lazyRouteComponent(() => import('@/routes/share'))
const GoalPage = lazyRouteComponent(() => import('@/routes/sessions/goal'))

function BackIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <polyline points="15 18 9 12 15 6" />
        </svg>
    )
}

function PlusIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
    )
}

function FolderOpenIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        </svg>
    )
}

function ConsoleIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
            aria-hidden="true"
        >
            <rect x="3" y="3" width="7" height="9" />
            <rect x="14" y="3" width="7" height="5" />
            <rect x="14" y="12" width="7" height="9" />
            <rect x="3" y="16" width="7" height="5" />
        </svg>
    )
}

function SettingsIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
    )
}

function SessionsPage() {
    const { api, baseUrl } = useAppContext()
    usePrefetchSessionChat()
    const navigate = useNavigate()
    const pathname = useLocation({ select: location => location.pathname })
    const contentRef = useRef<HTMLDivElement>(null)
    usePageEnter(contentRef, pathname)
    const matchRoute = useMatchRoute()
    const { t } = useTranslation()
    const { sessions, isLoading, error } = useSessions(api)
    const { machines } = useMachines(api, true)
    // Workspace browsing is opt-in per runner (`--workspace-root`); only show
    // browse affordances when at least one machine reported roots.
    const canBrowse = useMemo(
        () => machines.some(m => (m.metadata?.workspaceRoots?.length ?? 0) > 0),
        [machines]
    )
    const sessionMatch = matchRoute({ to: '/sessions/$sessionId', fuzzy: true })
    const selectedSessionId = sessionMatch && sessionMatch.sessionId !== 'new' ? sessionMatch.sessionId : null
    const consoleSessionId = useConsoleOpenSessionId()
    /** The conversation in view, on its own page or in the console's window. */
    const focusedSessionId = selectedSessionId ?? consoleSessionId
    const lastSessionIdRef = useRef<string | null>(null)
    useEffect(() => {
        if (selectedSessionId) {
            lastSessionIdRef.current = selectedSessionId
        }
    }, [selectedSessionId])
    const isConsole = pathname === '/console' || pathname.startsWith('/console/')
    const consoleFue = useFue('console-workspace')
    const focusedSession = useMemo(
        () => focusedSessionId ? sessions.find((session) => session.id === focusedSessionId) ?? null : null,
        [focusedSessionId, sessions]
    )
    useEffect(() => {
        if (isLoading || error) {
            return
        }
        initializeSessionLastSeen(baseUrl, sessions)
    }, [baseUrl, error, isLoading, sessions])
    useEffect(() => {
        if (!focusedSessionId || !focusedSession) {
            return
        }
        markSessionSeen(focusedSessionId, focusedSession.updatedAt)
    }, [focusedSessionId, focusedSession?.updatedAt])
    const isSessionsIndex = pathname === '/sessions' || pathname === '/sessions/'
    const sidebar = useSidebarResize()
    const newTask = useNewTaskDialog(api)
    const { tasks: sidebarTasks } = useTasks(api, { includeArchived: true })
    const { activeUser } = useActiveWorkspaceUser(api)
    const reporterId = useBugReporterId()
    const { report: deepLinkedReportId } = useSearch({ strict: false }) as { report?: string }
    const openReportId = isSessionsIndex && typeof deepLinkedReportId === 'string' && deepLinkedReportId
        ? deepLinkedReportId
        : null
    const mineBugReports = useBugReportList(api, reporterId, 'mine')
    const isBugAdmin = mineBugReports.data?.isAdmin === true
    const allBugReports = useBugReportList(isBugAdmin ? api : null, reporterId, 'all')
    const deployRuns = useDeployRuns(isBugAdmin ? api : null, reporterId)
    const adminConsoleAlertCount = useMemo(() => {
        if (!isBugAdmin) return 0
        const reports = allBugReports.data?.reports ?? []
        const awaitingDeployIds = new Set(reports.filter((report) => report.status === 'awaiting_deploy').map((report) => report.id))
        return summarizeAdminBugReports(reports).attention
            + countAttentionDeployRuns(deployRuns.data?.runs ?? [], awaitingDeployIds)
    }, [isBugAdmin, allBugReports.data, deployRuns.data])
    const pendingBySession = useMemo(
        () => new Map(sessions.map((session) => [session.id, session.pendingRequestsCount ?? 0])),
        [sessions]
    )
    const attentionCount = useMemo(
        () => countAttentionTasks(sidebarTasks, {
            pilot: activeUser?.pilot === true,
            pendingBySession
        }),
        [sidebarTasks, activeUser?.pilot, pendingBySession]
    )
    const split = useIsSplitLayout()
    // Clicking either the star button or the invite retires the invite.
    const starInvite = useFue('github-star-invite')
    const firstUse = firstUseAt(sidebarTasks)
    const showStarInvite = starInvite.status !== 'acknowledged'
        && firstUse !== null
        && Date.now() - firstUse >= STAR_INVITE_AFTER_MS
    // Always in the header, not only in the ⋯ menu: a problem is easiest to
    // report the moment it shows. The dot goes once the form has been opened.
    const bugReportFue = useFue('bug-report')
    const browseButton = canBrowse ? (
        <button
            type="button"
            onClick={() => navigate({ to: '/browse' })}
            className="p-1 rounded-full text-[var(--app-hint)] hover:text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] transition-colors"
            title={t('browse.nav')}
        >
            <FolderOpenIcon className="h-5 w-5" />
        </button>
    ) : null
    const bugReportButton = (
        <button
            type="button"
            onClick={() => {
                bugReportFue.dismiss()
                openBugReport({ sessionId: focusedSessionId })
            }}
            className="relative p-1 rounded-full text-[var(--app-hint)] hover:text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] transition-colors"
            title={t('bugReport.title')}
            aria-label={t('bugReport.title')}
        >
            <BugReportIcon className="h-5 w-5" />
            {bugReportFue.status !== 'acknowledged' ? <FueDot pulsing /> : null}
        </button>
    )
    // Every conversation starts as a task.
    const newTaskButton = (
        <button
            type="button"
            onClick={() => newTask.open()}
            className="pw-sweep flex h-8 w-8 items-center justify-center rounded-full bg-[var(--app-button)] text-[var(--app-button-text)]"
            title={t('board.newTask')}
        >
            <PlusIcon className="h-5 w-5" />
        </button>
    )
    const sidebarActions = (
        <div className="pw-sidebar-actions ml-auto flex shrink-0 items-center gap-1">
            {browseButton}
            {/* Full pill only with generous width; icon in the mid tier; hidden
                below 380px (still reachable in Settings -> About) so the core
                actions and `+` never cross the sidebar divider at 300-379px. */}
            <GitHubStarButton api={api} onClick={starInvite.dismiss} className="hidden @[450px]/sidebar:flex" />
            <GitHubStarIcon
                onClick={starInvite.dismiss}
                className="p-1 rounded-full text-[var(--app-hint)] hover:text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] transition-colors hidden @[380px]/sidebar:inline-flex @[450px]/sidebar:hidden"
            />
            {/* The phone's list has the floating button instead. */}
            {split ? <AssistantHeaderButton className={sidebarToggleClass} iconClassName="h-5 w-5" /> : null}
            {bugReportButton}
            <button
                type="button"
                onClick={() => {
                    consoleFue.dismiss()
                    void navigate({ to: adminConsoleAlertCount > 0 ? '/console/reports' : '/console' })
                }}
                className="relative p-1 rounded-full text-[var(--app-hint)] transition-colors hover:text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]"
                title={adminConsoleAlertCount > 0 ? t('console.titleWithAlerts', { count: adminConsoleAlertCount }) : t('console.title')}
                aria-label={adminConsoleAlertCount > 0 ? t('console.titleWithAlerts', { count: adminConsoleAlertCount }) : t('console.title')}
            >
                <ConsoleIcon className="h-5 w-5" />
                {adminConsoleAlertCount > 0 ? (
                    <span
                        data-testid="sidebar-console-alert-dot"
                        aria-hidden="true"
                        className="pointer-events-none absolute -right-1 -top-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[var(--app-accent)] px-1 text-[10px] font-semibold leading-none tabular-nums text-white"
                    >
                        {adminConsoleAlertCount > 99 ? '99+' : adminConsoleAlertCount}
                    </span>
                ) : consoleFue.status !== 'acknowledged' ? (
                    <FueDot pulsing />
                ) : null}
            </button>
            <button
                type="button"
                onClick={() => navigate({ to: '/settings' })}
                className="p-1 rounded-full text-[var(--app-hint)] hover:text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] transition-colors"
                title={t('settings.title')}
            >
                <SettingsIcon className="h-5 w-5" />
            </button>
            {newTaskButton}
        </div>
    )

    const consoleChrome: ConsoleChrome = {
        // The desktop goes back to the conversation it came from; the phone to its list.
        onBack: () => {
            const backSessionId = lastSessionIdRef.current
            if (split && backSessionId) {
                void navigate({ to: '/sessions/$sessionId', params: { sessionId: backSessionId }, ...PRESERVE_SESSION_SIDEBAR_SCROLL })
                return
            }
            void navigate({ to: '/sessions' })
        },
        actions: (
            <>
                {browseButton}
                <AssistantHeaderButton className={sidebarToggleClass} iconClassName="h-5 w-5" />
                {bugReportButton}
                {newTaskButton}
            </>
        )
    }

    return (
        <>
            <div className="flex h-full min-h-0">
            <div
                className={`${isSessionsIndex ? 'flex' : isConsole ? 'hidden' : 'hidden split:flex'} w-full shrink-0 flex-col bg-[var(--app-bg)]`}
                style={{ '--sidebar-w': `${sidebar.width}px` } as React.CSSProperties}
            >
                <div className="flex min-h-0 flex-1 flex-col pt-[env(safe-area-inset-top)]">
                    {error ? (
                        <div className="mx-auto w-full max-w-content px-3 py-2">
                            <div className="text-sm text-red-600">{error}</div>
                        </div>
                    ) : null}
                    <SidebarHeader
                        attentionCount={attentionCount}
                        actions={sidebarActions}
                    />
                    {showStarInvite ? <StarInvite onDismiss={starInvite.dismiss} /> : null}
                    <TaskSwitcher
                        api={api}
                        selectedSessionId={selectedSessionId}
                        openReportId={openReportId}
                        onCloseReport={() => {
                            if (openReportId) {
                                void navigate({ to: '/sessions', search: {}, replace: true })
                            }
                        }}
                    />
                </div>
            </div>

            {/* Resize handle - desktop only */}
            <div
                className={`sidebar-resize-handle hidden shrink-0 ${isConsole ? '' : 'split:block'}`}
                data-dragging={sidebar.isDragging || undefined}
                onPointerDown={sidebar.onPointerDown}
            />

            <div className={`${isSessionsIndex ? 'hidden split:flex' : 'flex'} min-w-0 flex-1 flex-col bg-[var(--app-bg)]`}>
                <div ref={contentRef} className="flex-1 min-h-0">
                    <ConsoleChromeProvider value={consoleChrome}>
                        <Outlet />
                    </ConsoleChromeProvider>
                </div>
            </div>
            <AssistantHost
                api={api}
                tasks={sidebarTasks}
                selectedSessionId={focusedSessionId}
                isSessionsIndex={isSessionsIndex}
            />
            </div>
            {/* Outside the sidebar column, which is hidden on a phone once a
                session is open — a dialog inside it would vanish with it. */}
            {newTask.dialog}
        </>
    )
}

function SessionsIndexPage() {
    return null
}

function SessionPage() {
    const goBack = useAppGoBack()
    const navigate = useNavigate()
    const { sessionId } = useParams({ from: '/sessions/$sessionId' })
    const { outline } = useSearch({ from: '/sessions/$sessionId' })
    const replaceSession = useCallback((nextSessionId: string) => navigate({
        to: '/sessions/$sessionId',
        params: { sessionId: nextSessionId },
        replace: true,
        ...PRESERVE_SESSION_SIDEBAR_SCROLL,
    }), [navigate])
    const clearOutline = useCallback(() => { void replaceSession(sessionId) }, [replaceSession, sessionId])
    return (
        <SessionView
            sessionId={sessionId}
            outline={outline}
            onBack={goBack}
            onSessionChange={replaceSession}
            onOutlineConsumed={clearOutline}
        />
    )
}

function SessionDetailRoute() {
    const { api } = useAppContext()
    const pathname = useLocation({ select: location => location.pathname })
    const { sessionId } = useParams({ from: '/sessions/$sessionId' })
    const navigate = useNavigate()
    const { session, notFound: sessionNotFound } = useSession(api, sessionId)
    useSessionBrowserTitle(session)
    const basePath = `/sessions/${sessionId}`
    const isChat = pathname === basePath || pathname === `${basePath}/`
    const supersedingSessionId = getSupersedingSessionId(sessionId, session?.metadata)
    const observedSessionRef = useRef<{
        sessionId: string
        supersedingSessionId: string | null
    } | null>(null)

    useEffect(() => {
        if (!session) {
            return
        }
        const shouldFollow = shouldFollowSupersedingSession(
            observedSessionRef.current,
            sessionId,
            session.metadata
        )
        observedSessionRef.current = { sessionId, supersedingSessionId }
        if (!shouldFollow || !supersedingSessionId) return
        prepareFollowSupersedingSession(sessionId, supersedingSessionId)
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId: supersedingSessionId },
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, session, sessionId, supersedingSessionId])

    useEffect(() => {
        if (!sessionNotFound) {
            return
        }
        navigate({
            to: '/sessions',
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, sessionNotFound, sessionId])

    if (sessionNotFound) {
        return (
            <div className="flex-1 flex items-center justify-center p-4">
                <LoadingState label="Session not found. Returning to sessions…" className="text-sm" />
            </div>
        )
    }

    return isChat ? <SessionPage /> : <Outlet />
}

/**
 * `/sessions/new` survives only for the share target, which needs a session to
 * deliver its payload into. Anything else that lands here — an old bookmark, a
 * stale link — goes home: new conversations start as cards.
 */
function NewSessionRoutePage() {
    const { shareTransferId } = newSessionRoute.useSearch()
    if (!shareTransferId) {
        return <Navigate to="/sessions" replace />
    }
    return <NewSessionPage />
}

function NewSessionPage() {
    const { api } = useAppContext()
    const navigate = useNavigate()
    const goBack = useAppGoBack()
    const queryClient = useQueryClient()
    const { machines, isLoading: machinesLoading, error: machinesError } = useMachines(api, true)
    const { t } = useTranslation()
    const { directory: initialDirectory, machineId: initialMachineId, shareTransferId } = newSessionRoute.useSearch()

    const handleCancel = useCallback(() => {
        if (shareTransferId) {
            void deleteShareTransfer(shareTransferId)
        }
        navigate({
            to: '/sessions',
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, shareTransferId])

    const handleSuccess = useCallback((sessionId: string) => {
        if (shareTransferId) {
            setSharePendingTransfer(shareTransferId, sessionId)
        }
        void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
        // Replace current page with /sessions to clear spawn flow from history
        navigate({
            to: '/sessions',
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
        // Then navigate to new session
        requestAnimationFrame(() => {
            navigate({
                to: '/sessions/$sessionId',
                params: { sessionId },
                ...PRESERVE_SESSION_SIDEBAR_SCROLL,
            })
        })
    }, [navigate, queryClient, shareTransferId])

    const handleChooseFolder = useCallback((args: { machineId: string | null; directory: string }) => {
        // Forward the currently-selected machine so /browse opens scoped to
        // it rather than falling back to `hapi:lastMachineId`, which can
        // disagree if the user changed machines without yet creating a
        // session. Preserve shareTransferId so a share-target spawn that
        // detours through /browse still seeds the composer after success.
        const search: { machineId?: string; shareTransferId?: string } = {}
        if (args.machineId) search.machineId = args.machineId
        if (shareTransferId) search.shareTransferId = shareTransferId
        navigate({ to: '/browse', search })
    }, [navigate, shareTransferId])

    return (
        <div className="flex h-full min-h-0 flex-col">
            <div className="flex items-center gap-2 border-b border-[var(--app-border)] bg-[var(--app-bg)] p-3 pt-[calc(0.75rem+env(safe-area-inset-top))]">
                {!isTelegramApp() && (
                    <button
                        type="button"
                        onClick={goBack}
                        className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]"
                    >
                        <BackIcon />
                    </button>
                )}
                <div className="flex-1 font-semibold">{t('newSession.title')}</div>
            </div>

            <div
                className="app-scroll-y flex-1 min-h-0"
                style={{ paddingBottom: 'calc(var(--app-floating-bottom-offset, 0px) + env(safe-area-inset-bottom))' }}
            >
                {machinesError ? (
                    <div className="p-3 text-sm text-red-600">
                        {machinesError}
                    </div>
                ) : null}

                <Suspense fallback={<ChunkFallback />}>
                    <NewSession
                        api={api}
                        machines={machines}
                        isLoading={machinesLoading}
                        onCancel={handleCancel}
                        onSuccess={handleSuccess}
                        onChooseFolder={handleChooseFolder}
                        initialDirectory={initialDirectory}
                        initialMachineId={initialMachineId}
                    />
                </Suspense>
            </div>
        </div>
    )
}

function BrowsePage() {
    const { api } = useAppContext()
    const navigate = useNavigate()
    const goBack = useAppGoBack()
    const { machines, isLoading: machinesLoading } = useMachines(api, true)
    const { t } = useTranslation()
    const { machineId: initialMachineId, shareTransferId } = browseRoute.useSearch()
    const newTask = useNewTaskDialog(api, { onCreated: () => navigate({ to: '/sessions' }) })

    const handleStartSession = useCallback((machineId: string, directory: string) => {
        // A share still needs a session to land its payload in, which only the
        // share flow's own composer produces. Everything else starts as a card.
        if (shareTransferId) {
            navigate({ to: '/sessions/new', search: { directory, machineId, shareTransferId } })
            return
        }
        newTask.open({ workdir: directory, machineId })
    }, [navigate, newTask, shareTransferId])

    return (
        <div className="flex h-full min-h-0 flex-col">
            <div className="flex items-center gap-2 border-b border-[var(--app-rule)] bg-[var(--app-bg)] p-3 pt-[calc(0.75rem+env(safe-area-inset-top))]">
                {!isTelegramApp() && (
                    <button
                        type="button"
                        onClick={goBack}
                        className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]"
                    >
                        <BackIcon />
                    </button>
                )}
                <div className="flex-1 text-[17px] font-medium tracking-[-0.02em]">{t('browse.title')}</div>
            </div>

            <div className="flex-1 min-h-0">
                <Suspense fallback={<ChunkFallback />}>
                    <WorkspaceBrowser
                        api={api}
                        machines={machines}
                        machinesLoading={machinesLoading}
                        onStartSession={handleStartSession}
                        initialMachineId={initialMachineId}
                    />
                </Suspense>
            </div>
            {newTask.dialog}
        </div>
    )
}

function RootRouteApp() {
    return <App workspaceLayout={SessionsPage} />
}

const rootRoute = createRootRoute({
    component: RootRouteApp,
})

const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    // Redirect while the route loads, not from a one-shot <Navigate> render:
    // a direct link like `/?token=...` strips its sign-in params with a history
    // replace that can race the index redirect. If the router settled on `/`
    // after that race, the already-fired <Navigate> rendered nothing and the
    // app stayed blank under a `/sessions` address bar. Keep the search so the
    // sign-in params survive until auth has read and cleared them.
    beforeLoad: ({ search }) => {
        throw redirect({ to: '/sessions', search, replace: true })
    },
})

const sessionsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/sessions',
    component: Outlet,
})

const consoleRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/console',
    component: ConsoleLayout,
})

const consoleIndexRoute = createRoute({
    getParentRoute: () => consoleRoute,
    path: '/',
    validateSearch: parseConsoleSearch,
    component: ConsoleDispatchPage,
})

const consoleInboxRoute = createRoute({
    getParentRoute: () => consoleRoute,
    path: 'inbox',
    beforeLoad: () => {
        throw redirect({ to: '/console', replace: true })
    },
    component: ConsoleDispatchPage,
})

const consoleAutomationRoute = createRoute({
    getParentRoute: () => consoleRoute,
    path: 'automation',
    beforeLoad: () => {
        throw redirect({ to: '/console/triggers', replace: true })
    },
    component: ConsoleAutomationPage,
})

const consoleKnowledgeRoute = createRoute({
    getParentRoute: () => consoleRoute,
    path: 'knowledge',
    beforeLoad: () => {
        throw redirect({ to: '/console/skills', replace: true })
    },
    component: ConsoleKnowledgePage,
})

const consoleUsageRoute = createRoute({
    getParentRoute: () => consoleRoute,
    path: 'usage',
    component: SettingsUsagePage,
})

const consoleTrustRoute = createRoute({
    getParentRoute: () => consoleRoute,
    path: 'trust',
    component: SettingsTrustPage,
})

const consoleSkillsRoute = createRoute({
    getParentRoute: () => consoleRoute,
    path: 'skills',
    component: SettingsSkillsPage,
})

const consoleTriggersRoute = createRoute({
    getParentRoute: () => consoleRoute,
    path: 'triggers',
    validateSearch: (search: Record<string, unknown>): { create?: 'github_issue_label' | 'github_ci_failure' } => {
        const raw = search.create
        if (raw === 'github_issue_label' || raw === 'github_ci_failure') return { create: raw }
        return {}
    },
    component: ConsoleTriggersPage,
})

const consoleGardenerRoute = createRoute({
    getParentRoute: () => consoleRoute,
    path: 'gardener',
    validateSearch: (search: Record<string, unknown>): { create?: boolean } => {
        if (search.create === true || search.create === 'true' || search.create === '1') return { create: true }
        return {}
    },
    component: ConsoleGardenerPage,
})

const consoleMachinesRoute = createRoute({
    getParentRoute: () => consoleRoute,
    path: 'machines',
    component: SettingsMachinesPage,
})

const consoleReportsRoute = createRoute({
    getParentRoute: () => consoleRoute,
    path: 'reports',
    validateSearch: (search: Record<string, unknown>): { report?: string } =>
        typeof search.report === 'string' && search.report ? { report: search.report } : {},
    component: ConsoleReportsPage,
})

const consoleDeployRoute = createRoute({
    getParentRoute: () => consoleRoute,
    path: 'deploy',
    validateSearch: (search: Record<string, unknown>): { report?: string } =>
        typeof search.report === 'string' && search.report ? { report: search.report } : {},
    beforeLoad: ({ search }) => {
        throw redirect({ to: '/console/reports', search, replace: true })
    },
    component: ConsoleReportsPage,
})

const sessionsIndexRoute = createRoute({
    getParentRoute: () => sessionsRoute,
    path: '/',
    validateSearch: (search: Record<string, unknown>): { report?: string } =>
        typeof search.report === 'string' && search.report ? { report: search.report } : {},
    component: SessionsIndexPage,
})

const goalRoute = createRoute({
    getParentRoute: () => sessionsRoute,
    path: 'goals/$goalId',
    component: GoalPage,
})

const sessionDetailRoute = createRoute({
    getParentRoute: () => sessionsRoute,
    path: '$sessionId',
    validateSearch: (search: Record<string, unknown>): { outline?: boolean } => {
        const outline = search.outline === true || search.outline === 'true'
        return outline ? { outline: true } : {}
    },
    component: SessionDetailRoute,
})

const sessionFilesRoute = createRoute({
    getParentRoute: () => sessionDetailRoute,
    path: 'files',
    validateSearch: (search: Record<string, unknown>): { tab?: 'changes' | 'directories'; query?: string } => {
        const tabValue = typeof search.tab === 'string' ? search.tab : undefined
        const tab = tabValue === 'directories'
            ? 'directories'
            : tabValue === 'changes'
                ? 'changes'
                : undefined
        const query = typeof search.query === 'string' && search.query.length > 0
            ? search.query
            : undefined

        return {
            ...(tab ? { tab } : {}),
            ...(query ? { query } : {}),
        }
    },
    component: FilesPage,
})

const sessionTerminalRoute = createRoute({
    getParentRoute: () => sessionDetailRoute,
    path: 'terminal',
    component: TerminalPage,
})

type SessionFileSearch = {
    path: string
    staged?: boolean
    tab?: 'changes' | 'directories'
    query?: string
    origin?: 'chat'
}

const sessionFileRoute = createRoute({
    getParentRoute: () => sessionDetailRoute,
    path: 'file',
    validateSearch: (search: Record<string, unknown>): SessionFileSearch => {
        const path = typeof search.path === 'string' ? search.path : ''
        const staged = search.staged === true || search.staged === 'true'
            ? true
            : search.staged === false || search.staged === 'false'
                ? false
                : undefined

        const tabValue = typeof search.tab === 'string' ? search.tab : undefined
        const tab = tabValue === 'directories'
            ? 'directories'
            : tabValue === 'changes'
                ? 'changes'
                : undefined
        const query = typeof search.query === 'string' && search.query.length > 0
            ? search.query
            : undefined
        const origin = search.origin === 'chat' ? 'chat' : undefined

        const result: SessionFileSearch = { path }
        if (staged !== undefined) {
            result.staged = staged
        }
        if (tab !== undefined) {
            result.tab = tab
        }
        if (query !== undefined) {
            result.query = query
        }
        if (origin !== undefined) {
            result.origin = origin
        }
        return result
    },
    component: FilePage,
})

type NewSessionSearch = {
    directory?: string
    machineId?: string
    shareTransferId?: string
}

const newSessionRoute = createRoute({
    getParentRoute: () => sessionsRoute,
    path: 'new',
    validateSearch: (search: Record<string, unknown>): NewSessionSearch => {
        const result: NewSessionSearch = {}
        if (typeof search.directory === 'string' && search.directory) {
            result.directory = search.directory
        }
        if (typeof search.machineId === 'string' && search.machineId) {
            result.machineId = search.machineId
        }
        if (typeof search.shareTransferId === 'string' && search.shareTransferId) {
            result.shareTransferId = search.shareTransferId
        }
        return result
    },
    component: NewSessionRoutePage,
})

const browseRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/browse',
    validateSearch: (search: Record<string, unknown>): { machineId?: string; shareTransferId?: string } => {
        const result: { machineId?: string; shareTransferId?: string } = {}
        if (typeof search.machineId === 'string' && search.machineId) {
            result.machineId = search.machineId
        }
        if (typeof search.shareTransferId === 'string' && search.shareTransferId) {
            result.shareTransferId = search.shareTransferId
        }
        return result
    },
    component: BrowsePage,
})

const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings',
    component: SettingsLayout,
})

const settingsIndexRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: '/',
    component: SettingsHubPage,
})

const settingsGeneralRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'general',
    component: SettingsGeneralPage,
})

const settingsDisplayRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'display',
    component: SettingsDisplayPage,
})

const settingsChatRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'chat',
    component: SettingsChatPage,
})

const settingsVoiceRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'voice',
    component: SettingsVoicePage,
})

const settingsVoiceVoicesRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'voice/voices',
    component: SettingsVoiceVoicesPage,
})

const settingsVoiceAdvancedRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'voice/advanced',
    component: SettingsVoiceAdvancedPage,
})

const settingsMachinesRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'machines',
    beforeLoad: () => {
        throw redirect({ to: '/console/machines', replace: true })
    },
    component: SettingsMachinesPage,
})

const settingsAboutRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'about',
    component: SettingsAboutPage,
})

const settingsUsersRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'users',
    component: SettingsUsersPage,
})

const settingsGitHostRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'git-host',
    component: SettingsGitHostPage,
})

const settingsWeixinRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'weixin',
    component: SettingsWeixinPage,
})

const settingsStorageRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'storage',
    component: SettingsStoragePage,
})

const settingsUsageRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'usage',
    beforeLoad: () => {
        throw redirect({ to: '/console/usage', replace: true })
    },
    component: SettingsUsagePage,
})

const settingsTrustRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'trust',
    beforeLoad: () => {
        throw redirect({ to: '/console/trust', replace: true })
    },
    component: SettingsTrustPage,
})

const settingsSkillsRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'skills',
    beforeLoad: () => {
        throw redirect({ to: '/console/skills', replace: true })
    },
    component: SettingsSkillsPage,
})

const settingsBugReportsRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'bug-reports',
    // `report`: open this one (a legacy push notification about it was tapped).
    validateSearch: (search: Record<string, unknown>): { report?: string } =>
        typeof search.report === 'string' && search.report ? { report: search.report } : {},
    component: SettingsBugReportsPage,
})

// Web Share Target landing route. Service worker (`web/src/sw.ts`)
// intercepts the manifest's `POST /share` and 303-redirects here with an
// IDB transfer id. `error=ingest` is set when the SW failed to write IDB.
// Native / deep-link clients open `/share#url=&text=&title=` (fragment, not
// query) so shared content is never part of the HTTP request line.
const shareRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/share',
    validateSearch: (search: Record<string, unknown>) => parseShareSearch(search),
    component: SharePage,
})

export const routeTree = rootRoute.addChildren([
    indexRoute,
    sessionsRoute.addChildren([
        sessionsIndexRoute,
        newSessionRoute,
        goalRoute,
        sessionDetailRoute.addChildren([
            sessionTerminalRoute,
            sessionFilesRoute,
            sessionFileRoute,
        ]),
    ]),
    consoleRoute.addChildren([
        consoleIndexRoute,
        consoleInboxRoute,
        consoleReportsRoute,
        consoleAutomationRoute,
        consoleKnowledgeRoute,
        consoleUsageRoute,
        consoleTrustRoute,
        consoleSkillsRoute,
        consoleTriggersRoute,
        consoleGardenerRoute,
        consoleMachinesRoute,
        consoleDeployRoute,
    ]),
    browseRoute,
    settingsRoute.addChildren([
        settingsIndexRoute,
        settingsGeneralRoute,
        settingsDisplayRoute,
        settingsChatRoute,
        settingsVoiceRoute,
        settingsVoiceVoicesRoute,
        settingsVoiceAdvancedRoute,
        settingsMachinesRoute,
        settingsSkillsRoute,
        settingsWeixinRoute,
        settingsUsersRoute,
        settingsGitHostRoute,
        settingsStorageRoute,
        settingsUsageRoute,
        settingsTrustRoute,
        settingsBugReportsRoute,
        settingsAboutRoute,
    ]),
    shareRoute,
])

type RouterHistory = Parameters<typeof createRouter>[0]['history']

export function createAppRouter(history?: RouterHistory) {
    return createRouter({
        routeTree,
        history,
        scrollRestoration: true,
        getScrollRestorationKey,
        defaultErrorComponent: RouteErrorFallback,
        defaultOnCatch: (error) => {
            recordClientEvent('error', error.message || 'Route error', error.stack)
        },
    })
}

export type AppRouter = ReturnType<typeof createAppRouter>

declare module '@tanstack/react-router' {
    interface Register {
        router: AppRouter
    }
}

function sidebarToggleClass(active: boolean): string {
    return `p-1 rounded-full transition-colors ${
        active
            ? 'bg-[var(--app-subtle-bg)] text-[var(--app-link)]'
            : 'text-[var(--app-hint)] hover:text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]'
    }`
}
