import { useState, type ReactNode } from 'react'
import type { TaskSummary } from '@hapi/protocol'
import { GoalIcon } from '@/components/Goals/GoalSidebarSection'
import { nextAfter, type GoalStepView, type GoalView } from '@/components/Goals/goalView'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/lib/use-translation'

export type GoalAction = 'start' | 'pause' | 'resume' | 'accept'

const SEGMENT: Record<GoalStepView['state'], string> = {
    done: 'bg-[var(--app-fg)]',
    running: 'bg-[var(--app-fg)] opacity-35',
    'needs-you': 'bg-[var(--app-accent)]',
    queued: 'bg-[var(--app-fg)] opacity-35',
    waiting: 'bg-[var(--app-border)]',
    removed: 'bg-[var(--app-border)] opacity-40',
}

const DOT: Record<GoalStepView['state'], string> = {
    done: 'bg-[var(--p-grey-3)]',
    running: 'bg-[var(--app-fg)] animate-pulse',
    'needs-you': 'bg-[var(--app-accent)]',
    queued: 'bg-[var(--app-fg)]',
    waiting: 'bg-[var(--p-grey-3)]',
    removed: 'bg-[var(--p-grey-3)]',
}

function Segments(props: { view: GoalView }) {
    return (
        <span className="flex shrink-0 gap-[3px]" aria-hidden="true">
            {props.view.steps.map((step) => (
                <span key={step.step.taskId} className={`h-[3px] w-3 sm:w-4 ${SEGMENT[step.state]}`} />
            ))}
        </span>
    )
}

/**
 * Dispatch: one row per live goal above "Waiting on you". The row carries the
 * action the goal waits for (merge, accept, resume, start, accept the goal);
 * opened, it lists every card with the same action on the one in front.
 */
export function DispatchGoals(props: {
    views: GoalView[]
    busy: boolean
    error: string | null
    /** Merge / accept / open buttons for a card waiting on the person (the inbox's own). */
    renderCardActions: (task: TaskSummary) => ReactNode
    onAction: (goalId: string, action: GoalAction) => void
    onOpenGoal: (goalId: string) => void
}) {
    const { t } = useTranslation()
    const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set())
    if (props.views.length === 0) return null
    const running = props.views.filter((view) => view.goal.status === 'active').length
    const toggle = (id: string) => setOpenIds((current) => {
        const next = new Set(current)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
    })

    const goalActions = (view: GoalView): ReactNode => {
        const { goal, current } = view
        if (goal.status === 'draft') {
            return <Button size="sm" onClick={() => props.onOpenGoal(goal.id)}>{t('goals.action.viewDraft')}</Button>
        }
        if (goal.status === 'review') {
            return <Button size="sm" disabled={props.busy} onClick={() => props.onAction(goal.id, 'accept')}>{t('goals.action.accept')}</Button>
        }
        if (goal.status === 'paused') {
            return (
                <>
                    <Button size="sm" disabled={props.busy} onClick={() => props.onAction(goal.id, 'resume')}>{t('goals.action.resume')}</Button>
                    {current?.task && current.state === 'needs-you' ? props.renderCardActions(current.task) : null}
                </>
            )
        }
        return current?.task && current.state === 'needs-you' ? props.renderCardActions(current.task) : null
    }

    return (
        <section className="pw-section" data-testid="dispatch-goals-section">
            <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--app-rule)] pb-2.5">
                <h3 className="text-[15px] font-semibold text-[var(--app-fg)]">{t('goals.title')}</h3>
                <span className="pw-eyebrow tabular-nums text-[var(--app-hint)]">
                    {t('goals.count', { count: props.views.length })} · {t('goals.dispatch.running', { count: running })}
                </span>
            </div>
            {props.error ? <p role="alert" className="mt-2 text-[12px] text-[var(--app-accent)]">{props.error}</p> : null}
            {props.views.map((view) => {
                const open = openIds.has(view.goal.id)
                const then = view.current && view.current.state === 'needs-you' ? nextAfter(view, view.current) : null
                const actions = goalActions(view)
                return (
                    <div key={view.goal.id} data-goal-row={view.goal.id} className="border-b border-[var(--app-border)]">
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
                            <button
                                type="button"
                                onClick={() => toggle(view.goal.id)}
                                aria-expanded={open}
                                className="flex min-w-0 flex-1 basis-[60%] cursor-pointer items-center gap-2.5 text-left"
                            >
                                <span className="w-3 shrink-0 text-center font-semibold text-[var(--app-hint)]" aria-hidden="true">{open ? '−' : '+'}</span>
                                <span className="min-w-0 flex-1">
                                    <span className="block truncate text-[14px] font-medium text-[var(--app-fg)]">{view.goal.title}</span>
                                    <span className="mt-0.5 block truncate text-[12px] text-[var(--app-hint)]">
                                        {repoName(view.goal.workdir)}
                                        {then ? <> · <span className="font-semibold">{t(then.key, then.params)}</span></> : null}
                                        {view.goal.pauseReason ? <> · <span className="text-[var(--app-accent)]">{view.goal.pauseReason}</span></> : null}
                                    </span>
                                </span>
                                <Segments view={view} />
                                <span className={`hidden shrink-0 whitespace-nowrap text-[12px] font-semibold sm:inline ${view.note.red ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>
                                    {t(view.note.key, view.note.params)}
                                </span>
                                <span className="shrink-0 text-[12px] font-semibold tabular-nums text-[var(--app-hint)]">
                                    {view.progress.done}/{view.progress.total}
                                </span>
                            </button>
                            {!open && actions ? <div className="ml-5 flex shrink-0 items-center gap-1.5 sm:ml-0">{actions}</div> : null}
                        </div>
                        {open ? (
                            <div className="pb-3 pl-6">
                                {view.steps.map((step) => {
                                    const isFront = step === view.current && step.state === 'needs-you' && step.task
                                    return (
                                        <div key={step.step.taskId} className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 border-t border-[var(--app-border)] py-2 text-[13.5px]">
                                            <span className="w-4 text-[12px] font-semibold tabular-nums text-[var(--app-hint)]">{step.number}</span>
                                            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT[step.state]}`} aria-hidden="true" />
                                            <span className={`min-w-0 flex-1 truncate ${step.state === 'removed' ? 'text-[var(--app-hint)] line-through' : 'text-[var(--app-fg)]'}`}>
                                                {step.task?.title ?? '—'}
                                            </span>
                                            <span className={`text-[12px] font-semibold ${step.state === 'needs-you' ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>
                                                {t(`goals.step.${step.state}`)}
                                            </span>
                                            {isFront ? <div className="flex items-center gap-1.5">{props.renderCardActions(step.task!)}</div> : null}
                                        </div>
                                    )
                                })}
                                <div className="flex flex-wrap items-center gap-2 border-t border-[var(--app-border)] pt-2.5">
                                    {view.goal.status === 'active' ? <Button size="sm" variant="outline" disabled={props.busy} onClick={() => props.onAction(view.goal.id, 'pause')}>{t('goals.action.pause')}</Button> : null}
                                    {view.goal.status === 'paused' ? <Button size="sm" disabled={props.busy} onClick={() => props.onAction(view.goal.id, 'resume')}>{t('goals.action.resume')}</Button> : null}
                                    {view.goal.status === 'draft' ? <Button size="sm" disabled={props.busy} onClick={() => props.onAction(view.goal.id, 'start')}>{t('goals.action.start')}</Button> : null}
                                    {view.goal.status === 'review' ? <Button size="sm" disabled={props.busy} onClick={() => props.onAction(view.goal.id, 'accept')}>{t('goals.action.accept')}</Button> : null}
                                    <button type="button" onClick={() => props.onOpenGoal(view.goal.id)} className="px-2 text-[13px] font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]">
                                        {t('goals.action.openGoal')}
                                    </button>
                                </div>
                            </div>
                        ) : null}
                    </div>
                )
            })}
        </section>
    )
}

function repoName(path: string): string {
    const parts = path.replace(/\/+$/, '').split('/')
    return parts[parts.length - 1] || path
}
