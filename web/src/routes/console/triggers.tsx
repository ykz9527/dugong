import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from '@tanstack/react-router'
import {
    CREATABLE_AGENT_FLAVORS,
    TASK_TRIGGER_DEFAULT_BRANCH,
    TASK_TRIGGER_DEFAULT_LABEL,
    TASK_TRIGGER_DEFAULT_POLL_SEC,
    normalizeTriggerRepoUrl,
    type AgentFlavor,
    type TaskTrigger,
    type TaskTriggerKind
} from '@hapi/protocol'
import { readableError } from '@/api/client'
import { resolveNamespace } from '@/components/settings/SettingsNav'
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
import { useFue } from '@/lib/use-fue'
import { useTranslation } from '@/lib/use-translation'

const POLL_INTERVAL_OPTIONS = [60, 120, 300, 600] as const

type TriggerFormState = {
    kind: TaskTriggerKind
    repoUrl: string
    label: string
    branch: string
    workdir: string
    autoStart: boolean
    name: string
    flavor: AgentFlavor
    machineId: string
    pollIntervalSec: number
    promptTemplate: string
}

const DEFAULT_FORM: TriggerFormState = {
    kind: 'github_issue_label',
    repoUrl: '',
    label: TASK_TRIGGER_DEFAULT_LABEL,
    branch: TASK_TRIGGER_DEFAULT_BRANCH,
    workdir: '',
    autoStart: false,
    name: '',
    flavor: 'agy',
    machineId: '',
    pollIntervalSec: TASK_TRIGGER_DEFAULT_POLL_SEC,
    promptTemplate: ''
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

export default function ConsoleTriggersPage() {
    const { api, token, namespace: ctxNamespace } = useAppContext()
    const namespace = resolveNamespace(ctxNamespace, token)
    const { t } = useTranslation()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { activeUser, isLoading: usersLoading } = useActiveWorkspaceUser(api)
    const { machines } = useMachines(api, true)
    const { tasks } = useTasks(api, { includeArchived: true })
    const triggersFue = useFue('task-triggers')

    const isOwner = namespace === 'default'
    const isPilot = activeUser?.pilot === true
    const workspaceUserId = activeUser?.id ?? null
    const canUseTriggers = isOwner && isPilot && Boolean(workspaceUserId)

    const { status: fueStatus, dismiss: dismissFue } = triggersFue
    useEffect(() => {
        if (canUseTriggers && fueStatus !== 'acknowledged') {
            dismissFue()
        }
    }, [canUseTriggers, fueStatus, dismissFue])

    const query = useQuery({
        queryKey: queryKeys.taskTriggers(workspaceUserId ?? ''),
        queryFn: async () => {
            if (!api || !workspaceUserId) throw new Error('API unavailable')
            return await api.getTaskTriggers(workspaceUserId)
        },
        enabled: Boolean(api && canUseTriggers),
        staleTime: 15_000,
        refetchOnWindowFocus: false,
        retry: false
    })

    const searchStr = useLocation({ select: (loc) => (loc as { searchStr?: string }).searchStr ?? '' })
    const initialCreateKind = useMemo<TaskTriggerKind | null>(() => {
        const raw = new URLSearchParams(searchStr).get('create')
        if (raw === 'github_issue_label' || raw === 'github_ci_failure') return raw
        return null
    }, [searchStr])

    const [showForm, setShowForm] = useState(() => initialCreateKind !== null)
    const [showAdvanced, setShowAdvanced] = useState(false)
    const [form, setForm] = useState<TriggerFormState>(() =>
        initialCreateKind ? { ...DEFAULT_FORM, kind: initialCreateKind } : DEFAULT_FORM
    )

    useEffect(() => {
        if (!initialCreateKind) return
        setShowForm(true)
        setForm((prev) => ({ ...prev, kind: initialCreateKind }))
    }, [initialCreateKind])
    const [formError, setFormError] = useState<string | null>(null)
    const [busyId, setBusyId] = useState<string | null>(null)
    const [actionError, setActionError] = useState<string | null>(null)
    const [pollFeedback, setPollFeedback] = useState<Record<string, string>>({})

    const knownWorkdirs = useMemo(() => {
        const seen = new Set<string>()
        const list: string[] = []
        for (const task of tasks) {
            const dir = task.workdir?.trim()
            if (dir && !seen.has(dir)) {
                seen.add(dir)
                list.push(dir)
            }
            if (list.length >= 6) break
        }
        for (const root of activeUser?.paths ?? []) {
            const dir = root.trim()
            if (dir && !seen.has(dir)) {
                seen.add(dir)
                list.push(dir)
            }
            if (list.length >= 8) break
        }
        return list
    }, [tasks, activeUser?.paths])

    const parsedRepoPreview = useMemo(() => normalizeTriggerRepoUrl(form.repoUrl), [form.repoUrl])

    const invalidateTriggers = async () => {
        if (workspaceUserId) {
            await queryClient.invalidateQueries({ queryKey: queryKeys.taskTriggers(workspaceUserId) })
        }
    }

    const createMutation = useMutation({
        mutationFn: async () => {
            if (!api || !workspaceUserId) throw new Error('API unavailable')
            return await api.createTaskTrigger({
                workspaceUserId,
                kind: form.kind,
                repoUrl: form.repoUrl.trim(),
                ...(form.kind === 'github_issue_label'
                    ? { label: form.label.trim() || TASK_TRIGGER_DEFAULT_LABEL }
                    : { branch: form.branch.trim() || TASK_TRIGGER_DEFAULT_BRANCH }),
                workdir: form.workdir.trim(),
                autoStart: form.autoStart,
                ...(form.name.trim() ? { name: form.name.trim() } : {}),
                spawn: { flavor: form.flavor },
                machineId: form.machineId || null,
                pollIntervalSec: form.pollIntervalSec,
                promptTemplate: form.promptTemplate.trim() || null
            })
        },
        onSuccess: async () => {
            setForm({
                ...DEFAULT_FORM,
                workdir: knownWorkdirs[0] ?? ''
            })
            setShowForm(false)
            setShowAdvanced(false)
            setFormError(null)
            await invalidateTriggers()
        },
        onError: (error) => {
            setFormError(readableError(error))
        }
    })

    const handlePoll = async (trigger: TaskTrigger) => {
        if (!api || busyId) return
        setBusyId(trigger.id)
        setActionError(null)
        try {
            const res = await api.pollTaskTrigger(trigger.id)
            setPollFeedback((prev) => ({
                ...prev,
                [trigger.id]: res.error
                    ? res.error
                    : res.createdCount > 0
                        ? t('console.triggers.pollCreated', { count: res.createdCount })
                        : t('console.triggers.pollNoNew')
            }))
            await Promise.all([
                invalidateTriggers(),
                res.createdCount > 0 ? queryClient.invalidateQueries({ queryKey: queryKeys.tasks }) : Promise.resolve()
            ])
        } catch (error) {
            setActionError(readableError(error))
        } finally {
            setBusyId(null)
        }
    }

    const handleToggleEnabled = async (trigger: TaskTrigger) => {
        if (!api || busyId) return
        setBusyId(trigger.id)
        setActionError(null)
        try {
            await api.updateTaskTrigger(trigger.id, { enabled: !trigger.enabled })
            await invalidateTriggers()
        } catch (error) {
            setActionError(readableError(error))
        } finally {
            setBusyId(null)
        }
    }

    const handleToggleAutoStart = async (trigger: TaskTrigger) => {
        if (!api || busyId) return
        setBusyId(trigger.id)
        setActionError(null)
        try {
            await api.updateTaskTrigger(trigger.id, { autoStart: !trigger.autoStart })
            await invalidateTriggers()
        } catch (error) {
            setActionError(readableError(error))
        } finally {
            setBusyId(null)
        }
    }

    const handleDelete = async (trigger: TaskTrigger) => {
        if (!api || busyId) return
        setBusyId(trigger.id)
        setActionError(null)
        try {
            await api.deleteTaskTrigger(trigger.id)
            await invalidateTriggers()
        } catch (error) {
            setActionError(readableError(error))
        } finally {
            setBusyId(null)
        }
    }

    if (!usersLoading && !canUseTriggers) {
        return (
            <SettingsPageContent>
                <SettingsSection>
                    <SettingsRow
                        label={t('settings.trust.pilotOnly')}
                        description={t('console.triggers.pilotOnlyHint')}
                    />
                </SettingsSection>
            </SettingsPageContent>
        )
    }

    const triggers = query.data?.triggers ?? []
    const recentEvents = query.data?.recentEvents ?? []
    const hasGithubToken = query.data?.hasGithubToken ?? true
    const triggerById = new Map(triggers.map((item) => [item.id, item]))
    const onlineMachines = machines.filter((m) => m.active)

    const openCreateForm = () => {
        setForm((prev) => ({
            ...prev,
            workdir: prev.workdir || knownWorkdirs[0] || ''
        }))
        setFormError(null)
        setShowForm(true)
    }

    return (
        <SettingsPageContent>
            <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-[13px] leading-snug text-[var(--app-hint)]">
                    {t('console.triggers.intro')}
                </p>
                {!showForm ? (
                    <Button type="button" size="sm" onClick={openCreateForm}>
                        {t('console.triggers.add')}
                    </Button>
                ) : null}
            </div>

            {query.data && !hasGithubToken ? (
                <SettingsSection>
                    <div className={`flex flex-wrap items-center justify-between gap-3 ${settingsRowClass}`}>
                        <div className="min-w-0 flex-1">
                            <div className="text-[15px] text-[var(--app-accent)]">
                                {t('console.triggers.noTokenTitle')}
                            </div>
                            <div className="mt-0.5 text-[13px] leading-snug text-[var(--app-hint)]">
                                {t('console.triggers.noTokenHint')}
                            </div>
                        </div>
                        <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => void navigate({ to: '/settings/git-host' })}
                        >
                            {t('console.triggers.configureToken')}
                        </Button>
                    </div>
                </SettingsSection>
            ) : null}

            {showForm ? (
                <SettingsSection title={t('console.triggers.form.title')}>
                    <form
                        className="flex flex-col gap-4 py-4"
                        onSubmit={(e) => {
                            e.preventDefault()
                            if (createMutation.isPending) return
                            createMutation.mutate()
                        }}
                    >
                        <div className="flex flex-col gap-1.5">
                            <span className="text-[12px] font-medium text-[var(--app-hint)]">
                                {t('console.triggers.form.kind')}
                            </span>
                            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t('console.triggers.form.kind')}>
                                {(['github_issue_label', 'github_ci_failure'] as const).map((kind) => (
                                    <button
                                        key={kind}
                                        type="button"
                                        role="radio"
                                        aria-checked={form.kind === kind}
                                        onClick={() => setForm((prev) => ({ ...prev, kind }))}
                                        className={settingsPillClass(form.kind === kind)}
                                    >
                                        {t(`console.triggers.kind.${kind}`)}
                                    </button>
                                ))}
                            </div>
                        </div>

                        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                            <label className="flex flex-col gap-1">
                                <span className="text-[12px] font-medium text-[var(--app-hint)]">
                                    {t('console.triggers.form.repo')}
                                </span>
                                <input
                                    type="text"
                                    value={form.repoUrl}
                                    onChange={(e) => setForm((prev) => ({ ...prev, repoUrl: e.target.value }))}
                                    placeholder={t('console.triggers.form.repoPlaceholder')}
                                    className="border-b border-[var(--app-border)] bg-transparent py-1.5 font-mono text-[14px] text-[var(--app-fg)] outline-none focus:border-[var(--app-fg)]"
                                    required
                                />
                                {parsedRepoPreview ? (
                                    <span className="font-mono text-[11px] text-[var(--app-hint)]">
                                        {parsedRepoPreview.displaySlug}
                                    </span>
                                ) : null}
                            </label>

                            {form.kind === 'github_issue_label' ? (
                                <label className="flex flex-col gap-1">
                                    <span className="text-[12px] font-medium text-[var(--app-hint)]">
                                        {t('console.triggers.form.label')}
                                    </span>
                                    <input
                                        type="text"
                                        value={form.label}
                                        onChange={(e) => setForm((prev) => ({ ...prev, label: e.target.value }))}
                                        placeholder="dugong"
                                        className="border-b border-[var(--app-border)] bg-transparent py-1.5 font-mono text-[14px] text-[var(--app-fg)] outline-none focus:border-[var(--app-fg)]"
                                        required
                                    />
                                </label>
                            ) : (
                                <label className="flex flex-col gap-1">
                                    <span className="text-[12px] font-medium text-[var(--app-hint)]">
                                        {t('console.triggers.form.branch')}
                                    </span>
                                    <input
                                        type="text"
                                        value={form.branch}
                                        onChange={(e) => setForm((prev) => ({ ...prev, branch: e.target.value }))}
                                        placeholder="main"
                                        className="border-b border-[var(--app-border)] bg-transparent py-1.5 font-mono text-[14px] text-[var(--app-fg)] outline-none focus:border-[var(--app-fg)]"
                                        required
                                    />
                                </label>
                            )}
                        </div>

                        <div className="flex flex-col gap-1.5">
                            <label className="flex flex-col gap-1">
                                <span className="text-[12px] font-medium text-[var(--app-hint)]">
                                    {t('console.triggers.form.workdir')}
                                </span>
                                <input
                                    type="text"
                                    value={form.workdir}
                                    onChange={(e) => setForm((prev) => ({ ...prev, workdir: e.target.value }))}
                                    placeholder={knownWorkdirs[0] || '/path/to/repo'}
                                    className="border-b border-[var(--app-border)] bg-transparent py-1.5 font-mono text-[14px] text-[var(--app-fg)] outline-none focus:border-[var(--app-fg)]"
                                    required
                                />
                            </label>
                            {knownWorkdirs.length > 0 ? (
                                <div className="flex flex-wrap gap-1.5 pt-0.5">
                                    {knownWorkdirs.map((dir) => (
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

                        <div className="flex flex-col gap-1.5">
                            <span className="text-[12px] font-medium text-[var(--app-hint)]">
                                {t('console.triggers.form.action')}
                            </span>
                            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t('console.triggers.form.action')}>
                                <button
                                    type="button"
                                    role="radio"
                                    aria-checked={!form.autoStart}
                                    onClick={() => setForm((prev) => ({ ...prev, autoStart: false }))}
                                    className={settingsPillClass(!form.autoStart)}
                                >
                                    {t('console.triggers.mode.backlog')}
                                </button>
                                <button
                                    type="button"
                                    role="radio"
                                    aria-checked={form.autoStart}
                                    onClick={() => setForm((prev) => ({ ...prev, autoStart: true }))}
                                    className={settingsPillClass(form.autoStart)}
                                >
                                    {t('console.triggers.mode.autoStart')}
                                </button>
                            </div>
                        </div>

                        <div>
                            <button
                                type="button"
                                onClick={() => setShowAdvanced((v) => !v)}
                                className="cursor-pointer text-[12px] font-medium text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                            >
                                {showAdvanced ? t('settings.skills.form.advancedHide') : t('settings.skills.form.advancedShow')}
                            </button>
                        </div>

                        {showAdvanced ? (
                            <div className="flex flex-col gap-4 border-t border-[var(--app-rule)] pt-4">
                                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                                    <label className="flex flex-col gap-1">
                                        <span className="text-[12px] font-medium text-[var(--app-hint)]">
                                            {t('console.triggers.form.name')}
                                        </span>
                                        <input
                                            type="text"
                                            value={form.name}
                                            onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                                            placeholder={t('console.triggers.form.namePlaceholder')}
                                            className="border-b border-[var(--app-border)] bg-transparent py-1.5 text-[14px] text-[var(--app-fg)] outline-none focus:border-[var(--app-fg)]"
                                        />
                                    </label>
                                    <label className="flex flex-col gap-1">
                                        <span className="text-[12px] font-medium text-[var(--app-hint)]">
                                            {t('console.triggers.form.pollInterval')}
                                        </span>
                                        <select
                                            value={form.pollIntervalSec}
                                            onChange={(e) => setForm((prev) => ({ ...prev, pollIntervalSec: Number(e.target.value) }))}
                                            className="border-b border-[var(--app-border)] bg-transparent py-1.5 text-[14px] text-[var(--app-fg)] outline-none focus:border-[var(--app-fg)]"
                                        >
                                            {POLL_INTERVAL_OPTIONS.map((sec) => (
                                                <option key={sec} value={sec}>
                                                    {t('console.triggers.form.everySec', { sec })}
                                                </option>
                                            ))}
                                        </select>
                                    </label>
                                </div>

                                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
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

                                <label className="flex flex-col gap-1">
                                    <span className="text-[12px] font-medium text-[var(--app-hint)]">
                                        {t('console.triggers.form.promptTemplate')}
                                    </span>
                                    <textarea
                                        rows={2}
                                        value={form.promptTemplate}
                                        onChange={(e) => setForm((prev) => ({ ...prev, promptTemplate: e.target.value }))}
                                        placeholder={t('console.triggers.form.promptPlaceholder')}
                                        className="border border-[var(--app-border)] bg-transparent p-2 text-[13px] text-[var(--app-fg)] outline-none focus:border-[var(--app-fg)]"
                                    />
                                </label>
                            </div>
                        ) : null}

                        {formError ? (
                            <div role="alert" className="text-[13px] text-[var(--app-accent)]">
                                {formError}
                            </div>
                        ) : null}

                        <div className="flex items-center gap-2 pt-1">
                            <Button
                                type="submit"
                                size="sm"
                                disabled={createMutation.isPending || !form.repoUrl.trim() || !form.workdir.trim()}
                            >
                                {createMutation.isPending ? t('console.triggers.form.creating') : t('console.triggers.form.submit')}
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
                    <SettingsRow label={t('console.triggers.loading')} />
                </SettingsSection>
            ) : null}

            {query.error ? (
                <SettingsSection>
                    <div role="alert" className={settingsRowClass}>
                        <div className="text-[15px] text-[var(--app-fg)]">{t('console.triggers.loadError')}</div>
                        <div className="mt-0.5 text-[13px] text-[var(--app-accent)]">
                            {readableError(query.error)}
                        </div>
                    </div>
                </SettingsSection>
            ) : null}

            {query.data ? (
                <>
                    <SettingsSection title={t('console.triggers.section.rules', { count: triggers.length })}>
                        {triggers.length === 0 ? (
                            <div className={`text-[14px] text-[var(--app-hint)] ${settingsRowClass}`}>
                                {t('console.triggers.empty')}
                            </div>
                        ) : (
                            triggers.map((trigger) => {
                                const busy = busyId === trigger.id
                                const badgeText = trigger.kind === 'github_issue_label'
                                    ? `Issue · ${trigger.label ?? TASK_TRIGGER_DEFAULT_LABEL}`
                                    : `CI · ${trigger.branch ?? TASK_TRIGGER_DEFAULT_BRANCH}`
                                const feedback = pollFeedback[trigger.id]
                                return (
                                    <div key={trigger.id} className={`flex flex-col gap-2 ${settingsRowClass}`}>
                                        <div className="flex flex-wrap items-start justify-between gap-2">
                                            <div className="min-w-0 flex-1">
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <span className={`truncate text-[15px] font-medium ${trigger.enabled ? 'text-[var(--app-fg)]' : 'text-[var(--app-hint)] line-through'}`}>
                                                        {trigger.name}
                                                    </span>
                                                    <span className="rounded-full border border-[var(--app-border)] px-2 py-0 text-[10px] font-semibold leading-4 text-[var(--app-hint)]">
                                                        {badgeText}
                                                    </span>
                                                    <span className={`rounded-full border px-2 py-0 text-[10px] font-semibold leading-4 ${
                                                        trigger.autoStart
                                                            ? 'border-[var(--app-fg)] text-[var(--app-fg)]'
                                                            : 'border-[var(--app-border)] text-[var(--app-hint)]'
                                                    }`}>
                                                        {trigger.autoStart
                                                            ? t('console.triggers.badge.autoStart')
                                                            : t('console.triggers.badge.backlog')}
                                                    </span>
                                                    {!trigger.enabled ? (
                                                        <span className="rounded-full border border-[var(--app-border)] px-2 py-0 text-[10px] font-semibold leading-4 text-[var(--app-hint)]">
                                                            {t('console.triggers.badge.paused')}
                                                        </span>
                                                    ) : null}
                                                </div>
                                                <div className="mt-0.5 truncate font-mono text-[12px] text-[var(--app-hint)]" title={`${trigger.repoUrl} -> ${trigger.workdir}`}>
                                                    {trigger.repoSlug} → {shortPathLabel(trigger.workdir)} · {trigger.spawn.flavor} · {t('console.triggers.meta', {
                                                        polled: formatRelativeTime(trigger.lastPolledAt, t('console.triggers.never')),
                                                        count: trigger.triggeredCount
                                                    })}
                                                </div>
                                                {trigger.lastError ? (
                                                    <div className="mt-1 text-[12px] leading-snug text-[var(--app-accent)]">
                                                        {trigger.lastError}
                                                    </div>
                                                ) : feedback ? (
                                                    <div className="mt-1 text-[12px] leading-snug text-[var(--app-hint)]">
                                                        {feedback}
                                                    </div>
                                                ) : null}
                                            </div>
                                            <div className="flex shrink-0 flex-wrap items-center gap-2">
                                                <Button
                                                    type="button"
                                                    size="sm"
                                                    variant="outline"
                                                    disabled={busy}
                                                    onClick={() => void handlePoll(trigger)}
                                                >
                                                    {busy ? t('console.triggers.polling') : t('console.triggers.pollNow')}
                                                </Button>
                                                <button
                                                    type="button"
                                                    disabled={busy}
                                                    onClick={() => void handleToggleAutoStart(trigger)}
                                                    className="cursor-pointer px-1 py-1 text-[13px] text-[var(--app-hint)] hover:text-[var(--app-fg)] disabled:opacity-50"
                                                >
                                                    {trigger.autoStart ? t('console.triggers.switchBacklog') : t('console.triggers.switchAutoStart')}
                                                </button>
                                                <button
                                                    type="button"
                                                    disabled={busy}
                                                    onClick={() => void handleToggleEnabled(trigger)}
                                                    className="cursor-pointer px-1 py-1 text-[13px] text-[var(--app-hint)] hover:text-[var(--app-fg)] disabled:opacity-50"
                                                >
                                                    {trigger.enabled ? t('settings.skills.repo.disable') : t('settings.skills.repo.enable')}
                                                </button>
                                                <button
                                                    type="button"
                                                    disabled={busy}
                                                    onClick={() => void handleDelete(trigger)}
                                                    className="cursor-pointer px-1 py-1 text-[13px] text-[var(--app-hint)] hover:text-[var(--app-accent)] disabled:opacity-50"
                                                >
                                                    {t('settings.skills.repo.remove')}
                                                </button>
                                            </div>
                                        </div>
                                    </div>
                                )
                            })
                        )}
                    </SettingsSection>

                    <SettingsSection title={t('console.triggers.section.events', { count: recentEvents.length })}>
                        {recentEvents.length === 0 ? (
                            <div className={`text-[14px] text-[var(--app-hint)] ${settingsRowClass}`}>
                                {t('console.triggers.eventsEmpty')}
                            </div>
                        ) : (
                            recentEvents.map((event) => {
                                const parent = triggerById.get(event.triggerId)
                                return (
                                    <div key={event.id} className={`flex flex-wrap items-center justify-between gap-3 ${settingsRowClass}`}>
                                        <div className="min-w-0 flex-1">
                                            <div className="flex flex-wrap items-center gap-2">
                                                {event.eventUrl ? (
                                                    <a
                                                        href={event.eventUrl}
                                                        target="_blank"
                                                        rel="noopener noreferrer"
                                                        className="truncate text-[14px] text-[var(--app-fg)] underline decoration-[var(--app-border)] underline-offset-2 hover:decoration-[var(--app-fg)]"
                                                    >
                                                        {event.eventTitle}
                                                    </a>
                                                ) : (
                                                    <span className="truncate text-[14px] text-[var(--app-fg)]">
                                                        {event.eventTitle}
                                                    </span>
                                                )}
                                                <span className={`rounded-full border px-2 py-0 text-[10px] font-semibold leading-4 ${
                                                    event.status === 'start_failed'
                                                        ? 'border-[var(--app-accent)] text-[var(--app-accent)]'
                                                        : event.status === 'started'
                                                            ? 'border-[var(--app-fg)] text-[var(--app-fg)]'
                                                            : 'border-[var(--app-border)] text-[var(--app-hint)]'
                                                }`}>
                                                    {t(`console.triggers.eventStatus.${event.status}`)}
                                                </span>
                                            </div>
                                            <div className="mt-0.5 truncate font-mono text-[12px] text-[var(--app-hint)]">
                                                {[parent?.repoSlug, event.eventKey, formatRelativeTime(event.createdAt, '')].filter(Boolean).join(' · ')}
                                            </div>
                                            {event.error ? (
                                                <div className="mt-0.5 text-[12px] text-[var(--app-accent)]">
                                                    {event.error}
                                                </div>
                                            ) : null}
                                        </div>
                                        {event.taskSessionId ? (
                                            <button
                                                type="button"
                                                onClick={() => void navigate({
                                                    to: '/sessions/$sessionId',
                                                    params: { sessionId: event.taskSessionId as string },
                                                    ...PRESERVE_SESSION_SIDEBAR_SCROLL
                                                })}
                                                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-[var(--app-border)] px-2.5 py-1 text-[12px] font-medium text-[var(--app-fg)] hover:border-[var(--app-fg)]"
                                            >
                                                <span>{t('console.inbox.openSession')}</span>
                                                <ArrowRightIcon className="h-3.5 w-3.5" />
                                            </button>
                                        ) : null}
                                    </div>
                                )
                            })
                        )}
                    </SettingsSection>
                </>
            ) : null}
        </SettingsPageContent>
    )
}
