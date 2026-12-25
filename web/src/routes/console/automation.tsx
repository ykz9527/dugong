import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import type { GardenerConfig, GardenerReport, TaskTrigger } from '@hapi/protocol'
import { readableError } from '@/api/client'
import { resolveNamespace } from '@/components/settings/SettingsNav'
import {
    SettingsPageContent,
    SettingsRow,
    SettingsSection,
    settingsRowClass
} from '@/components/settings/SettingsPrimitives'
import { Button } from '@/components/ui/button'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { useFue } from '@/lib/use-fue'
import { useTranslation } from '@/lib/use-translation'
import { formatShortProjectPath } from './projectOverview'

function formatRelativeTime(ts: number | null, neverLabel: string): string {
    if (!ts) return neverLabel
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
    if (diffSec < 60) return `${diffSec}s`
    const diffMin = Math.floor(diffSec / 60)
    if (diffMin < 60) return `${diffMin}m`
    const diffHr = Math.floor(diffMin / 60)
    if (diffHr < 24) return `${diffHr}h`
    return `${Math.floor(diffHr / 24)}d`
}

export default function ConsoleAutomationPage() {
    const { api, token, namespace: ctxNamespace } = useAppContext()
    const namespace = resolveNamespace(ctxNamespace, token)
    const { t } = useTranslation()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { activeUser, isLoading: usersLoading } = useActiveWorkspaceUser(api)
    const automationFue = useFue('console-automation')

    const isOwner = namespace === 'default'
    const isPilot = activeUser?.pilot === true
    const workspaceUserId = activeUser?.id ?? null

    const { status: fueStatus, dismiss: dismissFue } = automationFue
    useEffect(() => {
        if (isPilot && fueStatus !== 'acknowledged') {
            dismissFue()
        }
    }, [isPilot, fueStatus, dismissFue])

    const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
    const [busyKey, setBusyKey] = useState<string | null>(null)

    const triggersQuery = useQuery({
        queryKey: queryKeys.taskTriggers(workspaceUserId ?? ''),
        queryFn: async () => {
            if (!api || !workspaceUserId) throw new Error('API unavailable')
            return await api.getTaskTriggers(workspaceUserId)
        },
        enabled: Boolean(api && isPilot && isOwner && workspaceUserId),
        staleTime: 15_000,
        refetchOnWindowFocus: false,
        retry: false,
    })

    const gardenerQuery = useQuery({
        queryKey: queryKeys.gardener(workspaceUserId ?? ''),
        queryFn: async () => {
            if (!api || !workspaceUserId) throw new Error('API unavailable')
            return await api.getGardener(workspaceUserId)
        },
        enabled: Boolean(api && isPilot && workspaceUserId),
        staleTime: 15_000,
        refetchOnWindowFocus: false,
        retry: false,
    })

    const pollTriggerMutation = useMutation({
        mutationFn: async (triggerId: string) => {
            if (!api) throw new Error('API unavailable')
            return await api.pollTaskTrigger(triggerId)
        },
        onSuccess: async (res) => {
            setFeedback({
                kind: 'ok',
                text: t('console.automation.feedback.polled', { created: res.createdCount }),
            })
            if (workspaceUserId) {
                await queryClient.invalidateQueries({ queryKey: queryKeys.taskTriggers(workspaceUserId) })
                await queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
            }
        },
        onError: (error) => setFeedback({ kind: 'error', text: readableError(error) }),
        onSettled: () => setBusyKey(null),
    })

    const runGardenerMutation = useMutation({
        mutationFn: async (configId: string) => {
            if (!api) throw new Error('API unavailable')
            return await api.runGardenerScan(configId)
        },
        onSuccess: async (res) => {
            setFeedback({
                kind: 'ok',
                text: t('console.automation.feedback.scanned', { count: res.report.totalFindings }),
            })
            if (workspaceUserId) {
                await queryClient.invalidateQueries({ queryKey: queryKeys.gardener(workspaceUserId) })
            }
        },
        onError: (error) => setFeedback({ kind: 'error', text: readableError(error) }),
        onSettled: () => setBusyKey(null),
    })

    const spawnCleanupMutation = useMutation({
        mutationFn: async (reportId: string) => {
            if (!api) throw new Error('API unavailable')
            return await api.spawnGardenerCard(reportId)
        },
        onSuccess: async (res) => {
            setFeedback({
                kind: 'ok',
                text: t('console.automation.feedback.cardCreated', { title: res.task.title }),
            })
            if (workspaceUserId) {
                await queryClient.invalidateQueries({ queryKey: queryKeys.gardener(workspaceUserId) })
                await queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
            }
        },
        onError: (error) => setFeedback({ kind: 'error', text: readableError(error) }),
        onSettled: () => setBusyKey(null),
    })

    const triggers: TaskTrigger[] = triggersQuery.data?.triggers ?? []
    const gardenerConfigs: GardenerConfig[] = gardenerQuery.data?.configs ?? []
    const latestReportByConfig = useMemo(() => {
        const map = new Map<string, GardenerReport>()
        for (const report of gardenerQuery.data?.reports ?? []) {
            if (!map.has(report.configId)) {
                map.set(report.configId, report)
            }
        }
        return map
    }, [gardenerQuery.data?.reports])

    const ciTriggerCount = triggers.filter((tr) => tr.enabled && tr.kind === 'github_ci_failure').length
    const issueTriggerCount = triggers.filter((tr) => tr.enabled && tr.kind === 'github_issue_label').length
    const activeGardenerCount = gardenerConfigs.filter((cfg) => cfg.enabled).length
    const totalRunningCount = triggers.length + gardenerConfigs.length

    if (!usersLoading && !isPilot) {
        return (
            <SettingsPageContent>
                <SettingsSection>
                    <SettingsRow
                        label={t('settings.trust.pilotOnly')}
                        description={t('console.automation.pilotOnlyHint')}
                    />
                </SettingsSection>
            </SettingsPageContent>
        )
    }

    return (
        <SettingsPageContent>
            {feedback ? (
                <div
                    role="status"
                    className={`border-l-2 px-3.5 py-2 text-[13px] ${
                        feedback.kind === 'error'
                            ? 'border-[var(--app-accent)] bg-[var(--app-subtle-bg)] text-[var(--app-accent)]'
                            : 'border-[var(--app-fg)] bg-[var(--app-subtle-bg)] text-[var(--app-fg)]'
                    }`}
                >
                    {feedback.text}
                </div>
            ) : null}

            <section className="pw-section" data-testid="automation-scenarios-section">
                <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--app-rule)] pb-2.5">
                    <div className="flex flex-wrap items-baseline gap-2.5">
                        <h3 className="text-[15px] font-semibold text-[var(--app-fg)]">
                            {t('console.automation.scenarios.title')}
                        </h3>
                        <span className="text-[12.5px] text-[var(--app-hint)]">
                            {t('console.automation.scenarios.hint')}
                        </span>
                    </div>
                </div>

                <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
                    <ScenarioCard
                        tag={t('console.automation.card.ci.tag')}
                        title={t('console.automation.card.ci.title')}
                        description={t('console.automation.card.ci.body')}
                        enabledCount={ciTriggerCount}
                        featured={ciTriggerCount > 0}
                        disabled={!isOwner}
                        ctaLabel={ciTriggerCount > 0 ? t('console.automation.card.addRepo') : t('console.automation.card.enable')}
                        onAction={() => void navigate({ to: '/console/triggers', search: { create: 'github_ci_failure' } })}
                    />

                    <ScenarioCard
                        tag={t('console.automation.card.issue.tag')}
                        title={t('console.automation.card.issue.title')}
                        description={t('console.automation.card.issue.body')}
                        enabledCount={issueTriggerCount}
                        featured={issueTriggerCount > 0}
                        disabled={!isOwner}
                        ctaLabel={issueTriggerCount > 0 ? t('console.automation.card.addRepo') : t('console.automation.card.enable')}
                        onAction={() => void navigate({ to: '/console/triggers', search: { create: 'github_issue_label' } })}
                    />

                    <ScenarioCard
                        tag={t('console.automation.card.gardener.tag')}
                        title={t('console.automation.card.gardener.title')}
                        description={t('console.automation.card.gardener.body')}
                        enabledCount={activeGardenerCount}
                        featured={activeGardenerCount > 0}
                        ctaLabel={activeGardenerCount > 0 ? t('console.automation.card.addRepo') : t('console.automation.card.enable')}
                        onAction={() => void navigate({ to: '/console/gardener', search: { create: true } })}
                    />
                </div>
            </section>

            <section className="pw-section" data-testid="automation-running-section">
                <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--app-rule)] pb-2.5">
                    <div className="flex flex-wrap items-baseline gap-2.5">
                        <h3 className="text-[15px] font-semibold text-[var(--app-fg)]">
                            {t('console.automation.running.title')}
                        </h3>
                        <span className="text-[12.5px] text-[var(--app-hint)]">
                            {t('console.automation.running.count', { count: totalRunningCount })}
                        </span>
                    </div>
                </div>

                <div className="border-b border-[var(--app-border)]">
                    {gardenerQuery.isLoading || triggersQuery.isLoading ? (
                        <div className={`${settingsRowClass} text-[13px] text-[var(--app-hint)]`}>
                            {t('common.loading')}
                        </div>
                    ) : totalRunningCount === 0 ? (
                        <div className={`${settingsRowClass} text-[13.5px] text-[var(--app-hint)]`}>
                            {t('console.automation.running.empty')}
                        </div>
                    ) : (
                        <>
                            {gardenerConfigs.map((cfg) => {
                                const latest = latestReportByConfig.get(cfg.id) ?? null
                                const hasNew = (latest?.newFindings ?? 0) > 0
                                const hasFindings = (latest?.totalFindings ?? 0) > 0
                                const scanning = busyKey === `scan:${cfg.id}`
                                const spawning = busyKey === `spawn:${latest?.id ?? ''}`
                                return (
                                    <div key={`gardener:${cfg.id}`} className={`${settingsRowClass} flex flex-wrap items-center justify-between gap-3`}>
                                        <div className="min-w-0 flex-1">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <span
                                                    aria-hidden="true"
                                                    className={`h-2 w-2 shrink-0 rounded-full ${
                                                        !cfg.enabled
                                                            ? 'bg-[var(--app-border)]'
                                                            : hasNew
                                                                ? 'bg-[var(--app-accent)]'
                                                                : 'bg-[var(--app-badge-success-text)]'
                                                    }`}
                                                />
                                                <span className="text-[14px] font-medium text-[var(--app-fg)]">
                                                    {t('console.automation.row.gardenerTitle', { name: cfg.name })}
                                                </span>
                                                {!cfg.enabled ? (
                                                    <span className="rounded-full bg-[var(--app-subtle-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-hint)]">
                                                        {t('console.automation.status.paused')}
                                                    </span>
                                                ) : hasNew ? (
                                                    <span className="rounded-full border border-[var(--app-accent)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-accent)]">
                                                        {t('console.automation.status.newFindings', { count: latest!.newFindings })}
                                                    </span>
                                                ) : hasFindings ? (
                                                    <span className="rounded-full border border-[var(--app-border)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-fg)]">
                                                        {t('console.automation.status.totalFindings', { count: latest!.totalFindings })}
                                                    </span>
                                                ) : (
                                                    <span className="rounded-full bg-[var(--app-badge-success-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-badge-success-text)]">
                                                        {t('console.automation.status.clean')}
                                                    </span>
                                                )}
                                                <span className="rounded-full bg-[var(--app-subtle-bg)] px-2 py-0.5 text-[11px] text-[var(--app-hint)]">
                                                    {t('console.automation.row.cadenceDays', { days: cfg.cadenceDays })}
                                                </span>
                                            </div>
                                            <div className="mt-1 flex flex-wrap items-center gap-x-2 text-[12px] text-[var(--app-hint)]">
                                                <span className="font-mono">{formatShortProjectPath(cfg.workdir)}</span>
                                                <span>·</span>
                                                <span>
                                                    {t('console.automation.row.lastRun', {
                                                        when: formatRelativeTime(cfg.lastRunAt, t('console.automation.row.never')),
                                                    })}
                                                </span>
                                            </div>
                                        </div>

                                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                                            {latest && hasFindings && latest.findings.some((f) => !f.spawnedTaskId) ? (
                                                <Button
                                                    type="button"
                                                    size="sm"
                                                    disabled={busyKey !== null}
                                                    onClick={() => {
                                                        setFeedback(null)
                                                        setBusyKey(`spawn:${latest.id}`)
                                                        spawnCleanupMutation.mutate(latest.id)
                                                    }}
                                                >
                                                    {spawning ? t('common.loading') : t('console.automation.action.createCleanupCard')}
                                                </Button>
                                            ) : null}
                                            <button
                                                type="button"
                                                onClick={() => void navigate({ to: '/console/gardener' })}
                                                className="shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-border)] px-3 py-1 text-[12px] font-semibold text-[var(--app-fg)] hover:border-[var(--app-fg)]"
                                            >
                                                {t('console.automation.action.viewReport')}
                                            </button>
                                            <button
                                                type="button"
                                                disabled={busyKey !== null}
                                                onClick={() => {
                                                    setFeedback(null)
                                                    setBusyKey(`scan:${cfg.id}`)
                                                    runGardenerMutation.mutate(cfg.id)
                                                }}
                                                className="shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-border)] px-3 py-1 text-[12px] font-semibold text-[var(--app-fg)] hover:border-[var(--app-fg)] disabled:opacity-50"
                                            >
                                                {scanning ? t('common.loading') : t('console.automation.action.scanNow')}
                                            </button>
                                        </div>
                                    </div>
                                )
                            })}

                            {triggers.map((tr) => {
                                const polling = busyKey === `poll:${tr.id}`
                                const hasError = Boolean(tr.lastError)
                                return (
                                    <div key={`trigger:${tr.id}`} className={`${settingsRowClass} flex flex-wrap items-center justify-between gap-3`}>
                                        <div className="min-w-0 flex-1">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <span
                                                    aria-hidden="true"
                                                    className={`h-2 w-2 shrink-0 rounded-full ${
                                                        !tr.enabled
                                                            ? 'bg-[var(--app-border)]'
                                                            : hasError
                                                                ? 'bg-[var(--app-accent)]'
                                                                : 'bg-[var(--app-badge-success-text)]'
                                                    }`}
                                                />
                                                <span className="text-[14px] font-medium text-[var(--app-fg)]">
                                                    {tr.kind === 'github_ci_failure'
                                                        ? t('console.automation.row.ciTitle', { repo: tr.repoSlug })
                                                        : t('console.automation.row.issueTitle', { repo: tr.repoSlug })}
                                                </span>
                                                {!tr.enabled ? (
                                                    <span className="rounded-full bg-[var(--app-subtle-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-hint)]">
                                                        {t('console.automation.status.paused')}
                                                    </span>
                                                ) : hasError ? (
                                                    <span className="rounded-full border border-[var(--app-accent)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-accent)]">
                                                        {t('console.automation.status.error')}
                                                    </span>
                                                ) : (
                                                    <span className="rounded-full bg-[var(--app-badge-success-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-badge-success-text)]">
                                                        {t('console.automation.status.healthy')}
                                                    </span>
                                                )}
                                                <span className="rounded-full bg-[var(--app-subtle-bg)] px-2 py-0.5 text-[11px] text-[var(--app-hint)]">
                                                    {tr.autoStart
                                                        ? t('console.automation.row.modeAuto')
                                                        : t('console.automation.row.modeBacklog')}
                                                </span>
                                            </div>
                                            <div className="mt-1 flex flex-wrap items-center gap-x-2 text-[12px] text-[var(--app-hint)]">
                                                <span className="font-mono">{formatShortProjectPath(tr.workdir)}</span>
                                                <span>·</span>
                                                <span>
                                                    {t('console.automation.row.lastPoll', {
                                                        when: formatRelativeTime(tr.lastPolledAt, t('console.automation.row.never')),
                                                    })}
                                                </span>
                                                {tr.lastError ? (
                                                    <>
                                                        <span>·</span>
                                                        <span className="text-[var(--app-accent)]">{tr.lastError}</span>
                                                    </>
                                                ) : null}
                                            </div>
                                        </div>

                                        <div className="flex shrink-0 items-center gap-1.5">
                                            <button
                                                type="button"
                                                disabled={busyKey !== null}
                                                onClick={() => {
                                                    setFeedback(null)
                                                    setBusyKey(`poll:${tr.id}`)
                                                    pollTriggerMutation.mutate(tr.id)
                                                }}
                                                className="shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-border)] px-3 py-1 text-[12px] font-semibold text-[var(--app-fg)] hover:border-[var(--app-fg)] disabled:opacity-50"
                                            >
                                                {polling ? t('common.loading') : t('console.automation.action.checkNow')}
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => void navigate({ to: '/console/triggers' })}
                                                className="shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-border)] px-3 py-1 text-[12px] font-semibold text-[var(--app-fg)] hover:border-[var(--app-fg)]"
                                            >
                                                {t('console.automation.action.manage')}
                                            </button>
                                        </div>
                                    </div>
                                )
                            })}
                        </>
                    )}
                </div>
            </section>
        </SettingsPageContent>
    )
}

function ScenarioCard(props: {
    tag: string
    title: string
    description: string
    enabledCount: number
    featured?: boolean
    disabled?: boolean
    ctaLabel: string
    onAction: () => void
}) {
    const { t } = useTranslation()
    return (
        <article
            className={`flex flex-col justify-between gap-4 border bg-[var(--app-bg)] p-4 ${
                props.featured ? 'border-[var(--app-fg)]' : 'border-[var(--app-border)]'
            }`}
        >
            <div>
                <p className="pw-eyebrow text-[var(--app-hint)]">{props.tag}</p>
                <h4 className="mt-1 text-[15px] font-semibold text-[var(--app-fg)]">{props.title}</h4>
                <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--app-hint)]">{props.description}</p>
            </div>
            <div className="flex items-center justify-between gap-2 border-t border-[var(--app-border)] pt-3">
                <span
                    className={`whitespace-nowrap rounded-full px-2.5 py-0.5 text-[11.5px] font-medium ${
                        props.enabledCount > 0
                            ? 'bg-[var(--app-badge-success-bg)] text-[var(--app-badge-success-text)]'
                            : 'bg-[var(--app-subtle-bg)] text-[var(--app-hint)]'
                    }`}
                >
                    {props.enabledCount > 0
                        ? t('console.automation.card.enabledRepos', { count: props.enabledCount })
                        : t('console.automation.card.disabled')}
                </span>
                <Button
                    type="button"
                    size="sm"
                    variant={props.featured ? 'default' : 'outline'}
                    disabled={props.disabled}
                    onClick={props.onAction}
                >
                    {props.ctaLabel}
                </Button>
            </div>
        </article>
    )
}
