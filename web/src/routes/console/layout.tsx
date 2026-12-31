import { useMemo, useRef } from 'react'
import { Outlet, useLocation, useNavigate } from '@tanstack/react-router'
import {
    countAttentionDeployRuns,
    countInProgressDeployRuns,
    summarizeAdminBugReports
} from '@/components/BugReport/bugReportStatus'
import { buildGoalViewForSession, countAttentionGoals, goalTaskIds } from '@/components/Goals/goalView'
import { resolveIsAdmin, resolveNamespace } from '@/components/settings/SettingsNav'
import { WorkspaceUserPicker } from '@/components/WorkspaceUser/WorkspaceUserPicker'
import { useAssistantProposals } from '@/hooks/queries/useAssistant'
import { useBugReportList, useDeployRuns } from '@/hooks/queries/useBugReports'
import { useMachines } from '@/hooks/queries/useMachines'
import { useSessions } from '@/hooks/queries/useSessions'
import { useTaskGoals } from '@/hooks/queries/useTaskGoals'
import { useTasks } from '@/hooks/queries/useTasks'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { useAppContext } from '@/lib/app-context'
import { useBugReporterId } from '@/lib/bugReportOpener'
import { useConsoleChrome } from '@/lib/consoleChrome'
import { getSessionLastSeenAt, getSessionManualUnreadAt, useSessionLastSeenVersion } from '@/lib/sessionLastSeen'
import { usePageEnter } from '@/lib/use-page-enter'
import { useTranslation } from '@/lib/use-translation'
import { buildReviewInbox } from './inboxScoring'
import { isDiskLow } from './alerts'
import { consoleTabs, getConsoleTab, isConsoleSubTabActive } from './tabs'

function BackIcon() {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-5 w-5" aria-hidden="true">
            <path d="m15 18-6-6 6-6" />
        </svg>
    )
}

function GearIcon() {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="h-3.5 w-3.5" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09c-.66 0-1.25.4-1.51 1z" />
        </svg>
    )
}

export default function ConsoleLayout() {
    const { t } = useTranslation()
    const { api, token, authUser, isAdmin: ctxIsAdmin, namespace: ctxNamespace } = useAppContext()
    const isHubAdmin = resolveIsAdmin(ctxIsAdmin, token)
    const namespace = resolveNamespace(ctxNamespace, token)
    const navigate = useNavigate()
    const chrome = useConsoleChrome()
    const pathname = useLocation({ select: (location) => location.pathname })
    const { machines } = useMachines(api, true)
    const { tasks } = useTasks(api, { includeArchived: true })
    const { sessions } = useSessions(api)
    const { goals } = useTaskGoals(api && typeof api.getTaskGoals === 'function' ? api : null)
    const { activeUser } = useActiveWorkspaceUser(api)
    const { proposals } = useAssistantProposals(api, activeUser?.id ?? authUser?.workspaceUserId ?? null)
    const lastSeenVersion = useSessionLastSeenVersion()
    const reporterId = useBugReporterId()
    const mainRef = useRef<HTMLElement>(null)
    usePageEnter(mainRef, pathname)

    const isOwner = namespace === 'default'
    const activeTab = getConsoleTab(pathname)

    const openProposalCount = useMemo(
        () => proposals.filter((proposal) => proposal.status === 'open').length,
        [proposals]
    )

    const inboxSummary = useMemo(() => {
        const pendingBySession = new Map(sessions.map((session) => [session.id, session.pendingRequestsCount ?? 0]))
        const tasksById = new Map(tasks.map((task) => [task.id, task]))
        const sessionsById = new Map(sessions.map((session) => [session.id, session]))
        const goalViews = goals.map((goal) => buildGoalViewForSession(goal, tasksById, sessionsById, {
            getLastSeenAt: getSessionLastSeenAt,
            getManualUnreadAt: getSessionManualUnreadAt
        }))
        const attentionGoals = countAttentionGoals(goalViews)
        const heldTaskIds = goalViews.length > 0 ? goalTaskIds(goals) : null
        const standaloneTasks = heldTaskIds ? tasks.filter((task) => !heldTaskIds.has(task.id)) : tasks
        const items = buildReviewInbox(standaloneTasks, (task) => (task.currentSessionId ? pendingBySession.get(task.currentSessionId) ?? 0 : 0))
        return {
            count: items.length + attentionGoals + openProposalCount,
            hasHighRisk: attentionGoals > 0 || openProposalCount > 0 || items.some((item) => item.riskLevel === 'high'),
        }
    }, [sessions, tasks, goals, lastSeenVersion, openProposalCount])

    const mineReports = useBugReportList(api, reporterId, 'mine')
    const isAdmin = authUser ? isHubAdmin : mineReports.data?.isAdmin === true
    const allReports = useBugReportList(isAdmin ? api : null, reporterId, 'all')
    const deploys = useDeployRuns(isAdmin ? api : null, reporterId)

    const reportsBadge = useMemo(() => {
        if (!isAdmin) return { attentionCount: 0, activeCount: 0 }
        const reports = allReports.data?.reports ?? []
        const summary = summarizeAdminBugReports(reports)
        const awaitingDeployIds = new Set(reports.filter((report) => report.status === 'awaiting_deploy').map((report) => report.id))
        const deployRuns = deploys.data?.runs ?? []
        const deployAttention = countAttentionDeployRuns(deployRuns, awaitingDeployIds)
        const deployInProgress = countInProgressDeployRuns(deployRuns)
        return {
            attentionCount: summary.attention + deployAttention,
            activeCount: summary.active + deployAttention + deployInProgress,
        }
    }, [isAdmin, allReports.data, deploys.data])

    const hasSystemAlert = machines.some((machine) => machine.active && isDiskLow(machine.health))

    const visibleTabs = consoleTabs.filter((tab) => {
        if (tab.adminOnly && !isAdmin) return false
        if (tab.ownerOnly && !isOwner) return false
        return true
    })

    const visibleSubTabs = (activeTab.subTabs ?? []).filter((sub) => {
        if (sub.adminOnly && !isAdmin) return false
        if (sub.ownerOnly && !isOwner) return false
        return true
    })

    return (
        <div className="flex h-full min-h-0 flex-col bg-[var(--app-bg)]" data-testid="console-layout">
            <header className="@container/console shrink-0 border-b border-[var(--app-border)] bg-[var(--app-bg)] pt-[env(safe-area-inset-top)]">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-2 px-3 py-2.5 @[1000px]/console:flex-nowrap lg:px-6">
                    <button
                        type="button"
                        onClick={() => chrome ? chrome.onBack() : void navigate({ to: '/sessions' })}
                        aria-label={t('console.back')}
                        title={t('console.back')}
                        className="order-1 flex h-8 shrink-0 items-center justify-center gap-0.5 rounded-full text-[13px] font-semibold text-[var(--app-hint)] transition-colors duration-300 hover:text-[var(--app-fg)] max-split:w-8 split:pr-2"
                    >
                        <BackIcon />
                        <span className="max-split:hidden">{t('console.back')}</span>
                    </button>
                    <h1 className="order-1 mr-auto shrink-0 whitespace-nowrap text-[16px] font-semibold tracking-[-0.02em] text-[var(--app-fg)] @[1000px]/console:mr-1">
                        {t('console.title')}
                    </h1>
                    <nav
                        aria-label={t('console.title')}
                        className="order-3 flex w-full min-w-0 items-center gap-1.5 overflow-x-auto py-0.5 @[1000px]/console:order-2 @[1000px]/console:w-auto @[1000px]/console:flex-1"
                    >
                        {visibleTabs.map((tab) => {
                            const active = activeTab.id === tab.id
                            return (
                                <button
                                    key={tab.id}
                                    type="button"
                                    aria-current={active ? 'page' : undefined}
                                    onClick={() => {
                                        const firstVisibleSub = (tab.subTabs ?? []).find((sub) => {
                                            if (sub.adminOnly && !isAdmin) return false
                                            if (sub.ownerOnly && !isOwner) return false
                                            return true
                                        })
                                        void navigate({ to: firstVisibleSub?.path ?? tab.path })
                                    }}
                                    className={`relative shrink-0 cursor-pointer whitespace-nowrap rounded-full border px-3 py-1 text-[13px] font-semibold transition-colors duration-300 ease-[var(--ease)] ${
                                        active
                                            ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                            : 'border-[var(--app-border)] text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)]'
                                    }`}
                                >
                                    <span>{t(tab.labelKey)}</span>
                                    {tab.id === 'dispatch' && inboxSummary.count > 0 ? (
                                        <span
                                            className={`ml-1.5 tabular-nums ${
                                                active
                                                    ? 'opacity-80'
                                                    : inboxSummary.hasHighRisk
                                                        ? 'text-[var(--app-accent)]'
                                                        : 'text-[var(--app-hint)]'
                                            }`}
                                        >
                                            {inboxSummary.count}
                                        </span>
                                    ) : null}
                                    {tab.id === 'reports' && reportsBadge.attentionCount > 0 ? (
                                        <span
                                            data-testid="console-reports-tab-badge"
                                            className={`ml-1.5 tabular-nums ${
                                                active ? 'opacity-85' : 'text-[var(--app-accent)]'
                                            }`}
                                        >
                                            {reportsBadge.attentionCount}
                                        </span>
                                    ) : tab.id === 'reports' && reportsBadge.activeCount > 0 ? (
                                        <span
                                            data-testid="console-reports-tab-badge"
                                            className={`ml-1.5 tabular-nums ${
                                                active ? 'opacity-80' : 'text-[var(--app-hint)]'
                                            }`}
                                        >
                                            {reportsBadge.activeCount}
                                        </span>
                                    ) : null}
                                    {tab.id === 'system' && hasSystemAlert ? (
                                        <span
                                            aria-label={t('console.system.alertBadge')}
                                            className={`ml-1 font-bold ${active ? 'opacity-90' : 'text-[var(--app-accent)]'}`}
                                        >
                                            !
                                        </span>
                                    ) : null}
                                </button>
                            )
                        })}
                    </nav>
                    <div className="order-2 flex min-w-0 shrink items-center gap-1 @[1000px]/console:order-3 @[1000px]/console:shrink-0">
                    <WorkspaceUserPicker
                        api={api}
                        className="mr-1 min-w-0 max-w-[88px] border-0 border-b border-[var(--app-rule)] bg-transparent py-1 text-[14px] text-[var(--app-fg)] focus:outline-none focus-visible:border-[var(--app-accent)] sm:max-w-[140px]"
                    />
                    <button
                        type="button"
                        onClick={() => void navigate({ to: '/settings' })}
                        aria-label={t('console.preferences')}
                        className="pw-ghost-sweep inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--app-border)] px-3 py-1 text-[12.5px] font-semibold text-[var(--app-fg)] hover:border-[var(--app-fg)] hover:text-[var(--app-bg)] max-sm:border-transparent max-sm:px-1.5"
                    >
                        <GearIcon />
                        <span className="hidden sm:inline">{t('console.preferences')}</span>
                    </button>
                    {chrome?.actions}
                    </div>
                </div>
            </header>

            <main ref={mainRef} className={`app-scroll-y relative min-h-0 flex-1 ${activeTab.id === 'dispatch' ? '[--settings-max-w:1320px]' : '[--settings-max-w:920px]'}`}>
                <div className="mx-auto w-full max-w-[var(--settings-max-w)] px-4 pt-6 lg:px-8 lg:pt-7">
                    <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[var(--app-rule)] pb-4">
                        <div className="min-w-0 max-w-[66ch]">
                            <p className="pw-eyebrow text-[var(--app-hint)]">{t(activeTab.eyebrowKey)}</p>
                            <h2 className="pw-title mt-1 text-[var(--app-fg)]">{t(activeTab.titleKey)}</h2>
                            <p className="mt-1.5 text-[13.5px] leading-relaxed text-[var(--app-hint)]">
                                {t(activeTab.leadKey)}
                            </p>
                        </div>
                        {visibleSubTabs.length > 1 ? (
                            <div
                                className="flex shrink-0 flex-wrap items-center gap-1.5"
                                role="navigation"
                                aria-label={t(activeTab.titleKey)}
                            >
                                {visibleSubTabs.map((sub) => {
                                    const subActive = isConsoleSubTabActive(pathname, sub)
                                    return (
                                        <button
                                            key={sub.id}
                                            type="button"
                                            aria-current={subActive ? 'page' : undefined}
                                            onClick={() => void navigate({ to: sub.path })}
                                            className={`shrink-0 cursor-pointer whitespace-nowrap rounded-full border px-3 py-1 text-[12.5px] font-semibold transition-colors duration-200 ${
                                                subActive
                                                    ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                                    : 'border-[var(--app-border)] text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)]'
                                            }`}
                                        >
                                            {t(sub.labelKey)}
                                        </button>
                                    )
                                })}
                            </div>
                        ) : null}
                    </div>
                </div>
                <Outlet />
            </main>
        </div>
    )
}
