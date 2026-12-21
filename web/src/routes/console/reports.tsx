import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearch } from '@tanstack/react-router'
import type { BugReportSummary } from '@hapi/protocol'
import { BugReportList } from '@/components/BugReport/BugReportList'
import { DeployRunList } from '@/components/BugReport/DeployRunList'
import {
    countAttentionDeployRuns,
    countInProgressDeployRuns,
    isBugReportAdminAttention,
    isBugReportInProgress,
    isBugReportReporterAttention,
    isBugReportSettled,
    sortAdminBugReports,
    summarizeAdminBugReports
} from '@/components/BugReport/bugReportStatus'
import {
    SettingsPageContent,
    SettingsSection,
    settingsPillClass
} from '@/components/settings/SettingsPrimitives'
import { Button } from '@/components/ui/button'
import { useBugReportList, useDeployRuns } from '@/hooks/queries/useBugReports'
import { useAppContext } from '@/lib/app-context'
import { openBugReport, useBugReporterId } from '@/lib/bugReportOpener'
import { useTranslation } from '@/lib/use-translation'

type ReportsFilter = 'all' | 'attention' | 'in_progress' | 'waiting_reporter' | 'settled'

function matchesFilter(report: BugReportSummary, filter: ReportsFilter): boolean {
    switch (filter) {
        case 'all':
            return true
        case 'attention':
            return isBugReportAdminAttention(report.status)
        case 'in_progress':
            return isBugReportInProgress(report.status)
        case 'waiting_reporter':
            return isBugReportReporterAttention(report.status)
        case 'settled':
            return isBugReportSettled(report.status)
    }
}

export default function ConsoleReportsPage() {
    const { t } = useTranslation()
    const { api } = useAppContext()
    const navigate = useNavigate()
    const reporterId = useBugReporterId()
    const mine = useBugReportList(api, reporterId, 'mine')
    const isAdmin = mine.data?.isAdmin === true
    const all = useBugReportList(isAdmin ? api : null, reporterId, 'all')
    const deploys = useDeployRuns(isAdmin ? api : null, reporterId)
    const { report: openReportId } = useSearch({ strict: false }) as { report?: string }

    const [filter, setFilter] = useState<ReportsFilter>('all')
    const [showDeployHistory, setShowDeployHistory] = useState(false)
    const redirectedNonAdminRef = useRef<string | null>(null)
    const nonAdminDeepLink = mine.data && !isAdmin && openReportId ? openReportId : null

    useEffect(() => {
        if (!nonAdminDeepLink || redirectedNonAdminRef.current === nonAdminDeepLink) return
        redirectedNonAdminRef.current = nonAdminDeepLink
        void navigate({
            to: '/sessions',
            search: { report: nonAdminDeepLink },
            replace: true
        })
    }, [navigate, nonAdminDeepLink])

    const sortedAll = useMemo(
        () => sortAdminBugReports(all.data?.reports ?? []),
        [all.data?.reports]
    )
    const summary = useMemo(
        () => summarizeAdminBugReports(sortedAll),
        [sortedAll]
    )

    // Deep-linked reports (e.g. from Web Push) must never be hidden behind an active filter.
    useEffect(() => {
        if (!openReportId) return
        const target = sortedAll.find((report) => report.id === openReportId)
        if (target && !matchesFilter(target, filter)) {
            setFilter('all')
        }
    }, [openReportId, sortedAll, filter])

    const filteredReports = useMemo(
        () => sortedAll.filter((report) => matchesFilter(report, filter)),
        [sortedAll, filter]
    )

    const deployRuns = deploys.data?.runs ?? []
    const deployAttentionCount = countAttentionDeployRuns(deployRuns)
    const deployInProgressCount = countInProgressDeployRuns(deployRuns)
    const hasPriorityDeploy = Boolean(deploys.data?.configured && (deployAttentionCount > 0 || deployInProgressCount > 0))

    if (mine.isLoading && !mine.data) {
        return (
            <SettingsPageContent>
                <div className="pw-ledger py-3 text-[13px] text-[var(--app-hint)]">{t('loading')}</div>
            </SettingsPageContent>
        )
    }

    // Non-admin user landing on `/console/reports`: redirect deep links to their
    // left-sidebar drawer, or keep a graceful fallback to their own reports.
    if (mine.data && !isAdmin) {
        if (openReportId) {
            return (
                <SettingsPageContent>
                    <div className="pw-ledger py-3 text-[13px] text-[var(--app-hint)]">{t('loading')}</div>
                </SettingsPageContent>
            )
        }
        return (
            <SettingsPageContent>
                <div className="pw-ledger flex flex-wrap items-center justify-between gap-3 py-3 text-[13.5px] text-[var(--app-hint)]">
                    <span>{t('console.reports.adminOnlyHint')}</span>
                    <div className="flex items-center gap-2">
                        <Button type="button" size="sm" variant="outline" onClick={() => openBugReport()}>
                            {t('bugReport.title')}
                        </Button>
                        <Button type="button" size="sm" onClick={() => void navigate({ to: '/sessions' })}>
                            {t('console.reports.backToSidebar')}
                        </Button>
                    </div>
                </div>
                {mine.data.reports.length > 0 ? (
                    <SettingsSection title={t('bugReport.mine')}>
                        <BugReportList
                            api={api}
                            reports={mine.data.reports}
                            workspaceUserId={reporterId}
                            isAdmin={false}
                            toneRole="reporter"
                            emptyText={t('bugReport.emptyMine')}
                        />
                    </SettingsSection>
                ) : null}
            </SettingsPageContent>
        )
    }

    const priorityDeploySection = isAdmin && hasPriorityDeploy ? (
        <SettingsSection title={t('deploy.section')}>
            <DeployRunList api={api} workspaceUserId={reporterId} />
        </SettingsSection>
    ) : null

    const deployHistoryToggle = isAdmin && deploys.data?.configured && !hasPriorityDeploy ? (
        <div className="pt-2">
            <button
                type="button"
                onClick={() => setShowDeployHistory((prev) => !prev)}
                aria-expanded={showDeployHistory}
                className="pw-eyebrow inline-flex items-center gap-2 text-[var(--app-hint)] transition-colors duration-300 hover:text-[var(--app-fg)]"
            >
                <span className="pw-plus" data-open={showDeployHistory || undefined} aria-hidden="true" />
                <span>{t('deploy.historyToggle')}</span>
                {deployRuns.length > 0 ? <span className="tabular-nums">{deployRuns.length}</span> : null}
            </button>
            {showDeployHistory ? (
                <div className="mt-3">
                    <DeployRunList api={api} workspaceUserId={reporterId} />
                </div>
            ) : null}
        </div>
    ) : null

    const filterOptions: Array<{ id: ReportsFilter; label: string; count: number }> = [
        { id: 'all', label: t('console.reports.filter.all'), count: summary.total },
        { id: 'attention', label: t('console.reports.filter.attention'), count: summary.attention },
        { id: 'in_progress', label: t('console.reports.filter.inProgress'), count: summary.inProgress },
        { id: 'waiting_reporter', label: t('console.reports.filter.waitingReporter'), count: summary.waitingReporter },
        { id: 'settled', label: t('console.reports.filter.settled'), count: summary.settled },
    ]

    const kpiLoading = all.isLoading && !all.data

    return (
        <SettingsPageContent>
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4" data-testid="console-reports-kpis">
                <button
                    type="button"
                    onClick={() => setFilter(filter === 'attention' ? 'all' : 'attention')}
                    className="pw-ledger flex cursor-pointer flex-col gap-1 py-3 text-left transition-colors hover:text-[var(--app-fg)]"
                >
                    <span className="pw-eyebrow text-[var(--app-hint)]">{t('console.reports.kpi.needsHuman')}</span>
                    <span className={`pw-title tabular-nums ${summary.needsHuman > 0 ? 'text-[var(--app-accent)]' : 'text-[var(--app-fg)]'}`}>
                        {kpiLoading ? '—' : summary.needsHuman}
                    </span>
                </button>
                <button
                    type="button"
                    onClick={() => setFilter(filter === 'in_progress' ? 'all' : 'in_progress')}
                    className="pw-ledger flex cursor-pointer flex-col gap-1 py-3 text-left transition-colors hover:text-[var(--app-fg)]"
                >
                    <span className="pw-eyebrow text-[var(--app-hint)]">{t('console.reports.kpi.inProgress')}</span>
                    <span className="pw-title tabular-nums text-[var(--app-fg)]">{kpiLoading ? '—' : summary.inProgress}</span>
                </button>
                <button
                    type="button"
                    onClick={() => setFilter(filter === 'attention' ? 'all' : 'attention')}
                    className="pw-ledger flex cursor-pointer flex-col gap-1 py-3 text-left transition-colors hover:text-[var(--app-fg)]"
                >
                    <span className="pw-eyebrow text-[var(--app-hint)]">{t('console.reports.kpi.awaitingDeploy')}</span>
                    <span className={`pw-title tabular-nums ${summary.awaitingDeploy > 0 ? 'text-[var(--app-accent)]' : 'text-[var(--app-fg)]'}`}>
                        {kpiLoading ? '—' : summary.awaitingDeploy}
                    </span>
                </button>
                <button
                    type="button"
                    onClick={() => setFilter(filter === 'settled' ? 'all' : 'settled')}
                    className="pw-ledger flex cursor-pointer flex-col gap-1 py-3 text-left transition-colors hover:text-[var(--app-fg)]"
                >
                    <span className="pw-eyebrow text-[var(--app-hint)]">{t('console.reports.kpi.settled')}</span>
                    <span className="pw-title tabular-nums text-[var(--app-hint)]">{kpiLoading ? '—' : summary.settled}</span>
                </button>
            </div>

            {priorityDeploySection}

            <SettingsSection title={t('bugReport.all')}>
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label={t('bugReport.all')}>
                        {filterOptions.map((item) => (
                            <button
                                key={item.id}
                                type="button"
                                role="tab"
                                aria-selected={filter === item.id}
                                onClick={() => setFilter(item.id)}
                                className={settingsPillClass(filter === item.id)}
                            >
                                <span>{item.label}</span>
                                <span className={`ml-1.5 tabular-nums ${filter === item.id ? 'opacity-80' : 'text-[var(--app-hint)]'}`}>
                                    {item.count}
                                </span>
                            </button>
                        ))}
                    </div>
                    <Button type="button" size="sm" variant="outline" onClick={() => openBugReport()}>
                        {t('bugReport.title')}
                    </Button>
                </div>

                {all.isError ? (
                    <div className="pw-ledger py-3 text-[13px] text-[var(--app-accent)]">{t('bugReport.loadError')}</div>
                ) : all.data ? (
                    <BugReportList
                        api={api}
                        reports={filteredReports}
                        workspaceUserId={reporterId}
                        isAdmin
                        showReporter
                        toneRole="admin"
                        openId={openReportId}
                        deployRuns={deployRuns}
                        deployConfigured={deploys.data?.configured}
                        emptyText={filter === 'all' ? t('bugReport.emptyAll') : t('console.reports.emptyFilter')}
                    />
                ) : (
                    <div className="pw-ledger py-3 text-[13px] text-[var(--app-hint)]">{t('loading')}</div>
                )}
            </SettingsSection>

            {deployHistoryToggle}
        </SettingsPageContent>
    )
}
