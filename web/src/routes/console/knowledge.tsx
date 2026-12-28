import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import type { SkillRepo } from '@hapi/protocol'
import { readableError } from '@/api/client'
import {
    SettingsPageContent,
    settingsRowClass
} from '@/components/settings/SettingsPrimitives'
import { Button } from '@/components/ui/button'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { formatTaskError } from '@/lib/taskError'
import { useFue } from '@/lib/use-fue'
import { useTranslation } from '@/lib/use-translation'

function formatPercent(rate: number | null | undefined): string {
    if (rate == null) return '—'
    return `${Math.round(rate * 100)}%`
}

function formatNumber(value: number | null | undefined): string {
    if (value == null) return '—'
    return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

export default function ConsoleKnowledgePage() {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { activeUser } = useActiveWorkspaceUser(api)
    const knowledgeFue = useFue('console-knowledge')

    const isPilot = activeUser?.pilot === true
    const workspaceUserId = activeUser?.id ?? null

    const { status: fueStatus, dismiss: dismissFue } = knowledgeFue
    useEffect(() => {
        if (fueStatus !== 'acknowledged') {
            dismissFue()
        }
    }, [fueStatus, dismissFue])

    const [syncingId, setSyncingId] = useState<string | null>(null)
    const [syncError, setSyncError] = useState<string | null>(null)
    const [startingLessonId, setStartingLessonId] = useState<string | null>(null)
    const [lessonError, setLessonError] = useState<string | null>(null)

    const skillReposQuery = useQuery({
        queryKey: queryKeys.skillRepos(workspaceUserId),
        queryFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.getSkillRepos(workspaceUserId)
        },
        enabled: Boolean(api),
        staleTime: 15_000,
        refetchOnWindowFocus: false,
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
        retry: false,
    })

    const handleSyncRepo = async (repo: SkillRepo) => {
        if (!api || syncingId) return
        setSyncingId(repo.id)
        setSyncError(null)
        try {
            await api.syncSkillRepo(repo.id)
            await queryClient.invalidateQueries({ queryKey: queryKeys.skillRepos(workspaceUserId) })
            await queryClient.invalidateQueries({ queryKey: ['skills'] })
        } catch (error) {
            setSyncError(readableError(error))
        } finally {
            setSyncingId(null)
        }
    }

    const handleStartLesson = async (entryId: string, taskId: string) => {
        if (!api || startingLessonId) return
        setStartingLessonId(entryId)
        setLessonError(null)
        try {
            await api.startTask(taskId)
            await queryClient.invalidateQueries({ queryKey: ['trust'] })
        } catch (error) {
            setLessonError(readableError(error))
        } finally {
            setStartingLessonId(null)
        }
    }

    const repos = skillReposQuery.data?.repos ?? []
    const trustData = trustQuery.data ?? null
    const corrections = trustData?.corrections ?? null
    const decidedHandoffs = trustData
        ? trustData.handoffs.accepted + trustData.handoffs.merged + trustData.handoffs.rejected
        : 0
    const acceptedHandoffs = trustData
        ? trustData.handoffs.accepted + trustData.handoffs.merged
        : 0
    const hasTrendData = Boolean(
        trustData && (
            decidedHandoffs > 0
            || trustData.interventions.tasksMeasured > 0
            || trustData.corrections.total > 0
        )
    )

    return (
        <SettingsPageContent>
            {syncError ? (
                <div role="alert" className="border-l-2 border-[var(--app-accent)] bg-[var(--app-subtle-bg)] px-3.5 py-2 text-[13px] text-[var(--app-accent)]">
                    {syncError}
                </div>
            ) : null}

            <section className="pw-section" data-testid="knowledge-skills-section">
                <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--app-rule)] pb-2.5">
                    <div className="flex flex-wrap items-baseline gap-2.5">
                        <h3 className="text-[15px] font-semibold text-[var(--app-fg)]">
                            {t('console.knowledge.skills.title')}
                        </h3>
                        <span className="text-[12.5px] text-[var(--app-hint)]">
                            {t('console.knowledge.skills.hint')}
                        </span>
                    </div>
                    <Button
                        type="button"
                        size="sm"
                        onClick={() => void navigate({ to: '/console/skills' })}
                    >
                        {t('console.knowledge.skills.manage')}
                    </Button>
                </div>

                <div className="border-b border-[var(--app-border)]">
                    {skillReposQuery.isLoading ? (
                        <div className={`${settingsRowClass} text-[13px] text-[var(--app-hint)]`}>
                            {t('common.loading')}
                        </div>
                    ) : repos.length === 0 ? (
                        <div className={`${settingsRowClass} text-[13.5px] text-[var(--app-hint)]`}>
                            {t('console.knowledge.skills.empty')}
                        </div>
                    ) : (
                        repos.map((repo) => (
                            <div key={repo.id} className={`${settingsRowClass} flex flex-wrap items-center justify-between gap-3`}>
                                <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <span className="text-[14px] font-medium text-[var(--app-fg)]">{repo.name}</span>
                                        <span
                                            className={`whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ${
                                                repo.scope === 'team'
                                                    ? 'border border-[var(--app-border)] text-[var(--app-fg)]'
                                                    : 'bg-[var(--app-subtle-bg)] text-[var(--app-hint)]'
                                            }`}
                                        >
                                            {repo.scope === 'team'
                                                ? t('console.knowledge.skills.scopeTeam')
                                                : t('console.knowledge.skills.scopeUser', { user: activeUser?.name ?? '' })}
                                        </span>
                                        <span className="whitespace-nowrap rounded-full bg-[var(--app-badge-success-bg)] px-2 py-0.5 text-[11px] font-medium tabular-nums text-[var(--app-badge-success-text)]">
                                            {t('console.knowledge.skills.count', { count: repo.skillCount })}
                                        </span>
                                    </div>
                                    <div className="mt-1 flex flex-wrap items-center gap-x-2 text-[12px] text-[var(--app-hint)]">
                                        <span className="truncate font-mono">{repo.repoUrl}</span>
                                        {repo.branch ? (
                                            <>
                                                <span>·</span>
                                                <span>{repo.branch}</span>
                                            </>
                                        ) : null}
                                    </div>
                                </div>

                                <button
                                    type="button"
                                    disabled={syncingId !== null}
                                    onClick={() => void handleSyncRepo(repo)}
                                    className="shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-border)] px-3 py-1 text-[12px] font-semibold text-[var(--app-fg)] hover:border-[var(--app-fg)] disabled:opacity-50"
                                >
                                    {syncingId === repo.id ? t('common.loading') : t('console.knowledge.skills.sync')}
                                </button>
                            </div>
                        ))
                    )}
                </div>
            </section>

            {isPilot ? (
                <section className="pw-section" data-testid="knowledge-lessons-section">
                    <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--app-rule)] pb-2.5">
                        <div className="flex flex-wrap items-baseline gap-2.5">
                            <h3 className="text-[15px] font-semibold text-[var(--app-fg)]">
                                {t('console.knowledge.lessons.title')}
                            </h3>
                            <span className="text-[12.5px] text-[var(--app-hint)]">
                                {t('console.knowledge.lessons.hint')}
                            </span>
                        </div>
                        {corrections && corrections.total > 0 ? (
                            <span className="text-[12.5px] tabular-nums text-[var(--app-hint)]">
                                {t('console.knowledge.lessons.summary', {
                                    total: corrections.total,
                                    rate: formatPercent(corrections.repoLevelRate),
                                })}
                            </span>
                        ) : null}
                    </div>

                    {lessonError ? (
                        <div role="alert" className="py-2 text-[13px] text-[var(--app-accent)]">
                            {lessonError}
                        </div>
                    ) : null}

                    <div className="border-b border-[var(--app-border)]">
                        {trustQuery.isLoading ? (
                            <div className={`${settingsRowClass} text-[13px] text-[var(--app-hint)]`}>
                                {t('common.loading')}
                            </div>
                        ) : !corrections || corrections.total === 0 ? (
                            <div className={`${settingsRowClass} text-[13.5px] text-[var(--app-hint)]`}>
                                {t('console.knowledge.lessons.empty')}
                            </div>
                        ) : (
                            corrections.recent.slice(0, 8).map((entry) => {
                                const formattedTargetLabel = entry.target === 'memory' && entry.targetLabel === 'user'
                                    ? t('settings.trust.corrections.scopeUser')
                                    : entry.target === 'memory' && entry.targetLabel === 'repo'
                                        ? null
                                        : entry.targetLabel
                                const metaParts = [entry.repoName, formattedTargetLabel].filter(Boolean).join(' · ')
                                const landed = entry.status === 'merged' || entry.status === 'done' || entry.status === 'saved'
                                const needsAttention = entry.status === 'pr_open' || entry.status === 'failed'
                                const canStart = Boolean(entry.createdTaskId) && (entry.status === 'open' || entry.status === 'failed')
                                const isStarting = startingLessonId === entry.id
                                return (
                                    <div key={entry.id} className={`${settingsRowClass} flex flex-wrap items-center justify-between gap-3`}>
                                        <div className="min-w-0 flex-1">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <span className="text-[14px] font-medium text-[var(--app-fg)]">{entry.title}</span>
                                                <span
                                                    className={`whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ${
                                                        entry.target === 'memory'
                                                            ? 'bg-[var(--app-subtle-bg)] text-[var(--app-hint)]'
                                                            : 'border border-[var(--app-border)] text-[var(--app-fg)]'
                                                    }`}
                                                >
                                                    {t(`correction.target.${entry.target}`)}
                                                </span>
                                                <span
                                                    className={`whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ${
                                                        landed
                                                            ? 'bg-[var(--app-badge-success-bg)] text-[var(--app-badge-success-text)]'
                                                            : needsAttention
                                                                ? 'border border-[var(--app-accent)] text-[var(--app-accent)]'
                                                                : 'bg-[var(--app-subtle-bg)] text-[var(--app-hint)]'
                                                    }`}
                                                >
                                                    {t(`settings.trust.corrections.status.${entry.status}`)}
                                                </span>
                                            </div>
                                            {metaParts ? (
                                                <div className="mt-1 truncate text-[12px] text-[var(--app-hint)]">
                                                    {metaParts}
                                                </div>
                                            ) : null}
                                            {entry.status === 'failed' && entry.lastError ? (
                                                <div className="mt-1 truncate text-[12px] text-[var(--app-accent)]">
                                                    {formatTaskError(entry.lastError, t)}
                                                </div>
                                            ) : null}
                                        </div>

                                        <div className="flex shrink-0 flex-wrap items-center gap-2">
                                            {entry.pullRequestUrl ? (
                                                <a
                                                    href={entry.pullRequestUrl}
                                                    target="_blank"
                                                    rel="noreferrer"
                                                    className={`inline-flex cursor-pointer items-center whitespace-nowrap rounded-full border px-3 py-1 text-[12px] font-semibold transition-colors ${
                                                        entry.status === 'pr_open'
                                                            ? 'pw-sweep border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                                            : 'border-[var(--app-border)] text-[var(--app-fg)] hover:border-[var(--app-fg)]'
                                                    }`}
                                                >
                                                    {entry.pullRequestNumber
                                                        ? t('console.knowledge.lessons.openPr', { n: entry.pullRequestNumber })
                                                        : t('console.knowledge.lessons.openPrNoNum')}
                                                </a>
                                            ) : null}
                                            {canStart && entry.createdTaskId ? (
                                                <button
                                                    type="button"
                                                    disabled={startingLessonId !== null}
                                                    onClick={() => void handleStartLesson(entry.id, entry.createdTaskId as string)}
                                                    className="pw-sweep shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-fg)] bg-[var(--app-fg)] px-3 py-1 text-[12px] font-semibold text-[var(--app-bg)] disabled:opacity-50"
                                                >
                                                    {isStarting
                                                        ? t('console.knowledge.lessons.starting')
                                                        : entry.status === 'failed'
                                                            ? t('console.knowledge.lessons.retry')
                                                            : t('console.knowledge.lessons.start')}
                                                </button>
                                            ) : null}
                                            {entry.createdTaskSessionId ? (
                                                <button
                                                    type="button"
                                                    onClick={() => void navigate({
                                                        to: '/sessions/$sessionId',
                                                        params: { sessionId: entry.createdTaskSessionId as string },
                                                        ...PRESERVE_SESSION_SIDEBAR_SCROLL,
                                                    })}
                                                    className="shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-border)] px-3 py-1 text-[12px] font-semibold text-[var(--app-fg)] hover:border-[var(--app-fg)]"
                                                >
                                                    {t('console.knowledge.lessons.openSession')}
                                                </button>
                                            ) : null}
                                        </div>
                                    </div>
                                )
                            })
                        )}
                    </div>
                </section>
            ) : null}

            {isPilot ? (
                <section className="pw-section" data-testid="knowledge-trends-section">
                    <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--app-rule)] pb-2.5">
                        <div className="flex flex-wrap items-baseline gap-2.5">
                            <h3 className="text-[15px] font-semibold text-[var(--app-fg)]">
                                {t('console.knowledge.trends.title')}
                            </h3>
                            <span className="text-[12.5px] text-[var(--app-hint)]">
                                {t('console.knowledge.trends.hint')}
                            </span>
                        </div>
                        <button
                            type="button"
                            onClick={() => void navigate({ to: '/console/trust' })}
                            className="cursor-pointer whitespace-nowrap text-[12.5px] font-medium text-[var(--app-hint)] underline-offset-4 hover:text-[var(--app-fg)] hover:underline"
                        >
                            {t('console.knowledge.trends.openDetail')}
                        </button>
                    </div>

                    {hasTrendData && trustData ? (
                        <div className="grid grid-cols-1 gap-5 border-b border-[var(--app-border)] py-4 sm:grid-cols-3">
                            <div>
                                <p className="pw-eyebrow text-[var(--app-hint)]">
                                    {t('console.knowledge.trends.acceptance')}
                                </p>
                                <p className="mt-1 text-[26px] font-semibold tracking-[-0.03em] tabular-nums text-[var(--app-fg)]">
                                    {formatPercent(trustData.handoffs.acceptanceRate)}
                                </p>
                                <p className="mt-0.5 text-[12px] tabular-nums text-[var(--app-hint)]">
                                    {t('console.knowledge.trends.acceptanceNote', {
                                        accepted: acceptedHandoffs,
                                        total: decidedHandoffs,
                                    })}
                                </p>
                            </div>

                            <div>
                                <p className="pw-eyebrow text-[var(--app-hint)]">
                                    {t('console.knowledge.trends.interventions')}
                                </p>
                                <p className="mt-1 text-[26px] font-semibold tracking-[-0.03em] tabular-nums text-[var(--app-fg)]">
                                    {formatNumber(trustData.interventions.medianPerTask)}
                                </p>
                                <p className="mt-0.5 text-[12px] text-[var(--app-hint)]">
                                    {t('console.knowledge.trends.interventionsNote')}
                                </p>
                            </div>

                            <div>
                                <p className="pw-eyebrow text-[var(--app-hint)]">
                                    {t('console.knowledge.trends.hardened')}
                                </p>
                                <p className="mt-1 text-[26px] font-semibold tracking-[-0.03em] tabular-nums text-[var(--app-fg)]">
                                    {formatPercent(trustData.corrections.repoLevelRate)}
                                </p>
                                <p className="mt-0.5 text-[12px] text-[var(--app-hint)]">
                                    {t('console.knowledge.trends.hardenedNote')}
                                </p>
                            </div>
                        </div>
                    ) : (
                        <div className="border-b border-[var(--app-border)] py-4 text-[13.5px] text-[var(--app-hint)]">
                            {t('console.knowledge.trends.empty')}
                        </div>
                    )}
                </section>
            ) : null}
        </SettingsPageContent>
    )
}
