import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import type { TaskSummary } from '@hapi/protocol'
import { readableError } from '@/api/client'
import {
    countAttentionDeployRuns,
    countInProgressDeployRuns,
    isBugReportSettled,
    summarizeAdminBugReports
} from '@/components/BugReport/bugReportStatus'
import { StatusDot } from '@/components/Tasks/StatusDot'
import { formatTaskProgress, laneForTask, noteForTask, type TaskLane } from '@/components/Tasks/lanes'
import { useTaskLifecycle } from '@/components/Tasks/useTaskLifecycle'
import {
    SettingsPageContent,
    settingsPillClass,
    settingsRowClass
} from '@/components/settings/SettingsPrimitives'
import { Button } from '@/components/ui/button'
import { useBugReportList, useDeployRuns } from '@/hooks/queries/useBugReports'
import { useMachines } from '@/hooks/queries/useMachines'
import { useSessions } from '@/hooks/queries/useSessions'
import { useTasks } from '@/hooks/queries/useTasks'
import { useAppContext } from '@/lib/app-context'
import { useBugReporterId } from '@/lib/bugReportOpener'
import { queryKeys } from '@/lib/query-keys'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { useTranslation } from '@/lib/use-translation'
import {
    buildReviewInbox,
    filterReviewInbox,
    repoBasename,
    type InboxFilter,
    type InboxItem
} from './inboxScoring'
import { SessionWindow } from './SessionWindow'
import { useOpenCard, withOpenCard, type OpenCard } from './useOpenCard'
import { buildProjectOverview, type ProjectGroup } from './projectOverview'

const TaskDetailPanel = lazy(() => import('@/components/Tasks/TaskDetailPanel').then((m) => ({ default: m.TaskDetailPanel })))

const BYTES_PER_GIB = 1024 * 1024 * 1024
const MAX_PREVIEW_TASKS_PER_PROJECT = 4

type BatchResult = {
    succeeded: number
    failed: Array<{ title: string; error: string }>
}

function formatGiB(bytes: number): string {
    const gib = bytes / BYTES_PER_GIB
    return gib >= 100 ? `${Math.round(gib)} GB` : `${gib.toFixed(1)} GB`
}

function laneChipClass(lane: TaskLane): string {
    if (lane === 'needs-you') {
        return 'border border-[var(--app-accent)] text-[var(--app-accent)]'
    }
    if (lane === 'mergeable') {
        return 'bg-[var(--app-badge-success-bg)] text-[var(--app-badge-success-text)]'
    }
    if (lane === 'in-review') {
        return 'border border-[var(--app-border)] text-[var(--app-fg)]'
    }
    return 'bg-[var(--app-subtle-bg)] text-[var(--app-hint)]'
}

function laneLabelKey(lane: TaskLane): string {
    if (lane === 'needs-you') return 'console.dispatch.stage.needsYou'
    if (lane === 'in-review') return 'console.dispatch.stage.inReview'
    if (lane === 'working') return 'console.dispatch.stage.working'
    if (lane === 'mergeable') return 'console.dispatch.stage.mergeable'
    return 'console.dispatch.stage.parked'
}

export default function ConsoleDispatchPage() {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { machines } = useMachines(api, true)
    const { tasks, isLoading: tasksLoading } = useTasks(api, { includeArchived: true })
    const { sessions } = useSessions(api)
    const reporterId = useBugReporterId()

    const [filter, setFilter] = useState<InboxFilter>('all')
    const [busyTaskId, setBusyTaskId] = useState<string | null>(null)
    const [batchBusy, setBatchBusy] = useState(false)
    const [rowError, setRowError] = useState<{ taskId: string; message: string } | null>(null)
    const [batchResult, setBatchResult] = useState<BatchResult | null>(null)
    const [showCompletedProjects, setShowCompletedProjects] = useState(false)
    const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({})
    const [detailTaskId, setDetailTaskId] = useState<string | null>(null)
    const lifecycle = useTaskLifecycle(api)

    const worktreesQuery = useQuery({
        queryKey: queryKeys.machineWorktrees,
        queryFn: async () => {
            if (!api?.getMachineWorktrees) return { summaries: [], retainDays: 7 }
            return await api.getMachineWorktrees()
        },
        enabled: Boolean(api?.getMachineWorktrees),
        staleTime: 30_000,
        refetchOnWindowFocus: false,
    })

    const mineReports = useBugReportList(api, reporterId, 'mine')
    const isAdmin = mineReports.data?.isAdmin === true
    const allReports = useBugReportList(isAdmin ? api : null, reporterId, 'all')
    const deploys = useDeployRuns(isAdmin ? api : null, reporterId)

    const adminReportsSummary = useMemo(
        () => summarizeAdminBugReports(allReports.data?.reports ?? []),
        [allReports.data?.reports]
    )

    const activeAdminReportCount = useMemo(
        () => (allReports.data?.reports ?? []).filter((report) => !isBugReportSettled(report.status)).length,
        [allReports.data?.reports]
    )

    const deployRuns = deploys.data?.runs ?? []
    const awaitingDeployIds = useMemo(
        () => new Set((allReports.data?.reports ?? []).filter((report) => report.status === 'awaiting_deploy').map((report) => report.id)),
        [allReports.data?.reports]
    )
    const attentionDeployCount = useMemo(
        () => countAttentionDeployRuns(deployRuns, awaitingDeployIds),
        [deployRuns, awaitingDeployIds]
    )
    const inProgressDeployCount = useMemo(() => countInProgressDeployRuns(deployRuns), [deployRuns])
    const pendingDeploys = attentionDeployCount + inProgressDeployCount

    const systemAlert = useMemo(() => {
        const online = machines.filter((m) => m.active)
        let worstName: string | null = null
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
                    worstName = machine.metadata?.displayName || machine.metadata?.host || machine.id
                }
                if (((health.diskMinFreeBytes ?? 0) > 0 && health.diskFreeBytes < health.diskMinFreeBytes!) || usedPct >= 95) {
                    lowDisk = true
                }
            }
        }
        const reclaimable = (worktreesQuery.data?.summaries ?? []).reduce(
            (sum, entry) => sum + entry.reclaimableCount,
            0
        )

        if (lowDisk && worstFreeBytes !== null && worstUsedPct !== null) {
            return {
                kind: 'disk' as const,
                target: '/console/machines' as const,
                ctaKey: 'console.dispatch.alert.cta' as const,
                message: t('console.dispatch.alert.lowDisk', {
                    machine: worstName ?? '',
                    free: formatGiB(worstFreeBytes),
                    pct: worstUsedPct,
                    reclaimable,
                }),
            }
        }
        if (isAdmin && (adminReportsSummary.attention > 0 || pendingDeploys > 0)) {
            const deployNeedCount = adminReportsSummary.awaitingDeploy + attentionDeployCount
            let message: string
            if (adminReportsSummary.needsHuman > 0 && deployNeedCount > 0) {
                message = t('console.dispatch.alert.reportsBoth', {
                    needsHuman: adminReportsSummary.needsHuman,
                    deploy: deployNeedCount,
                })
            } else if (adminReportsSummary.needsHuman > 0) {
                message = t('console.dispatch.alert.reportsNeedsHuman', { count: adminReportsSummary.needsHuman })
            } else if (adminReportsSummary.awaitingDeploy > 0) {
                message = t('console.dispatch.alert.reportsAwaitingDeploy', { count: adminReportsSummary.awaitingDeploy })
            } else {
                message = t('console.dispatch.alert.pendingDeploy', { count: pendingDeploys })
            }
            return {
                kind: 'reports' as const,
                target: '/console/reports' as const,
                ctaKey: 'console.dispatch.alert.reportsCta' as const,
                message,
            }
        }
        if (reclaimable > 0) {
            return {
                kind: 'worktrees' as const,
                target: '/console/machines' as const,
                ctaKey: 'console.dispatch.alert.cta' as const,
                message: t('console.dispatch.alert.reclaimable', { count: reclaimable }),
            }
        }
        return null
    }, [machines, worktreesQuery.data, isAdmin, adminReportsSummary, attentionDeployCount, pendingDeploys, t])

    const pendingBySession = useMemo(
        () => new Map(sessions.map((session) => [session.id, session.pendingRequestsCount ?? 0])),
        [sessions]
    )

    const allInboxItems = useMemo(
        () => buildReviewInbox(tasks, (task) => (task.currentSessionId ? pendingBySession.get(task.currentSessionId) ?? 0 : 0)),
        [tasks, pendingBySession]
    )

    const visibleInboxItems = useMemo(
        () => filterReviewInbox(allInboxItems, filter),
        [allInboxItems, filter]
    )

    const inboxByTaskId = useMemo(() => new Map(allInboxItems.map((item) => [item.task.id, item])), [allInboxItems])
    const waitingTasks = useMemo(() => visibleInboxItems.map((item) => item.task), [visibleInboxItems])
    const workingTasks = useMemo(
        () => tasks
            .filter((task) => task.archivedAt === null
                && laneForTask(task, task.currentSessionId ? pendingBySession.get(task.currentSessionId) ?? 0 : 0) === 'working')
            .sort((a, b) => b.updatedAt - a.updatedAt),
        [tasks, pendingBySession]
    )
    const openCard = useOpenCard(tasks, { waiting: waitingTasks, working: workingTasks })
    const waitingRows = withOpenCard(waitingTasks, openCard.card, 'waiting')
    const workingRows = withOpenCard(workingTasks, openCard.card, 'working')

    // Folding a tall window leaves the page scrolled past its row; bring the
    // row back into view, wherever the card is listed now.
    const [foldedTaskId, setFoldedTaskId] = useState<string | null>(null)
    const openTaskId = openCard.card?.task.id ?? null
    const { close: closeCard } = openCard
    const foldWindow = useCallback(() => {
        setFoldedTaskId(openTaskId)
        closeCard()
    }, [openTaskId, closeCard])
    useEffect(() => {
        if (!foldedTaskId || openTaskId) return
        const row = document.querySelector<HTMLElement>(`[data-dispatch-row="${CSS.escape(foldedTaskId)}"]`)
        row?.scrollIntoView?.({ block: 'nearest' })
        row?.querySelector('button')?.focus({ preventScroll: true })
        setFoldedTaskId(null)
    }, [foldedTaskId, openTaskId])

    const highRiskCount = useMemo(
        () => allInboxItems.filter((item) => item.riskLevel === 'high').length,
        [allInboxItems]
    )

    const batchEligible = useMemo(
        () => visibleInboxItems.filter((item) => item.batchAction !== null),
        [visibleInboxItems]
    )

    const projectGroups = useMemo(
        () => buildProjectOverview(tasks, (task) => (task.currentSessionId ? pendingBySession.get(task.currentSessionId) ?? 0 : 0)),
        [tasks, pendingBySession]
    )

    const activeProjectGroups = useMemo(
        () => projectGroups.filter((group) => group.activeTasks.length > 0),
        [projectGroups]
    )

    const displayedProjects = showCompletedProjects || activeProjectGroups.length === 0
        ? projectGroups
        : activeProjectGroups

    const totalActiveTaskCount = useMemo(
        () => activeProjectGroups.reduce((sum, group) => sum + group.activeTasks.length, 0),
        [activeProjectGroups]
    )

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
            await queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
            await queryClient.invalidateQueries({ queryKey: queryKeys.taskHandoffs(item.task.id) })
        } catch (error) {
            setRowError({ taskId: item.task.id, message: readableError(error) })
        } finally {
            setBusyTaskId(null)
        }
    }

    const handleBatchLowRisk = async () => {
        if (!api || batchEligible.length === 0) return
        setBatchBusy(true)
        setRowError(null)
        setBatchResult(null)
        let succeeded = 0
        const failed: Array<{ title: string; error: string }> = []
        for (const item of batchEligible) {
            if (!item.batchAction) continue
            try {
                await executeItemAction(item, item.batchAction)
                succeeded += 1
            } catch (error) {
                failed.push({ title: item.task.title, error: readableError(error) })
            }
        }
        await queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
        setBatchResult({ succeeded, failed })
        setBatchBusy(false)
    }

    const openTaskTarget = (taskId: string, sessionId: string | null) => {
        if (!sessionId) {
            setDetailTaskId(taskId)
            return
        }
        // Cards listed above open in place; the rest (parked, done) on their page.
        if (waitingTasks.some((task) => task.id === taskId) || workingTasks.some((task) => task.id === taskId)) {
            openCard.open(sessionId)
            return
        }
        void navigate({
            to: '/sessions/$sessionId',
            params: { sessionId },
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }

    const openTask = (task: TaskSummary) => openTaskTarget(task.id, task.currentSessionId)

    const renderWindow = (card: OpenCard) => {
        const lane = laneForTask(card.task, card.task.currentSessionId ? pendingBySession.get(card.task.currentSessionId) ?? 0 : 0)
        return (
            <SessionWindow
                key={card.task.id}
                task={card.task}
                sessionId={card.sessionId}
                caption={`${t(lane === 'done' ? 'lanes.done' : laneLabelKey(lane))} · ${repoBasename(card.task.workdir)}`}
                onClose={foldWindow}
                onSettled={foldWindow}
                onSessionChange={openCard.changeSession}
                onOpenFull={() => void navigate({
                    to: '/sessions/$sessionId',
                    params: { sessionId: card.sessionId },
                    ...PRESERVE_SESSION_SIDEBAR_SCROLL,
                })}
                onOpenDetails={() => setDetailTaskId(card.task.id)}
            />
        )
    }

    const renderInboxRow = (item: InboxItem) => {
        const isBusy = batchBusy || busyTaskId === item.task.id
        const errorForRow = rowError?.taskId === item.task.id ? rowError.message : null
        return (
            <div key={item.task.id} data-dispatch-row={item.task.id} className={`${settingsRowClass} flex flex-wrap items-center justify-between gap-3`}>
                <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                        <StatusDot column={item.task.column} />
                        <button
                            type="button"
                            onClick={() => openTask(item.task)}
                            className="min-w-0 cursor-pointer truncate text-left text-[14px] font-medium text-[var(--app-fg)] hover:underline"
                        >
                            {item.task.title}
                        </button>
                        {item.tags.slice(0, 2).map((tag) => (
                            <span
                                key={tag.key}
                                className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ${
                                    tag.red
                                        ? 'border border-[var(--app-accent)] text-[var(--app-accent)]'
                                        : item.lane === 'mergeable'
                                            ? 'bg-[var(--app-badge-success-bg)] text-[var(--app-badge-success-text)]'
                                            : 'bg-[var(--app-subtle-bg)] text-[var(--app-hint)]'
                                }`}
                            >
                                {t(tag.key, tag.params)}
                            </span>
                        ))}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-[var(--app-hint)]">
                        <span>{item.repoName}</span>
                        {item.openPull ? (
                            <>
                                <span>·</span>
                                <span className="font-mono">PR #{item.openPull.number}</span>
                            </>
                        ) : null}
                        {item.task.progress?.text ? (
                            <>
                                <span>·</span>
                                <span className="truncate">{item.task.progress.text}</span>
                            </>
                        ) : null}
                    </div>
                    {errorForRow ? (
                        <p className="mt-1 text-[12px] text-[var(--app-accent)]">{errorForRow}</p>
                    ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                    {item.canQuickMerge ? (
                        <Button
                            type="button"
                            size="sm"
                            disabled={isBusy}
                            onClick={() => void handleSingleAction(item, 'merge')}
                        >
                            {t('console.inbox.action.merge')}
                        </Button>
                    ) : item.canQuickAccept && item.task.handoffSummary && item.task.handoffSummary.decision === null ? (
                        <Button
                            type="button"
                            size="sm"
                            disabled={isBusy}
                            onClick={() => void handleSingleAction(item, 'accept')}
                        >
                            {t('console.inbox.action.accept')}
                        </Button>
                    ) : null}
                    <button
                        type="button"
                        onClick={() => openTask(item.task)}
                        className="shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-border)] px-3 py-1 text-[12.5px] font-semibold text-[var(--app-fg)] transition-colors hover:border-[var(--app-fg)]"
                    >
                        {item.task.currentSessionId
                            ? t('console.dispatch.action.openSession')
                            : t('console.dispatch.action.details')}
                    </button>
                </div>
            </div>
        )
    }

    return (
        <SettingsPageContent>
            {systemAlert ? (
                <div
                    role="status"
                    data-testid="dispatch-system-alert"
                    className="flex flex-wrap items-center justify-between gap-3 border-l-2 border-[var(--app-accent)] bg-[var(--app-subtle-bg)] px-3.5 py-2.5 text-[13px]"
                >
                    <div className="min-w-0 flex-1 text-[var(--app-fg)]">
                        <span className="font-semibold text-[var(--app-accent)]">{t('console.dispatch.alert.prefix')}</span>
                        <span className="mx-1.5 text-[var(--app-hint)]">·</span>
                        <span>{systemAlert.message}</span>
                    </div>
                    <button
                        type="button"
                        onClick={() => void navigate({ to: systemAlert.target })}
                        className="shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-1 text-[12px] font-semibold text-[var(--app-fg)] transition-colors hover:border-[var(--app-fg)]"
                    >
                        {t(systemAlert.ctaKey)}
                    </button>
                </div>
            ) : null}

            <section className="pw-section" data-testid="dispatch-waiting-section">
                <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--app-rule)] pb-2.5">
                    <div className="flex flex-wrap items-baseline gap-2.5">
                        <h3 className="text-[15px] font-semibold text-[var(--app-fg)]">
                            {t('console.dispatch.waiting.title')}
                        </h3>
                        {allInboxItems.length > 0 ? (
                            <span className={`pw-eyebrow tabular-nums ${highRiskCount > 0 ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>
                                {t('console.dispatch.waiting.count', { count: allInboxItems.length })}
                            </span>
                        ) : null}
                    </div>
                    {batchEligible.length >= 2 ? (
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={batchBusy || busyTaskId !== null}
                            onClick={() => void handleBatchLowRisk()}
                        >
                            {batchBusy
                                ? t('console.inbox.batch.running')
                                : t('console.dispatch.waiting.batchLowRisk', { count: batchEligible.length })}
                        </Button>
                    ) : null}
                </div>

                {allInboxItems.length >= 4 ? (
                    <div className="mt-3 flex flex-wrap gap-1.5" role="tablist" aria-label={t('console.dispatch.waiting.title')}>
                        {(['all', 'high', 'review', 'mergeable'] as const).map((key) => (
                            <button
                                key={key}
                                type="button"
                                role="tab"
                                aria-selected={filter === key}
                                onClick={() => setFilter(key)}
                                className={settingsPillClass(filter === key)}
                            >
                                {t(`console.inbox.filter.${key}`)}
                            </button>
                        ))}
                    </div>
                ) : null}

                {batchResult ? (
                    <div role="status" className="mt-3 border-l-2 border-[var(--app-fg)] bg-[var(--app-subtle-bg)] px-3 py-2 text-[12.5px]">
                        <div className="font-medium text-[var(--app-fg)]">
                            {t('console.inbox.batch.summary', {
                                succeeded: batchResult.succeeded,
                                failed: batchResult.failed.length,
                            })}
                        </div>
                        {batchResult.failed.map((entry) => (
                            <div key={entry.title} className="mt-1 text-[var(--app-accent)]">
                                {entry.title}: {entry.error}
                            </div>
                        ))}
                    </div>
                ) : null}

                <div className="border-b border-[var(--app-border)]">
                    {tasksLoading ? (
                        <div className={`${settingsRowClass} text-[13px] text-[var(--app-hint)]`}>
                            {t('common.loading')}
                        </div>
                    ) : waitingRows.length === 0 ? (
                        <div className={`${settingsRowClass} text-[13.5px] text-[var(--app-hint)]`}>
                            {t('console.dispatch.waiting.empty')}
                        </div>
                    ) : (
                        waitingRows.map((task) => {
                            if (openCard.card?.task.id === task.id) return renderWindow(openCard.card)
                            const item = inboxByTaskId.get(task.id)
                            return item ? renderInboxRow(item) : null
                        })
                    )}
                </div>
            </section>

            {workingRows.length > 0 ? (
                <section className="pw-section" data-testid="dispatch-working-section">
                    <div className="flex items-baseline gap-2.5 border-b border-[var(--app-rule)] pb-2.5">
                        <h3 className="text-[15px] font-semibold text-[var(--app-fg)]">
                            {t('console.dispatch.working.title')}
                        </h3>
                        <span className="pw-eyebrow tabular-nums text-[var(--app-hint)]">
                            {t('console.dispatch.working.count', { count: workingTasks.length })}
                        </span>
                    </div>
                    <div className="border-b border-[var(--app-border)]">
                        {workingRows.map((task) => {
                            if (openCard.card?.task.id === task.id) return renderWindow(openCard.card)
                            const note = noteForTask(task, 'working')
                            return (
                                <div key={task.id} data-dispatch-row={task.id} className={`${settingsRowClass} flex items-center justify-between gap-3`}>
                                    <div className="min-w-0 flex-1">
                                        <div className="flex items-center gap-2">
                                            <StatusDot column={task.column} />
                                            <button
                                                type="button"
                                                onClick={() => openTask(task)}
                                                className="min-w-0 cursor-pointer truncate text-left text-[14px] font-medium text-[var(--app-fg)] hover:underline"
                                            >
                                                {task.title}
                                            </button>
                                        </div>
                                        <p className="mt-1 truncate text-[12px] text-[var(--app-hint)]">
                                            {repoBasename(task.workdir)}
                                            {note ? ` · ${'key' in note ? t(note.key) : formatTaskProgress(task.progress!)}` : null}
                                        </p>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => openTask(task)}
                                        className="shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-border)] px-3 py-1 text-[12.5px] font-semibold text-[var(--app-fg)] transition-colors hover:border-[var(--app-fg)]"
                                    >
                                        {task.currentSessionId ? t('console.dispatch.action.view') : t('console.dispatch.action.details')}
                                    </button>
                                </div>
                            )
                        })}
                    </div>
                </section>
            ) : null}

            {isAdmin && allReports.data && (activeAdminReportCount > 0 || pendingDeploys > 0) && systemAlert?.kind !== 'reports' ? (
                <div
                    data-testid="dispatch-reports-section"
                    className="flex flex-wrap items-center justify-between gap-3 border border-[var(--app-border)] bg-[var(--app-bg)] px-4 py-3"
                >
                    <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2.5 gap-y-1 text-[13px] tabular-nums">
                        <span className="font-semibold text-[var(--app-fg)]">
                            {t('console.dispatch.reports.title')}
                        </span>
                        {pendingDeploys > 0 ? (
                            <span className="font-semibold text-[var(--app-accent)]">
                                {t('console.dispatch.reports.pendingDeploys', { count: pendingDeploys })}
                            </span>
                        ) : null}
                        {adminReportsSummary.needsHuman > 0 ? (
                            <span className="font-semibold text-[var(--app-accent)]">
                                {t('console.dispatch.reports.needsHuman', { count: adminReportsSummary.needsHuman })}
                            </span>
                        ) : null}
                        {adminReportsSummary.awaitingDeploy > 0 ? (
                            <span className="font-semibold text-[var(--app-accent)]">
                                {t('console.dispatch.reports.awaitingDeploy', { count: adminReportsSummary.awaitingDeploy })}
                            </span>
                        ) : null}
                        {adminReportsSummary.inProgress > 0 ? (
                            <span className="font-medium text-[var(--app-fg)]">
                                {t('console.dispatch.reports.inProgress', { count: adminReportsSummary.inProgress })}
                            </span>
                        ) : null}
                        {adminReportsSummary.waitingReporter > 0 ? (
                            <span className="text-[var(--app-hint)]">
                                {t('console.dispatch.reports.waitingReporter', { count: adminReportsSummary.waitingReporter })}
                            </span>
                        ) : null}
                    </div>
                    <button
                        type="button"
                        onClick={() => void navigate({ to: '/console/reports' })}
                        className="shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-fg)] px-3 py-1 text-[12px] font-semibold text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)]"
                    >
                        {t('console.dispatch.reports.openAll')}
                    </button>
                </div>
            ) : null}

            <section className="pw-section" data-testid="dispatch-projects-section">
                <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--app-rule)] pb-2.5">
                    <div className="flex flex-wrap items-baseline gap-2.5">
                        <h3 className="text-[15px] font-semibold text-[var(--app-fg)]">
                            {t('console.dispatch.projects.title')}
                        </h3>
                        <span className="text-[12.5px] text-[var(--app-hint)]">
                            {t('console.dispatch.projects.summary', {
                                projects: activeProjectGroups.length,
                                tasks: totalActiveTaskCount,
                            })}
                        </span>
                    </div>
                    {projectGroups.length > activeProjectGroups.length && activeProjectGroups.length > 0 ? (
                        <button
                            type="button"
                            onClick={() => setShowCompletedProjects((prev) => !prev)}
                            className="cursor-pointer whitespace-nowrap text-[12.5px] font-medium text-[var(--app-hint)] underline-offset-4 hover:text-[var(--app-fg)] hover:underline"
                        >
                            {showCompletedProjects
                                ? t('console.dispatch.projects.activeOnly')
                                : t('console.dispatch.projects.showAll', { count: projectGroups.length })}
                        </button>
                    ) : null}
                </div>

                {tasksLoading ? (
                    <div className="py-6 text-[13px] text-[var(--app-hint)]">{t('common.loading')}</div>
                ) : displayedProjects.length === 0 ? (
                    <div className="border-b border-[var(--app-border)] py-5 text-[13.5px] text-[var(--app-hint)]">
                        {t('console.dispatch.projects.empty')}
                    </div>
                ) : (
                    <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
                        {displayedProjects.map((group) => (
                            <ProjectOverviewCard
                                key={group.workdir}
                                group={group}
                                expanded={expandedProjects[group.workdir] === true}
                                onToggleExpand={() =>
                                    setExpandedProjects((prev) => ({
                                        ...prev,
                                        [group.workdir]: !prev[group.workdir],
                                    }))
                                }
                                onOpenTask={openTaskTarget}
                            />
                        ))}
                    </div>
                )}
            </section>

            {detailTaskId ? (
                <Suspense fallback={null}>
                    <TaskDetailPanel
                        api={api}
                        taskId={detailTaskId}
                        lifecycle={lifecycle}
                        onClose={() => setDetailTaskId(null)}
                        onNavigate={() => setDetailTaskId(null)}
                    />
                </Suspense>
            ) : null}
        </SettingsPageContent>
    )
}

function ProjectOverviewCard(props: {
    group: ProjectGroup
    expanded: boolean
    onToggleExpand: () => void
    onOpenTask: (taskId: string, sessionId: string | null) => void
}) {
    const { t } = useTranslation()
    const { group, expanded, onToggleExpand, onOpenTask } = props
    const activeCount = group.activeTasks.length
    const attentionCount = group.counts.needsYou + group.counts.inReview
    const barTotal = Math.max(1, activeCount)
    const visibleTasks = expanded
        ? group.activeTasks
        : group.activeTasks.slice(0, MAX_PREVIEW_TASKS_PER_PROJECT)
    const hiddenCount = Math.max(0, activeCount - visibleTasks.length)

    return (
        <article className="flex flex-col gap-3 border border-[var(--app-border)] border-t-2 border-t-[var(--app-fg)] bg-[var(--app-bg)] p-4">
            <div>
                <div className="flex items-baseline justify-between gap-2">
                    <h4 className="min-w-0 truncate text-[15px] font-semibold text-[var(--app-fg)]" title={group.name}>
                        {group.name}
                    </h4>
                    <span className="shrink-0 whitespace-nowrap rounded-full border border-[var(--app-border)] px-2 py-0.5 text-[11px] font-medium tabular-nums text-[var(--app-fg)]">
                        {activeCount > 0
                            ? t('console.dispatch.projects.activeBadge', { count: activeCount })
                            : t('console.dispatch.projects.doneBadge', { count: group.doneCount })}
                    </span>
                </div>
                <p className="mt-0.5 truncate font-mono text-[11.5px] text-[var(--app-hint)]" title={group.workdir}>
                    {group.shortPath}
                </p>
            </div>

            {activeCount > 0 ? (
                <>
                    <div className="flex h-1 gap-0.5 bg-[var(--app-subtle-bg)]" aria-hidden="true">
                        {attentionCount > 0 ? (
                            <div
                                className="h-full bg-[var(--app-accent)]"
                                style={{ width: `${(attentionCount / barTotal) * 100}%` }}
                            />
                        ) : null}
                        {group.counts.working > 0 ? (
                            <div
                                className="h-full bg-[var(--app-fg)]"
                                style={{ width: `${(group.counts.working / barTotal) * 100}%` }}
                            />
                        ) : null}
                        {group.counts.mergeable > 0 ? (
                            <div
                                className="h-full bg-[var(--app-badge-success-text)]"
                                style={{ width: `${(group.counts.mergeable / barTotal) * 100}%` }}
                            />
                        ) : null}
                        {group.counts.parked > 0 ? (
                            <div
                                className="h-full bg-[var(--app-border)]"
                                style={{ width: `${(group.counts.parked / barTotal) * 100}%` }}
                            />
                        ) : null}
                    </div>

                    <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11.5px] tabular-nums text-[var(--app-hint)]">
                        {attentionCount > 0 ? (
                            <span>
                                {t('console.dispatch.stage.attention')}{' '}
                                <strong className="font-semibold text-[var(--app-accent)]">{attentionCount}</strong>
                            </span>
                        ) : null}
                        {group.counts.working > 0 ? (
                            <span>
                                {t('console.dispatch.stage.working')}{' '}
                                <strong className="font-semibold text-[var(--app-fg)]">{group.counts.working}</strong>
                            </span>
                        ) : null}
                        {group.counts.mergeable > 0 ? (
                            <span>
                                {t('console.dispatch.stage.mergeable')}{' '}
                                <strong className="font-semibold text-[var(--app-badge-success-text)]">{group.counts.mergeable}</strong>
                            </span>
                        ) : null}
                        {group.counts.parked > 0 ? (
                            <span>
                                {t('console.dispatch.stage.parked')}{' '}
                                <strong className="font-semibold text-[var(--app-fg)]">{group.counts.parked}</strong>
                            </span>
                        ) : null}
                    </div>

                    <div className="flex flex-col border-t border-[var(--app-border)]">
                        {visibleTasks.map((entry) => (
                            <button
                                key={entry.task.id}
                                type="button"
                                onClick={() => onOpenTask(entry.task.id, entry.task.currentSessionId)}
                                className="flex cursor-pointer items-center justify-between gap-2 border-b border-[var(--app-border)] py-2 text-left text-[12.5px] transition-colors last:border-b-0 hover:text-[var(--app-link)]"
                            >
                                <span className="flex min-w-0 items-center gap-2">
                                    <StatusDot column={entry.task.column} />
                                    <span className="truncate text-[var(--app-fg)]">{entry.task.title}</span>
                                </span>
                                <span
                                    className={`shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ${laneChipClass(entry.lane)}`}
                                >
                                    {t(laneLabelKey(entry.lane))}
                                </span>
                            </button>
                        ))}
                    </div>

                    {hiddenCount > 0 || expanded ? (
                        <button
                            type="button"
                            onClick={onToggleExpand}
                            className="self-start cursor-pointer text-[12px] font-medium text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                        >
                            {expanded
                                ? t('console.dispatch.projects.collapse')
                                : t('console.dispatch.projects.more', { count: hiddenCount })}
                        </button>
                    ) : null}
                </>
            ) : (
                <p className="border-t border-[var(--app-border)] pt-2.5 text-[12.5px] text-[var(--app-hint)]">
                    {t('console.dispatch.projects.allDone', { count: group.doneCount })}
                </p>
            )}
        </article>
    )
}
