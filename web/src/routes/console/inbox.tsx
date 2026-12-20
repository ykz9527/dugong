import { useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { readableError } from '@/api/client'
import { StatusDot } from '@/components/Tasks/StatusDot'
import {
    ArrowRightIcon,
    SettingsPageContent,
    SettingsSection,
    settingsPillClass,
    settingsRowClass
} from '@/components/settings/SettingsPrimitives'
import { Button } from '@/components/ui/button'
import { useSessions } from '@/hooks/queries/useSessions'
import { useTasks } from '@/hooks/queries/useTasks'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { useTranslation } from '@/lib/use-translation'
import {
    buildReviewInbox,
    filterReviewInbox,
    type InboxFilter,
    type InboxItem
} from './inboxScoring'

type BatchResult = {
    succeeded: number
    failed: Array<{ title: string; error: string }>
}

export default function ConsoleInboxPage() {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { activeUser, isLoading: usersLoading } = useActiveWorkspaceUser(api)
    const { tasks, isLoading: tasksLoading } = useTasks(api, { includeArchived: true })
    const { sessions } = useSessions(api)

    const [filter, setFilter] = useState<InboxFilter>('all')
    const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({})
    const [busyTaskId, setBusyTaskId] = useState<string | null>(null)
    const [batchBusy, setBatchBusy] = useState(false)
    const [rowError, setRowError] = useState<{ taskId: string; message: string } | null>(null)
    const [batchResult, setBatchResult] = useState<BatchResult | null>(null)

    const isPilot = activeUser?.pilot === true

    const pendingBySession = useMemo(
        () => new Map(sessions.map((session) => [session.id, session.pendingRequestsCount ?? 0])),
        [sessions]
    )

    const allItems = useMemo(
        () => buildReviewInbox(tasks, (task) => (task.currentSessionId ? pendingBySession.get(task.currentSessionId) ?? 0 : 0)),
        [tasks, pendingBySession]
    )

    const visibleItems = useMemo(
        () => filterReviewInbox(allItems, filter),
        [allItems, filter]
    )

    const counts = useMemo(() => ({
        all: allItems.length,
        high: allItems.filter((item) => item.riskLevel === 'high').length,
        review: allItems.filter((item) => item.lane === 'in-review').length,
        mergeable: allItems.filter((item) => item.lane === 'mergeable').length
    }), [allItems])

    const batchEligibleVisible = useMemo(
        () => visibleItems.filter((item) => item.batchAction !== null),
        [visibleItems]
    )

    const selectedItems = useMemo(
        () => batchEligibleVisible.filter((item) => selectedIds[item.task.id] === true),
        [batchEligibleVisible, selectedIds]
    )

    const allBatchSelected = batchEligibleVisible.length > 0 && selectedItems.length === batchEligibleVisible.length

    const toggleSelect = (taskId: string) => {
        setSelectedIds((prev) => ({ ...prev, [taskId]: !prev[taskId] }))
    }

    const toggleSelectAllLowRisk = () => {
        if (allBatchSelected) {
            setSelectedIds({})
            return
        }
        const next: Record<string, boolean> = {}
        for (const item of batchEligibleVisible) {
            next[item.task.id] = true
        }
        setSelectedIds(next)
    }

    const executeItemAction = async (item: InboxItem, action: 'merge' | 'accept') => {
        if (!api) return
        if (action === 'merge') {
            await api.mergeTaskPullRequest(item.task.id, { method: 'squash', deploy: false })
        } else {
            await api.acceptTaskHandoff(item.task.id)
        }
    }

    const handleSingleAction = async (item: InboxItem, action: 'merge' | 'accept') => {
        if (!api) return
        setBusyTaskId(item.task.id)
        setRowError(null)
        setBatchResult(null)
        try {
            await executeItemAction(item, action)
            setSelectedIds((prev) => {
                const next = { ...prev }
                delete next[item.task.id]
                return next
            })
            await queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
        } catch (error) {
            setRowError({ taskId: item.task.id, message: readableError(error) })
        } finally {
            setBusyTaskId(null)
        }
    }

    const handleBatchRun = async () => {
        if (!api || selectedItems.length === 0) return
        setBatchBusy(true)
        setRowError(null)
        setBatchResult(null)
        let succeeded = 0
        const failed: Array<{ title: string; error: string }> = []
        const remaining: Record<string, boolean> = {}

        for (const item of selectedItems) {
            if (!item.batchAction) continue
            try {
                await executeItemAction(item, item.batchAction)
                succeeded += 1
            } catch (error) {
                failed.push({ title: item.task.title, error: readableError(error) })
                remaining[item.task.id] = true
            }
        }

        setSelectedIds(remaining)
        setBatchResult({ succeeded, failed })
        await queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
        setBatchBusy(false)
    }

    const openTaskSession = (item: InboxItem) => {
        if (!item.task.currentSessionId) return
        void navigate({
            to: '/sessions/$sessionId',
            params: { sessionId: item.task.currentSessionId },
            ...PRESERVE_SESSION_SIDEBAR_SCROLL
        })
    }

    if (!usersLoading && !isPilot) {
        return (
            <SettingsPageContent>
                <SettingsSection>
                    <div className={settingsRowClass}>
                        <div className="text-[15px] text-[var(--app-fg)]">{t('settings.trust.pilotOnly')}</div>
                        <div className="mt-0.5 text-[13px] text-[var(--app-hint)]">{t('console.inbox.pilotOnlyHint')}</div>
                    </div>
                </SettingsSection>
            </SettingsPageContent>
        )
    }

    const filterTabs: Array<{ id: InboxFilter; label: string; count: number }> = [
        { id: 'all', label: t('console.inbox.filter.all'), count: counts.all },
        { id: 'high', label: t('console.inbox.filter.high'), count: counts.high },
        { id: 'review', label: t('console.inbox.filter.review'), count: counts.review },
        { id: 'mergeable', label: t('console.inbox.filter.mergeable'), count: counts.mergeable }
    ]

    return (
        <SettingsPageContent>
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t('console.inbox.filter.label')}>
                    {filterTabs.map((tab) => (
                        <button
                            key={tab.id}
                            type="button"
                            role="radio"
                            aria-checked={filter === tab.id}
                            onClick={() => setFilter(tab.id)}
                            className={settingsPillClass(filter === tab.id)}
                        >
                            <span>{tab.label}</span>
                            <span className="ml-1.5 tabular-nums opacity-75">{tab.count}</span>
                        </button>
                    ))}
                </div>

                {batchEligibleVisible.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-2">
                        <button
                            type="button"
                            disabled={batchBusy}
                            onClick={toggleSelectAllLowRisk}
                            className="cursor-pointer text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)] disabled:opacity-50"
                        >
                            {allBatchSelected
                                ? t('console.inbox.batch.clearSelection')
                                : t('console.inbox.batch.selectLowRisk', { count: batchEligibleVisible.length })}
                        </button>
                        {selectedItems.length > 0 ? (
                            <Button
                                type="button"
                                size="sm"
                                disabled={batchBusy || busyTaskId !== null}
                                onClick={() => void handleBatchRun()}
                            >
                                {batchBusy
                                    ? t('console.inbox.batch.running')
                                    : t('console.inbox.batch.run', { count: selectedItems.length })}
                            </Button>
                        ) : null}
                    </div>
                ) : null}
            </div>

            {batchResult ? (
                <div
                    role={batchResult.failed.length > 0 ? 'alert' : 'status'}
                    className="border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-3.5 py-2.5 text-[13px]"
                >
                    <div className="text-[var(--app-fg)]">
                        {t('console.inbox.batch.summary', {
                            succeeded: batchResult.succeeded,
                            failed: batchResult.failed.length
                        })}
                    </div>
                    {batchResult.failed.length > 0 ? (
                        <ul className="mt-1.5 space-y-1 text-xs text-[var(--app-accent)]">
                            {batchResult.failed.map((entry) => (
                                <li key={`${entry.title}:${entry.error}`}>
                                    {entry.title}: {entry.error}
                                </li>
                            ))}
                        </ul>
                    ) : null}
                </div>
            ) : null}

            <SettingsSection title={t('console.inbox.listHeading', { count: visibleItems.length })}>
                {tasksLoading && allItems.length === 0 ? (
                    <div className={`text-[13px] text-[var(--app-hint)] ${settingsRowClass}`}>{t('board.loading')}</div>
                ) : visibleItems.length === 0 ? (
                    <div className={`text-[14px] text-[var(--app-hint)] ${settingsRowClass}`}>
                        {allItems.length === 0 ? t('console.inbox.emptyAll') : t('console.inbox.emptyFilter')}
                    </div>
                ) : (
                    visibleItems.map((item, index) => {
                        const isBusy = batchBusy || busyTaskId === item.task.id
                        const checked = selectedIds[item.task.id] === true
                        const errorForRow = rowError?.taskId === item.task.id ? rowError.message : null
                        return (
                            <div
                                key={item.task.id}
                                data-testid={`inbox-row-${item.task.id}`}
                                style={{ ['--i' as string]: index }}
                                className={settingsRowClass}
                            >
                                <div className="flex items-start gap-3">
                                    {item.batchAction ? (
                                        <input
                                            type="checkbox"
                                            checked={checked}
                                            disabled={isBusy}
                                            onChange={() => toggleSelect(item.task.id)}
                                            aria-label={t('console.inbox.batch.selectTask', { title: item.task.title })}
                                            className="mt-1 h-4 w-4 shrink-0 cursor-pointer accent-[var(--app-fg)]"
                                        />
                                    ) : (
                                        <span className="mt-2 inline-flex w-4 shrink-0 justify-center">
                                            <StatusDot column={item.task.column} />
                                        </span>
                                    )}

                                    <div className="min-w-0 flex-1">
                                        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                                            {item.task.currentSessionId ? (
                                                <button
                                                    type="button"
                                                    onClick={() => openTaskSession(item)}
                                                    className="pw-underline min-w-0 truncate text-left text-[15px] font-medium text-[var(--app-fg)] cursor-pointer"
                                                >
                                                    {item.task.title}
                                                </button>
                                            ) : (
                                                <span className="min-w-0 truncate text-[15px] font-medium text-[var(--app-fg)]">
                                                    {item.task.title}
                                                </span>
                                            )}
                                            <span className="shrink-0 font-mono text-[12px] text-[var(--app-hint)]">
                                                {item.repoName}
                                            </span>
                                            {item.openPull ? (
                                                <a
                                                    href={item.openPull.url}
                                                    target="_blank"
                                                    rel="noreferrer"
                                                    className="pw-underline shrink-0 font-mono text-[12px] text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                                                >
                                                    PR #{item.openPull.number}
                                                </a>
                                            ) : null}
                                        </div>

                                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                            <span className={`rounded-full border px-2 py-0 text-[10px] font-semibold leading-4 ${
                                                item.riskLevel === 'high'
                                                    ? 'border-[var(--app-accent)] text-[var(--app-accent)]'
                                                    : 'border-[var(--app-border)] text-[var(--app-hint)]'
                                            }`}>
                                                {t(`console.inbox.risk.${item.riskLevel}`)}
                                            </span>
                                            {item.tags.map((tag) => (
                                                <span
                                                    key={`${tag.key}:${JSON.stringify(tag.params ?? {})}`}
                                                    className={`rounded-full border px-2 py-0 text-[10px] font-semibold leading-4 ${
                                                        tag.red
                                                            ? 'border-[var(--app-accent)] text-[var(--app-accent)]'
                                                            : 'border-[var(--app-border)] text-[var(--app-hint)]'
                                                    }`}
                                                >
                                                    {t(tag.key, tag.params)}
                                                </span>
                                            ))}
                                        </div>

                                        {errorForRow ? (
                                            <p role="alert" className="mt-1.5 text-xs text-[var(--app-accent)]">
                                                {errorForRow}
                                            </p>
                                        ) : null}
                                    </div>

                                    <div className="flex shrink-0 items-center gap-1.5">
                                        {item.canQuickMerge ? (
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="outline"
                                                disabled={isBusy}
                                                onClick={() => void handleSingleAction(item, 'merge')}
                                            >
                                                {busyTaskId === item.task.id ? t('handoff.action.merging') : t('handoff.action.merge')}
                                            </Button>
                                        ) : item.canQuickAccept ? (
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="outline"
                                                disabled={isBusy}
                                                onClick={() => void handleSingleAction(item, 'accept')}
                                            >
                                                {busyTaskId === item.task.id ? t('handoff.action.accepting') : t('handoff.action.accept')}
                                            </Button>
                                        ) : null}
                                        {item.task.currentSessionId ? (
                                            <button
                                                type="button"
                                                onClick={() => openTaskSession(item)}
                                                aria-label={t('console.inbox.openSession')}
                                                title={t('console.inbox.openSession')}
                                                className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                                            >
                                                <ArrowRightIcon className="h-4 w-4" />
                                            </button>
                                        ) : null}
                                    </div>
                                </div>
                            </div>
                        )
                    })
                )}
            </SettingsSection>
        </SettingsPageContent>
    )
}
