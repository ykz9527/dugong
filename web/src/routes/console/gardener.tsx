import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from '@tanstack/react-router'
import {
    CREATABLE_AGENT_FLAVORS,
    GARDENER_CADENCE_OPTIONS,
    GARDENER_DEFAULT_CADENCE_DAYS,
    defaultGardenerName,
    normalizeWorkspacePath,
    type AgentFlavor,
    type GardenerConfig,
    type GardenerDiscoveredRepo,
    type GardenerFinding,
    type GardenerReport
} from '@hapi/protocol'
import { readableError } from '@/api/client'
import {
    ArrowRightIcon,
    SettingsPageContent,
    SettingsRow,
    SettingsSection,
    settingsPillClass,
    settingsRowClass
} from '@/components/settings/SettingsPrimitives'
import { Button } from '@/components/ui/button'
import { useMachines } from '@/hooks/queries/useMachines'
import { useTasks } from '@/hooks/queries/useTasks'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { useTranslation } from '@/lib/use-translation'

type GardenerFormState = {
    workdir: string
    name: string
    cadenceDays: number
    autoCreateCards: boolean
    flavor: AgentFlavor
    machineId: string
}

const DEFAULT_FORM: GardenerFormState = {
    workdir: '',
    name: '',
    cadenceDays: GARDENER_DEFAULT_CADENCE_DAYS,
    autoCreateCards: false,
    flavor: 'agy',
    machineId: ''
}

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

function shortPathLabel(path: string): string {
    const parts = path.split(/[\\/]+/).filter(Boolean)
    if (parts.length <= 2) return path
    return `…/${parts.slice(-2).join('/')}`
}

function localizeFindingTitle(
    finding: GardenerFinding,
    t: (key: string, params?: Record<string, string | number>) => string
): string {
    if (finding.key === 'docs:broken-links') return t('console.gardener.finding.brokenLinks')
    if (finding.key === 'docs:missing-feature-components') return t('console.gardener.finding.missingComponents')
    if (finding.key.startsWith('ast_grep:')) {
        return t('console.gardener.finding.astGrep', { rule: finding.key.slice('ast_grep:'.length) })
    }
    if (finding.key === 'worktrees:reclaimable') return t('console.gardener.finding.worktrees')
    if (finding.key === 'lessons:promote-memories') return t('console.gardener.finding.promoteMemories')
    if (finding.key === 'lessons:stale-learning-cards') return t('console.gardener.finding.staleLearningCards')
    if (finding.key === 'stale_tasks:review-blocked') return t('console.gardener.finding.staleTasks')
    return finding.title
}

export default function ConsoleGardenerPage() {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { activeUser, isLoading: usersLoading } = useActiveWorkspaceUser(api)
    const { machines } = useMachines(api, true)
    const { tasks } = useTasks(api, { includeArchived: true })

    const isPilot = activeUser?.pilot === true
    const workspaceUserId = activeUser?.id ?? null

    const query = useQuery({
        queryKey: queryKeys.gardener(workspaceUserId ?? ''),
        queryFn: async () => {
            if (!api || !workspaceUserId) throw new Error('API unavailable')
            return await api.getGardener(workspaceUserId)
        },
        enabled: Boolean(api && isPilot && workspaceUserId),
        staleTime: 15_000,
        refetchOnWindowFocus: false,
        retry: false
    })

    const discoveredQuery = useQuery({
        queryKey: queryKeys.gardenerDiscoveredRepos(workspaceUserId ?? ''),
        queryFn: async () => {
            if (!api || !workspaceUserId) throw new Error('API unavailable')
            if (typeof api.discoverGardenerRepos !== 'function') {
                return { repos: [] }
            }
            return await api.discoverGardenerRepos(workspaceUserId)
        },
        enabled: Boolean(api && isPilot && workspaceUserId),
        staleTime: 30_000,
        refetchOnWindowFocus: false,
        retry: false
    })

    const searchStr = useLocation({ select: (loc) => (loc as { searchStr?: string }).searchStr ?? '' })
    const shouldAutoOpenForm = useMemo(() => {
        const raw = new URLSearchParams(searchStr).get('create')
        return raw === '1' || raw === 'true'
    }, [searchStr])

    const [showForm, setShowForm] = useState(() => shouldAutoOpenForm)
    const [form, setForm] = useState<GardenerFormState>(DEFAULT_FORM)

    useEffect(() => {
        if (shouldAutoOpenForm) {
            setShowForm(true)
        }
    }, [shouldAutoOpenForm])

    const [formError, setFormError] = useState<string | null>(null)
    const [busyKey, setBusyKey] = useState<string | null>(null)
    const [actionError, setActionError] = useState<string | null>(null)

    const configs = query.data?.configs ?? []
    const reports = query.data?.reports ?? []
    const watchedDirs = useMemo(
        () => new Set(configs.map((c) => normalizeWorkspacePath(c.workdir))),
        [configs]
    )

    const unconfiguredRepos = useMemo(
        () => (discoveredQuery.data?.repos ?? []).filter(
            (repo) => !repo.configured && !watchedDirs.has(normalizeWorkspacePath(repo.workdir))
        ),
        [discoveredQuery.data?.repos, watchedDirs]
    )

    const candidateWorkdirs = useMemo(() => {
        const seen = new Set<string>()
        const list: string[] = []
        const pushDir = (raw: string | undefined) => {
            const dir = raw?.trim()
            if (!dir) return
            const normalized = normalizeWorkspacePath(dir)
            if (seen.has(normalized) || watchedDirs.has(normalized)) return
            seen.add(normalized)
            list.push(dir)
        }
        for (const repo of unconfiguredRepos) {
            pushDir(repo.workdir)
            if (list.length >= 6) return list
        }
        for (const task of tasks) {
            pushDir(task.workdir)
            if (list.length >= 6) break
        }
        for (const root of activeUser?.paths ?? []) {
            pushDir(root)
            if (list.length >= 8) break
        }
        return list
    }, [unconfiguredRepos, tasks, activeUser?.paths, watchedDirs])

    const invalidateGardener = async () => {
        if (workspaceUserId) {
            await queryClient.invalidateQueries({ queryKey: queryKeys.gardener(workspaceUserId) })
        }
    }

    const createMutation = useMutation({
        mutationFn: async () => {
            if (!api || !workspaceUserId) throw new Error('API unavailable')
            return await api.createGardenerConfig({
                workspaceUserId,
                workdir: form.workdir.trim(),
                ...(form.name.trim() ? { name: form.name.trim() } : {}),
                cadenceDays: form.cadenceDays,
                autoCreateCards: form.autoCreateCards,
                spawn: { flavor: form.flavor },
                machineId: form.machineId || null
            })
        },
        onSuccess: async () => {
            setForm(DEFAULT_FORM)
            setShowForm(false)
            setFormError(null)
            await invalidateGardener()
        },
        onError: (error) => {
            setFormError(readableError(error))
        }
    })

    const handleQuickEnable = async (repo: GardenerDiscoveredRepo) => {
        if (!api || !workspaceUserId || busyKey) return
        setBusyKey(`enable:${repo.workdir}`)
        setActionError(null)
        try {
            await api.createGardenerConfig({
                workspaceUserId,
                workdir: repo.workdir,
                name: defaultGardenerName(repo.workdir),
                cadenceDays: GARDENER_DEFAULT_CADENCE_DAYS,
                autoCreateCards: false,
                spawn: { flavor: 'agy' },
                machineId: null
            })
            await invalidateGardener()
        } catch (error) {
            setActionError(readableError(error))
        } finally {
            setBusyKey(null)
        }
    }

    const handleRun = async (config: GardenerConfig) => {
        if (!api || busyKey) return
        setBusyKey(`run:${config.id}`)
        setActionError(null)
        try {
            const res = await api.runGardenerScan(config.id)
            await Promise.all([
                invalidateGardener(),
                res.autoSpawnedTaskId ? queryClient.invalidateQueries({ queryKey: queryKeys.tasks }) : Promise.resolve()
            ])
        } catch (error) {
            setActionError(readableError(error))
        } finally {
            setBusyKey(null)
        }
    }

    const handleToggleEnabled = async (config: GardenerConfig) => {
        if (!api || busyKey) return
        setBusyKey(`toggle:${config.id}`)
        setActionError(null)
        try {
            await api.updateGardenerConfig(config.id, { enabled: !config.enabled })
            await invalidateGardener()
        } catch (error) {
            setActionError(readableError(error))
        } finally {
            setBusyKey(null)
        }
    }

    const handleDelete = async (config: GardenerConfig) => {
        if (!api || busyKey) return
        setBusyKey(`delete:${config.id}`)
        setActionError(null)
        try {
            await api.deleteGardenerConfig(config.id)
            await invalidateGardener()
        } catch (error) {
            setActionError(readableError(error))
        } finally {
            setBusyKey(null)
        }
    }

    const handleSpawnCard = async (report: GardenerReport, finding?: GardenerFinding) => {
        if (!api || busyKey) return
        const key = finding ? `spawn:${report.id}:${finding.key}` : `spawn:${report.id}:all`
        setBusyKey(key)
        setActionError(null)
        try {
            await api.spawnGardenerCard(report.id, finding?.key ?? null)
            await Promise.all([
                invalidateGardener(),
                queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
            ])
        } catch (error) {
            setActionError(readableError(error))
        } finally {
            setBusyKey(null)
        }
    }

    if (!usersLoading && !isPilot) {
        return (
            <SettingsPageContent>
                <SettingsSection>
                    <SettingsRow
                        label={t('settings.trust.pilotOnly')}
                        description={t('console.gardener.pilotOnlyHint')}
                    />
                </SettingsSection>
            </SettingsPageContent>
        )
    }

    const reportByConfigId = new Map(reports.map((r) => [r.configId, r]))
    const onlineMachines = machines.filter((m) => m.active)
    const selectedMachine = onlineMachines.find((m) => m.id === form.machineId)
    const machineSummary = selectedMachine
        ? (selectedMachine.metadata?.displayName || selectedMachine.metadata?.host || selectedMachine.id)
        : t('console.triggers.form.machineAutoShort')
    const advancedSummary = [
        t(`console.gardener.cadenceShort.${form.cadenceDays}`),
        form.autoCreateCards
            ? t('console.gardener.modeShort.autoBacklog')
            : t('console.gardener.modeShort.reportOnly'),
        machineSummary,
        form.flavor
    ].join(' · ')

    const openCreateForm = () => {
        setForm((prev) => ({
            ...prev,
            workdir: prev.workdir || candidateWorkdirs[0] || ''
        }))
        setFormError(null)
        setShowForm(true)
    }

    return (
        <SettingsPageContent>
            <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-[13px] leading-snug text-[var(--app-hint)]">
                    {t('console.gardener.intro')}
                </p>
                {!showForm ? (
                    <Button
                        type="button"
                        size="sm"
                        variant={unconfiguredRepos.length > 0 ? 'outline' : 'default'}
                        onClick={openCreateForm}
                    >
                        {t('console.gardener.addManual')}
                    </Button>
                ) : null}
            </div>

            {unconfiguredRepos.length > 0 ? (
                <div data-testid="gardener-discovered-section">
                    <SettingsSection title={t('console.gardener.section.discovered', { count: unconfiguredRepos.length })}>
                        {unconfiguredRepos.map((repo) => {
                            const enabling = busyKey === `enable:${repo.workdir}`
                            return (
                                <div
                                    key={repo.workdir}
                                    data-testid="gardener-discovered-row"
                                    className={`flex flex-wrap items-center justify-between gap-3 ${settingsRowClass}`}
                                >
                                    <div className="min-w-0 flex-1">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <span className="truncate text-[15px] font-medium text-[var(--app-fg)]">
                                                {repo.name}
                                            </span>
                                            {repo.displaySlug ? (
                                                <span className="rounded-full border border-[var(--app-border)] px-2 py-0 font-mono text-[10px] leading-4 text-[var(--app-hint)]">
                                                    {repo.displaySlug}
                                                </span>
                                            ) : null}
                                        </div>
                                        <div className="mt-0.5 truncate font-mono text-[12px] text-[var(--app-hint)]" title={repo.workdir}>
                                            {shortPathLabel(repo.workdir)}
                                        </div>
                                    </div>
                                    <Button
                                        type="button"
                                        size="sm"
                                        disabled={busyKey !== null}
                                        onClick={() => void handleQuickEnable(repo)}
                                    >
                                        {enabling ? t('console.gardener.enabling') : t('console.gardener.enableNow')}
                                    </Button>
                                </div>
                            )
                        })}
                    </SettingsSection>
                </div>
            ) : null}

            {showForm ? (
                <SettingsSection title={t('console.gardener.form.title')}>
                    <form
                        className="flex flex-col gap-4 py-4"
                        data-testid="gardener-manual-form"
                        onSubmit={(e) => {
                            e.preventDefault()
                            if (createMutation.isPending) return
                            createMutation.mutate()
                        }}
                    >
                        <div className="flex flex-col gap-1.5">
                            <label className="flex flex-col gap-1">
                                <span className="text-[12px] font-medium text-[var(--app-hint)]">
                                    {t('console.gardener.form.workdir')}
                                </span>
                                <input
                                    type="text"
                                    value={form.workdir}
                                    onChange={(e) => setForm((prev) => ({ ...prev, workdir: e.target.value }))}
                                    placeholder={candidateWorkdirs[0] || '/path/to/repo'}
                                    className="border-b border-[var(--app-border)] bg-transparent py-1.5 font-mono text-[14px] text-[var(--app-fg)] outline-none focus:border-[var(--app-fg)]"
                                    required
                                />
                            </label>
                            {candidateWorkdirs.length > 0 ? (
                                <div className="flex flex-wrap gap-1.5 pt-0.5">
                                    {candidateWorkdirs.map((dir) => (
                                        <button
                                            key={dir}
                                            type="button"
                                            onClick={() => setForm((prev) => ({ ...prev, workdir: dir }))}
                                            title={dir}
                                            className={`cursor-pointer rounded-full border px-2.5 py-0.5 font-mono text-[11px] transition-colors ${
                                                form.workdir === dir
                                                    ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                                    : 'border-[var(--app-border)] text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)]'
                                            }`}
                                        >
                                            {shortPathLabel(dir)}
                                        </button>
                                    ))}
                                </div>
                            ) : null}
                        </div>

                        <details
                            className="group border-t border-[var(--app-border)] pt-3"
                            data-testid="gardener-form-advanced"
                        >
                            <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-1 [&::-webkit-details-marker]:hidden">
                                <span className="text-[13px] font-medium text-[var(--app-fg)]">
                                    {t('console.gardener.form.advanced')}
                                </span>
                                <span className="flex min-w-0 items-center gap-3 text-[12px] text-[var(--app-hint)]">
                                    <span className="truncate">{advancedSummary}</span>
                                    <span className="pw-plus shrink-0 text-[var(--app-fg)]" aria-hidden="true" />
                                </span>
                            </summary>

                            <div className="mt-3 flex flex-col gap-4 border-t border-[var(--app-rule)] pt-4">
                                <div className="flex flex-col gap-1.5">
                                    <span className="text-[12px] font-medium text-[var(--app-hint)]">
                                        {t('console.gardener.form.cadence')}
                                    </span>
                                    <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t('console.gardener.form.cadence')}>
                                        {GARDENER_CADENCE_OPTIONS.map((days) => (
                                            <button
                                                key={days}
                                                type="button"
                                                role="radio"
                                                aria-checked={form.cadenceDays === days}
                                                onClick={() => setForm((prev) => ({ ...prev, cadenceDays: days }))}
                                                className={settingsPillClass(form.cadenceDays === days)}
                                            >
                                                {t(`console.gardener.cadence.${days}`)}
                                            </button>
                                        ))}
                                    </div>
                                </div>

                                <div className="flex flex-col gap-1.5">
                                    <span className="text-[12px] font-medium text-[var(--app-hint)]">
                                        {t('console.gardener.form.mode')}
                                    </span>
                                    <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t('console.gardener.form.mode')}>
                                        <button
                                            type="button"
                                            role="radio"
                                            aria-checked={!form.autoCreateCards}
                                            onClick={() => setForm((prev) => ({ ...prev, autoCreateCards: false }))}
                                            className={settingsPillClass(!form.autoCreateCards)}
                                        >
                                            {t('console.gardener.mode.reportOnly')}
                                        </button>
                                        <button
                                            type="button"
                                            role="radio"
                                            aria-checked={form.autoCreateCards}
                                            onClick={() => setForm((prev) => ({ ...prev, autoCreateCards: true }))}
                                            className={settingsPillClass(form.autoCreateCards)}
                                        >
                                            {t('console.gardener.mode.autoBacklog')}
                                        </button>
                                    </div>
                                </div>

                                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                                    <label className="flex flex-col gap-1">
                                        <span className="text-[12px] font-medium text-[var(--app-hint)]">
                                            {t('console.triggers.form.name')}
                                        </span>
                                        <input
                                            type="text"
                                            value={form.name}
                                            onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                                            placeholder={t('console.gardener.form.namePlaceholder')}
                                            className="border-b border-[var(--app-border)] bg-transparent py-1.5 text-[14px] text-[var(--app-fg)] outline-none focus:border-[var(--app-fg)]"
                                        />
                                    </label>
                                    <label className="flex flex-col gap-1">
                                        <span className="text-[12px] font-medium text-[var(--app-hint)]">
                                            {t('console.triggers.form.agent')}
                                        </span>
                                        <select
                                            value={form.flavor}
                                            onChange={(e) => setForm((prev) => ({ ...prev, flavor: e.target.value as AgentFlavor }))}
                                            className="border-b border-[var(--app-border)] bg-transparent py-1.5 text-[14px] text-[var(--app-fg)] outline-none focus:border-[var(--app-fg)]"
                                        >
                                            {CREATABLE_AGENT_FLAVORS.map((flavor) => (
                                                <option key={flavor} value={flavor}>
                                                    {flavor}
                                                </option>
                                            ))}
                                        </select>
                                    </label>
                                    <label className="flex flex-col gap-1">
                                        <span className="text-[12px] font-medium text-[var(--app-hint)]">
                                            {t('console.triggers.form.machine')}
                                        </span>
                                        <select
                                            value={form.machineId}
                                            onChange={(e) => setForm((prev) => ({ ...prev, machineId: e.target.value }))}
                                            className="border-b border-[var(--app-border)] bg-transparent py-1.5 text-[14px] text-[var(--app-fg)] outline-none focus:border-[var(--app-fg)]"
                                        >
                                            <option value="">{t('console.triggers.form.machineAuto')}</option>
                                            {onlineMachines.map((machine) => (
                                                <option key={machine.id} value={machine.id}>
                                                    {machine.metadata?.displayName || machine.metadata?.host || machine.id}
                                                </option>
                                            ))}
                                        </select>
                                    </label>
                                </div>
                            </div>
                        </details>

                        {formError ? (
                            <div role="alert" className="text-[13px] text-[var(--app-accent)]">
                                {formError}
                            </div>
                        ) : null}

                        <div className="flex items-center gap-2 pt-1">
                            <Button
                                type="submit"
                                size="sm"
                                disabled={createMutation.isPending || !form.workdir.trim()}
                            >
                                {createMutation.isPending ? t('console.triggers.form.creating') : t('console.gardener.form.submit')}
                            </Button>
                            <button
                                type="button"
                                onClick={() => {
                                    setShowForm(false)
                                    setFormError(null)
                                }}
                                className="cursor-pointer px-2 py-1 text-[13px] text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                            >
                                {t('common.cancel')}
                            </button>
                        </div>
                    </form>
                </SettingsSection>
            ) : null}

            {actionError ? (
                <div role="alert" className="text-[13px] text-[var(--app-accent)]">
                    {actionError}
                </div>
            ) : null}

            {usersLoading || query.isLoading ? (
                <SettingsSection>
                    <SettingsRow label={t('console.gardener.loading')} />
                </SettingsSection>
            ) : null}

            {query.error ? (
                <SettingsSection>
                    <div role="alert" className={settingsRowClass}>
                        <div className="text-[15px] text-[var(--app-fg)]">{t('console.gardener.loadError')}</div>
                        <div className="mt-0.5 text-[13px] text-[var(--app-accent)]">
                            {readableError(query.error)}
                        </div>
                    </div>
                </SettingsSection>
            ) : null}

            {query.data ? (
                <SettingsSection title={t('console.gardener.section.repos', { count: configs.length })}>
                    {configs.length === 0 ? (
                        <div className={`text-[14px] text-[var(--app-hint)] ${settingsRowClass}`}>
                            {unconfiguredRepos.length > 0
                                ? t('console.gardener.emptyWithDiscovered')
                                : t('console.gardener.empty')}
                        </div>
                    ) : (
                        configs.map((config) => {
                            const report = reportByConfigId.get(config.id) ?? null
                            const running = busyKey === `run:${config.id}`
                            const unspawnedCount = report ? report.findings.filter((f) => !f.spawnedTaskId).length : 0
                            const hasErrors = Boolean(report?.findings.some((f) => f.severity === 'error'))
                            return (
                                <div key={config.id} className={`flex flex-col gap-3 ${settingsRowClass}`}>
                                    <div className="flex flex-wrap items-start justify-between gap-2">
                                        <div className="min-w-0 flex-1">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <span className={`truncate text-[15px] font-medium ${config.enabled ? 'text-[var(--app-fg)]' : 'text-[var(--app-hint)] line-through'}`}>
                                                    {config.name}
                                                </span>
                                                <span className="rounded-full border border-[var(--app-border)] px-2 py-0 text-[10px] font-semibold leading-4 text-[var(--app-hint)]">
                                                    {t('console.gardener.cadenceTag', { days: config.cadenceDays })}
                                                </span>
                                                {report ? (
                                                    <span className={`rounded-full border px-2 py-0 text-[10px] font-semibold leading-4 ${
                                                        report.status === 'error' || hasErrors
                                                            ? 'border-[var(--app-accent)] text-[var(--app-accent)]'
                                                            : report.totalFindings === 0
                                                                ? 'border-[var(--app-fg)] text-[var(--app-fg)]'
                                                                : 'border-[var(--app-border)] text-[var(--app-fg)]'
                                                    }`}>
                                                        {report.status === 'error'
                                                            ? t('console.gardener.status.error')
                                                            : report.totalFindings === 0
                                                                ? t('console.gardener.status.clean')
                                                                : t('console.gardener.status.findings', { count: report.totalFindings })}
                                                    </span>
                                                ) : null}
                                            </div>
                                            <div className="mt-0.5 truncate font-mono text-[12px] text-[var(--app-hint)]" title={config.workdir}>
                                                {shortPathLabel(config.workdir)} · {t('console.gardener.lastRun', {
                                                    time: formatRelativeTime(config.lastRunAt, t('console.triggers.never'))
                                                })}
                                            </div>
                                            {config.lastError ? (
                                                <div className="mt-1 text-[12px] text-[var(--app-accent)]">
                                                    {config.lastError}
                                                </div>
                                            ) : null}
                                        </div>
                                        <div className="flex shrink-0 flex-wrap items-center gap-2">
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="outline"
                                                disabled={busyKey !== null}
                                                onClick={() => void handleRun(config)}
                                            >
                                                {running ? t('console.gardener.scanning') : t('console.gardener.scanNow')}
                                            </Button>
                                            <button
                                                type="button"
                                                disabled={busyKey !== null}
                                                onClick={() => void handleToggleEnabled(config)}
                                                className="cursor-pointer px-1 py-1 text-[13px] text-[var(--app-hint)] hover:text-[var(--app-fg)] disabled:opacity-50"
                                            >
                                                {config.enabled ? t('settings.skills.repo.disable') : t('settings.skills.repo.enable')}
                                            </button>
                                            <button
                                                type="button"
                                                disabled={busyKey !== null}
                                                onClick={() => void handleDelete(config)}
                                                className="cursor-pointer px-1 py-1 text-[13px] text-[var(--app-hint)] hover:text-[var(--app-accent)] disabled:opacity-50"
                                            >
                                                {t('settings.skills.repo.remove')}
                                            </button>
                                        </div>
                                    </div>

                                    {report && report.status === 'ok' ? (
                                        <div className="flex flex-col gap-2 border-l border-[var(--app-rule)] pl-3">
                                            <div className="flex flex-wrap items-center justify-between gap-2">
                                                <div className="flex flex-wrap items-center gap-2 text-[12px] tabular-nums text-[var(--app-hint)]">
                                                    <span>
                                                        {t('console.gardener.delta', {
                                                            total: report.totalFindings,
                                                            added: report.newFindings,
                                                            resolved: report.resolvedFindings
                                                        })}
                                                    </span>
                                                    {report.checks.map((chk) => (
                                                        <span
                                                            key={chk.check}
                                                            className={`rounded-full border px-2 py-0 text-[10px] leading-4 ${
                                                                chk.status === 'issues'
                                                                    ? 'border-[var(--app-fg)] text-[var(--app-fg)]'
                                                                    : 'border-[var(--app-border)] text-[var(--app-hint)]'
                                                            }`}
                                                        >
                                                            {t(`console.gardener.check.${chk.check}`)}
                                                            {chk.status === 'issues' ? ` ${chk.count}` : chk.status === 'clean' ? ' ✓' : ' —'}
                                                        </span>
                                                    ))}
                                                </div>
                                                {unspawnedCount >= 2 ? (
                                                    <button
                                                        type="button"
                                                        disabled={busyKey !== null}
                                                        onClick={() => void handleSpawnCard(report)}
                                                        className="cursor-pointer rounded-full border border-[var(--app-border)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--app-fg)] hover:border-[var(--app-fg)] disabled:opacity-50"
                                                    >
                                                        {t('console.gardener.spawnAll', { count: unspawnedCount })}
                                                    </button>
                                                ) : null}
                                            </div>

                                            {report.findings.length > 0 ? (
                                                <div className="flex flex-col divide-y divide-[var(--app-rule)]">
                                                    {report.findings.map((finding) => {
                                                        const spawning = busyKey === `spawn:${report.id}:${finding.key}`
                                                        return (
                                                            <div key={finding.key} className="flex flex-wrap items-start justify-between gap-2 py-2 first:pt-1 last:pb-0">
                                                                <div className="min-w-0 flex-1">
                                                                    <div className="flex flex-wrap items-center gap-1.5">
                                                                        <span className={`rounded-full border px-1.5 py-0 text-[10px] font-semibold leading-4 ${
                                                                            finding.trend === 'new'
                                                                                ? 'border-[var(--app-accent)] text-[var(--app-accent)]'
                                                                                : 'border-[var(--app-border)] text-[var(--app-hint)]'
                                                                        }`}>
                                                                            {t(`console.gardener.trend.${finding.trend}`)}
                                                                        </span>
                                                                        <span className="text-[14px] text-[var(--app-fg)]">
                                                                            {localizeFindingTitle(finding, t)}
                                                                        </span>
                                                                    </div>
                                                                    <div className="mt-0.5 text-[12px] leading-snug text-[var(--app-hint)]">
                                                                        {finding.detail}
                                                                    </div>
                                                                    {finding.samples.length > 0 ? (
                                                                        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[11px] text-[var(--app-hint)]">
                                                                            {finding.samples.slice(0, 4).map((sample) => (
                                                                                <span key={sample} className="max-w-full truncate">
                                                                                    {sample}
                                                                                </span>
                                                                            ))}
                                                                        </div>
                                                                    ) : null}
                                                                </div>
                                                                <div className="shrink-0">
                                                                    {finding.spawnedSessionId ? (
                                                                        <button
                                                                            type="button"
                                                                            onClick={() => void navigate({
                                                                                to: '/sessions/$sessionId',
                                                                                params: { sessionId: finding.spawnedSessionId as string },
                                                                                ...PRESERVE_SESSION_SIDEBAR_SCROLL
                                                                            })}
                                                                            className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[var(--app-border)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--app-fg)] hover:border-[var(--app-fg)]"
                                                                        >
                                                                            <span>{t('console.inbox.openSession')}</span>
                                                                            <ArrowRightIcon className="h-3 w-3" />
                                                                        </button>
                                                                    ) : finding.spawnedTaskId ? (
                                                                        <span className="rounded-full border border-[var(--app-fg)] px-2 py-0.5 text-[11px] font-semibold text-[var(--app-fg)]">
                                                                            {t('console.gardener.cardCreated')}
                                                                        </span>
                                                                    ) : (
                                                                        <button
                                                                            type="button"
                                                                            disabled={busyKey !== null}
                                                                            onClick={() => void handleSpawnCard(report, finding)}
                                                                            className="cursor-pointer rounded-full border border-[var(--app-border)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--app-fg)] hover:border-[var(--app-fg)] disabled:opacity-50"
                                                                        >
                                                                            {spawning ? t('console.triggers.form.creating') : t('console.gardener.spawnCard')}
                                                                        </button>
                                                                    )}
                                                                </div>
                                                            </div>
                                                        )
                                                    })}
                                                </div>
                                            ) : null}
                                        </div>
                                    ) : null}
                                </div>
                            )
                        })
                    )}
                </SettingsSection>
            ) : null}
        </SettingsPageContent>
    )
}
