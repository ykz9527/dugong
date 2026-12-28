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
import { buildGoalView, openCards, type GoalCardView, type GoalView } from '@/components/Goals/goalView'
import { SessionView } from '@/components/SessionView'
import { Button } from '@/components/ui/button'
import { useTaskGoals } from '@/hooks/queries/useTaskGoals'
import { useTasks } from '@/hooks/queries/useTasks'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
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

/**
 * A goal: its progress strip on top (what waits for the owner, the cards,
 * the grant, the brief), the lead conversation below. Layout B of the
 * 12-24 demo; the same on a phone, where the strip scrolls on its own.
 */
export default function GoalPage() {
    const { t } = useTranslation()
    const { api } = useAppContext()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { goalId } = useParams({ from: '/sessions/goals/$goalId' })
    const { goals, enabled, isLoading } = useTaskGoals(api)
    const { tasks } = useTasks(api, { includeArchived: false })
    const goal = goals.find((candidate) => candidate.id === goalId) ?? null
    const view = useMemo(
        () => goal ? buildGoalView(goal, new Map(tasks.map((task) => [task.id, task]))) : null,
        [goal, tasks]
    )
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [finishing, setFinishing] = useState(false)

    const storageKey = `dugong.goalStripCollapsed.${goalId}`
    const [storedCollapsed, setStoredCollapsed] = useState<boolean | null>(() => readStoredCollapsed(storageKey))

    useEffect(() => {
        setStoredCollapsed(readStoredCollapsed(storageKey))
        setFinishing(false)
    }, [storageKey])

    const confirming = Boolean(
        goal && ((goal.status === 'aligning' && goal.brief !== null) || goal.pendingBrief !== null)
    )
    const prevConfirmingRef = useRef(confirming)
    useEffect(() => {
        if (confirming && !prevConfirmingRef.current) {
            setStoredCollapsed(false)
            writeStoredCollapsed(storageKey, false)
        }
        prevConfirmingRef.current = confirming
    }, [confirming, storageKey])

    if (!enabled || (!isLoading && !goal)) {
        return <div className="px-6 py-10 text-[14px] text-[var(--app-hint)]">{t('goals.notFound')}</div>
    }
    if (!goal || !view) return null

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

    const leadSessionId = view.lead?.currentSessionId ?? null
    const repo = goal.workdir.split('/').filter(Boolean).pop() ?? goal.workdir
    const leadAgent = view.lead?.spawn.flavor
        ? `${getFlavorLabel(view.lead.spawn.flavor)}${view.lead.spawn.model ? ` · ${view.lead.spawn.model}` : ''}`
        : null

    const hasPendingAttention = confirming || goal.asks.length > 0
    const defaultCollapsed = !(hasPendingAttention || goal.status === 'paused' || (goal.status === 'aligning' && !goal.brief))
    const collapsed = finishing ? false : (storedCollapsed ?? defaultCollapsed)
    const toggleCollapsed = () => {
        const next = !collapsed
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
                    <p className={`flex flex-wrap items-center gap-1.5 text-xs font-semibold ${view.note.red ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>
                        <GoalIcon className="h-3 w-3 shrink-0" />
                        <span>{t(view.note.key, view.note.params)}</span>
                        <span className="text-[var(--app-hint)]">· {repo}</span>
                        {goal.isolation === 'simple' ? (
                            <span className="text-[var(--app-hint)]">· {t('goals.isolation.simple')}</span>
                        ) : null}
                        {leadAgent ? (
                            <span className="text-[var(--app-hint)]">· {leadAgent}</span>
                        ) : null}
                        {collapsed ? (
                            <span className="tabular-nums text-[var(--app-hint)]">· {t('goals.meter.cards', { n: goal.taskIds.length, budget: goal.cardBudget })}</span>
                        ) : null}
                    </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                    {collapsed && goal.status === 'review' ? (
                        <Button size="sm" disabled={busy} onClick={() => setFinishing(true)}>
                            {t('goals.action.finish')}
                        </Button>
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
                        {collapsed && hasPendingAttention ? (
                            <span className="h-1.5 w-1.5 rounded-full bg-[var(--app-accent)]" aria-hidden="true" />
                        ) : null}
                        <span>{collapsed ? `${t('goals.strip.expand')} ⌄` : `${t('goals.strip.collapse')} ⌃`}</span>
                    </button>
                </div>
            </header>

            {!collapsed ? (
                <GoalStrip
                    view={view}
                    busy={busy}
                    error={error}
                    finishing={finishing}
                    onSetFinishing={setFinishing}
                    onAct={act}
                    onAnswer={answer}
                />
            ) : error ? (
                <p role="alert" className="border-b border-[var(--app-border)] px-4 py-2 text-[13px] text-[var(--app-accent)] sm:px-5">{error}</p>
            ) : null}

            <div className="relative min-h-0 flex-1 overflow-hidden">
                {leadSessionId ? (
                    <SessionView
                        key={leadSessionId}
                        sessionId={leadSessionId}
                        embedded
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
    busy: boolean
    error: string | null
    finishing: boolean
    onSetFinishing: (value: boolean) => void
    onAct: (action: 'confirm' | 'reject-brief' | 'grant' | 'budget' | 'pause' | 'resume' | 'finish' | 'reopen', payload?: Record<string, unknown>) => void
    onAnswer: (ask: TaskGoalAsk, action: 'approve' | 'dismiss') => void
}) {
    const { t } = useTranslation()
    const { view, busy, finishing, onSetFinishing } = props
    const { goal } = view
    const [grant, setGrant] = useState<TaskGoalGrantLevel>(() => goal.isolation === 'simple' ? 1 : DEFAULT_TASK_GOAL_GRANT)
    const [briefOpen, setBriefOpen] = useState(false)
    const [stopOpen, setStopOpen] = useState(true)
    const confirmed = goal.briefConfirmedAt !== null
    const live = goal.status !== 'done'
    const open = openCards(view)
    const atBudget = goal.taskIds.length >= goal.cardBudget
    // Agreeing the brief is the one moment the strip matters more than the chat.
    const confirming = (goal.status === 'aligning' && goal.brief !== null) || goal.pendingBrief !== null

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
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                        <span className="pw-eyebrow text-[var(--app-hint)]">{t('goals.grant.label')}</span>
                        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={t('goals.grant.label')}>
                            {TASK_GOAL_GRANT_LEVELS.map((level) => (
                                <button
                                    key={level}
                                    type="button"
                                    role="radio"
                                    aria-checked={grant === level}
                                    onClick={() => setGrant(level)}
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
                    <div className="mt-2 flex justify-end">
                        <Button size="sm" disabled={busy} onClick={() => props.onAct('confirm', { grantLevel: grant })}>{t('goals.brief.confirm')}</Button>
                    </div>
                </div>
            ) : null}

            {goal.pendingBrief ? (
                <div className="py-3">
                    <h2 className="pw-eyebrow text-[var(--app-accent)]">{t('goals.brief.pending')}</h2>
                    <BriefBlock brief={goal.pendingBrief} />
                    <div className="mt-2 flex justify-end gap-2">
                        <button type="button" className={ghostButton} disabled={busy} onClick={() => props.onAct('reject-brief')}>{t('goals.brief.reject')}</button>
                        <Button size="sm" disabled={busy} onClick={() => props.onAct('confirm')}>{t('goals.brief.keep')}</Button>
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
                {live && confirmed ? (
                    <label className="flex items-center gap-1.5 text-[13px]">
                        <span className="pw-eyebrow text-[var(--app-hint)]">{t('goals.grant.label')}</span>
                        <select
                            value={goal.grantLevel}
                            disabled={busy}
                            onChange={(event) => props.onAct('grant', { grantLevel: Number(event.target.value) })}
                            className="rounded-none border-0 border-b border-[var(--app-rule)] bg-transparent py-0.5 text-[13px] text-[var(--app-fg)]"
                        >
                            {TASK_GOAL_GRANT_LEVELS.map((level) => <option key={level} value={level}>{t(`goals.grant.${level}`)}</option>)}
                        </select>
                    </label>
                ) : null}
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

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pb-2 text-xs font-semibold tabular-nums text-[var(--app-hint)]">
                <span>{t('goals.meter.cards', { n: goal.taskIds.length, budget: goal.cardBudget })}</span>
                <span>{t('goals.meter.wakes', { n: goal.wakesToday, max: TASK_GOAL_DAILY_WAKES })}</span>
                {live && atBudget ? (
                    <button type="button" className="text-[var(--app-fg)] underline" disabled={busy} onClick={() => props.onAct('budget')}>
                        {t('goals.action.moreCards', { n: TASK_GOAL_CARD_BUDGET })}
                    </button>
                ) : null}
            </div>
            {props.error ? <p role="alert" className="pb-3 text-[13px] text-[var(--app-accent)]">{props.error}</p> : null}
        </section>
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

