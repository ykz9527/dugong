import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate, useParams } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import {
    DEFAULT_TASK_GOAL_GRANT,
    TASK_GOAL_CARD_BUDGET,
    TASK_GOAL_DAILY_WAKES,
    TASK_GOAL_GRANT_LEVELS,
    getFlavorLabel,
    type TaskGoalAsk,
    type TaskGoalBrief,
    type TaskGoalGrantLevel
} from '@hapi/protocol'
import { readableError } from '@/api/client'
import { GoalIcon } from '@/components/Goals/GoalSidebarSection'
import {
    buildGoalViewForSession,
    goalStatusColumn,
    openCards,
    type GoalCardView,
    type GoalView
} from '@/components/Goals/goalView'
import { StatusDot } from '@/components/Tasks/StatusDot'
import { SessionView } from '@/components/SessionView'
import { Button } from '@/components/ui/button'
import { useSession } from '@/hooks/queries/useSession'
import { useSessions } from '@/hooks/queries/useSessions'
import { useTaskGoals } from '@/hooks/queries/useTaskGoals'
import { useTasks } from '@/hooks/queries/useTasks'
import { useActiveWorkspaceUser, useWorkspaceUserPreferences } from '@/hooks/queries/useWorkspaceUsers'
import { useSessionSSE } from '@/hooks/useSessionSSE'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import {
    getSessionLastSeenAt,
    getSessionManualUnreadAt,
    markSessionSeen,
    useSessionLastSeenVersion
} from '@/lib/sessionLastSeen'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { useTranslation } from '@/lib/use-translation'

const CARD_DOT: Record<GoalCardView['state'], string> = {
    running: 'bg-[var(--app-fg)] animate-pulse',
    pr: 'bg-[var(--app-fg)]',
    merged: 'bg-[var(--p-grey-3)]',
    stopped: 'bg-[var(--p-grey-3)]'
}

const ghostButton = 'shrink-0 px-2 text-[13px] font-semibold text-[var(--app-hint)] transition-colors duration-300 hover:text-[var(--app-fg)] disabled:opacity-40'

function readStoredCollapsed(key: string): boolean | null {
    try {
        const raw = window.sessionStorage.getItem(key)
        if (raw === '1') return true
        if (raw === '0') return false
    } catch {
        // Ignore storage errors in restricted contexts.
    }
    return null
}

function writeStoredCollapsed(key: string, collapsed: boolean): void {
    try {
        window.sessionStorage.setItem(key, collapsed ? '1' : '0')
    } catch {
        // Ignore storage errors in restricted contexts.
    }
}

function clearStoredCollapsed(key: string): void {
    try {
        window.sessionStorage.removeItem(key)
    } catch {
        // Ignore storage errors in restricted contexts.
    }
}

function resolveDefaultGrant(
    isolation: GoalView['goal']['isolation'],
    remembered?: TaskGoalGrantLevel
): TaskGoalGrantLevel {
    if (isolation === 'simple') return 1
    return remembered ?? DEFAULT_TASK_GOAL_GRANT
}

/**
 * A goal: its progress strip on top (what waits for the owner, the cards,
 * the grant, the brief), the lead conversation below.
 */
export default function GoalPage() {
    const { t } = useTranslation()
    const { api, token, baseUrl } = useAppContext()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { goalId } = useParams({ from: '/sessions/goals/$goalId' })
    const { activeUser } = useActiveWorkspaceUser(api)
    const { preferences } = useWorkspaceUserPreferences(api, activeUser?.id ?? null)
    const { goals, enabled, isLoading } = useTaskGoals(api)
    // Include archived tasks so `view.lead` never vanishes (and shares the sidebar cache),
    // while `buildGoalView` still filters archived child cards out of `view.cards`.
    const { tasks } = useTasks(api, { includeArchived: true })
    const { sessions } = useSessions(api && typeof api.getSessions === 'function' ? api : null)
    const lastSeenVersion = useSessionLastSeenVersion()
    const goal = goals.find((candidate) => candidate.id === goalId) ?? null
    const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks])
    const sessionsById = useMemo(() => new Map(sessions.map((session) => [session.id, session])), [sessions])
    const leadTask = goal ? tasksById.get(goal.leadTaskId) ?? null : null
    const leadSessionId = leadTask?.currentSessionId ?? null
    const { session: leadSessionDetail } = useSession(
        api && typeof api.getSession === 'function' ? api : null,
        leadSessionId
    )
    const leadSessionSummary = leadSessionId ? sessionsById.get(leadSessionId) ?? null : null
    const leadSeenAt = Math.max(
        leadSessionSummary?.updatedAt ?? 0,
        leadSessionDetail?.updatedAt ?? 0,
        leadTask?.updatedAt ?? 0
    )
    useEffect(() => {
        if (!leadSessionId || leadSeenAt <= 0) return
        markSessionSeen(leadSessionId, leadSeenAt)
    }, [leadSessionId, leadSeenAt])
    const effectiveSessionsById = useMemo(() => {
        if (!leadSessionId || !leadSessionDetail) return sessionsById
        const existing = sessionsById.get(leadSessionId)
        const detailPendingCount = leadSessionDetail.agentState?.requests
            ? Object.keys(leadSessionDetail.agentState.requests).length
            : 0
        const merged = {
            active: leadSessionDetail.active,
            thinking: leadSessionDetail.thinking,
            pendingRequestsCount: Math.max(existing?.pendingRequestsCount ?? 0, detailPendingCount),
            updatedAt: Math.max(existing?.updatedAt ?? 0, leadSessionDetail.updatedAt)
        }
        const next = new Map<string, { active?: boolean; thinking?: boolean; pendingRequestsCount?: number; updatedAt?: number }>(sessionsById)
        next.set(leadSessionId, merged)
        return next
    }, [sessionsById, leadSessionId, leadSessionDetail])
    const view = useMemo(
        () => goal
            ? buildGoalViewForSession(goal, tasksById, effectiveSessionsById, {
                selectedGoalId: goal.id,
                getLastSeenAt: getSessionLastSeenAt,
                getManualUnreadAt: getSessionManualUnreadAt
            })
            : null,
        [goal, tasksById, effectiveSessionsById, lastSeenVersion]
    )
    // GoalPage embeds the lead session directly instead of using `/sessions/$sessionId`,
    // so it owns its own session-scoped SSE stream and reconnect catch-up.
    useSessionSSE({
        api,
        token: token ?? '',
        baseUrl: baseUrl ?? '',
        sessionId: leadSessionId,
        enabled: Boolean(api && token && leadSessionId)
    })
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [finishing, setFinishing] = useState(false)
    const prefSaveSeqRef = useRef(0)

    const storageKey = `dugong.goalStripCollapsed.${goalId}`
    const [storedCollapsed, setStoredCollapsed] = useState<boolean | null>(() => readStoredCollapsed(storageKey))
    const [autoCollapsedAfterConfirm, setAutoCollapsedAfterConfirm] = useState(false)

    useEffect(() => {
        setStoredCollapsed(readStoredCollapsed(storageKey))
        setFinishing(false)
        setAutoCollapsedAfterConfirm(false)
    }, [storageKey])

    const confirming = Boolean(
        goal && ((goal.status === 'aligning' && goal.brief !== null) || goal.pendingBrief !== null)
    )
    const needsAttention = Boolean(
        goal && (confirming || goal.asks.length > 0 || goal.status === 'paused' || goal.status === 'review')
    )
    const attentionKey = goal
        ? [
            goal.status === 'aligning' && goal.brief !== null ? 'confirm-brief' : '',
            goal.pendingBrief !== null ? 'pending-brief' : '',
            goal.status === 'paused' ? 'paused' : '',
            goal.status === 'review' ? 'review' : '',
            ...goal.asks.map((ask) => `ask:${ask.id}`)
        ].filter(Boolean).join('|')
        : ''

    const prevAttentionRef = useRef<{ goalId: string; loaded: boolean; key: string }>({
        goalId,
        loaded: Boolean(goal),
        key: attentionKey
    })
    useEffect(() => {
        const prev = prevAttentionRef.current
        if (prev.goalId !== goalId || !prev.loaded) {
            prevAttentionRef.current = goal
                ? { goalId, loaded: true, key: attentionKey }
                : { goalId, loaded: false, key: '' }
            return
        }
        if (!goal) return
        if (attentionKey !== prev.key) {
            setAutoCollapsedAfterConfirm(false)
            if (needsAttention) {
                const prevTokens = new Set(prev.key.split('|').filter(Boolean))
                const nextTokens = attentionKey.split('|').filter(Boolean)
                const hasNewAttention = nextTokens.some((token) => !prevTokens.has(token))
                if (hasNewAttention) {
                    setStoredCollapsed((current) => {
                        if (current === true) {
                            clearStoredCollapsed(storageKey)
                            return null
                        }
                        return current
                    })
                }
            }
        }
        prevAttentionRef.current = { goalId, loaded: true, key: attentionKey }
    }, [attentionKey, goal, goalId, needsAttention, storageKey])

    if (!enabled || (!isLoading && !goal)) {
        return <div className="px-6 py-10 text-[14px] text-[var(--app-hint)]">{t('goals.notFound')}</div>
    }
    if (!goal || !view) return null

    const saveDefaultGrantPreference = (grantLevel: TaskGoalGrantLevel) => {
        if (!api || !activeUser || typeof api.updateWorkspaceUserPreferences !== 'function') return
        const seq = ++prefSaveSeqRef.current
        const userId = activeUser.id
        void api.updateWorkspaceUserPreferences(userId, { defaultGoalGrantLevel: grantLevel })
            .then((updated) => {
                if (updated && prefSaveSeqRef.current === seq) {
                    queryClient.setQueryData(queryKeys.workspaceUserPreferences(userId), updated)
                }
            })
            .catch(() => {
                // Preference sync is best-effort and must never interrupt goal actions.
            })
    }

    const run = async (work: () => Promise<unknown>) => {
        setBusy(true)
        setError(null)
        try {
            await work()
            await queryClient.invalidateQueries({ queryKey: queryKeys.taskGoals(goal.workspaceUserId) })
            await queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
        } catch (cause) {
            setError(readableError(cause))
        } finally {
            setBusy(false)
        }
    }
    const act = (action: Parameters<NonNullable<typeof api>['taskGoalAction']>[1], payload?: Record<string, unknown>) =>
        run(async () => { await api!.taskGoalAction(goal.id, action, payload) })
    const answer = (ask: TaskGoalAsk, action: 'approve' | 'dismiss') =>
        run(async () => { await api!.answerTaskGoalAsk(goal.id, ask.id, action) })
    const confirmBrief = (grantLevel: TaskGoalGrantLevel, explicit: boolean) =>
        run(async () => {
            await api!.taskGoalAction(goal.id, 'confirm', { grantLevel })
            if (goal.isolation !== 'simple' || explicit) {
                saveDefaultGrantPreference(grantLevel)
            }
            if (storedCollapsed !== false && goal.asks.length === 0) {
                setAutoCollapsedAfterConfirm(true)
            }
        })
    const confirmPendingBrief = () =>
        run(async () => {
            await api!.taskGoalAction(goal.id, 'confirm')
            if (storedCollapsed !== false && goal.asks.length === 0) {
                setAutoCollapsedAfterConfirm(true)
            }
        })
    const changeGrant = (grantLevel: TaskGoalGrantLevel) =>
        run(async () => {
            await api!.taskGoalAction(goal.id, 'grant', { grantLevel })
            saveDefaultGrantPreference(grantLevel)
        })

    const repo = goal.workdir.split('/').filter(Boolean).pop() ?? goal.workdir
    const leadAgent = view.lead?.spawn.flavor
        ? `${getFlavorLabel(view.lead.spawn.flavor)}${view.lead.spawn.model ? ` · ${view.lead.spawn.model}` : ''}`
        : null

    const live = goal.status !== 'done'
    const atBudget = goal.taskIds.length >= goal.cardBudget
    const nearCardBudget = live && (atBudget || goal.taskIds.length >= goal.cardBudget - 1)
    const nearWakesLimit = live && goal.wakesToday >= TASK_GOAL_DAILY_WAKES - 5
    const showLimitAlert = nearCardBudget || nearWakesLimit

    const defaultCollapsed = !needsAttention
    const collapsed = finishing
        ? false
        : storedCollapsed !== null
            ? storedCollapsed
            : (autoCollapsedAfterConfirm ? true : defaultCollapsed)
    const toggleCollapsed = () => {
        const next = !collapsed
        if (next) setFinishing(false)
        setAutoCollapsedAfterConfirm(false)
        setStoredCollapsed(next)
        writeStoredCollapsed(storageKey, next)
    }

    return (
        <div className="flex h-full min-h-0 flex-col">
            <header className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-[var(--app-rule)] px-4 py-2.5 sm:px-5">
                <Link to="/sessions" {...PRESERVE_SESSION_SIDEBAR_SCROLL} className="text-[20px] leading-none text-[var(--app-hint)] hover:text-[var(--app-fg)] split:hidden" aria-label={t('goals.title')}>
                    ←
                </Link>
                <div className="min-w-0 flex-1">
                    <h1 className="truncate text-[16px] font-medium tracking-[-0.02em] text-[var(--app-fg)]">{goal.title}</h1>
                    <p
                        data-testid="goal-header-subtitle"
                        data-goal-state={view.state}
                        className={`flex flex-wrap items-center gap-1.5 text-xs font-semibold ${view.note.red ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}
                    >
                        <StatusDot column={goalStatusColumn(view.state)} />
                        <GoalIcon className="h-3 w-3 shrink-0" />
                        <span>{t(view.note.key, view.note.params)}</span>
                        <span className="text-[var(--app-hint)]">· {repo}</span>
                    </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                    {collapsed && goal.status === 'review' ? (
                        <>
                            <Button size="sm" disabled={busy} onClick={() => setFinishing(true)}>
                                {t('goals.action.finish')}
                            </Button>
                            <Button size="sm" variant="outline" disabled={busy} onClick={() => act('resume')}>
                                {t('goals.action.continueWork')}
                            </Button>
                        </>
                    ) : null}
                    {collapsed && goal.status === 'paused' ? (
                        <Button size="sm" disabled={busy} onClick={() => act('resume')}>
                            {t('goals.action.resume')}
                        </Button>
                    ) : null}
                    <button
                        type="button"
                        data-testid="goal-strip-toggle"
                        aria-expanded={!collapsed}
                        onClick={toggleCollapsed}
                        className="inline-flex cursor-pointer items-center gap-1 text-xs font-semibold text-[var(--app-hint)] transition-colors hover:text-[var(--app-fg)]"
                    >
                        {collapsed && needsAttention ? (
                            <span className="h-1.5 w-1.5 rounded-full bg-[var(--app-accent)]" aria-hidden="true" />
                        ) : null}
                        <span>{collapsed ? `${t('goals.strip.expand')} ⌄` : `${t('goals.strip.collapse')} ⌃`}</span>
                    </button>
                </div>
            </header>

            {!collapsed ? (
                <GoalStrip
                    key={goal.id}
                    view={view}
                    leadAgent={leadAgent}
                    rememberedGrant={preferences?.defaultGoalGrantLevel}
                    nearCardBudget={nearCardBudget}
                    atBudget={atBudget}
                    nearWakesLimit={nearWakesLimit}
                    busy={busy}
                    error={error}
                    finishing={finishing}
                    onSetFinishing={setFinishing}
                    onConfirmBrief={confirmBrief}
                    onConfirmPendingBrief={confirmPendingBrief}
                    onChangeGrant={changeGrant}
                    onSaveDefaultGrant={saveDefaultGrantPreference}
                    onAct={act}
                    onAnswer={answer}
                />
            ) : (
                <>
                    {showLimitAlert ? (
                        <div className="border-b border-[var(--app-border)] px-4 py-2 sm:px-5">
                            <GoalLimitAlert
                                cardCount={goal.taskIds.length}
                                cardBudget={goal.cardBudget}
                                wakesToday={goal.wakesToday}
                                nearCardBudget={nearCardBudget}
                                atBudget={atBudget}
                                nearWakesLimit={nearWakesLimit}
                                busy={busy}
                                onAddCards={() => act('budget')}
                            />
                        </div>
                    ) : null}
                    {error ? (
                        <p role="alert" className="border-b border-[var(--app-border)] px-4 py-2 text-[13px] text-[var(--app-accent)] sm:px-5">{error}</p>
                    ) : null}
                </>
            )}

            <div className="relative min-h-0 flex-1 overflow-hidden">
                {leadSessionId ? (
                    <SessionView
                        key={leadSessionId}
                        sessionId={leadSessionId}
                        embedded
                        hideTaskHandoffBanner
                        onBack={() => void navigate({ to: '/sessions' })}
                        onSessionChange={() => queryClient.invalidateQueries({ queryKey: queryKeys.tasks })}
                    />
                ) : (
                    <p className="px-5 py-8 text-[14px] text-[var(--app-hint)]">{t('goals.lead.missing')}</p>
                )}
            </div>
        </div>
    )
}

function GoalStrip(props: {
    view: GoalView
    leadAgent: string | null
    rememberedGrant?: TaskGoalGrantLevel
    nearCardBudget: boolean
    atBudget: boolean
    nearWakesLimit: boolean
    busy: boolean
    error: string | null
    finishing: boolean
    onSetFinishing: (value: boolean) => void
    onConfirmBrief: (grantLevel: TaskGoalGrantLevel, explicit: boolean) => void
    onConfirmPendingBrief: () => void
    onChangeGrant: (grantLevel: TaskGoalGrantLevel) => void
    onSaveDefaultGrant: (grantLevel: TaskGoalGrantLevel) => void
    onAct: (action: 'confirm' | 'reject-brief' | 'grant' | 'budget' | 'pause' | 'resume' | 'finish' | 'reopen', payload?: Record<string, unknown>) => void
    onAnswer: (ask: TaskGoalAsk, action: 'approve' | 'dismiss') => void
}) {
    const { t } = useTranslation()
    const { view, busy, finishing, onSetFinishing, nearCardBudget, atBudget, nearWakesLimit } = props
    const { goal } = view
    const defaultGrant = resolveDefaultGrant(goal.isolation, props.rememberedGrant)
    const [grant, setGrant] = useState<TaskGoalGrantLevel>(defaultGrant)
    const [grantTouched, setGrantTouched] = useState(false)
    const [grantPickerOpen, setGrantPickerOpen] = useState(false)
    const [briefOpen, setBriefOpen] = useState(false)
    const [detailsOpen, setDetailsOpen] = useState(false)
    const [stopOpen, setStopOpen] = useState(true)
    const confirmed = goal.briefConfirmedAt !== null
    const live = goal.status !== 'done'
    const open = openCards(view)
    // Agreeing the brief is the one moment the strip matters more than the chat.
    const confirming = (goal.status === 'aligning' && goal.brief !== null) || goal.pendingBrief !== null

    useEffect(() => {
        if (!grantTouched) {
            setGrant(defaultGrant)
        }
    }, [defaultGrant, grantTouched])

    const handlePickGrant = (level: TaskGoalGrantLevel) => {
        setGrant(level)
        setGrantTouched(true)
        props.onSaveDefaultGrant(level)
    }

    return (
        <section
            className={`app-scroll-y shrink-0 border-b border-[var(--app-border)] px-4 sm:px-5 ${confirming ? 'max-h-[70%]' : 'max-h-[40%]'}`}
            data-testid="goal-strip"
        >
            {goal.status === 'aligning' && !goal.brief ? (
                <p className="py-3 text-[13px] text-[var(--app-hint)]">{t('goals.brief.waiting')}</p>
            ) : null}

            {goal.status === 'aligning' && goal.brief ? (
                <div className="py-3">
                    <h2 className="pw-eyebrow text-[var(--app-accent)]">{t('goals.brief.toConfirm')}</h2>
                    <BriefBlock brief={goal.brief} />
                    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs" data-testid="goal-grant-summary">
                            <span className="text-[var(--app-hint)]">{t('goals.grant.current')}</span>
                            <span className="font-semibold text-[var(--app-fg)]">{t(`goals.grant.${grant}`)}</span>
                            <span className="text-[var(--app-hint)]" aria-hidden="true">·</span>
                            <button
                                type="button"
                                data-testid="goal-grant-edit"
                                aria-expanded={grantPickerOpen}
                                onClick={() => setGrantPickerOpen((prev) => !prev)}
                                className="cursor-pointer font-semibold text-[var(--app-hint)] underline underline-offset-2 transition-colors hover:text-[var(--app-fg)]"
                            >
                                {t(grantPickerOpen ? 'goals.grant.collapse' : 'goals.grant.change')}
                            </button>
                        </div>
                        <Button size="sm" disabled={busy} onClick={() => props.onConfirmBrief(grant, grantTouched)}>
                            {t('goals.brief.confirm')}
                        </Button>
                    </div>
                    {grantPickerOpen ? (
                        <div className="mt-2 border border-[var(--app-border)] px-3 py-2" data-testid="goal-grant-picker">
                            <div className="flex flex-wrap items-center gap-2">
                                <span className="pw-eyebrow text-[var(--app-hint)]">{t('goals.grant.label')}</span>
                                <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={t('goals.grant.label')}>
                                    {TASK_GOAL_GRANT_LEVELS.map((level) => (
                                        <button
                                            key={level}
                                            type="button"
                                            role="radio"
                                            aria-checked={grant === level}
                                            onClick={() => handlePickGrant(level)}
                                            className={`whitespace-nowrap rounded-full border px-3 py-1 text-[12.5px] font-semibold transition-colors ${
                                                grant === level
                                                    ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                                    : 'border-[var(--app-border)] text-[var(--app-fg)] hover:border-[var(--app-fg)]'
                                            }`}
                                        >
                                            {t(`goals.grant.${level}`)}{level === DEFAULT_TASK_GOAL_GRANT ? t('goals.grant.recommended') : ''}
                                        </button>
                                    ))}
                                </div>
                            </div>
                            <p className="mt-1.5 text-xs text-[var(--app-hint)]">{t(`goals.grant.hint.${grant}`)} {t('goals.brief.changeInChat')}</p>
                        </div>
                    ) : null}
                </div>
            ) : null}

            {goal.pendingBrief ? (
                <div className="py-3">
                    <h2 className="pw-eyebrow text-[var(--app-accent)]">{t('goals.brief.pending')}</h2>
                    <BriefBlock brief={goal.pendingBrief} />
                    <div className="mt-2 flex justify-end gap-2">
                        <button type="button" className={ghostButton} disabled={busy} onClick={() => props.onAct('reject-brief')}>{t('goals.brief.reject')}</button>
                        <Button size="sm" disabled={busy} onClick={() => props.onConfirmPendingBrief()}>{t('goals.brief.keep')}</Button>
                    </div>
                </div>
            ) : null}

            {goal.asks.length > 0 || goal.status === 'paused' || goal.status === 'review' ? (
                <div className="pt-3">
                    <h2 className="pw-eyebrow flex justify-between text-[var(--app-accent)]">
                        <span>{t('goals.asks.title')}</span>
                        <span className="tabular-nums">{goal.asks.length || ''}</span>
                    </h2>
                    {goal.status === 'paused' ? (
                        <AskRow title={goal.pauseReason ? t('goals.phase.pausedReason', { reason: goal.pauseReason }) : t('goals.phase.paused')} detail="">
                            <Button size="sm" disabled={busy} onClick={() => props.onAct('resume')}>{t('goals.action.resume')}</Button>
                        </AskRow>
                    ) : null}
                    {goal.status === 'review' ? (
                        <AskRow title={t('goals.phase.review')} detail={t('goals.review.detail')}>
                            <Button size="sm" disabled={busy} onClick={() => onSetFinishing(true)}>{t('goals.action.finish')}</Button>
                            <Button size="sm" variant="outline" disabled={busy} onClick={() => { onSetFinishing(false); props.onAct('resume') }}>{t('goals.action.continueWork')}</Button>
                        </AskRow>
                    ) : null}
                    {goal.asks.map((ask) => (
                        <AskRow key={ask.id} title={ask.title} detail={ask.detail || (ask.kind === 'ask' ? t('goals.ask.replyHint') : '')}>
                            <Button size="sm" disabled={busy} onClick={() => props.onAnswer(ask, 'approve')}>{t(`goals.ask.approve.${ask.kind}`)}</Button>
                            <Button size="sm" variant="outline" disabled={busy} onClick={() => props.onAnswer(ask, 'dismiss')}>{t('goals.ask.dismiss')}</Button>
                        </AskRow>
                    ))}
                </div>
            ) : null}

            {finishing ? (
                <div className="mt-2.5 border-t border-[var(--app-rule)] py-2.5" data-testid="goal-finish">
                    <h2 className="text-[15px] font-medium text-[var(--app-fg)]">{t('goals.finish.title')}</h2>
                    {open.length > 0 ? (
                        <>
                            <p className="mt-1 text-[13px] text-[var(--app-hint)]">{t('goals.finish.open')}</p>
                            {open.map((card) => (
                                <p key={card.task.id} className="flex items-center gap-2 border-t border-[var(--app-border)] py-1.5 text-[14px]">
                                    <span className={`h-2 w-2 shrink-0 rounded-full ${CARD_DOT[card.state]}`} />
                                    <span className="min-w-0 truncate">{card.task.title}</span>
                                </p>
                            ))}
                            {([true, false] as const).map((value) => (
                                <button key={String(value)} type="button" role="radio" aria-checked={stopOpen === value} onClick={() => setStopOpen(value)}
                                    className="flex w-full items-start gap-2.5 border-t border-[var(--app-border)] py-2 text-left">
                                    <span className={`mt-[3px] h-3.5 w-3.5 shrink-0 rounded-full border ${stopOpen === value ? 'border-4 border-[var(--app-fg)]' : 'border-[var(--p-grey-3)]'}`} />
                                    <span>
                                        <span className="text-[14px] font-semibold">{t(value ? 'goals.finish.stop' : 'goals.finish.keep')}</span>
                                        <span className="block text-xs text-[var(--app-hint)]">{t(value ? 'goals.finish.stopHint' : 'goals.finish.keepHint')}</span>
                                    </span>
                                </button>
                            ))}
                        </>
                    ) : (
                        <p className="mt-1 text-[13px] text-[var(--app-hint)]">{t('goals.finish.allDone')}</p>
                    )}
                    <p className="mt-2 text-xs text-[var(--app-hint)]">{t('goals.finish.note')}</p>
                    <div className="mt-2 flex justify-end gap-2">
                        <button type="button" className={ghostButton} onClick={() => onSetFinishing(false)}>{t('goals.finish.cancel')}</button>
                        <Button size="sm" disabled={busy} onClick={() => { onSetFinishing(false); props.onAct('finish', { stopOpen }) }}>{t('goals.finish.confirm')}</Button>
                    </div>
                </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2">
                <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
                    {view.cards.length === 0 ? (
                        <span className="text-[13px] text-[var(--app-hint)]">{t('goals.cards.none')}</span>
                    ) : view.cards.map((card) => <CardChip key={card.task.id} card={card} />)}
                </div>
                {live && goal.status !== 'paused' ? (
                    <button type="button" className={ghostButton} disabled={busy} onClick={() => props.onAct('pause')}>{t('goals.action.pause')}</button>
                ) : null}
                {live && goal.status !== 'review' ? (
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => onSetFinishing(true)}>{t('goals.action.finish')}</Button>
                ) : null}
                {!live ? (
                    <>
                        <span className="text-[13px] text-[var(--app-hint)]">{t('goals.done.banner')}</span>
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => props.onAct('reopen')}>{t('goals.action.reopen')}</Button>
                    </>
                ) : null}
            </div>

            {confirmed && goal.brief ? (
                <div className="border-t border-[var(--app-border)] py-1.5 text-[13px] leading-[1.45]">
                    {briefOpen ? (
                        <>
                            <div className="flex items-center justify-between gap-2">
                                <span className="pw-eyebrow text-[var(--app-hint)]">{t('goals.brief.title')}</span>
                                <button type="button" className={ghostButton} onClick={() => setBriefOpen(false)}>
                                    {t('goals.brief.less')}
                                </button>
                            </div>
                            <BriefBlock brief={goal.brief} />
                        </>
                    ) : (
                        <div className="flex items-center gap-2">
                            <span className="pw-eyebrow shrink-0 text-[var(--app-hint)]">{t('goals.brief.title')}</span>
                            <span className="min-w-0 flex-1 truncate text-[var(--app-fg)]">{goal.brief.goal}</span>
                            <button type="button" className={ghostButton} onClick={() => setBriefOpen(true)}>
                                {t('goals.brief.full')}
                            </button>
                        </div>
                    )}
                </div>
            ) : null}

            {nearCardBudget || nearWakesLimit ? (
                <div className="border-t border-[var(--app-border)] py-2">
                    <GoalLimitAlert
                        cardCount={goal.taskIds.length}
                        cardBudget={goal.cardBudget}
                        wakesToday={goal.wakesToday}
                        nearCardBudget={nearCardBudget}
                        atBudget={atBudget}
                        nearWakesLimit={nearWakesLimit}
                        busy={busy}
                        onAddCards={() => props.onAct('budget')}
                    />
                </div>
            ) : null}

            <div className="border-t border-[var(--app-border)] py-1.5">
                <button
                    type="button"
                    data-testid="goal-details-toggle"
                    aria-expanded={detailsOpen}
                    onClick={() => setDetailsOpen((prev) => !prev)}
                    className="inline-flex cursor-pointer items-center gap-1 text-xs font-semibold text-[var(--app-hint)] transition-colors hover:text-[var(--app-fg)]"
                >
                    <span>{t('goals.details.toggle')}</span>
                    <span aria-hidden="true">{detailsOpen ? '⌃' : '⌄'}</span>
                </button>
                {detailsOpen ? (
                    <div
                        data-testid="goal-details"
                        className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 pb-1 text-xs text-[var(--app-hint)]"
                    >
                        <span className="font-semibold tabular-nums">
                            {t('goals.meter.cards', { n: goal.taskIds.length, budget: goal.cardBudget })}
                        </span>
                        <span className="font-semibold tabular-nums">
                            {t('goals.meter.wakes', { n: goal.wakesToday, max: TASK_GOAL_DAILY_WAKES })}
                        </span>
                        <span>
                            {t('goals.details.isolation')}:{' '}
                            <span className="font-semibold text-[var(--app-fg)]">{t(`goals.isolation.${goal.isolation}`)}</span>
                        </span>
                        {props.leadAgent ? (
                            <span>
                                {t('goals.details.lead')}:{' '}
                                <span className="font-semibold text-[var(--app-fg)]">{props.leadAgent}</span>
                            </span>
                        ) : null}
                        {live && confirmed ? (
                            <label className="flex items-center gap-1.5 text-xs">
                                <span className="pw-eyebrow text-[var(--app-hint)]">{t('goals.grant.label')}</span>
                                <select
                                    data-testid="goal-details-grant-select"
                                    value={goal.grantLevel}
                                    disabled={busy}
                                    onChange={(event) => props.onChangeGrant(Number(event.target.value) as TaskGoalGrantLevel)}
                                    className="rounded-none border-0 border-b border-[var(--app-rule)] bg-transparent py-0.5 text-xs font-semibold text-[var(--app-fg)]"
                                >
                                    {TASK_GOAL_GRANT_LEVELS.map((level) => (
                                        <option key={level} value={level}>{t(`goals.grant.${level}`)}</option>
                                    ))}
                                </select>
                            </label>
                        ) : null}
                    </div>
                ) : null}
            </div>
            {props.error ? <p role="alert" className="pb-3 text-[13px] text-[var(--app-accent)]">{props.error}</p> : null}
        </section>
    )
}

function GoalLimitAlert(props: {
    cardCount: number
    cardBudget: number
    wakesToday: number
    nearCardBudget: boolean
    atBudget: boolean
    nearWakesLimit: boolean
    busy: boolean
    onAddCards: () => void
}) {
    const { t } = useTranslation()
    return (
        <div
            data-testid="goal-limit-alert"
            className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs font-semibold tabular-nums text-[var(--app-accent)]"
        >
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--app-accent)]" aria-hidden="true" />
            {props.nearCardBudget ? (
                <span>
                    {t(props.atBudget ? 'goals.limit.cardsReached' : 'goals.limit.cardsNear', {
                        n: props.cardCount,
                        budget: props.cardBudget
                    })}
                </span>
            ) : null}
            {props.nearWakesLimit ? (
                <span>
                    {t(props.wakesToday >= TASK_GOAL_DAILY_WAKES ? 'goals.limit.wakesReached' : 'goals.limit.wakesNear', {
                        n: props.wakesToday,
                        max: TASK_GOAL_DAILY_WAKES
                    })}
                </span>
            ) : null}
            {props.nearCardBudget ? (
                <Button size="sm" variant="outline" disabled={props.busy} onClick={props.onAddCards}>
                    {t('goals.action.moreCards', { n: TASK_GOAL_CARD_BUDGET })}
                </Button>
            ) : null}
        </div>
    )
}

function BriefBlock(props: { brief: TaskGoalBrief }) {
    const { t } = useTranslation()
    return (
        <dl className="mt-2 flex flex-col gap-2 border border-[var(--app-rule)] px-3 py-2.5 text-[14px] leading-[1.55]">
            {(['goal', 'accept', 'dont'] as const).map((field) => (
                <div key={field}>
                    <dt className="pw-eyebrow text-[var(--app-hint)]">{t(`goals.brief.${field}`)}</dt>
                    <dd className="whitespace-pre-wrap text-[var(--app-fg)]">{props.brief[field]}</dd>
                </div>
            ))}
        </dl>
    )
}

function AskRow(props: { title: string; detail: string; children: ReactNode }) {
    return (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-[var(--app-border)] py-2.5">
            <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--app-accent)]" aria-hidden="true" />
            <div className="min-w-0 flex-1">
                <p className="text-[14px] font-medium text-[var(--app-fg)]">{props.title}</p>
                {props.detail ? <p className="text-xs text-[var(--app-hint)]">{props.detail}</p> : null}
            </div>
            <div className="flex shrink-0 gap-1.5">{props.children}</div>
        </div>
    )
}

function CardChip(props: { card: GoalCardView }) {
    const { t } = useTranslation()
    const { task, state } = props.card
    const label = state === 'merged'
        ? t('goals.card.merged', { n: task.pullRequest?.number ?? '' })
        : state === 'pr' ? t('goals.card.pr', { n: task.pullRequest?.number ?? '' })
        : task.column === 'done' ? t('lanes.done')
        : t(`goals.card.${state}`)
    const body = (
        <>
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${CARD_DOT[state]}`} aria-hidden="true" />
            <span className="max-w-[14rem] truncate">{task.title}</span>
            <span className="shrink-0 text-[var(--app-hint)]">· {label}</span>
        </>
    )
    const className = 'inline-flex max-w-full items-center gap-1.5 rounded-full border border-[var(--app-border)] px-2.5 py-0.5 text-xs text-[var(--app-fg)] transition-colors duration-300 hover:border-[var(--app-fg)]'
    return task.currentSessionId ? (
        <Link to="/sessions/$sessionId" params={{ sessionId: task.currentSessionId }} {...PRESERVE_SESSION_SIDEBAR_SCROLL} className={className}>
            {body}
        </Link>
    ) : <span className={className}>{body}</span>
}

