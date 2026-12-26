import type { TaskGoalAsk } from '@hapi/protocol'
import type { GoalView } from '@/components/Goals/goalView'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/lib/use-translation'

export type GoalOwnerAction = { kind: 'resume' } | { kind: 'ask'; ask: TaskGoalAsk; action: 'approve' | 'dismiss' }

/**
 * Dispatch: one row per live goal above "Waiting on you". The row says what
 * the goal waits for; questions the lead put to the person sit under it with
 * approve / dismiss, so a merge or deploy request can be answered from here.
 */
export function DispatchGoals(props: {
    views: GoalView[]
    busy: boolean
    error: string | null
    onAction: (goalId: string, action: GoalOwnerAction) => void
    onOpenGoal: (goalId: string) => void
}) {
    const { t } = useTranslation()
    if (props.views.length === 0) return null
    const active = props.views.filter((view) => view.goal.status === 'active').length
    return (
        <section className="pw-section" data-testid="dispatch-goals-section">
            <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--app-rule)] pb-2.5">
                <h3 className="text-[15px] font-semibold text-[var(--app-fg)]">{t('goals.title')}</h3>
                <span className="pw-eyebrow tabular-nums text-[var(--app-hint)]">
                    {t('goals.count', { count: props.views.length })} · {t('goals.dispatch.running', { count: active })}
                </span>
            </div>
            {props.error ? <p role="alert" className="mt-2 text-[12px] text-[var(--app-accent)]">{props.error}</p> : null}
            {props.views.map((view) => (
                <div key={view.goal.id} data-goal-row={view.goal.id} className="border-b border-[var(--app-border)]">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
                        <button
                            type="button"
                            onClick={() => props.onOpenGoal(view.goal.id)}
                            className="flex min-w-0 flex-1 basis-[60%] cursor-pointer items-center gap-2.5 text-left"
                        >
                            <span
                                className={`h-1.5 w-1.5 shrink-0 rounded-full ${view.note.red ? 'bg-[var(--app-accent)]' : view.goal.status === 'active' ? 'bg-[var(--app-fg)]' : 'bg-[var(--p-grey-3)]'}`}
                                aria-hidden="true"
                            />
                            <span className="min-w-0 flex-1">
                                <span className="block truncate text-[14px] font-medium text-[var(--app-fg)]">{view.goal.title}</span>
                                <span className="mt-0.5 block truncate text-[12px] text-[var(--app-hint)]">
                                    {repoName(view.goal.workdir)} · {t(`goals.grant.${view.goal.grantLevel}`)}{view.goal.isolation === 'simple' ? ` · ${t('goals.isolation.simple')}` : ''}
                                </span>
                            </span>
                            <span className={`shrink-0 whitespace-nowrap text-[12px] font-semibold ${view.note.red ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>
                                {t(view.note.key, view.note.params)}
                            </span>
                            <span className="shrink-0 text-[12px] font-semibold tabular-nums text-[var(--app-hint)]">
                                {view.merged}/{view.cards.length}
                            </span>
                        </button>
                        {view.goal.status === 'paused' ? (
                            <Button size="sm" disabled={props.busy} onClick={() => props.onAction(view.goal.id, { kind: 'resume' })}>
                                {t('goals.action.resume')}
                            </Button>
                        ) : null}
                    </div>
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
            ))}
        </section>
    )
}

function repoName(path: string): string {
    const parts = path.replace(/\/+$/, '').split('/')
    return parts[parts.length - 1] || path
}
