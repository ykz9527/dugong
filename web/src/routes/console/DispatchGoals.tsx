import { useState } from 'react'
import type { TaskGoalAsk } from '@hapi/protocol'
import {
    countAttentionGoals,
    goalStatusColumn,
    type GoalCardView,
    type GoalView
} from '@/components/Goals/goalView'
import { StatusDot } from '@/components/Tasks/StatusDot'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/lib/use-translation'

export type GoalOwnerAction = { kind: 'resume' } | { kind: 'ask'; ask: TaskGoalAsk; action: 'approve' | 'dismiss' }

/**
 * Dispatch: live goals above "Waiting on you" plus a foldable shelf for
 * finished goals. Every goal row can expand its associated child cards in
 * place so parent-child links remain inspectable even after completion.
 */
export function DispatchGoals(props: {
    views: GoalView[]
    doneViews?: GoalView[]
    busy: boolean
    error: string | null
    onAction: (goalId: string, action: GoalOwnerAction) => void
    onOpenGoal: (goalId: string) => void
    onOpenTask?: (taskId: string, sessionId: string | null) => void
}) {
    const { t } = useTranslation()
    const doneViews = props.doneViews ?? []
    const [showDone, setShowDone] = useState(false)
    const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({})

    if (props.views.length === 0 && doneViews.length === 0) return null
    const attention = countAttentionGoals(props.views)
    const working = props.views.filter((view) => view.state === 'working').length
    const toggleCards = (goalId: string) => {
        setExpandedCards((prev) => ({ ...prev, [goalId]: !prev[goalId] }))
    }

    const renderGoalRow = (view: GoalView, isDone: boolean) => {
        const cardsOpen = Boolean(expandedCards[view.goal.id])
        const cardCountLabel = isDone || view.goal.isolation === 'simple'
            ? t('goals.done.cardsCount', { n: view.cards.length })
            : `${view.merged}/${view.cards.length}`
        return (
            <div key={view.goal.id} data-goal-row={view.goal.id} data-goal-state={view.state} className="border-b border-[var(--app-border)]">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
                    <button
                        type="button"
                        onClick={() => props.onOpenGoal(view.goal.id)}
                        className="flex min-w-0 flex-1 basis-[55%] cursor-pointer items-center gap-2.5 text-left"
                    >
                        <StatusDot column={goalStatusColumn(view.state)} />
                        <span className="min-w-0 flex-1">
                            <span className="block truncate text-[14px] font-medium text-[var(--app-fg)]">{view.goal.title}</span>
                            <span className="mt-0.5 block truncate text-[12px] text-[var(--app-hint)]">
                                {repoName(view.goal.workdir)} · {t(`goals.grant.${view.goal.grantLevel}`)}{view.goal.isolation === 'simple' ? ` · ${t('goals.isolation.simple')}` : ''}
                            </span>
                        </span>
                        <span className={`shrink-0 whitespace-nowrap text-[12px] font-semibold ${view.note.red ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>
                            {t(view.note.key, view.note.params)}
                        </span>
                    </button>
                    {view.cards.length > 0 ? (
                        <button
                            type="button"
                            data-testid={`dispatch-goal-cards-toggle-${view.goal.id}`}
                            aria-expanded={cardsOpen}
                            onClick={() => toggleCards(view.goal.id)}
                            className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-1.5 py-0.5 text-[12px] font-semibold tabular-nums text-[var(--app-hint)] transition-colors hover:text-[var(--app-fg)]"
                        >
                            <span>{cardCountLabel}</span>
                            <span aria-hidden="true" className="text-[10px]">{cardsOpen ? '▾' : '▸'}</span>
                        </button>
                    ) : null}
                    {view.goal.status === 'paused' ? (
                        <Button size="sm" disabled={props.busy} onClick={() => props.onAction(view.goal.id, { kind: 'resume' })}>
                            {t('goals.action.resume')}
                        </Button>
                    ) : null}
                </div>
                {cardsOpen && view.cards.length > 0 ? (
                    <div className="ml-4 border-t border-[var(--app-border)] py-1" data-testid={`dispatch-goal-cards-${view.goal.id}`}>
                        {view.cards.map((card) => (
                            <DispatchGoalCardRow
                                key={card.task.id}
                                card={card}
                                onOpenTask={props.onOpenTask}
                            />
                        ))}
                    </div>
                ) : null}
                {view.goal.asks.map((ask) => (
                    <div key={ask.id} className="ml-4 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 border-t border-[var(--app-border)] py-2 text-[13.5px]">
                        <span className="min-w-0 flex-1">
                            <span className="block truncate text-[var(--app-fg)]">{ask.title}</span>
                            {ask.detail ? <span className="block truncate text-[12px] text-[var(--app-hint)]">{ask.detail}</span> : null}
                        </span>
                        {ask.kind === 'ask' ? (
                            <Button size="sm" variant="outline" onClick={() => props.onOpenGoal(view.goal.id)}>
                                {t('goals.ask.reply')}
                            </Button>
                        ) : (
                            <Button size="sm" disabled={props.busy} onClick={() => props.onAction(view.goal.id, { kind: 'ask', ask, action: 'approve' })}>
                                {t(`goals.ask.approve.${ask.kind}`)}
                            </Button>
                        )}
                        <button
                            type="button"
                            disabled={props.busy}
                            onClick={() => props.onAction(view.goal.id, { kind: 'ask', ask, action: 'dismiss' })}
                            className="px-2 text-[13px] font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)] disabled:opacity-50"
                        >
                            {t('goals.ask.dismiss')}
                        </button>
                    </div>
                ))}
            </div>
        )
    }

    return (
        <section className="pw-section" data-testid="dispatch-goals-section">
            <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--app-rule)] pb-2.5">
                <h3 className="text-[15px] font-semibold text-[var(--app-fg)]">{t('goals.title')}</h3>
                <span className="pw-eyebrow tabular-nums text-[var(--app-hint)]">
                    {t('goals.count', { count: props.views.length })}
                    {attention > 0 ? (
                        <>
                            {' · '}
                            <span className="text-[var(--app-accent)]">{t('goals.dispatch.attention', { count: attention })}</span>
                        </>
                    ) : null}
                    {' · '}
                    {t('goals.dispatch.running', { count: working })}
                </span>
            </div>
            {props.error ? <p role="alert" className="mt-2 text-[12px] text-[var(--app-accent)]">{props.error}</p> : null}
            {props.views.map((view) => renderGoalRow(view, false))}
            {doneViews.length > 0 ? (
                <div className="pt-2">
                    <button
                        type="button"
                        data-testid="dispatch-done-goals-toggle"
                        aria-expanded={showDone}
                        onClick={() => setShowDone((prev) => !prev)}
                        className="pw-eyebrow inline-flex cursor-pointer items-center gap-1.5 py-1 text-[var(--app-hint)] transition-colors hover:text-[var(--app-fg)]"
                    >
                        <span>{t('goals.dispatch.doneToggle', { count: doneViews.length })}</span>
                        <span aria-hidden="true" className="text-[10px]">{showDone ? '▾' : '▸'}</span>
                    </button>
                    {showDone ? (
                        <div className="mt-1 border-t border-[var(--app-border)]">
                            {doneViews.map((view) => renderGoalRow(view, true))}
                        </div>
                    ) : null}
                </div>
            ) : null}
        </section>
    )
}

function DispatchGoalCardRow(props: {
    card: GoalCardView
    onOpenTask?: (taskId: string, sessionId: string | null) => void
}) {
    const { t } = useTranslation()
    const { task, state } = props.card
    const label = state === 'merged'
        ? t('goals.card.merged', { n: task.pullRequest?.number ?? '' })
        : state === 'pr'
            ? t('goals.card.pr', { n: task.pullRequest?.number ?? '' })
            : task.column === 'done'
                ? t('lanes.done')
                : t(`goals.card.${state}`)
    const dotClass = state === 'running'
        ? 'bg-[var(--app-fg)] animate-pulse'
        : state === 'pr'
            ? 'bg-[var(--app-fg)]'
            : 'bg-[var(--p-grey-3)]'
    const inner = (
        <>
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-[12.5px] text-[var(--app-fg)]">{task.title}</span>
            <span className="shrink-0 whitespace-nowrap text-[11.5px] text-[var(--app-hint)]">{label}</span>
        </>
    )
    if (props.onOpenTask) {
        return (
            <button
                type="button"
                onClick={() => props.onOpenTask!(task.id, task.currentSessionId)}
                className="flex w-full cursor-pointer items-center gap-2 py-1.5 text-left transition-colors hover:text-[var(--app-link)]"
            >
                {inner}
            </button>
        )
    }
    return <div className="flex items-center gap-2 py-1.5">{inner}</div>
}

function repoName(path: string): string {
    const parts = path.replace(/\/+$/, '').split('/')
    return parts[parts.length - 1] || path
}
