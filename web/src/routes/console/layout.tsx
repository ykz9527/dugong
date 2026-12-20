import { useEffect, useMemo, useRef } from 'react'
import { Outlet, useLocation, useNavigate } from '@tanstack/react-router'
import { FueDot } from '@/components/Fue'
import { getNamespaceFromToken } from '@/components/settings/SettingsNav'
import { useSessions } from '@/hooks/queries/useSessions'
import { useTasks } from '@/hooks/queries/useTasks'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { useAppContext } from '@/lib/app-context'
import { useFue } from '@/lib/use-fue'
import { usePageEnter } from '@/lib/use-page-enter'
import { useTranslation } from '@/lib/use-translation'
import { buildReviewInbox } from './inboxScoring'
import { consoleTabs, getConsoleTab } from './tabs'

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
    const { api, token } = useAppContext()
    const navigate = useNavigate()
    const pathname = useLocation({ select: (location) => location.pathname })
    const { activeUser } = useActiveWorkspaceUser(api)
    const { tasks } = useTasks(api, { includeArchived: true })
    const { sessions } = useSessions(api)
    const consoleFue = useFue('console-workspace')
    const trustFue = useFue('trust-dashboard')
    const skillsFue = useFue('skill-repos')
    const triggersFue = useFue('task-triggers')
    const gardenerFue = useFue('gardener')
    const mainRef = useRef<HTMLElement>(null)
    usePageEnter(mainRef, pathname)

    const { status: consoleFueStatus, dismiss: dismissConsoleFue } = consoleFue
    useEffect(() => {
        if (consoleFueStatus !== 'acknowledged') {
            dismissConsoleFue()
        }
    }, [consoleFueStatus, dismissConsoleFue])

    const isOwner = getNamespaceFromToken(token) === 'default'
    const isPilot = activeUser?.pilot === true
    const activeTab = getConsoleTab(pathname)

    const inboxSummary = useMemo(() => {
        if (!isPilot) return { count: 0, hasHighRisk: false }
        const pendingBySession = new Map(sessions.map((session) => [session.id, session.pendingRequestsCount ?? 0]))
        const items = buildReviewInbox(tasks, (task) => (task.currentSessionId ? pendingBySession.get(task.currentSessionId) ?? 0 : 0))
        return {
            count: items.length,
            hasHighRisk: items.some((item) => item.riskLevel === 'high')
        }
    }, [isPilot, sessions, tasks])

    const visibleTabs = consoleTabs.filter((tab) => {
        if ('ownerOnly' in tab && tab.ownerOnly && !isOwner) return false
        if ('pilotOnly' in tab && tab.pilotOnly && !isPilot) return false
        return true
    })

    return (
        <div className="flex h-full min-h-0 flex-col bg-[var(--app-bg)]" data-testid="console-layout">
            <header className="shrink-0 border-b border-[var(--app-rule)] bg-[var(--app-bg)] pt-[env(safe-area-inset-top)]">
                <div className="flex flex-wrap items-center gap-2 px-3 py-2.5 lg:px-6">
                    <button
                        type="button"
                        onClick={() => void navigate({ to: '/sessions' })}
                        aria-label={t('common.back')}
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors duration-300 hover:text-[var(--app-fg)] split:hidden"
                    >
                        <BackIcon />
                    </button>
                    <h1 className="mr-1 shrink-0 text-[17px] font-medium tracking-[-0.02em] text-[var(--app-fg)]">
                        {t('console.title')}
                    </h1>
                    <nav
                        aria-label={t('console.title')}
                        className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5"
                    >
                        {visibleTabs.map((tab) => {
                            const active = activeTab.id === tab.id
                            const showDot = !active && (
                                (tab.id === 'trust' && trustFue.status !== 'acknowledged')
                                || (tab.id === 'skills' && skillsFue.status !== 'acknowledged')
                                || (tab.id === 'triggers' && triggersFue.status !== 'acknowledged')
                                || (tab.id === 'gardener' && gardenerFue.status !== 'acknowledged')
                            )
                            return (
                                <button
                                    key={tab.id}
                                    type="button"
                                    aria-current={active ? 'page' : undefined}
                                    onClick={() => {
                                        if (tab.id === 'trust') trustFue.dismiss()
                                        if (tab.id === 'skills') skillsFue.dismiss()
                                        if (tab.id === 'triggers') triggersFue.dismiss()
                                        if (tab.id === 'gardener') gardenerFue.dismiss()
                                        void navigate({ to: tab.path })
                                    }}
                                    className={`relative shrink-0 cursor-pointer rounded-full border px-3 py-1 text-[13px] font-semibold transition-colors duration-300 ease-[var(--ease)] ${
                                        active
                                            ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                            : 'border-[var(--app-border)] text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)]'
                                    }`}
                                >
                                    <span>{t(tab.labelKey)}</span>
                                    {tab.id === 'inbox' && inboxSummary.count > 0 ? (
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
                                    {showDot ? <FueDot pulsing className="-right-0.5 -top-0.5" /> : null}
                                </button>
                            )
                        })}
                    </nav>
                    <button
                        type="button"
                        onClick={() => void navigate({ to: '/settings' })}
                        className="pw-ghost-sweep inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--app-border)] px-3 py-1 text-[12.5px] font-semibold text-[var(--app-fg)] hover:border-[var(--app-fg)] hover:text-[var(--app-bg)]"
                    >
                        <GearIcon />
                        <span>{t('console.preferences')}</span>
                    </button>
                </div>
            </header>

            <main ref={mainRef} className="app-scroll-y min-h-0 flex-1">
                <div className="mx-auto w-full max-w-[720px] px-4 pb-2 pt-6 lg:px-8 lg:pt-7">
                    <h2 className="pw-title text-[var(--app-fg)]">{t(activeTab.titleKey)}</h2>
                </div>
                <Outlet />
            </main>
        </div>
    )
}
