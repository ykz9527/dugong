import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import type { TaskSummary, WorkspaceUserPreferencesResponse } from '@hapi/protocol'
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
    settingsRowClass
} from '@/components/settings/SettingsPrimitives'
import {
    useApproveAssistantProposal,
    useAssistantProposals,
    useRejectAssistantProposal
} from '@/hooks/queries/useAssistant'
import { useBugReportList, useDeployRuns } from '@/hooks/queries/useBugReports'
import { useDispatchInsights } from '@/hooks/queries/useDispatchInsights'
import { useMachines } from '@/hooks/queries/useMachines'
import { useSessions } from '@/hooks/queries/useSessions'
import { useTasks } from '@/hooks/queries/useTasks'
import { useDequeueTask, useTaskQueuePulse } from '@/hooks/queries/useTaskQueuePulse'
import { useTaskSchedules } from '@/hooks/queries/useTaskSchedules'
import { useTaskGoals } from '@/hooks/queries/useTaskGoals'
import {
    buildGoalViewForSession,
    isDoneGoal,
    isLiveGoal,
    type GoalView
} from '@/components/Goals/goalView'
import { useActiveWorkspaceUser, useWorkspaceUserPreferences } from '@/hooks/queries/useWorkspaceUsers'
import { resolveIsAdmin } from '@/components/settings/SettingsNav'
import { useAppContext } from '@/lib/app-context'
import { useBugReporterId } from '@/lib/bugReportOpener'
import { queryKeys } from '@/lib/query-keys'
import { getSessionLastSeenAt, getSessionManualUnreadAt, useSessionLastSeenVersion } from '@/lib/sessionLastSeen'
import {
    toMutedSignInsSet,
    useLegacyMutedSignInsMigration,
    useMutedSignIns,
    useSetUsageSignInsMuted
} from '@/lib/mutedSignIns'
import { bucketName, formatResetTime } from '@/lib/quotaText'
import { formatRelativeTime } from '@/lib/relativeTime'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { useTranslation } from '@/lib/use-translation'
import {
    buildDispatchAlerts,
    quotaRetryInterval,
    updateQuotaFailures,
    type AlertMessage,
    type DispatchAlert,
    type QuotaFailureMap
} from './alerts'
import { computePulseDecisions, computeStalledTasks, ConsoleInboxSection } from './ConsoleInboxSection'
import { ConsoleProposalsSection } from './ConsoleProposalsSection'
import { ConsolePulseBar } from './ConsolePulseBar'
import { DispatchAlerts } from './DispatchAlerts'
import { DispatchGoals, type GoalOwnerAction } from './DispatchGoals'
import { FilterChips, InsightsToolbar } from './InsightControls'
import {
    buildInsightRows,
    DIMENSIONS,
    filteredTaskIds,
    formatHours,
    metricValue,
    type Dimension,
    type InsightFilters,
    type Metric,
    type Range
} from './insights'
import {
    buildReviewInbox,
    filterReviewInbox,
    repoBasename,
    type InboxFilter
} from './inboxScoring'
import { SessionWindow } from './SessionWindow'
import { useOpenCard, withOpenCard, type OpenCard } from './useOpenCard'
import { buildProjectOverview, type ProjectGroup } from './projectOverview'

const TaskDetailPanel = lazy(() => import('@/components/Tasks/TaskDetailPanel').then((m) => ({ default: m.TaskDetailPanel })))

// Their own chunk, outside `routes/`: ECharts is large and only this page draws.
let dispatchChartsPromise: Promise<typeof import('@/components/charts/DispatchCharts')> | null = null
const loadDispatchCharts = () => (dispatchChartsPromise ??= import('@/components/charts/DispatchCharts'))
const OverviewCharts = lazy(() => loadDispatchCharts().then((m) => ({ default: m.OverviewCharts })))
const DetailCharts = lazy(() => loadDispatchCharts().then((m) => ({ default: m.DetailCharts })))
const UserUsage = lazy(() => import('@/components/charts/UserUsage'))

const CHARTS_HIDDEN_KEY = 'dugong.console.chartsHidden'
const MAX_PREVIEW_TASKS_PER_PROJECT = 4

function readLocalChartsHidden(): boolean {
    if (typeof window === 'undefined') return true
    try {
        return localStorage.getItem(CHARTS_HIDDEN_KEY) !== '0'
    } catch {
        return true
    }
}

function writeLocalChartsHidden(hidden: boolean): void {
    if (typeof window === 'undefined') return
    try {
        localStorage.setItem(CHARTS_HIDDEN_KEY, hidden ? '1' : '0')
    } catch {
        // Ignore storage errors (private mode / quota).
    }
}

type QuotaFailureStore = {
    failures: QuotaFailureMap
    recordedUpdatedAt: number
}

// Scoped per QueryClient so console tab switches preserve failure streaks while
// each isolated test QueryClient starts clean.
const quotaFailureStores = new WeakMap<QueryClient, QuotaFailureStore>()

function getQuotaFailureStore(queryClient: QueryClient): QuotaFailureStore {
    let store = quotaFailureStores.get(queryClient)
    if (!store) {
        store = { failures: new Map(), recordedUpdatedAt: -1 }
        quotaFailureStores.set(queryClient, store)
    }
    return store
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
    const { api, token, authUser, isAdmin: ctxIsAdmin } = useAppContext()
    const isHubAdmin = resolveIsAdmin(ctxIsAdmin, token)
    const { t, locale } = useTranslation()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { machines, offline } = useMachines(api, true)
    const { tasks, isLoading: tasksLoading } = useTasks(api, { includeArchived: true })
    const { sessions } = useSessions(api)
    const reporterId = useBugReporterId()

    const [filter, setFilter] = useState<InboxFilter>('all')
    const [stalledOnly, setStalledOnly] = useState(false)
    const [showCompletedProjects, setShowCompletedProjects] = useState(false)
    const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({})
    const [detailTaskId, setDetailTaskId] = useState<string | null>(null)
    const decisionsAnchorRef = useRef<HTMLDivElement>(null)
    const lifecycle = useTaskLifecycle(api)
    const { pulse: queuePulse } = useTaskQueuePulse(api)
    const dequeueMutation = useDequeueTask(api)

    const worktreesQuery = useQuery({
        queryKey: queryKeys.machineWorktrees,
        queryFn: async () => {
            if (!api?.getMachineWorktrees) return { summaries: [], retainDays: 7 }
            return await api.getMachineWorktrees()
        },
        enabled: Boolean(api?.getMachineWorktrees) && isHubAdmin,
        staleTime: 30_000,
        refetchOnWindowFocus: false,
    })

    const mineReports = useBugReportList(api, reporterId, 'mine')
    const isAdmin = authUser ? isHubAdmin : mineReports.data?.isAdmin === true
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

    const quotaFailureStore = getQuotaFailureStore(queryClient)
    const [quotaFailures, setQuotaFailures] = useState<QuotaFailureMap>(() => quotaFailureStore.failures)

    const quotasQuery = useQuery({
        queryKey: queryKeys.usageQuotas,
        queryFn: async () => {
            const response = await api!.getUsageQuotas(false)
            const next = updateQuotaFailures(quotaFailureStore.failures, response.machines, Date.now())
            quotaFailureStore.failures = next
            quotaFailureStore.recordedUpdatedAt = Math.max(quotaFailureStore.recordedUpdatedAt, response.updatedAt)
            setQuotaFailures(next)
            return response
        },
        enabled: Boolean(api?.getUsageQuotas) && isHubAdmin,
        // Reading a quota starts the agent's CLI on every machine.
        staleTime: 5 * 60_000,
        refetchInterval: (query) => quotaRetryInterval(
            query.state.data?.machines ?? [],
            toMutedSignInsSet(query.state.data?.mutedSignIns),
            quotaFailureStore.failures,
            Date.now()
        ),
        refetchOnWindowFocus: false,
        retry: false,
    })

    // Seed failure tracking when `/console` mounts onto already-cached quota data
    // (e.g. fetched or refreshed on `/console/usage`) using a monotonic watermark
    // so stale renders, mute patches, and structural-sharing clones never double-count.
    useEffect(() => {
        const data = quotasQuery.data
        if (!data || data.updatedAt <= quotaFailureStore.recordedUpdatedAt) return
        const next = updateQuotaFailures(quotaFailureStore.failures, data.machines, Date.now())
        quotaFailureStore.failures = next
        quotaFailureStore.recordedUpdatedAt = data.updatedAt
        setQuotaFailures(next)
    }, [quotasQuery.data, quotaFailureStore])

    const mutedSignIns = useMutedSignIns(quotasQuery.data?.mutedSignIns)
    useLegacyMutedSignInsMigration({ api, enabled: isHubAdmin, quotas: quotasQuery.data })
    const setMutedMutation = useSetUsageSignInsMuted(api)
    const schedules = useTaskSchedules(api)

    const reportsAlert = useMemo((): AlertMessage | null => {
        if (!isAdmin || (adminReportsSummary.attention === 0 && pendingDeploys === 0)) return null
        const { needsHuman, awaitingDeploy } = adminReportsSummary
        const deploy = awaitingDeploy + attentionDeployCount
        if (needsHuman > 0 && deploy > 0) return { key: 'console.dispatch.alert.reportsBoth', params: { needsHuman, deploy } }
        if (needsHuman > 0) return { key: 'console.dispatch.alert.reportsNeedsHuman', params: { count: needsHuman } }
        if (awaitingDeploy > 0) return { key: 'console.dispatch.alert.reportsAwaitingDeploy', params: { count: awaitingDeploy } }
        return { key: 'console.dispatch.alert.pendingDeploy', params: { count: pendingDeploys } }
    }, [isAdmin, adminReportsSummary, attentionDeployCount, pendingDeploys])

    const now = useMinuteClock()
    const alerts = useMemo(() => buildDispatchAlerts({
        now,
        machines,
        offline,
        worktrees: worktreesQuery.data?.summaries ?? [],
        quotas: quotasQuery.data?.machines ?? [],
        quotaFailures,
        mutedSignIns,
        schedules: [...schedules.values()],
        tasks,
        reports: reportsAlert,
        formatAgo: (at) => formatRelativeTime(at, t) ?? '',
        formatReset: (at) => formatResetTime(at, locale),
        bucketName: (bucket) => bucketName(bucket, t),
        formatLastKnown: (agent, left, at) => t('console.dispatch.alert.quotaLastKnown', { agent, left, ago: formatRelativeTime(at, t) ?? '' }),
    }), [now, machines, offline, worktreesQuery.data, quotasQuery.data, quotaFailures, mutedSignIns, schedules, tasks, reportsAlert, t, locale])

    const sessionsById = useMemo(
        () => new Map(sessions.map((session) => [session.id, session])),
        [sessions]
    )
    const pendingBySession = useMemo(
        () => new Map(sessions.map((session) => [session.id, session.pendingRequestsCount ?? 0])),
        [sessions]
    )
    const tasksById = useMemo(
        () => new Map(tasks.map((task) => [task.id, task])),
        [tasks]
    )
    const taskTitles = useMemo(
        () => new Map(tasks.map((task) => [task.id, task.title])),
        [tasks]
    )

    const allInboxItems = useMemo(
        () => buildReviewInbox(tasks, (task) => (task.currentSessionId ? pendingBySession.get(task.currentSessionId) ?? 0 : 0)),
        [tasks, pendingBySession]
    )

    const { activeId: activeUserId, activeUser, workspaceUsers } = useActiveWorkspaceUser(api)
    const activeWorkspaceUserId = activeUser?.id ?? activeUserId ?? authUser?.workspaceUserId ?? null
    const { proposals } = useAssistantProposals(api, activeWorkspaceUserId)
    const approveProposal = useApproveAssistantProposal(api, activeWorkspaceUserId)
    const rejectProposal = useRejectAssistantProposal(api, activeWorkspaceUserId)
    const openProposals = useMemo(
        () => proposals.filter((proposal) => proposal.status === 'open'),
        [proposals]
    )
    const preferenceUserId = authUser && authUser.role !== 'admin'
        ? authUser.workspaceUserId
        : (activeUser?.id ?? authUser?.workspaceUserId ?? null)
    const { preferences: userPreferences } = useWorkspaceUserPreferences(api, preferenceUserId)
    const { data: insights, isLoading: insightsLoading, isAvailable: hasInsights } = useDispatchInsights(api)
    const [chartsHidden, setChartsHidden] = useState<boolean>(() => readLocalChartsHidden())
    const chartsPrefSeqRef = useRef(0)
    const [range, setRange] = useState<Range>(14)
    const [dimension, setDimension] = useState<Dimension>('project')
    const [metric, setMetric] = useState<Metric>('work')
    const [insightFilters, setInsightFilters] = useState<InsightFilters>({})
    const isNarrow = !useIsWide()

    useEffect(() => {
        if (typeof userPreferences?.consoleChartsHidden !== 'boolean') return
        const serverHidden = userPreferences.consoleChartsHidden
        setChartsHidden(serverHidden)
        writeLocalChartsHidden(serverHidden)
        if (serverHidden) {
            setInsightFilters({})
        }
    }, [userPreferences?.consoleChartsHidden])

    const allRows = useMemo(() => insights ? buildInsightRows({
        sessions: insights.sessions,
        tasks,
        laneOf: (task) => laneForTask(task, task.currentSessionId ? pendingBySession.get(task.currentSessionId) ?? 0 : 0),
        users: workspaceUsers,
        unknownLabel: t('console.charts.unknown'),
    }) : [], [insights, tasks, pendingBySession, workspaceUsers, t])
    // The charts look through the same lens as the list; only the users section shows everyone.
    const rows = useMemo(() => {
        const listed = new Set(tasks.map((task) => task.id))
        return activeUserId
            ? allRows.filter((row) => row.ownerId === activeUserId || (row.taskId !== null && listed.has(row.taskId)))
            : allRows
    }, [allRows, activeUserId, tasks])
    const dimensions = useMemo(
        () => DIMENSIONS.filter((value) => value !== 'member' || new Set(rows.map((row) => row.member)).size > 1),
        [rows]
    )
    const shownDimension = dimensions.includes(dimension) ? dimension : 'project'
    const matchingTaskIds = useMemo(() => filteredTaskIds(rows, insightFilters), [rows, insightFilters])
    // Choosing the same value again lifts the filter.
    const toggleFilter = useCallback((patch: InsightFilters) => {
        setInsightFilters((current) => {
            const next = { ...current }
            for (const [key, value] of Object.entries(patch) as Array<[keyof InsightFilters, never]>) {
                if (current[key] === value) delete next[key]
                else next[key] = value
            }
            return next
        })
    }, [])

    const { quietRunningIds, quotaAuthBlockedIds, stalledTaskIds } = useMemo(
        () => computeStalledTasks({
            tasks,
            rows,
            insightsUpdatedAt: insights?.updatedAt ?? 0,
            sessionsById,
            queuePulse,
            now
        }),
        [tasks, rows, insights?.updatedAt, sessionsById, queuePulse, now]
    )

    const effectiveStalledOnly = stalledOnly && stalledTaskIds.size > 0

    const visibleInboxItems = useMemo(
        () => filterReviewInbox(allInboxItems, filter).filter((item) => {
            if (matchingTaskIds && !matchingTaskIds.has(item.task.id)) return false
            if (effectiveStalledOnly && !stalledTaskIds.has(item.task.id)) return false
            return true
        }),
        [allInboxItems, filter, matchingTaskIds, effectiveStalledOnly, stalledTaskIds]
    )

    const inboxByTaskId = useMemo(() => new Map(allInboxItems.map((item) => [item.task.id, item])), [allInboxItems])
    const { goals } = useTaskGoals(api && typeof api.getTaskGoals === 'function' ? api : null)
    const lastSeenVersion = useSessionLastSeenVersion()
    const allGoalViews = useMemo(() => {
        return goals.map((goal) => buildGoalViewForSession(goal, tasksById, sessionsById, {
            getLastSeenAt: getSessionLastSeenAt,
            getManualUnreadAt: getSessionManualUnreadAt
        }))
    }, [goals, tasksById, sessionsById, lastSeenVersion])
    const goalViews = useMemo(
        () => allGoalViews.filter((view) => isLiveGoal(view.goal)),
        [allGoalViews]
    )
    const doneGoalViews = useMemo(
        () => allGoalViews
            .filter((view) => isDoneGoal(view.goal))
            .sort((a, b) => (b.goal.doneAt ?? b.goal.updatedAt) - (a.goal.doneAt ?? a.goal.updatedAt)),
        [allGoalViews]
    )
    const goalByTask = useMemo(() => {
        const map = new Map<string, GoalView>()
        for (const view of allGoalViews) {
            map.set(view.goal.leadTaskId, view)
            for (const card of view.cards) map.set(card.task.id, view)
        }
        return map
    }, [allGoalViews])

    const pulseDecisions = useMemo(
        () => computePulseDecisions({
            allInboxItems,
            pendingBySession,
            goalViews,
            goals,
            openProposalCount: openProposals.length
        }),
        [allInboxItems, pendingBySession, goalViews, goals, openProposals.length]
    )

    const [goalBusy, setGoalBusy] = useState(false)
    const [goalError, setGoalError] = useState<string | null>(null)
    const runGoalAction = async (goalId: string, action: GoalOwnerAction) => {
        if (!api) return
        setGoalBusy(true)
        setGoalError(null)
        try {
            const { goal } = action.kind === 'resume'
                ? await api.taskGoalAction(goalId, 'resume')
                : await api.answerTaskGoalAsk(goalId, action.ask.id, action.action)
            await queryClient.invalidateQueries({ queryKey: queryKeys.taskGoals(goal.workspaceUserId) })
            await queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
        } catch (error) {
            setGoalError(readableError(error))
        } finally {
            setGoalBusy(false)
        }
    }
    const waitingTasks = useMemo(() => visibleInboxItems.map((item) => item.task), [visibleInboxItems])
    const workingTasks = useMemo(
        () => tasks
            .filter((task) => task.archivedAt === null
                && (!matchingTaskIds || matchingTaskIds.has(task.id))
                && (!effectiveStalledOnly || stalledTaskIds.has(task.id))
                && laneForTask(task, task.currentSessionId ? pendingBySession.get(task.currentSessionId) ?? 0 : 0) === 'working')
            .sort((a, b) => b.updatedAt - a.updatedAt),
        [tasks, pendingBySession, matchingTaskIds, effectiveStalledOnly, stalledTaskIds]
    )
    const runningTaskCount = useMemo(
        () => tasks.filter((task) => task.archivedAt === null && task.column === 'running').length,
        [tasks]
    )
    const openCard = useOpenCard(tasks, { waiting: waitingTasks, working: workingTasks })
    const waitingRows = withOpenCard(waitingTasks, openCard.card, 'waiting')
    const workingRows = withOpenCard(workingTasks, openCard.card, 'working')

    const [workingToggled, setWorkingToggled] = useState(false)
    const workingExpanded = workingToggled
        || insightFilters.status === 'working'
        || openCard.card?.section === 'working'
        || (effectiveStalledOnly && workingTasks.length > 0)
    const quietCount = useMemo(
        () => workingTasks.filter((task) => quietRunningIds.has(task.id)).length,
        [workingTasks, quietRunningIds]
    )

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

    const handleDequeueTask = async (taskId: string) => {
        try {
            await dequeueMutation.dequeue({ taskId, body: { moveToBacklog: true } })
        } catch {
            // Surfaced via dequeueMutation.error.
        }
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

    const actOnAlert = (alert: DispatchAlert) => {
        if ('to' in alert.action) void navigate({ to: alert.action.to })
        else openTaskTarget(alert.action.taskId, alert.action.sessionId)
    }

    const toggleCharts = () => {
        const next = !chartsHidden
        setChartsHidden(next)
        writeLocalChartsHidden(next)
        // A filter whose chart is hidden would look like missing cards.
        setInsightFilters({})

        if (!api || !preferenceUserId || typeof api.updateWorkspaceUserPreferences !== 'function') {
            return
        }
        const seq = ++chartsPrefSeqRef.current
        const queryKey = queryKeys.workspaceUserPreferences(preferenceUserId)
        void queryClient.cancelQueries({ queryKey })
        queryClient.setQueryData<WorkspaceUserPreferencesResponse | undefined>(queryKey, (previous) => (
            previous
                ? {
                    ...previous,
                    preferences: {
                        ...previous.preferences,
                        consoleChartsHidden: next
                    },
                    updatedAt: Date.now()
                }
                : previous
        ))
        void api.updateWorkspaceUserPreferences(preferenceUserId, { consoleChartsHidden: next })
            .then((updated) => {
                if (chartsPrefSeqRef.current === seq) {
                    queryClient.setQueryData(queryKey, updated)
                }
            })
            .catch(() => {
                // Best-effort sync; local state and localStorage stay updated offline.
            })
    }

    const chartsCollapsedSummary = useMemo(() => {
        if (!insights || rows.length === 0) return null
        const workHours = metricValue(rows, 'work', range)
        const formattedHours = formatHours(workHours)
        if (workHours <= 0 || formattedHours === '0' || formattedHours === '0.0') return null
        return `${t('console.charts.days', { count: range })} · ${t('console.charts.hours', { count: formattedHours })}`
    }, [insights, rows, range, t])

    const chartsProps = insights ? {
        rows, days: insights.days, range, filters: insightFilters, dimension: shownDimension, dimensions, metric, isNarrow,
        onFilter: toggleFilter, onDimension: setDimension, onMetric: setMetric, onOpenTask: openTaskTarget,
    } : null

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

    return (
        <SettingsPageContent>
            <ConsolePulseBar
                pulse={queuePulse}
                fallbackRunningCount={runningTaskCount}
                decisions={pulseDecisions}
                stalled={{
                    total: stalledTaskIds.size,
                    quiet: quietRunningIds.size,
                    quotaOrAuth: quotaAuthBlockedIds.size
                }}
                stalledFilterActive={effectiveStalledOnly}
                onToggleStalledFilter={() => {
                    if (stalledTaskIds.size === 0) {
                        setStalledOnly(false)
                        return
                    }
                    setStalledOnly((prev) => !prev)
                }}
                onJumpDecisions={() => {
                    setStalledOnly(false)
                    decisionsAnchorRef.current?.scrollIntoView?.({ block: 'start' })
                }}
                onDequeue={handleDequeueTask}
                dequeuingTaskId={dequeueMutation.pendingTaskId}
                dequeueError={dequeueMutation.error}
                onOpenTask={(taskId) => {
                    const task = tasksById.get(taskId)
                    openTaskTarget(taskId, task?.currentSessionId ?? null)
                }}
            />

            <DispatchAlerts
                alerts={alerts}
                onAct={actOnAlert}
                onMute={(keys) => {
                    if (keys.length === 0) return
                    setMutedMutation.mutate({ keys, muted: true })
                }}
            />

            <div ref={decisionsAnchorRef} />

            <ConsoleProposalsSection
                proposals={proposals}
                taskTitles={taskTitles}
                approveProposal={approveProposal}
                rejectProposal={rejectProposal}
                onOpenSession={(sessionId) => void navigate({
                    to: '/sessions/$sessionId',
                    params: { sessionId },
                    ...PRESERVE_SESSION_SIDEBAR_SCROLL
                })}
                onOpenGoal={(goalId) => void navigate({ to: '/sessions/goals/$goalId', params: { goalId } })}
                onOpenTask={(taskId) => {
                    const task = tasksById.get(taskId)
                    openTaskTarget(taskId, task?.currentSessionId ?? null)
                }}
            />

            <DispatchGoals
                views={goalViews}
                doneViews={doneGoalViews}
                busy={goalBusy}
                error={goalError}
                onAction={(goalId, action) => void runGoalAction(goalId, action)}
                onOpenGoal={(goalId) => void navigate({ to: '/sessions/goals/$goalId', params: { goalId } })}
                onOpenTask={openTaskTarget}
            />

            <ConsoleInboxSection
                api={api}
                activeWorkspaceUserId={activeWorkspaceUserId}
                tasksLoading={tasksLoading}
                allInboxItems={allInboxItems}
                visibleInboxItems={visibleInboxItems}
                inboxByTaskId={inboxByTaskId}
                tasksById={tasksById}
                sessionsById={sessionsById}
                pendingBySession={pendingBySession}
                goalByTask={goalByTask}
                waitingRows={waitingRows}
                openCard={openCard.card}
                renderWindow={renderWindow}
                filter={filter}
                onFilterChange={setFilter}
                stalledFilterActive={effectiveStalledOnly}
                stalledCount={stalledTaskIds.size}
                onClearStalledFilter={() => setStalledOnly(false)}
                hasMatchingTaskFilter={Boolean(matchingTaskIds)}
                filterChips={insights ? <FilterChips filters={insightFilters} days={insights.days} onClear={toggleFilter} /> : null}
                onOpenTask={openTask}
                onOpenTaskTarget={openTaskTarget}
            />

            {hasInsights ? (
                <section className="pw-section" data-testid="dispatch-charts-section">
                    <InsightsToolbar
                        range={range}
                        hidden={chartsHidden}
                        summary={chartsCollapsedSummary}
                        onRange={(next) => {
                            setRange(next)
                            setInsightFilters(({ day: _day, ...rest }) => rest)
                        }}
                        onToggle={toggleCharts}
                    />
                    {chartsHidden ? null : chartsProps ? (
                        <Suspense fallback={<div className="h-[231px] border border-t-0 border-[var(--app-border)]" />}>
                            <OverviewCharts {...chartsProps} />
                        </Suspense>
                    ) : (
                        <div className="flex h-[231px] items-center justify-center border border-t-0 border-[var(--app-border)] text-[13px] text-[var(--app-hint)]">
                            {insightsLoading ? t('common.loading') : t('console.charts.failed')}
                        </div>
                    )}
                </section>
            ) : null}

            {workingRows.length > 0 ? (
                <section className="pw-section" data-testid="dispatch-working-section">
                    <h3>
                        <button
                            type="button"
                            aria-expanded={workingExpanded}
                            onClick={() => {
                                setWorkingToggled(!workingExpanded)
                                if (!workingExpanded) return
                                setInsightFilters(({ status, ...rest }) => status === 'working' ? rest : { status, ...rest })
                                if (openCard.card?.section === 'working') foldWindow()
                            }}
                            className="flex w-full cursor-pointer items-baseline gap-2.5 border-y border-[var(--app-border)] py-3 text-left text-[13px]"
                        >
                            <span className="shrink-0 text-[14px] font-semibold tabular-nums text-[var(--app-fg)]">
                                {t('console.dispatch.working.title')} {workingTasks.length}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-[var(--app-hint)]">
                                {quietCount > 0 ? <span className="mr-2 font-semibold text-[var(--app-accent)]">{t('console.dispatch.working.quiet', { count: quietCount })}</span> : null}
                                {workingExpanded ? null : workingTasks.map((task) => task.title).join(t('console.dispatch.alert.separator'))}
                            </span>
                            <span className="shrink-0 font-semibold text-[var(--app-fg)]">
                                {t(workingExpanded ? 'console.dispatch.working.collapse' : 'console.dispatch.working.expand')}
                            </span>
                        </button>
                    </h3>
                    {workingExpanded ? <div className="border-b border-[var(--app-border)]">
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
                    </div> : null}
                </section>
            ) : null}

            {chartsProps && !chartsHidden ? (
                <section className="pw-section">
                    <h3 className="border-b border-[var(--app-rule)] pb-2.5 text-[15px] font-semibold text-[var(--app-fg)]">{t('console.charts.detail.title')}</h3>
                    <Suspense fallback={<div className="h-[680px]" />}>
                        <DetailCharts {...chartsProps} />
                    </Suspense>
                </section>
            ) : null}

            {isAdmin && allReports.data && (activeAdminReportCount > 0 || pendingDeploys > 0) && !reportsAlert ? (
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

            {insights?.isAdmin && workspaceUsers.length > 0 ? (
                <Suspense fallback={null}>
                    <UserUsage rows={allRows} users={workspaceUsers} days={insights.days} range={range} onOpenTask={openTaskTarget} />
                </Suspense>
            ) : null}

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

/** Re-renders once a minute, for what depends on how long ago something was. */
function useMinuteClock(): number {
    const [now, setNow] = useState(() => Date.now())
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 60_000)
        return () => clearInterval(timer)
    }, [])
    return now
}

const WIDE_QUERY = '(min-width: 1024px)'

function useIsWide(): boolean {
    return useSyncExternalStore((onChange) => {
        const query = window.matchMedia(WIDE_QUERY)
        query.addEventListener('change', onChange)
        return () => query.removeEventListener('change', onChange)
    }, () => window.matchMedia(WIDE_QUERY).matches)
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
