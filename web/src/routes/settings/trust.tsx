import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { TRUST_WINDOWS, type TrustWindow } from '@hapi/protocol'
import { Button } from '@/components/ui/button'
import {
    ArrowRightIcon,
    SettingsPageContent,
    SettingsRow,
    SettingsSection,
    settingsPillClass,
    settingsRowClass
} from '@/components/settings/SettingsPrimitives'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { useFue } from '@/lib/use-fue'
import { useTranslation } from '@/lib/use-translation'

function formatPercent(rate: number | null): string {
    if (rate === null) return '—'
    return `${Math.round(rate * 100)}%`
}

function formatNumber(value: number | null): string {
    if (value === null) return '—'
    return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

export default function SettingsTrustPage() {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const navigate = useNavigate()
    const { activeUser, isLoading: usersLoading } = useActiveWorkspaceUser(api)
    const trustFue = useFue('trust-dashboard')
    const [windowRange, setWindowRange] = useState<TrustWindow>('30d')

    const isPilot = activeUser?.pilot === true
    const workspaceUserId = activeUser?.id ?? null

    // Dismiss the discovery dot if the user landed on /settings/trust directly.
    const { status: trustFueStatus, dismiss: dismissTrustFue } = trustFue
    useEffect(() => {
        if (isPilot && trustFueStatus !== 'acknowledged') {
            dismissTrustFue()
        }
    }, [isPilot, trustFueStatus, dismissTrustFue])

    const query = useQuery({
        queryKey: queryKeys.trustSummary(workspaceUserId ?? '', windowRange),
        queryFn: async () => {
            if (!api || !workspaceUserId) throw new Error('API unavailable')
            return await api.getTrustSummary(workspaceUserId, windowRange)
        },
        enabled: Boolean(api && isPilot && workspaceUserId),
        staleTime: 30_000,
        refetchOnWindowFocus: false,
        retry: false
    })

    if (!usersLoading && !isPilot) {
        return (
            <SettingsPageContent>
                <SettingsSection>
                    <SettingsRow
                        label={t('settings.trust.pilotOnly')}
                        description={t('settings.trust.pilotOnlyHint')}
                    />
                </SettingsSection>
            </SettingsPageContent>
        )
    }

    const data = query.data
    const decidedHandoffs = data ? data.handoffs.accepted + data.handoffs.merged + data.handoffs.rejected : 0
    const acceptedHandoffs = data ? data.handoffs.accepted + data.handoffs.merged : 0

    return (
        <SettingsPageContent>
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div
                    className="flex flex-wrap gap-2"
                    role="radiogroup"
                    aria-label={t('settings.trust.range.label')}
                >
                    {TRUST_WINDOWS.map((option) => (
                        <button
                            key={option}
                            type="button"
                            role="radio"
                            aria-checked={windowRange === option}
                            onClick={() => setWindowRange(option)}
                            className={settingsPillClass(windowRange === option)}
                        >
                            {t(`settings.trust.range.${option}`)}
                        </button>
                    ))}
                </div>
                <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void query.refetch()}
                    disabled={query.isLoading || query.isFetching || !isPilot}
                >
                    {query.isFetching ? t('settings.trust.refreshing') : t('settings.trust.refresh')}
                </Button>
            </div>

            {usersLoading || query.isLoading ? (
                <SettingsSection>
                    <SettingsRow label={t('settings.trust.loading')} />
                </SettingsSection>
            ) : null}

            {query.error ? (
                <SettingsSection>
                    <div role="alert" className={settingsRowClass}>
                        <div className="text-[15px] text-[var(--app-fg)]">{t('settings.trust.error')}</div>
                        <div className="mt-0.5 text-[13px] leading-snug text-[var(--app-accent)]">
                            {query.error instanceof Error ? query.error.message : String(query.error)}
                        </div>
                    </div>
                </SettingsSection>
            ) : null}

            {data ? (
                <>
                    <div className="grid grid-cols-2 gap-x-6 sm:grid-cols-4" data-testid="trust-kpi-grid">
                        <div style={{ ['--i' as string]: 0 }} className="pw-ledger flex flex-col py-3">
                            <div className="pw-eyebrow text-[var(--app-hint)]">{t('settings.trust.kpi.acceptance')}</div>
                            <div className="pw-title mt-auto pt-1.5 tabular-nums text-[var(--app-fg)]">
                                {formatPercent(data.handoffs.acceptanceRate)}
                            </div>
                            <div className="mt-1 text-[12px] tabular-nums text-[var(--app-hint)]">
                                {decidedHandoffs > 0
                                    ? t('settings.trust.kpi.acceptanceDetail', {
                                        accepted: acceptedHandoffs,
                                        decided: decidedHandoffs,
                                        evidence: formatPercent(data.handoffs.evidenceRate)
                                    })
                                    : t('settings.trust.kpi.acceptanceEmpty')}
                            </div>
                        </div>

                        <div style={{ ['--i' as string]: 1 }} className="pw-ledger flex flex-col py-3">
                            <div className="pw-eyebrow text-[var(--app-hint)]">{t('settings.trust.kpi.autoReviewClean')}</div>
                            <div className="pw-title mt-auto pt-1.5 tabular-nums text-[var(--app-fg)]">
                                {formatPercent(data.autoReviews.cleanRate)}
                            </div>
                            <div className="mt-1 text-[12px] tabular-nums text-[var(--app-hint)]">
                                {data.autoReviews.ok > 0
                                    ? (data.autoReviews.ruleFindings > 0
                                        ? t('settings.trust.kpi.autoReviewDetailWithRules', {
                                            clean: data.autoReviews.clean,
                                            ok: data.autoReviews.ok,
                                            rules: data.autoReviews.ruleFindings
                                        })
                                        : t('settings.trust.kpi.autoReviewDetail', {
                                            clean: data.autoReviews.clean,
                                            ok: data.autoReviews.ok
                                        }))
                                    : t('settings.trust.kpi.autoReviewEmpty')}
                            </div>
                        </div>

                        <div style={{ ['--i' as string]: 2 }} className="pw-ledger flex flex-col py-3">
                            <div className="pw-eyebrow text-[var(--app-hint)]">{t('settings.trust.kpi.interventions')}</div>
                            <div className="pw-title mt-auto pt-1.5 tabular-nums text-[var(--app-fg)]">
                                {formatNumber(data.interventions.medianPerTask)}
                            </div>
                            <div className="mt-1 text-[12px] tabular-nums text-[var(--app-hint)]">
                                {data.interventions.tasksMeasured > 0
                                    ? t('settings.trust.kpi.interventionsDetail', {
                                        avg: formatNumber(data.interventions.avgPerTask),
                                        tasks: data.interventions.tasksMeasured
                                    })
                                    : t('settings.trust.kpi.interventionsEmpty')}
                            </div>
                        </div>

                        <div style={{ ['--i' as string]: 3 }} className="pw-ledger flex flex-col py-3">
                            <div className="pw-eyebrow text-[var(--app-hint)]">{t('settings.trust.kpi.rework')}</div>
                            <div
                                className={`pw-title mt-auto pt-1.5 tabular-nums ${
                                    data.automation.escalatedTasks > 0 ? 'text-[var(--app-accent)]' : 'text-[var(--app-fg)]'
                                }`}
                            >
                                {data.automation.reworkTotal}
                            </div>
                            <div
                                className={`mt-1 text-[12px] tabular-nums ${
                                    data.automation.escalatedTasks > 0 ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'
                                }`}
                            >
                                {data.automation.escalatedTasks > 0
                                    ? t('settings.trust.kpi.reworkEscalated', { count: data.automation.escalatedTasks })
                                    : t('settings.trust.kpi.reworkPrs', {
                                        merged: data.overview.prsMerged,
                                        prs: data.overview.tasksWithPr
                                    })}
                            </div>
                        </div>
                    </div>

                    <SettingsSection title={t('settings.trust.section.breakdown')}>
                        <SettingsRow
                            label={t('settings.trust.row.tasks')}
                            description={t('settings.trust.row.tasksDetail', {
                                total: data.overview.tasksTotal,
                                done: data.overview.tasksDone,
                                prs: data.overview.tasksWithPr,
                                merged: data.overview.prsMerged
                            })}
                        />
                        <SettingsRow
                            label={t('settings.trust.row.handoffs')}
                            description={t('settings.trust.row.handoffsDetail', {
                                total: data.handoffs.total,
                                accepted: data.handoffs.accepted,
                                merged: data.handoffs.merged,
                                rejected: data.handoffs.rejected,
                                pending: data.handoffs.pending,
                                withEvidence: data.handoffs.withEvidence
                            })}
                        />
                        <SettingsRow
                            label={t('settings.trust.row.autoReviews')}
                            description={t('settings.trust.row.autoReviewsDetail', {
                                total: data.autoReviews.total,
                                ok: data.autoReviews.ok,
                                failed: data.autoReviews.failed,
                                major: data.autoReviews.majorFindings,
                                minor: data.autoReviews.minorFindings,
                                rules: data.autoReviews.ruleFindings
                            })}
                        />
                        <SettingsRow
                            label={t('settings.trust.row.automation')}
                            description={t('settings.trust.row.automationDetail', {
                                ci: data.automation.ci,
                                conflict: data.automation.conflict,
                                review: data.automation.review,
                                autoreview: data.automation.autoreview,
                                escalated: data.automation.escalatedTasks
                            })}
                        />
                    </SettingsSection>

                    <SettingsSection title={t('settings.trust.section.byRepo')}>
                        {data.byRepo.length === 0 ? (
                            <div className={`text-[15px] text-[var(--app-hint)] ${settingsRowClass}`}>
                                {t('settings.trust.empty')}
                            </div>
                        ) : (
                            data.byRepo.map((repo, index) => (
                                <div
                                    key={repo.workdir}
                                    style={{ ['--i' as string]: index }}
                                    className={`flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4 ${settingsRowClass}`}
                                >
                                    <div className="min-w-0">
                                        <div className="truncate text-[15px] text-[var(--app-fg)]" title={repo.workdir}>
                                            {repo.name}
                                        </div>
                                        <div className="mt-0.5 text-[13px] tabular-nums text-[var(--app-hint)]">
                                            {t('settings.trust.repo.tasks', {
                                                tasks: repo.tasksTotal,
                                                merged: repo.prsMerged
                                            })}
                                        </div>
                                    </div>
                                    <div className="shrink-0 text-[13px] tabular-nums text-[var(--app-hint)] sm:text-right">
                                        {t('settings.trust.repo.metrics', {
                                            accept: formatPercent(repo.acceptanceRate),
                                            clean: formatPercent(repo.autoReviewCleanRate),
                                            median: formatNumber(repo.medianInterventions),
                                            rework: repo.reworkTotal
                                        })}
                                    </div>
                                </div>
                            ))
                        )}
                    </SettingsSection>

                    <SettingsSection title={t('settings.trust.section.corrections')}>
                        {data.corrections.total === 0 ? (
                            <div className={`text-[14px] text-[var(--app-hint)] ${settingsRowClass}`}>
                                {t('settings.trust.corrections.empty')}
                            </div>
                        ) : (
                            <>
                                <SettingsRow
                                    label={t('settings.trust.corrections.summary', {
                                        total: data.corrections.total,
                                        repoRate: formatPercent(data.corrections.repoLevelRate),
                                        landed: data.corrections.landedTasks
                                    })}
                                    description={t('settings.trust.corrections.tiers', {
                                        lint: data.corrections.byTarget.lint,
                                        skill: data.corrections.byTarget.skill,
                                        rule: data.corrections.byTarget.rule,
                                        memory: data.corrections.byTarget.memory
                                    })}
                                />
                                {data.corrections.recent.map((entry, index) => {
                                    const formattedTargetLabel = entry.target === 'memory' && entry.targetLabel === 'user'
                                        ? t('settings.trust.corrections.scopeUser')
                                        : entry.target === 'memory' && entry.targetLabel === 'repo'
                                            ? null
                                            : entry.targetLabel
                                    const metaParts = [entry.repoName, formattedTargetLabel].filter(Boolean).join(' · ')
                                    const clickable = Boolean(entry.createdTaskSessionId)
                                    const content = (
                                        <>
                                            <div className="min-w-0 flex-1">
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <span className="rounded-full border border-[var(--app-border)] px-2 py-0 text-[10px] font-semibold leading-4 text-[var(--app-hint)]">
                                                        {t(`correction.target.${entry.target}`)}
                                                    </span>
                                                    <span className="truncate text-[15px] text-[var(--app-fg)]">
                                                        {entry.title}
                                                    </span>
                                                </div>
                                                {metaParts ? (
                                                    <div className="mt-0.5 truncate font-mono text-[12px] text-[var(--app-hint)]">
                                                        {metaParts}
                                                    </div>
                                                ) : null}
                                            </div>
                                            <div className="flex shrink-0 items-center gap-2">
                                                <span className={`rounded-full border px-2 py-0 text-[10px] font-semibold leading-4 ${
                                                    entry.status === 'merged' || entry.status === 'done' || entry.status === 'saved'
                                                        ? 'border-[var(--app-fg)] text-[var(--app-fg)]'
                                                        : entry.status === 'pr_open' || entry.status === 'failed'
                                                            ? 'border-[var(--app-accent)] text-[var(--app-accent)]'
                                                            : 'border-[var(--app-border)] text-[var(--app-hint)]'
                                                }`}>
                                                    {t(`settings.trust.corrections.status.${entry.status}`)}
                                                </span>
                                                {clickable ? (
                                                    <ArrowRightIcon className="h-3.5 w-3.5 text-[var(--app-hint)]" />
                                                ) : null}
                                            </div>
                                        </>
                                    )
                                    return clickable && entry.createdTaskSessionId ? (
                                        <button
                                            key={entry.id}
                                            type="button"
                                            style={{ ['--i' as string]: index }}
                                            onClick={() => void navigate({
                                                to: '/sessions/$sessionId',
                                                params: { sessionId: entry.createdTaskSessionId as string },
                                                ...PRESERVE_SESSION_SIDEBAR_SCROLL
                                            })}
                                            className={`pw-row-fill flex w-full cursor-pointer items-center justify-between gap-3 text-left ${settingsRowClass}`}
                                        >
                                            {content}
                                        </button>
                                    ) : (
                                        <div
                                            key={entry.id}
                                            style={{ ['--i' as string]: index }}
                                            className={`flex items-center justify-between gap-3 ${settingsRowClass}`}
                                        >
                                            {content}
                                        </div>
                                    )
                                })}
                            </>
                        )}
                    </SettingsSection>

                    <p className="text-[13px] leading-snug text-[var(--app-hint)]">
                        {t('settings.trust.footnote')}
                    </p>
                </>
            ) : null}
        </SettingsPageContent>
    )
}
