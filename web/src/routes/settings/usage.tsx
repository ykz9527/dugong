import { useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { AgentQuotaAccount, AgentQuotaBucket, AgentQuotaCredits, UsageQuotasResponse, UsageSummaryBucket } from '@hapi/protocol/apiTypes'
import { Button } from '@/components/ui/button'
import { SettingsPageContent, SettingsRow, SettingsSection, settingsPillClass, settingsRowClass } from '@/components/settings/SettingsPrimitives'
import { resolveIsAdmin } from '@/components/settings/SettingsNav'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { formatTokens } from '@/lib/formatTokens'
import {
    signInKey,
    useLegacyMutedSignInsMigration,
    useMutedSignIns,
    useSetUsageSignInsMuted
} from '@/lib/mutedSignIns'
import { bucketName, formatResetTime } from '@/lib/quotaText'
import { formatRelativeTime } from '@/lib/relativeTime'
import { useTranslation, type Locale } from '@/lib/use-translation'

type UsageRange = '7d' | '30d' | 'all'

const AGENT_LABELS: Record<string, string> = {
    codex: 'Codex',
    agy: 'Antigravity (agy)',
    claude: 'Claude Code',
}

type Translate = (key: string, params?: Record<string, string | number>) => string

function creditsText(credits: AgentQuotaCredits | null | undefined, locale: Locale, t: Translate): string | null {
    if (!credits) return null
    const parts: string[] = []
    if (credits.unlimited) {
        parts.push(t('settings.usage.quotas.credits.unlimited'))
    } else if (typeof credits.balance === 'number') {
        const count = credits.balance.toLocaleString(locale, { maximumFractionDigits: 2 })
        parts.push(credits.unit
            ? t('settings.usage.quotas.credits.balanceUnit', { count, unit: credits.unit })
            : t('settings.usage.quotas.credits.balance', { count }))
    }
    if (typeof credits.freeResets === 'number' && credits.freeResets > 0) {
        parts.push(t('settings.usage.quotas.credits.freeResets', { count: credits.freeResets }))
    }
    return parts.length > 0 ? parts.join(' · ') : null
}

/** Nearly out = red (a human has to act, DESIGN.md §1.1); getting low = amber warning text. */
function quotaTone(remainingPercent: number): 'out' | 'low' | null {
    if (remainingPercent <= 5) return 'out'
    if (remainingPercent <= 20) return 'low'
    return null
}

function QuotaBucketRow(props: { bucket: AgentQuotaBucket }) {
    const { t, locale } = useTranslation()
    const { bucket } = props
    const remaining = Math.max(0, Math.min(100, bucket.remainingPercent))
    const tone = quotaTone(remaining)
    return (
        <div>
            <div className="flex items-baseline justify-between gap-3 text-[13px]">
                <span className="min-w-0 truncate text-[var(--app-hint)]">
                    {bucketName(bucket, t)}
                    {bucket.resetsAt ? ` · ${t('settings.usage.quotas.resetsAt', { time: formatResetTime(bucket.resetsAt, locale) })}` : null}
                </span>
                <span className={`shrink-0 tabular-nums ${tone === 'out' ? 'text-[var(--app-accent)]' : tone === 'low' ? 'text-[var(--app-badge-warning-text)]' : 'text-[var(--app-fg)]'}`}>
                    {t('settings.usage.quotas.remaining', { remaining: String(Math.round(remaining)) })}
                </span>
            </div>
            <div className="mt-1.5 h-1 overflow-hidden bg-[var(--app-subtle-bg)]">
                <div className={`h-full ${tone === 'out' ? 'bg-[var(--app-accent)]' : 'bg-[var(--app-fg)]'}`} style={{ width: `${remaining}%` }} />
            </div>
        </div>
    )
}

function AccountQuotaRow(props: {
    account: AgentQuotaAccount
    machineId: string
    machineLabel: string | null
    index: number
    muted: boolean
    onToggleMute: (muteKey: string, nextMuted: boolean) => void
}) {
    const { t, locale } = useTranslation()
    const { account, muted } = props
    const muteKey = signInKey(props.machineId, account.agent)
    const { lastKnown } = account
    // The runner's own notes are English; only an error's detail is worth showing.
    const note = account.status === 'unauthenticated'
        ? t('settings.usage.quotas.status.unauthenticated')
        : account.status === 'custom_provider'
            ? t('settings.usage.quotas.status.custom_provider')
            : account.status === 'error'
                ? (account.note
                    ? t('settings.usage.quotas.status.errorDetail', { detail: account.note })
                    : t('settings.usage.quotas.status.error'))
                : account.spendControlReached
                    ? t('settings.usage.quotas.spendControlReached')
                    : null
    const noteIsAlert = account.status === 'error' || (account.status === 'ok' && account.spendControlReached === true)
    const heading = [props.machineLabel, account.planLabel, creditsText(account.credits, locale, t)].filter(Boolean).join(' · ')
    return (
        <div style={{ ['--i' as string]: props.index }} className={settingsRowClass}>
            <div className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-3">
                <div className="min-w-0 truncate text-[15px] text-[var(--app-fg)]">
                    {AGENT_LABELS[account.agent] ?? account.agent}
                    {heading ? <span className="text-[13px] text-[var(--app-hint)]"> · {heading}</span> : null}
                </div>
                {account.accountLabel ? (
                    <span className="min-w-0 truncate text-[13px] text-[var(--app-hint)]" title={account.accountLabel}>{account.accountLabel}</span>
                ) : null}
            </div>
            {account.buckets.length > 0 ? (
                <div className="mt-2.5 space-y-2.5">
                    {account.buckets.map((bucket) => <QuotaBucketRow key={bucket.id} bucket={bucket} />)}
                </div>
            ) : null}
            {note ? (
                <div className={`mt-1.5 text-[13px] leading-snug ${noteIsAlert ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>{note}</div>
            ) : null}
            {lastKnown ? (
                <div className="mt-2.5 space-y-2.5">
                    <div className="text-[13px] text-[var(--app-hint)]">{t('settings.usage.quotas.lastKnown', { ago: formatRelativeTime(lastKnown.updatedAt, t) ?? '' })}</div>
                    {lastKnown.buckets.map((bucket) => <QuotaBucketRow key={bucket.id} bucket={bucket} />)}
                </div>
            ) : null}
            {muted || account.status === 'unauthenticated' ? (
                <div className="mt-1.5 flex flex-wrap items-baseline gap-x-3 text-[13px] text-[var(--app-hint)]">
                    {muted ? <span>{t('settings.usage.quotas.muted')}</span> : null}
                    <button
                        type="button"
                        onClick={() => props.onToggleMute(muteKey, !muted)}
                        className="cursor-pointer font-semibold text-[var(--app-fg)] underline-offset-4 hover:underline"
                    >
                        {t(muted ? 'settings.usage.quotas.unmute' : 'settings.usage.quotas.mute')}
                    </button>
                </div>
            ) : null}
        </div>
    )
}

type QuotaItem =
    | { kind: 'account'; key: string; account: AgentQuotaAccount; machineId: string; machineLabel: string | null }
    | { kind: 'machine'; key: string; machineLabel: string; message: string; error: boolean }

function quotaItems(data: UsageQuotasResponse | undefined, unsupported: string): QuotaItem[] {
    const machines = data?.machines ?? []
    const showMachine = machines.length > 1
    const items: QuotaItem[] = []
    for (const machine of machines) {
        const label = machine.machineName || machine.machineId
        if (!machine.supported || machine.error?.includes('RPC method not available')) {
            items.push({ kind: 'machine', key: `${machine.machineId}:unsupported`, machineLabel: label, message: unsupported, error: false })
            continue
        }
        if (machine.error && machine.accounts.length === 0) {
            items.push({ kind: 'machine', key: `${machine.machineId}:error`, machineLabel: label, message: machine.error, error: true })
            continue
        }
        for (const account of machine.accounts) {
            if (!account.available && account.status === 'unavailable') continue
            items.push({ kind: 'account', key: `${machine.machineId}:${account.agent}`, account, machineId: machine.machineId, machineLabel: showMachine ? label : null })
        }
    }
    return items
}

function AccountQuotasSection() {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const [refreshing, setRefreshing] = useState(false)
    const [refreshError, setRefreshError] = useState<string | null>(null)
    const query = useQuery({
        queryKey: queryKeys.usageQuotas,
        queryFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.getUsageQuotas(false)
        },
        enabled: Boolean(api),
        staleTime: 60_000,
        refetchOnWindowFocus: false,
        retry: false
    })
    const mutedSignIns = useMutedSignIns(query.data?.mutedSignIns)
    useLegacyMutedSignInsMigration({ api, enabled: true, quotas: query.data })
    const setMutedMutation = useSetUsageSignInsMuted(api)
    const refresh = async () => {
        if (!api || refreshing) return
        setRefreshing(true)
        setRefreshError(null)
        setMutedMutation.reset()
        try {
            queryClient.setQueryData(queryKeys.usageQuotas, await api.getUsageQuotas(true))
        } catch (error) {
            setRefreshError(error instanceof Error ? error.message : String(error))
        } finally {
            setRefreshing(false)
        }
    }
    const items = useMemo(() => quotaItems(query.data, t('settings.usage.quotas.unsupportedRunner')), [query.data, t])
    const mutationError = setMutedMutation.error
        ? (setMutedMutation.error instanceof Error ? setMutedMutation.error.message : String(setMutedMutation.error))
        : null
    const error = refreshError ?? mutationError ?? (query.error ? (query.error instanceof Error ? query.error.message : String(query.error)) : null)

    return (
        <SettingsSection title={t('settings.usage.quotas.title')}>
            {error ? (
                <div role="alert" className={settingsRowClass}>
                    <div className="text-[15px] text-[var(--app-fg)]">{t('settings.usage.quotas.status.error')}</div>
                    <div className="mt-0.5 text-[13px] leading-snug text-[var(--app-accent)]">{error}</div>
                </div>
            ) : null}
            {query.isLoading ? <SettingsRow label={t('settings.usage.quotas.loading')} /> : null}
            {!query.isLoading && !error && items.length === 0 ? (
                <div className={`text-[15px] text-[var(--app-hint)] ${settingsRowClass}`}>{t('settings.usage.quotas.empty')}</div>
            ) : null}
            {items.map((item, index) => item.kind === 'machine' ? (
                <div key={item.key} style={{ ['--i' as string]: index }} className={settingsRowClass}>
                    <div className="text-[15px] text-[var(--app-fg)]">{item.machineLabel}</div>
                    <div className={`mt-0.5 text-[13px] leading-snug ${item.error ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>{item.message}</div>
                </div>
            ) : (
                <AccountQuotaRow
                    key={item.key}
                    account={item.account}
                    machineId={item.machineId}
                    machineLabel={item.machineLabel}
                    index={index}
                    muted={mutedSignIns.has(signInKey(item.machineId, item.account.agent))}
                    onToggleMute={(key, nextMuted) => {
                        setMutedMutation.reset()
                        setMutedMutation.mutate({ keys: [key], muted: nextMuted })
                    }}
                />
            ))}
            <div className="flex justify-end py-3">
                <Button type="button" size="sm" onClick={() => void refresh()} disabled={query.isLoading || refreshing}>
                    {refreshing ? t('settings.usage.quotas.refreshing') : t('settings.usage.quotas.refresh')}
                </Button>
            </div>
        </SettingsSection>
    )
}

function UsageBarList(props: { rows: UsageSummaryBucket[]; empty: string }) {
    const { t } = useTranslation()
    const max = props.rows[0]?.totalTokens ?? 0
    if (props.rows.length === 0) return <div className={`text-[15px] text-[var(--app-hint)] ${settingsRowClass}`}>{props.empty}</div>
    return (
        <div>
            {props.rows.slice(0, 8).map((row, index) => (
                <div key={row.key} style={{ ['--i' as string]: index }} className={settingsRowClass}>
                    <div className="flex items-center justify-between gap-3 text-[15px]">
                        <span className="min-w-0 truncate text-[var(--app-fg)]">{row.key}</span>
                        <span className="shrink-0 tabular-nums text-[var(--app-fg)]">{formatTokens(row.totalTokens)}</span>
                    </div>
                    <div className="mt-2 h-1 overflow-hidden bg-[var(--app-subtle-bg)]">
                        <div className="h-full bg-[var(--app-fg)]" style={{ width: `${max > 0 ? Math.max(2, (row.totalTokens / max) * 100) : 0}%` }} />
                    </div>
                    <div className="mt-1.5 text-[13px] text-[var(--app-hint)]">
                        {t('settings.usage.bucketDetails', {
                            requests: row.requests.toLocaleString(),
                            input: formatTokens(row.inputTokens),
                            output: formatTokens(row.outputTokens)
                        })}
                    </div>
                </div>
            ))}
        </div>
    )
}

export default function SettingsUsagePage() {
    const { api, token, isAdmin: ctxIsAdmin } = useAppContext()
    const isAdmin = resolveIsAdmin(ctxIsAdmin, token)
    const { t } = useTranslation()
    const [range, setRange] = useState<UsageRange>('7d')
    const [timeZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
    const query = useQuery({
        queryKey: queryKeys.usageSummary(range, timeZone),
        queryFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.getUsageSummary(range, timeZone)
        },
        enabled: Boolean(api) && isAdmin,
        staleTime: 30_000,
        refetchOnWindowFocus: false,
        retry: false
    })
    const maxDaily = useMemo(() => Math.max(...(query.data?.daily.map((row) => row.totalTokens) ?? [0]), 1), [query.data?.daily])
    const cacheHitRate = query.data && query.data.totals.inputTokens > 0
        ? `${((query.data.totals.cacheReadTokens / query.data.totals.inputTokens) * 100).toFixed(1)}%`
        : '0%'

    if (!isAdmin) {
        return (
            <SettingsPageContent>
                <SettingsSection>
                    <SettingsRow label={t('console.users.adminOnly')} />
                </SettingsSection>
            </SettingsPageContent>
        )
    }

    return (
        <SettingsPageContent>
            <AccountQuotasSection />

            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t('settings.usage.range.label')}>
                {(['7d', '30d', 'all'] as const).map((option) => (
                    <button
                        key={option}
                        type="button"
                        role="radio"
                        aria-checked={range === option}
                        onClick={() => setRange(option)}
                        className={settingsPillClass(range === option)}
                    >
                        {t(`settings.usage.range.${option}`)}
                    </button>
                ))}
            </div>

            {query.isLoading ? <SettingsSection><SettingsRow label={t('settings.usage.loading')} /></SettingsSection> : null}
            {query.error ? <SettingsSection><SettingsRow label={t('settings.usage.error')} description={query.error instanceof Error ? query.error.message : undefined} /></SettingsSection> : null}
            {query.data ? (
                <>
                    <div className="grid grid-cols-2 gap-x-6 sm:grid-cols-4">
                        {[
                            ['settings.usage.total', query.data.totals.totalTokens],
                            ['settings.usage.uncached', query.data.totals.uncachedTokens],
                            ['settings.usage.input', query.data.totals.inputTokens],
                            ['settings.usage.output', query.data.totals.outputTokens],
                            ['settings.usage.cacheRead', query.data.totals.cacheReadTokens],
                            ['settings.usage.cacheCreation', query.data.totals.cacheCreationTokens],
                            ['settings.usage.cacheHitRate', cacheHitRate],
                            ['settings.usage.requests', query.data.totals.requests]
                        ].map(([label, value], index) => (
                            <div key={label} style={{ ['--i' as string]: index }} className="pw-ledger flex flex-col py-3">
                                <div className="pw-eyebrow text-[var(--app-hint)]">{t(label as string)}</div>
                                <div className="pw-title mt-auto pt-1.5 tabular-nums text-[var(--app-fg)]">{typeof value === 'number' ? formatTokens(value) : value}</div>
                            </div>
                        ))}
                    </div>
                    <SettingsSection title={t('settings.usage.daily.title')}>
                        {query.data.daily.length === 0 ? <div className={`text-[15px] text-[var(--app-hint)] ${settingsRowClass}`}>{t('settings.usage.empty')}</div> : (
                            <div className="pw-ledger space-y-2.5 py-4">
                                {query.data.daily.map((row) => (
                                    <div key={row.key} className="grid grid-cols-[5.5rem_1fr_3.5rem] items-center gap-3 text-[13px]">
                                        <span className="tabular-nums text-[var(--app-hint)]">{row.key}</span>
                                        <div className="h-2 overflow-hidden bg-[var(--app-subtle-bg)]"><div className="h-full bg-[var(--app-fg)]" style={{ width: `${Math.max(2, (row.totalTokens / maxDaily) * 100)}%` }} /></div>
                                        <span className="text-right tabular-nums text-[var(--app-fg)]">{formatTokens(row.totalTokens)}</span>
                                    </div>
                                ))}
                            </div>
                        )}
                    </SettingsSection>
                    <div className="grid gap-9 md:grid-cols-2 md:gap-8">
                        <SettingsSection title={t('settings.usage.agent.title')}>
                            <UsageBarList rows={query.data.byAgent} empty={t('settings.usage.empty')} />
                        </SettingsSection>
                        <SettingsSection title={t('settings.usage.model.title')}>
                            <UsageBarList rows={query.data.byModel} empty={t('settings.usage.empty')} />
                        </SettingsSection>
                    </div>
                    <div className="space-y-1 text-[13px] leading-snug text-[var(--app-hint)]">
                        <p>{t('settings.usage.sessions', { count: query.data.totals.sessions })}</p>
                        <p>{t('settings.usage.description')}</p>
                    </div>
                </>
            ) : null}
        </SettingsPageContent>
    )
}
