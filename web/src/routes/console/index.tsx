import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { verifyFeatureMap } from 'virtual:verify-feature-map'
import { getNamespaceFromToken } from '@/components/settings/SettingsNav'
import {
    ArrowRightIcon,
    SettingsPageContent,
    SettingsSection,
    settingsRowClass
} from '@/components/settings/SettingsPrimitives'
import { useBugReportList, useDeployRuns } from '@/hooks/queries/useBugReports'
import { useMachines } from '@/hooks/queries/useMachines'
import { useSessions } from '@/hooks/queries/useSessions'
import { useTasks } from '@/hooks/queries/useTasks'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { useAppContext } from '@/lib/app-context'
import { useBugReporterId } from '@/lib/bugReportOpener'
import { queryKeys } from '@/lib/query-keys'
import { useTranslation } from '@/lib/use-translation'
import { buildReviewInbox } from './inboxScoring'

const BYTES_PER_GIB = 1024 * 1024 * 1024

function formatGiB(bytes: number): string {
    const gib = bytes / BYTES_PER_GIB
    return gib >= 100 ? `${Math.round(gib)} GB` : `${gib.toFixed(1)} GB`
}

function formatPercent(rate: number | null | undefined): string {
    if (rate == null) return '—'
    return `${Math.round(rate * 100)}%`
}

export default function ConsoleOverviewPage() {
    const { api, token } = useAppContext()
    const { t } = useTranslation()
    const navigate = useNavigate()
    const { activeUser } = useActiveWorkspaceUser(api)
    const { machines } = useMachines(api, true)
    const { tasks } = useTasks(api, { includeArchived: true })
    const { sessions } = useSessions(api)
    const reporterId = useBugReporterId()

    const isOwner = getNamespaceFromToken(token) === 'default'
    const isPilot = activeUser?.pilot === true
    const workspaceUserId = activeUser?.id ?? null

    const worktreesQuery = useQuery({
        queryKey: queryKeys.machineWorktrees,
        queryFn: async () => {
            if (!api?.getMachineWorktrees) return { summaries: [], retainDays: 7 }
            return await api.getMachineWorktrees()
        },
        enabled: Boolean(api?.getMachineWorktrees),
        staleTime: 30_000,
        refetchOnWindowFocus: false
    })

    const skillReposQuery = useQuery({
        queryKey: queryKeys.skillRepos(workspaceUserId),
        queryFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.getSkillRepos(workspaceUserId)
        },
        enabled: Boolean(api),
        staleTime: 15_000,
        refetchOnWindowFocus: false
    })

    const trustQuery = useQuery({
        queryKey: queryKeys.trustSummary(workspaceUserId ?? '', '30d'),
        queryFn: async () => {
            if (!api || !workspaceUserId) throw new Error('API unavailable')
            return await api.getTrustSummary(workspaceUserId, '30d')
        },
        enabled: Boolean(api && isPilot && workspaceUserId),
        staleTime: 30_000,
        refetchOnWindowFocus: false,
        retry: false
    })

    const mineReports = useBugReportList(api, reporterId, 'mine')
    const isAdmin = mineReports.data?.isAdmin === true
    const deploys = useDeployRuns(isAdmin ? api : null, reporterId)

    const diskMetrics = useMemo(() => {
        const online = machines.filter((m) => m.active)
        let worstFreeBytes: number | null = null
        let worstUsedPct: number | null = null
        let lowDisk = false
        for (const machine of online) {
            const health = machine.health
            if (health?.diskFreeBytes !== undefined && health?.diskTotalBytes !== undefined && health.diskTotalBytes > 0) {
                const usedPct = Math.round(((health.diskTotalBytes - health.diskFreeBytes) / health.diskTotalBytes) * 100)
                if (worstFreeBytes === null || health.diskFreeBytes < worstFreeBytes) {
                    worstFreeBytes = health.diskFreeBytes
                    worstUsedPct = usedPct
                }
                if ((health.diskMinFreeBytes ?? 0) > 0 && health.diskFreeBytes < health.diskMinFreeBytes!) {
                    lowDisk = true
                } else if (usedPct >= 95) {
                    lowDisk = true
                }
            }
        }
        const reclaimable = (worktreesQuery.data?.summaries ?? []).reduce(
            (sum, entry) => sum + entry.reclaimableCount,
            0
        )
        return { onlineCount: online.length, totalCount: machines.length, worstFreeBytes, worstUsedPct, lowDisk, reclaimable }
    }, [machines, worktreesQuery.data])

    const skillMetrics = useMemo(() => {
        const repos = skillReposQuery.data?.repos ?? []
        const enabled = repos.filter((r) => r.enabled)
        const totalSkills = enabled.reduce((sum, r) => sum + r.skillCount, 0)
        return { repoCount: enabled.length, totalSkills }
    }, [skillReposQuery.data])

    const deployMetrics = useMemo(() => {
        const runs = deploys.data?.runs ?? []
        const activeOrReady = runs.filter((run) => run.status === 'ready' || run.status === 'checking' || run.status === 'deploying' || run.status === 'watching')
        const openMine = (mineReports.data?.reports ?? []).filter((r) => r.status !== 'closed' && r.status !== 'deployed' && r.status !== 'duplicate' && r.status !== 'not_ours')
        return {
            pendingDeploys: activeOrReady.length,
            openReports: openMine.length
        }
    }, [deploys.data, mineReports.data])

    const featuredMapItems = useMemo(() => verifyFeatureMap.slice(0, 3), [])
    const inboxSummary = useMemo(() => {
        if (!isPilot) return { total: 0, high: 0, low: 0 }
        const pendingBySession = new Map(sessions.map((session) => [session.id, session.pendingRequestsCount ?? 0]))
        const items = buildReviewInbox(tasks, (task) => (task.currentSessionId ? pendingBySession.get(task.currentSessionId) ?? 0 : 0))
        return {
            total: items.length,
            high: items.filter((item) => item.riskLevel === 'high').length,
            low: items.filter((item) => item.batchAction !== null).length
        }
    }, [isPilot, sessions, tasks])

    return (
        <SettingsPageContent>
            <div className={`grid grid-cols-2 gap-x-6 gap-y-2 ${isPilot ? 'sm:grid-cols-4' : 'sm:grid-cols-3'}`} data-testid="console-kpi-grid">
                {isPilot ? (
                    <button
                        type="button"
                        onClick={() => void navigate({ to: '/console/trust' })}
                        className="pw-ledger group flex cursor-pointer flex-col py-3 text-left transition-opacity hover:opacity-80"
                    >
                        <span className="pw-eyebrow text-[var(--app-hint)]">{t('settings.trust.kpi.acceptance')}</span>
                        <span className="pw-title mt-auto pt-1.5 tabular-nums text-[var(--app-fg)]">
                            {formatPercent(trustQuery.data?.handoffs.acceptanceRate)}
                        </span>
                        <span className="mt-1 text-[12px] tabular-nums text-[var(--app-hint)]">
                            {trustQuery.data?.interventions.medianPerTask != null
                                ? t('console.overview.kpi.trustDetail', { median: trustQuery.data.interventions.medianPerTask })
                                : t('console.overview.kpi.openTab')}
                        </span>
                    </button>
                ) : null}

                <button
                    type="button"
                    onClick={() => void navigate({ to: '/console/machines' })}
                    className="pw-ledger group flex cursor-pointer flex-col py-3 text-left transition-opacity hover:opacity-80"
                >
                    <span className="pw-eyebrow text-[var(--app-hint)]">{t('console.overview.kpi.machines')}</span>
                    <span className={`pw-title mt-auto pt-1.5 tabular-nums ${diskMetrics.lowDisk ? 'text-[var(--app-accent)]' : 'text-[var(--app-fg)]'}`}>
                        {diskMetrics.worstUsedPct !== null ? `${diskMetrics.worstUsedPct}%` : `${diskMetrics.onlineCount}/${diskMetrics.totalCount}`}
                    </span>
                    <span className="mt-1 text-[12px] tabular-nums text-[var(--app-hint)]">
                        {diskMetrics.worstFreeBytes !== null
                            ? t('console.overview.kpi.diskDetail', { free: formatGiB(diskMetrics.worstFreeBytes), reclaimable: diskMetrics.reclaimable })
                            : t('console.overview.kpi.machinesOnline', { count: diskMetrics.onlineCount })}
                    </span>
                </button>

                <button
                    type="button"
                    onClick={() => void navigate({ to: '/console/skills' })}
                    className="pw-ledger group flex cursor-pointer flex-col py-3 text-left transition-opacity hover:opacity-80"
                >
                    <span className="pw-eyebrow text-[var(--app-hint)]">{t('settings.skills.title')}</span>
                    <span className="pw-title mt-auto pt-1.5 tabular-nums text-[var(--app-fg)]">
                        {skillMetrics.totalSkills}
                    </span>
                    <span className="mt-1 text-[12px] tabular-nums text-[var(--app-hint)]">
                        {t('console.overview.kpi.skillsDetail', { repos: skillMetrics.repoCount })}
                    </span>
                </button>

                <button
                    type="button"
                    onClick={() => void navigate({ to: '/console/deploy' })}
                    className="pw-ledger group flex cursor-pointer flex-col py-3 text-left transition-opacity hover:opacity-80"
                >
                    <span className="pw-eyebrow text-[var(--app-hint)]">{t('console.overview.kpi.deploys')}</span>
                    <span className={`pw-title mt-auto pt-1.5 tabular-nums ${deployMetrics.pendingDeploys > 0 ? 'text-[var(--app-accent)]' : 'text-[var(--app-fg)]'}`}>
                        {deployMetrics.pendingDeploys}
                    </span>
                    <span className="mt-1 text-[12px] tabular-nums text-[var(--app-hint)]">
                        {t('console.overview.kpi.reportsDetail', { count: deployMetrics.openReports })}
                    </span>
                </button>
            </div>

            <SettingsSection title={t('console.overview.section.quickAccess')}>
                {isPilot && inboxSummary.total > 0 ? (
                    <button
                        type="button"
                        onClick={() => void navigate({ to: '/console/inbox' })}
                        className={`pw-row-fill group flex w-full cursor-pointer items-center justify-between gap-4 text-left ${settingsRowClass}`}
                    >
                        <div className="min-w-0">
                            <div className={`text-[15px] font-medium ${inboxSummary.high > 0 ? 'text-[var(--app-accent)]' : 'text-[var(--app-fg)]'}`}>
                                {t('console.overview.action.reviewInbox', { count: inboxSummary.total })}
                            </div>
                            <div className="mt-0.5 text-[13px] text-[var(--app-hint)]">
                                {t('console.overview.action.reviewInboxHint', { high: inboxSummary.high, low: inboxSummary.low })}
                            </div>
                        </div>
                        <ArrowRightIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)] transition-colors group-hover:text-[var(--app-fg)]" />
                    </button>
                ) : null}

                {diskMetrics.reclaimable > 0 ? (
                    <button
                        type="button"
                        onClick={() => void navigate({ to: '/console/machines' })}
                        className={`pw-row-fill group flex w-full cursor-pointer items-center justify-between gap-4 text-left ${settingsRowClass}`}
                    >
                        <div className="min-w-0">
                            <div className="text-[15px] font-medium text-[var(--app-accent)]">
                                {t('console.overview.action.reclaimWorktrees', { count: diskMetrics.reclaimable })}
                            </div>
                            <div className="mt-0.5 text-[13px] text-[var(--app-hint)]">
                                {t('console.overview.action.reclaimHint')}
                            </div>
                        </div>
                        <ArrowRightIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)] transition-colors group-hover:text-[var(--app-fg)]" />
                    </button>
                ) : null}

                {isOwner ? (
                    <button
                        type="button"
                        onClick={() => void navigate({ to: '/console/usage' })}
                        className={`pw-row-fill group flex w-full cursor-pointer items-center justify-between gap-4 text-left ${settingsRowClass}`}
                    >
                        <div className="min-w-0">
                            <div className="text-[15px] text-[var(--app-fg)]">{t('settings.usage.title')}</div>
                            <div className="mt-0.5 text-[13px] text-[var(--app-hint)]">{t('settings.usage.summary')}</div>
                        </div>
                        <ArrowRightIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)] transition-colors group-hover:text-[var(--app-fg)]" />
                    </button>
                ) : null}

                <button
                    type="button"
                    onClick={() => void navigate({ to: '/console/skills' })}
                    className={`pw-row-fill group flex w-full cursor-pointer items-center justify-between gap-4 text-left ${settingsRowClass}`}
                >
                    <div className="min-w-0">
                        <div className="text-[15px] text-[var(--app-fg)]">{t('settings.skills.title')}</div>
                        <div className="mt-0.5 text-[13px] text-[var(--app-hint)]">{t('settings.skills.summary')}</div>
                    </div>
                    <ArrowRightIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)] transition-colors group-hover:text-[var(--app-fg)]" />
                </button>

                {isPilot && isOwner ? (
                    <button
                        type="button"
                        onClick={() => void navigate({ to: '/console/triggers' })}
                        className={`pw-row-fill group flex w-full cursor-pointer items-center justify-between gap-4 text-left ${settingsRowClass}`}
                    >
                        <div className="min-w-0">
                            <div className="text-[15px] text-[var(--app-fg)]">{t('console.triggers.title')}</div>
                            <div className="mt-0.5 text-[13px] text-[var(--app-hint)]">{t('console.triggers.summary')}</div>
                        </div>
                        <ArrowRightIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)] transition-colors group-hover:text-[var(--app-fg)]" />
                    </button>
                ) : null}

                {isPilot ? (
                    <button
                        type="button"
                        onClick={() => void navigate({ to: '/console/gardener' })}
                        className={`pw-row-fill group flex w-full cursor-pointer items-center justify-between gap-4 text-left ${settingsRowClass}`}
                    >
                        <div className="min-w-0">
                            <div className="text-[15px] text-[var(--app-fg)]">{t('console.gardener.title')}</div>
                            <div className="mt-0.5 text-[13px] text-[var(--app-hint)]">{t('console.gardener.summary')}</div>
                        </div>
                        <ArrowRightIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)] transition-colors group-hover:text-[var(--app-fg)]" />
                    </button>
                ) : null}

                <button
                    type="button"
                    onClick={() => void navigate({ to: '/console/deploy' })}
                    className={`pw-row-fill group flex w-full cursor-pointer items-center justify-between gap-4 text-left ${settingsRowClass}`}
                >
                    <div className="min-w-0">
                        <div className="text-[15px] text-[var(--app-fg)]">{t('console.deploy.title')}</div>
                        <div className="mt-0.5 text-[13px] text-[var(--app-hint)]">{t('bugReport.settingsSummary')}</div>
                    </div>
                    <ArrowRightIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)] transition-colors group-hover:text-[var(--app-fg)]" />
                </button>
            </SettingsSection>

            {isPilot && featuredMapItems.length > 0 ? (
                <SettingsSection
                    title={t('console.overview.section.featureMap', { count: verifyFeatureMap.length })}
                    description={t('console.map.description')}
                >
                    {featuredMapItems.map((entry) => (
                        <button
                            key={entry.file}
                            type="button"
                            onClick={() => void navigate({ to: '/console/map' })}
                            className={`pw-row-fill group flex w-full cursor-pointer items-center justify-between gap-4 text-left ${settingsRowClass}`}
                        >
                            <div className="min-w-0">
                                <div className="truncate text-[15px] text-[var(--app-fg)]">{entry.title}</div>
                                <div className="mt-0.5 truncate font-mono text-[12px] text-[var(--app-hint)]">
                                    {entry.routes.join(', ')}
                                </div>
                            </div>
                            <ArrowRightIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)] transition-colors group-hover:text-[var(--app-fg)]" />
                        </button>
                    ))}
                    <button
                        type="button"
                        onClick={() => void navigate({ to: '/console/map' })}
                        className={`pw-row-fill group flex w-full cursor-pointer items-center justify-between gap-4 text-left ${settingsRowClass}`}
                    >
                        <span className="text-[13px] font-semibold text-[var(--app-fg)]">
                            {t('console.overview.action.viewAllMap', { count: verifyFeatureMap.length })}
                        </span>
                        <ArrowRightIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)] transition-colors group-hover:text-[var(--app-fg)]" />
                    </button>
                </SettingsSection>
            ) : null}
        </SettingsPageContent>
    )
}
