import { Suspense, lazy, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { Link, useRouterState } from '@tanstack/react-router'
import type { TaskColumn, TaskKind, TaskSchedule, TaskSummary } from '@hapi/protocol'
import { getTaskKind, taskNeedsAttention } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { InfoIcon } from '@/components/icons'
import { SidebarBugReports } from '@/components/BugReport/SidebarBugReports'
import { isBugReportSettled } from '@/components/BugReport/bugReportStatus'
import { WorkspaceUserPicker } from '@/components/WorkspaceUser/WorkspaceUserPicker'
import { useBugReportList } from '@/hooks/queries/useBugReports'
import { useSessions } from '@/hooks/queries/useSessions'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { useTasks } from '@/hooks/queries/useTasks'
import { useTaskSchedules } from '@/hooks/queries/useTaskSchedules'
import { useTaskGoals } from '@/hooks/queries/useTaskGoals'
import { GoalDoneRow, GoalSidebarSection } from '@/components/Goals/GoalSidebarSection'
import { buildGoalView, goalTaskIds, isDoneGoal, isLiveGoal } from '@/components/Goals/goalView'
import { useBugReporterId } from '@/lib/bugReportOpener'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { useTranslation } from '@/lib/use-translation'
import { badgeForTask, countPilotAttentionTasks, groupTasksIntoLanes, laneForTask, noteForTask, type TaskLane, type TaskLaneBadge, type TaskLaneNote } from './lanes'
import { StatusDot, taskColumnTone } from './StatusDot'
import { TaskColumnSelect } from './TaskColumnSelect'
import { useTaskLifecycle } from './useTaskLifecycle'

// Opened from a row's info button; it carries the schedule editor (cronstrue)
// and run history, which the list itself never needs.
const TaskDetailPanel = lazy(() => import('./TaskDetailPanel').then((m) => ({ default: m.TaskDetailPanel })))
const BugReportDetailPanel = lazy(() => import('@/components/BugReport/BugReportDetailPanel').then((m) => ({ default: m.BugReportDetailPanel })))

/**
 * The task list in the sidebar.
 *
 * Reviewing a queue of finished tasks is one click per task, and a task can be
 * moved from here without leaving the conversation. New tasks come from the
 * sidebar's plus button.
 *
 * Everything else — start, stop, archive, restore, delete, answer a prompt —
 * lives in the detail panel, reached from each row.
 *
 * Grouped by column rather than flat-with-a-badge because the operator's
 * question is "what else is waiting on me", and a grouped list answers it by
 * shape — the two columns that wait on a human are the two at the top.
 */

/**
 * Columns, in the order someone triaging works through them.
 *
 * Leads with the two columns `TASK_ATTENTION_COLUMNS` calls out, not with
 * `running` (as agetor's dashboard does), because a sidebar is opened to pick
 * the next thing to deal with, and a running task is precisely the one that
 * needs nothing. `done` sits last: it is history, kept visible only so a task
 * that was just finished does not appear to vanish.
 */
const TASK_SWITCHER_COLUMN_ORDER = [
    'blocked',
    'review',
    'running',
    'ready',
    'backlog',
    'done'
] as const satisfies readonly TaskColumn[]

export type TaskSwitcherGroup = {
    column: TaskColumn
    tasks: TaskSummary[]
}

/** Group into `TASK_SWITCHER_COLUMN_ORDER`, newest first inside each column,
 *  dropping archived tasks and the columns that have nothing left in them. */
export function groupTasksForSwitcher(tasks: TaskSummary[]): TaskSwitcherGroup[] {
    const byColumn = new Map<TaskColumn, TaskSummary[]>(
        TASK_SWITCHER_COLUMN_ORDER.map((column) => [column, []])
    )
    for (const task of tasks) {
        if (task.archivedAt !== null) continue
        byColumn.get(task.column)?.push(task)
    }
    return TASK_SWITCHER_COLUMN_ORDER
        .map((column) => ({
            column,
            tasks: (byColumn.get(column) ?? []).sort((a, b) => b.updatedAt - a.updatedAt)
        }))
        .filter((group) => group.tasks.length > 0)
}

/** Archived tasks, most recently archived first. Kept apart from the column
 *  groups: an archived task's column is where it stopped, not where it is. */
export function collectArchivedTasks(tasks: TaskSummary[]): TaskSummary[] {
    return tasks
        .filter((task) => task.archivedAt !== null)
        .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))
}

/** Cards that are waiting on a human — what the tab badge counts. Pilot users
 *  follow the lane view (`needs-you` + `in-review`), so a running card waiting
 *  on permission counts while a review card waiting on CI stays quiet. */
export function countAttentionTasks(
    tasks: TaskSummary[],
    options?: {
        pilot?: boolean
        pendingBySession?: ReadonlyMap<string, number>
    }
): number {
    if (options?.pilot) {
        const pendingBySession = options.pendingBySession
        const pendingFor = (task: TaskSummary) =>
            task.currentSessionId ? pendingBySession?.get(task.currentSessionId) ?? 0 : 0
        return countPilotAttentionTasks(tasks, pendingFor)
    }
    return tasks.filter((task) => taskNeedsAttention(task)).length
}

export function TaskSwitcher(props: {
    api: ApiClient | null
    selectedSessionId: string | null
    /** Deep-linked report id (e.g. from a Web Push opening `/sessions?report=<id>`). */
    openReportId?: string | null
    /** Called when closing a deep-linked report drawer so the route can clear `?report=`. */
    onCloseReport?: () => void
    /** Called after a row navigates, so an overlay host can close itself. */
    onNavigate?: () => void
}) {
    const { t } = useTranslation()
    // Archived included so this shares the sidebar's cache entry rather than
    // opening a second board query; `groupTasksForSwitcher` drops them again.
    const { tasks, isLoading, error } = useTasks(props.api, { includeArchived: true })
    // Same query the sidebar already runs, so this costs a cache read rather
    // than a request. The pending count lives on the session, not the task.
    const { sessions } = useSessions(props.api)
    const pendingBySession = useMemo(
        () => new Map(sessions.map((session) => [session.id, session.pendingRequestsCount ?? 0])),
        [sessions]
    )
    const scheduleByTask = useTaskSchedules(props.api)
    // dugong 2.0 pilot: lanes by what each card needs, instead of columns.
    const { activeUser } = useActiveWorkspaceUser(props.api)
    const reporterId = useBugReporterId()
    const mineBugReportsQuery = useBugReportList(props.api, reporterId, 'mine')
    const mineBugReports = mineBugReportsQuery.data?.reports ?? []
    const isBugAdmin = mineBugReportsQuery.data?.isAdmin === true
    const hasActiveBugReports = useMemo(
        () => mineBugReports.some((report) => !isBugReportSettled(report.status)),
        [mineBugReports]
    )
    const lanes = activeUser?.pilot === true
    // Goals (pilot): live goals sit in their own top section; finished goals sit
    // in the Done lane so they remain discoverable and reopenable without
    // scattering their lead/child cards into plain tasks.
    const { goals } = useTaskGoals(props.api)
    const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks])
    const goalViews = useMemo(() => {
        if (!lanes) return []
        return goals.filter(isLiveGoal).map((goal) => buildGoalView(goal, tasksById))
    }, [lanes, goals, tasksById])
    const doneGoalViews = useMemo(() => {
        if (!lanes) return []
        return goals
            .filter(isDoneGoal)
            .sort((a, b) => (b.doneAt ?? b.updatedAt) - (a.doneAt ?? a.updatedAt))
            .map((goal) => buildGoalView(goal, tasksById))
    }, [lanes, goals, tasksById])
    const heldByGoals = useMemo(() => lanes ? goalTaskIds(goals) : new Set<string>(), [lanes, goals])
    const pathname = useRouterState({ select: (state) => state.location.pathname })
    const selectedGoalId = pathname.startsWith('/sessions/goals/')
        ? decodeURIComponent(pathname.slice('/sessions/goals/'.length).split('/')[0] ?? '')
        : null
    const groups = useMemo((): Array<{ key: string; label: string; textClass: string; tasks: TaskSummary[]; lane?: TaskLane }> => {
        if (!lanes) {
            return groupTasksForSwitcher(tasks).map((group) => ({
                key: group.column,
                label: t(`board.column.${group.column}`),
                textClass: taskColumnTone(group.column).text,
                tasks: group.tasks
            }))
        }
        const pendingFor = (task: TaskSummary) =>
            task.currentSessionId ? pendingBySession.get(task.currentSessionId) ?? 0 : 0
        return groupTasksIntoLanes(tasks.filter((task) => !heldByGoals.has(task.id)), pendingFor).map((group) => ({
            key: group.lane,
            label: t(`lanes.${group.lane}`),
            textClass: group.lane === 'needs-you' ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]',
            tasks: group.tasks,
            lane: group.lane
        }))
    }, [lanes, tasks, pendingBySession, heldByGoals, t])
    const archived = useMemo(() => collectArchivedTasks(tasks), [tasks])
    const lifecycle = useTaskLifecycle(props.api)
    const { actions } = lifecycle
    // Out of the way by default, one press back — the session list treats its
    // finished rows the same way. Parked cards (`ready`/`backlog` in pilot view)
    // follow the same quiet default so active lanes stay scannable.
    const [showArchived, setShowArchived] = useState(false)
    const [showParked, setShowParked] = useState(false)
    const [detailTaskId, setDetailTaskId] = useState<string | null>(null)
    const [selectedReportId, setSelectedReportId] = useState<string | null>(null)
    const detailReportId = selectedReportId ?? props.openReportId ?? null

    const activeTaskGroups = useMemo(
        () => groups.filter((group) => group.key !== 'done' && group.key !== 'parked'),
        [groups]
    )
    const quietTaskGroups = useMemo(() => {
        const base = groups.filter((group) => group.key === 'done' || group.key === 'parked')
        if (doneGoalViews.length > 0 && !base.some((group) => group.key === 'done')) {
            return [
                ...base,
                {
                    key: 'done',
                    label: t('lanes.done'),
                    textClass: 'text-[var(--app-hint)]',
                    tasks: [] as TaskSummary[],
                    lane: 'done' as TaskLane
                }
            ]
        }
        return base
    }, [groups, doneGoalViews.length, t])

    const listError = error ?? actions.error
    const listRef = useRef<HTMLDivElement>(null)
    // The session the user just clicked, until the route catches up. Routing
    // to a chat takes a beat; the highlight should leave on the click, not
    // after the page has loaded.
    const [clickedSessionId, setClickedSessionId] = useState<string | null>(null)
    useEffect(() => {
        setClickedSessionId(null)
    }, [props.selectedSessionId])
    const selectedSessionId = clickedSessionId ?? props.selectedSessionId
    const lastAutoExpandedSessionRef = useRef<string | null>(null)
    useEffect(() => {
        if (!lanes || !selectedSessionId || lastAutoExpandedSessionRef.current === selectedSessionId) return
        const inParked = groups.some(
            (group) => group.lane === 'parked' && group.tasks.some((task) => task.currentSessionId === selectedSessionId)
        )
        if (inParked) {
            lastAutoExpandedSessionRef.current = selectedSessionId
            setShowParked(true)
        }
    }, [lanes, groups, selectedSessionId])

    const renderRow = (task: TaskSummary, index: number, lane?: TaskLane) => (
        <TaskSwitcherRow
            key={task.id}
            index={index}
            task={task}
            isPilotLane={lane !== undefined}
            note={lane ? noteForTask(task, lane) : null}
            badge={lane ? badgeForTask(task, lane) : null}
            selected={
                task.currentSessionId !== null
                && task.currentSessionId === selectedSessionId
            }
            pendingCount={
                task.currentSessionId
                    ? pendingBySession.get(task.currentSessionId) ?? 0
                    : 0
            }
            schedule={scheduleByTask.get(task.id)}
            isBusy={actions.isPending}
            onMove={lifecycle.move}
            onOpenDetail={setDetailTaskId}
            onNavigate={() => {
                setClickedSessionId(task.currentSessionId)
                props.onNavigate?.()
            }}
        />
    )

    return (
        <div className="flex min-h-0 w-full flex-1 flex-col">
            {/* Whose tasks these are, and the way in to managing that list.
                Always shown, unlike on the session tab: this is where the
                first user gets created. */}
            <div className="mx-auto flex w-full max-w-content items-end gap-3 px-3 pb-2 pt-2">
                <WorkspaceUserPicker
                    api={props.api}
                    className="min-w-0 flex-1 border-0 border-b border-[var(--app-rule)] bg-transparent py-1.5 text-[15px] text-[var(--app-fg)] focus:outline-none focus-visible:border-[var(--app-accent)]"
                />
                {archived.length > 0 ? (
                    <button
                        type="button"
                        onClick={() => setShowArchived(!showArchived)}
                        aria-pressed={showArchived}
                        className={`shrink-0 rounded-full border px-3 py-1 text-xs font-semibold transition-colors duration-300 ${
                            showArchived
                                ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                : 'border-[var(--app-fg)] text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]'
                        }`}
                    >
                        {t('sidebar.tasks.archived', { count: archived.length })}
                    </button>
                ) : null}
            </div>

            {lifecycle.orphanWarning ? (
                <p role="alert" className="mx-3 mb-1 flex items-start gap-2 px-2 py-1.5 text-xs text-[var(--app-accent)]">
                    <span className="min-w-0 flex-1">{t('board.archive.sessionStillAlive')}</span>
                    <button
                        type="button"
                        onClick={lifecycle.dismissOrphanWarning}
                        className="shrink-0 rounded-full border border-[var(--app-accent)] px-2 py-0.5 font-semibold"
                    >
                        {t('board.archive.dismiss')}
                    </button>
                </p>
            ) : null}

            <div className="app-scroll-y min-h-0 flex-1">
                <div ref={listRef} className="relative mx-auto flex w-full max-w-content flex-col pb-4">
                    <SelectionHighlight listRef={listRef} selectedSessionId={selectedSessionId} />
                    {listError ? (
                        <p role="alert" className="px-3 py-3 text-[13px] text-[var(--app-accent)]">{listError}</p>
                    ) : null}

                    {!error && isLoading && tasks.length === 0 ? (
                        <p className="px-2 py-3 text-xs text-[var(--app-hint)]">{t('board.loading')}</p>
                    ) : null}

                    {!error && !isLoading && groups.length === 0 && goalViews.length === 0 && doneGoalViews.length === 0 && mineBugReports.length === 0 ? (
                        <div className="px-2 py-6 text-center text-xs text-[var(--app-hint)]">
                            <p>{t('sidebar.tasks.empty')}</p>
                            <p className="mt-1">{t('sidebar.tasks.emptyHint')}</p>
                        </div>
                    ) : null}

                    <GoalSidebarSection
                        views={goalViews}
                        selectedGoalId={selectedGoalId}
                        selectedSessionId={selectedSessionId}
                        onNavigate={props.onNavigate}
                        renderTask={(task, index) => renderRow(
                            task,
                            index,
                            laneForTask(task, task.currentSessionId ? pendingBySession.get(task.currentSessionId) ?? 0 : 0)
                        )}
                    />

                    {activeTaskGroups.map((group) => (
                        <section key={group.key} className="flex flex-col">
                            {/* Grouped lists are skimmed by heading, so the
                                heading carries the column's tone. */}
                            <h3 className={`pw-eyebrow flex items-baseline gap-2 px-3 pb-2 pt-5 ${group.textClass}`}>
                                <span>{group.label}</span>
                                <span className="tabular-nums text-[var(--app-hint)]">{group.tasks.length}</span>
                            </h3>
                            {group.tasks.map((task, index) => renderRow(task, index, group.lane))}
                        </section>
                    ))}

                    {hasActiveBugReports ? (
                        <SidebarBugReports
                            reports={mineBugReports}
                            onSelectReport={setSelectedReportId}
                        />
                    ) : null}

                    {quietTaskGroups.map((group) => {
                        const collapsible = group.lane === 'parked'
                        const expanded = !collapsible || showParked
                        const isDoneSection = group.key === 'done'
                        const sectionCount = group.tasks.length + (isDoneSection ? doneGoalViews.length : 0)
                        return (
                            <section key={group.key} className="flex flex-col">
                                {collapsible ? (
                                    <h3 className={`pw-eyebrow px-3 pb-2 pt-5 ${group.textClass}`}>
                                        <button
                                            type="button"
                                            onClick={() => setShowParked((prev) => !prev)}
                                            aria-expanded={showParked}
                                            className="flex w-full items-baseline gap-2 text-left transition-colors duration-300 hover:text-[var(--app-fg)] focus:outline-none focus-visible:text-[var(--app-fg)]"
                                        >
                                            <span>{group.label}</span>
                                            <span className="tabular-nums text-[var(--app-hint)]">{sectionCount}</span>
                                            <span aria-hidden="true" className="text-[10px] text-[var(--app-hint)]">{showParked ? '▾' : '▸'}</span>
                                        </button>
                                    </h3>
                                ) : (
                                    <h3 className={`pw-eyebrow flex items-baseline gap-2 px-3 pb-2 pt-5 ${group.textClass}`}>
                                        <span>{group.label}</span>
                                        <span className="tabular-nums text-[var(--app-hint)]">{sectionCount}</span>
                                    </h3>
                                )}
                                {expanded && isDoneSection ? doneGoalViews.map((view) => (
                                    <GoalDoneRow
                                        key={view.goal.id}
                                        view={view}
                                        selected={selectedGoalId === view.goal.id}
                                        selectedSessionId={selectedSessionId}
                                        onNavigate={props.onNavigate}
                                        renderTask={(task, index) => renderRow(
                                            task,
                                            index,
                                            laneForTask(task, task.currentSessionId ? pendingBySession.get(task.currentSessionId) ?? 0 : 0)
                                        )}
                                    />
                                )) : null}
                                {expanded ? group.tasks.map((task, index) => renderRow(task, index, group.lane)) : null}
                            </section>
                        )
                    })}

                    {!hasActiveBugReports && mineBugReports.length > 0 ? (
                        <SidebarBugReports
                            reports={mineBugReports}
                            onSelectReport={setSelectedReportId}
                        />
                    ) : null}

                    {showArchived && archived.length > 0 ? (
                        <section className="flex flex-col">
                            <h3 className="pw-eyebrow flex items-baseline gap-2 px-3 pb-2 pt-5 text-[var(--app-hint)]">
                                <span>{t('board.detail.archived')}</span>
                                <span className="tabular-nums">{archived.length}</span>
                            </h3>
                            {archived.map((task, index) => renderRow(task, index))}
                        </section>
                    ) : null}
                </div>
            </div>

            {detailTaskId ? (
                <Suspense fallback={null}>
                    <TaskDetailPanel
                        api={props.api}
                        taskId={detailTaskId}
                        lifecycle={lifecycle}
                        onClose={() => setDetailTaskId(null)}
                        onNavigate={() => {
                            setDetailTaskId(null)
                            props.onNavigate?.()
                        }}
                    />
                </Suspense>
            ) : null}

            {detailReportId ? (
                <Suspense fallback={null}>
                    <BugReportDetailPanel
                        api={props.api}
                        reportId={detailReportId}
                        workspaceUserId={reporterId}
                        isAdmin={isBugAdmin}
                        onClose={() => {
                            setSelectedReportId(null)
                            if (props.openReportId) props.onCloseReport?.()
                        }}
                    />
                </Suspense>
            ) : null}
        </div>
    )
}

function TaskSwitcherRow(props: {
    index: number
    task: TaskSummary
    /** True when rendered inside a 2.0 pilot lane (column changes move to the detail panel). */
    isPilotLane?: boolean
    /** Pilot lanes only: what the card is doing about its PR or self-reported progress. */
    note?: TaskLaneNote | null
    /** Pilot lanes only: compact evidence count pill. */
    badge?: TaskLaneBadge | null
    selected: boolean
    pendingCount: number
    schedule?: TaskSchedule
    isBusy: boolean
    onMove: (taskId: string, column: TaskColumn) => void
    onOpenDetail: (taskId: string) => void
    onNavigate?: () => void
}) {
    const { t } = useTranslation()
    const { task } = props
    const isArchived = task.archivedAt !== null
    const hasMetaRow = Boolean(props.badge || props.note)

    // Ledger rows: a hairline above each, a grey wash rising on hover. The open
    // task is the one solid black bar in the list, drawn by the gliding
    // highlight in TaskSwitcher so it moves between rows instead of blinking.
    const rowClass = `group/row relative z-[1] flex w-full min-w-0 items-start gap-1.5 pr-3 transition-colors duration-300 ${
        isArchived ? 'opacity-70' : ''
    } ${props.selected
        ? 'text-[var(--app-highlight-fg)]'
        : 'pw-ledger pw-row-fill'}`
    // The group heading already names the column, so on a pointer device the
    // per-row controls wait for hover (or keyboard focus in the row) and then
    // take their place at the row's end, on the row's own hover fill; the open
    // row and touch screens always show them.
    const rowControls = props.selected
        ? 'flex min-h-[22px] shrink-0 items-center gap-1.5 pt-2.5'
        : 'flex min-h-[22px] shrink-0 items-center gap-1.5 pt-2.5 [@media(hover:hover)]:hidden [@media(hover:hover)]:group-hover/row:flex [@media(hover:hover)]:group-focus-within/row:flex'
    const linkClass = 'flex min-w-0 flex-1 flex-col gap-0.5 overflow-hidden py-2.5 pl-3 text-left text-[15px]'
    const muted = props.selected ? 'text-current opacity-70 hover:opacity-100' : 'text-[var(--app-hint)] hover:text-[var(--app-fg)]'
    const hot = task.column === 'review' || task.column === 'blocked'
    const kind = getTaskKind(task)
    const kindTooltip = `${t(`board.kind.${kind}`)} · ${t(`board.kind.hint.${kind}`)}`

    const body = (
        <>
            <span className="flex min-w-0 items-center gap-2">
                {/* On the black bar a black dot would vanish; it takes the text colour. */}
                <StatusDot column={task.column} className={props.selected && !hot ? '!bg-current' : ''} />
                <span
                    data-task-kind={kind}
                    title={kindTooltip}
                    className={`inline-flex shrink-0 ${
                        props.selected
                            ? (kind === 'conversation' ? 'text-current' : 'text-current opacity-70')
                            : (kind === 'conversation' ? 'text-[var(--app-fg)]' : 'text-[var(--p-grey-3)]')
                    }`}
                >
                    <TaskKindIcon kind={kind} className="h-3.5 w-3.5" />
                </span>
                <span className="min-w-0 flex-1 truncate">{task.title}</span>
                {props.schedule ? (
                    <span
                        role="img"
                        aria-label={t('board.schedule.title')}
                        title={`${props.schedule.cron} (${props.schedule.tz})`}
                        className={`shrink-0 ${props.schedule.enabled ? 'opacity-70' : 'opacity-30'}`}
                    >
                        <ScheduleClockIcon className="h-3.5 w-3.5" />
                    </span>
                ) : null}
                {props.pendingCount > 0 ? (
                    <span
                        className="shrink-0 text-xs font-semibold tabular-nums text-[var(--app-accent)]"
                        title={t('board.card.answerMany', { count: props.pendingCount })}
                    >
                        {props.pendingCount}
                    </span>
                ) : null}
            </span>
            {hasMetaRow ? (
                <span
                    data-testid="task-row-meta"
                    className="flex min-w-0 items-center gap-2 pl-4 text-xs leading-4"
                >
                    {props.badge ? (
                        <span className={`shrink-0 rounded-full border px-1.5 py-0 text-[10px] font-semibold leading-4 ${
                            props.selected
                                ? 'border-current opacity-75'
                                : 'border-[var(--app-border)] text-[var(--app-hint)]'
                        }`}>
                            {t(props.badge.key, props.badge.params)}
                        </span>
                    ) : null}
                    {props.note ? (() => {
                        const label = 'text' in props.note ? props.note.text : t(props.note.key)
                        const percent = 'percent' in props.note ? props.note.percent : undefined
                        const fullTitle = percent != null ? `${label} · ${percent}%` : label
                        return (
                            <>
                                <span
                                    title={fullTitle}
                                    className={`min-w-0 flex-1 truncate ${
                                        props.selected
                                            ? 'opacity-75'
                                            : props.note.red
                                                ? 'font-semibold text-[var(--app-accent)]'
                                                : 'text-[var(--app-hint)]'
                                    }`}
                                >
                                    {label}
                                </span>
                                {percent != null ? (
                                    <span
                                        className={`shrink-0 font-semibold tabular-nums ${
                                            props.selected ? 'opacity-85' : 'text-[var(--app-hint)]'
                                        }`}
                                    >
                                        {percent}%
                                    </span>
                                ) : null}
                            </>
                        )
                    })() : null}
                </span>
            ) : null}
        </>
    )

    // A task that has never run has nothing to open. Rather than a dead row,
    // it opens the detail panel, which is where it can be started.
    const link = task.currentSessionId ? (
        <Link
            to="/sessions/$sessionId"
            params={{ sessionId: task.currentSessionId }}
            {...PRESERVE_SESSION_SIDEBAR_SCROLL}
            onClick={props.onNavigate}
            aria-current={props.selected ? 'page' : undefined}
            className={`${linkClass} ${props.selected ? 'text-current' : 'text-[var(--app-fg)]'}`}
        >
            {body}
        </Link>
    ) : (
        <button
            type="button"
            onClick={() => props.onOpenDetail(task.id)}
            title={t('sidebar.tasks.noSession')}
            className={`${linkClass} ${props.selected ? 'text-current' : 'text-[var(--app-hint)]'}`}
        >
            {body}
        </button>
    )

    // The select sits beside the link, not inside it: a control inside an
    // anchor would navigate on every press meant to change the column.
    return (
        <div
            data-task-id={task.id}
            data-selected={props.selected || undefined}
            className={rowClass}
            style={{ '--i': props.index } as CSSProperties}
        >
            {link}
            <div className={rowControls}>
                {/* Classic column view keeps inline column switching; pilot lanes
                    group by lane rather than column, so column changes live in
                    the detail panel. Archived tasks must be restored first. */}
                {!isArchived && !props.isPilotLane ? (
                    <TaskColumnSelect
                        column={task.column}
                        disabled={props.isBusy}
                        onChange={(column) => props.onMove(task.id, column)}
                        className={`shrink-0 cursor-pointer bg-transparent px-0.5 py-0.5 text-xs font-semibold ${muted} focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--app-accent)] disabled:opacity-50 [&>option]:text-[var(--app-fg)] [&>option]:bg-[var(--app-bg)]`}
                    />
                ) : null}
                <button
                    type="button"
                    onClick={() => props.onOpenDetail(task.id)}
                    aria-label={t('sidebar.tasks.details')}
                    title={t('sidebar.tasks.details')}
                    className={`shrink-0 p-0.5 ${muted} focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--app-accent)]`}
                >
                    <InfoIcon className="h-3.5 w-3.5" />
                </button>
            </div>
        </div>
    )
}

/**
 * One solid fill behind the open task that glides to whichever row gets
 * selected next, like the tab underline on Vercel or Linear. Measured from the
 * DOM rather than threaded through props: the row can sit in any group, and
 * groups reorder as tasks move.
 */
function SelectionHighlight(props: {
    listRef: React.RefObject<HTMLDivElement | null>
    selectedSessionId: string | null
}) {
    const [box, setBox] = useState<{ top: number; left: number; width: number; height: number } | null>(null)
    const hadBox = useRef(false)

    // useEffect, not useLayoutEffect: this component renders inside the list,
    // and a child's layout effect runs before the parent's ref is attached.
    useEffect(() => {
        const list = props.listRef.current
        if (!list) return
        const measure = () => {
            const row = list.querySelector<HTMLElement>('[data-selected]')
            if (!row) {
                setBox(null)
                return
            }
            // Layout offsets, not client rects: rows rise in with a transform,
            // and the fill should land where the row ends up, not where it is
            // mid-animation. The list is the rows' offset parent.
            setBox({
                top: row.offsetTop,
                left: row.offsetLeft,
                width: row.offsetWidth,
                height: row.offsetHeight
            })
        }
        measure()
        if (typeof ResizeObserver === 'undefined') return
        const observer = new ResizeObserver(measure)
        observer.observe(list)
        const mutations = new MutationObserver(measure)
        mutations.observe(list, { subtree: true, attributes: true, attributeFilter: ['data-selected'], childList: true })
        return () => {
            observer.disconnect()
            mutations.disconnect()
        }
    }, [props.listRef, props.selectedSessionId])

    const animate = hadBox.current
    hadBox.current = box !== null
    if (!box) return null

    return (
        <div
            aria-hidden="true"
            className={`pw-highlight pointer-events-none absolute left-0 top-0 z-0 ${animate ? '' : 'pw-highlight-enter'}`}
            style={{
                transform: `translate(${box.left}px, ${box.top}px)`,
                width: box.width,
                height: box.height
            }}
        />
    )
}

/** Monochrome geometric marker distinguishing ongoing conversations (speech bubble) from PR-scoped tasks (git pull request / branch). */
function TaskKindIcon(props: { kind: TaskKind; className?: string }) {
    if (props.kind === 'conversation') {
        return (
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
                <path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
        )
    }
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <circle cx="6" cy="6" r="2.5" />
            <circle cx="6" cy="18" r="2.5" />
            <circle cx="18" cy="18" r="2.5" />
            <path d="M6 8.5v7" />
            <path d="M13 6h3a2 2 0 0 1 2 2v7.5" />
            <path d="m15 4-2 2 2 2" />
        </svg>
    )
}

/** The schedule marker: a plain clock, in the row's text colour. */
function ScheduleClockIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <circle cx="12" cy="12" r="8.5" />
            <path d="M12 7.5V12l3 2" />
        </svg>
    )
}
