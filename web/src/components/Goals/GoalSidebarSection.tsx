import type { ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import type { TaskSummary } from '@hapi/protocol'
import { useTranslation } from '@/lib/use-translation'
import type { GoalView } from './goalView'

export function GoalIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" className={props.className} aria-hidden="true">
            <circle cx="7" cy="7" r="5.5" />
            <circle cx="7" cy="7" r="2" />
        </svg>
    )
}

/** Thin progress rule: grey hairline, black fill for the done share. */
export function GoalProgressRule(props: { done: number; total: number; className?: string }) {
    const pct = props.total > 0 ? (props.done / props.total) * 100 : 0
    return (
        <div className={`relative h-px bg-[var(--app-border)] ${props.className ?? ''}`} aria-hidden="true">
            <div
                className="absolute left-0 top-[-1px] h-[3px] bg-[var(--app-fg)] transition-[width] duration-[var(--dur)] ease-[var(--ease)]"
                style={{ width: `${pct}%` }}
            />
        </div>
    )
}

/**
 * Pilot sidebar: each live goal as one row (title, what it waits for,
 * merged/total cards) over a progress rule; its unmerged cards indented
 * below. The row opens the goal page: the lead conversation plus progress.
 */
export function GoalDoneRow(props: {
    view: GoalView
    selected: boolean
    onNavigate?: () => void
}) {
    const { t } = useTranslation()
    const { view, selected } = props
    return (
        <Link
            to="/sessions/goals/$goalId"
            params={{ goalId: view.goal.id }}
            onClick={props.onNavigate}
            aria-current={selected ? 'page' : undefined}
            data-goal-id={view.goal.id}
            data-testid={`done-goal-row-${view.goal.id}`}
            className={`relative z-[1] flex min-w-0 items-center gap-2 px-3 py-2.5 text-[15px] transition-colors duration-300 ${
                selected
                    ? 'bg-[var(--app-fg)] text-[var(--app-bg)]'
                    : 'pw-ledger pw-row-fill text-[var(--app-fg)]'
            }`}
        >
            <GoalIcon className={`h-3.5 w-3.5 shrink-0 ${selected ? '' : 'text-[var(--app-hint)]'}`} />
            <span className="min-w-0 flex-1 truncate">{view.goal.title}</span>
            {view.cards.length > 0 ? (
                <span className={`shrink-0 whitespace-nowrap text-xs font-semibold tabular-nums ${selected ? 'opacity-75' : 'text-[var(--app-hint)]'}`}>
                    {t('goals.done.cardsCount', { n: view.cards.length })}
                </span>
            ) : null}
        </Link>
    )
}

export function GoalSidebarSection(props: {
    views: GoalView[]
    selectedGoalId: string | null
    renderTask: (task: TaskSummary, index: number) => ReactNode
    onNavigate?: () => void
}) {
    const { t } = useTranslation()
    if (props.views.length === 0) return null
    return (
        <section className="flex flex-col" data-testid="sidebar-goals">
            <h3 className="pw-eyebrow flex items-baseline gap-2 px-3 pb-2 pt-5 text-[var(--app-hint)]">
                <span>{t('goals.title')}</span>
                <span className="tabular-nums">{props.views.length}</span>
            </h3>
            {props.views.map((view) => {
                const selected = props.selectedGoalId === view.goal.id
                const shown = view.cards.filter((card) => card.state !== 'merged')
                return (
                    <div key={view.goal.id} className="flex flex-col">
                        <Link
                            to="/sessions/goals/$goalId"
                            params={{ goalId: view.goal.id }}
                            onClick={props.onNavigate}
                            aria-current={selected ? 'page' : undefined}
                            data-goal-id={view.goal.id}
                            className={`relative z-[1] flex min-w-0 items-center gap-2 px-3 py-2.5 text-[15px] transition-colors duration-300 ${
                                selected
                                    ? 'bg-[var(--app-fg)] text-[var(--app-bg)]'
                                    : 'pw-ledger pw-row-fill text-[var(--app-fg)]'
                            }`}
                        >
                            <GoalIcon className="h-3.5 w-3.5 shrink-0" />
                            <span className="min-w-0 flex-1 truncate">{view.goal.title}</span>
                            <span className={`shrink-0 whitespace-nowrap text-xs font-semibold ${
                                selected ? 'opacity-75' : view.note.red ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'
                            }`}>
                                {t(view.note.key, view.note.params)}
                            </span>
                            {view.cards.length > 0 ? (
                                <span className={`shrink-0 text-xs font-semibold tabular-nums ${selected ? 'opacity-75' : 'text-[var(--app-hint)]'}`}>
                                    {view.merged}/{view.cards.length}
                                </span>
                            ) : null}
                        </Link>
                        {view.cards.length > 0 ? (
                            <GoalProgressRule done={view.merged} total={view.cards.length} className="ml-8 mr-3" />
                        ) : null}
                        {shown.length > 0 ? (
                            <div className="flex flex-col pl-5">
                                {shown.map((card, index) => props.renderTask(card.task, index))}
                            </div>
                        ) : null}
                    </div>
                )
            })}
        </section>
    )
}
