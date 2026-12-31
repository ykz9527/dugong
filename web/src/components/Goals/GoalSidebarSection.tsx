import { useEffect, useState, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import type { TaskSummary } from '@hapi/protocol'
import { StatusDot } from '@/components/Tasks/StatusDot'
import { useTranslation } from '@/lib/use-translation'
import { goalStatusColumn, type GoalView } from './goalView'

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
 * Finished goal row inside the sidebar Done lane: title opens the goal page,
 * while its card-count button folds/unfolds the goal's associated child cards
 * in place so the parent-child hierarchy is never lost.
 */
export function GoalDoneRow(props: {
    view: GoalView
    selected: boolean
    selectedSessionId?: string | null
    renderTask?: (task: TaskSummary, index: number) => ReactNode
    onNavigate?: () => void
}) {
    const { t } = useTranslation()
    const { view, selected, selectedSessionId } = props
    const hasSelectedChild = Boolean(
        selectedSessionId && view.cards.some((card) => card.task.currentSessionId === selectedSessionId)
    )
    const [expanded, setExpanded] = useState(hasSelectedChild)

    useEffect(() => {
        if (hasSelectedChild) setExpanded(true)
    }, [hasSelectedChild])

    const hasCards = view.cards.length > 0 && Boolean(props.renderTask)

    return (
        <div className="flex flex-col" data-testid={`done-goal-row-${view.goal.id}`}>
            <div
                className={`relative z-[1] flex min-w-0 items-center transition-colors duration-300 ${
                    selected
                        ? 'bg-[var(--app-fg)] text-[var(--app-bg)]'
                        : 'pw-ledger pw-row-fill text-[var(--app-fg)]'
                }`}
            >
                <Link
                    to="/sessions/goals/$goalId"
                    params={{ goalId: view.goal.id }}
                    onClick={props.onNavigate}
                    aria-current={selected ? 'page' : undefined}
                    data-goal-id={view.goal.id}
                    data-goal-state={view.state}
                    className={`flex min-w-0 flex-1 items-center gap-2 py-2.5 pl-3 text-[15px] ${hasCards ? 'pr-1.5' : 'pr-3'}`}
                >
                    <StatusDot column="done" className={selected ? '!bg-current' : ''} />
                    <GoalIcon className={`h-3.5 w-3.5 shrink-0 ${selected ? '' : 'text-[var(--app-hint)]'}`} />
                    <span className="min-w-0 flex-1 truncate">{view.goal.title}</span>
                </Link>
                {hasCards ? (
                    <button
                        type="button"
                        data-testid={`done-goal-toggle-${view.goal.id}`}
                        aria-expanded={expanded}
                        aria-label={t('goals.cards.toggle')}
                        onClick={() => setExpanded((prev) => !prev)}
                        className={`flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap py-2.5 pl-1 pr-3 text-xs font-semibold tabular-nums transition-colors ${
                            selected
                                ? 'opacity-80 hover:opacity-100'
                                : 'text-[var(--app-hint)] hover:text-[var(--app-fg)]'
                        }`}
                    >
                        <span>{t('goals.done.cardsCount', { n: view.cards.length })}</span>
                        <span aria-hidden="true" className="text-[10px]">{expanded ? '▾' : '▸'}</span>
                    </button>
                ) : null}
            </div>
            {expanded && hasCards && props.renderTask ? (
                <div className="flex flex-col pl-5" data-testid={`done-goal-cards-${view.goal.id}`}>
                    {view.cards.map((card, index) => props.renderTask!(card.task, index))}
                </div>
            ) : null}
        </div>
    )
}

/**
 * Pilot sidebar: each live goal as one row (title, what it waits for,
 * merged/total cards) over a progress rule; its unmerged cards indented
 * below and foldable on demand. The row opens the goal page: the lead
 * conversation plus progress.
 */
export function GoalSidebarSection(props: {
    views: GoalView[]
    selectedGoalId: string | null
    selectedSessionId?: string | null
    renderTask: (task: TaskSummary, index: number) => ReactNode
    onNavigate?: () => void
}) {
    const { t } = useTranslation()
    const [collapsedIds, setCollapsedIds] = useState<Record<string, boolean>>({})

    useEffect(() => {
        if (!props.selectedSessionId) return
        const owner = props.views.find((view) =>
            view.cards.some((card) => card.task.currentSessionId === props.selectedSessionId)
        )
        if (!owner) return
        setCollapsedIds((prev) => (prev[owner.goal.id] ? { ...prev, [owner.goal.id]: false } : prev))
    }, [props.selectedSessionId, props.views])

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
                const canFold = shown.length > 0
                const collapsed = Boolean(collapsedIds[view.goal.id])
                return (
                    <div key={view.goal.id} className="flex flex-col">
                        <div
                            className={`relative z-[1] flex min-w-0 items-center transition-colors duration-300 ${
                                selected
                                    ? 'bg-[var(--app-fg)] text-[var(--app-bg)]'
                                    : 'pw-ledger pw-row-fill text-[var(--app-fg)]'
                            }`}
                        >
                            <Link
                                to="/sessions/goals/$goalId"
                                params={{ goalId: view.goal.id }}
                                onClick={props.onNavigate}
                                aria-current={selected ? 'page' : undefined}
                                data-goal-id={view.goal.id}
                                data-goal-state={view.state}
                                className={`flex min-w-0 flex-1 items-center gap-2 py-2.5 pl-3 text-[15px] ${canFold ? 'pr-1.5' : 'pr-3'}`}
                            >
                                <StatusDot
                                    column={goalStatusColumn(view.state)}
                                    className={selected && view.state !== 'attention' ? '!bg-current' : ''}
                                />
                                <GoalIcon className={`h-3.5 w-3.5 shrink-0 ${selected ? '' : 'text-[var(--app-hint)]'}`} />
                                <span className="min-w-0 flex-1 truncate">{view.goal.title}</span>
                                <span className={`shrink-0 whitespace-nowrap text-xs font-semibold ${
                                    selected ? 'opacity-75' : view.note.red ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'
                                }`}>
                                    {t(view.note.key, view.note.params)}
                                </span>
                                {!canFold && view.cards.length > 0 ? (
                                    <span className={`shrink-0 text-xs font-semibold tabular-nums ${selected ? 'opacity-75' : 'text-[var(--app-hint)]'}`}>
                                        {view.merged}/{view.cards.length}
                                    </span>
                                ) : null}
                            </Link>
                            {canFold ? (
                                <button
                                    type="button"
                                    data-testid={`goal-toggle-${view.goal.id}`}
                                    aria-expanded={!collapsed}
                                    aria-label={t('goals.cards.toggle')}
                                    onClick={() => setCollapsedIds((prev) => ({ ...prev, [view.goal.id]: !collapsed }))}
                                    className={`flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap py-2.5 pl-1 pr-3 text-xs font-semibold tabular-nums transition-colors ${
                                        selected
                                            ? 'opacity-80 hover:opacity-100'
                                            : 'text-[var(--app-hint)] hover:text-[var(--app-fg)]'
                                    }`}
                                >
                                    <span>{view.merged}/{view.cards.length}</span>
                                    <span aria-hidden="true" className="text-[10px]">{collapsed ? '▸' : '▾'}</span>
                                </button>
                            ) : null}
                        </div>
                        {view.cards.length > 0 ? (
                            <GoalProgressRule done={view.merged} total={view.cards.length} className="ml-8 mr-3" />
                        ) : null}
                        {canFold && !collapsed ? (
                            <div className="flex flex-col pl-5" data-testid={`goal-cards-${view.goal.id}`}>
                                {shown.map((card, index) => props.renderTask(card.task, index))}
                            </div>
                        ) : null}
                    </div>
                )
            })}
        </section>
    )
}
