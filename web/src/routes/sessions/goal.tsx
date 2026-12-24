import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from '@tanstack/react-router'
import { useQueries, useQueryClient } from '@tanstack/react-query'
import { TASK_GOAL_DONE_WHEN, type TaskGoalDoneWhen, type TaskGoalStepState } from '@hapi/protocol'
import { readableError } from '@/api/client'
import { GoalIcon } from '@/components/Goals/GoalSidebarSection'
import { buildGoalView, type GoalView } from '@/components/Goals/goalView'
import { Button } from '@/components/ui/button'
import { useTaskGoals } from '@/hooks/queries/useTaskGoals'
import { useTasks } from '@/hooks/queries/useTasks'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { useTranslation } from '@/lib/use-translation'

type Draft = { taskId?: string; title: string; prompt: string; doneWhen: TaskGoalDoneWhen; locked: boolean }
type GoalAction = 'start' | 'pause' | 'resume' | 'accept' | 'cancel'

const STATE_DOT: Record<TaskGoalStepState, string> = {
    done: 'bg-[var(--p-grey-3)]',
    running: 'bg-[var(--app-fg)] animate-pulse',
    'needs-you': 'bg-[var(--app-accent)]',
    queued: 'bg-[var(--app-fg)]',
    waiting: 'bg-[var(--p-grey-3)]',
    removed: 'bg-[var(--p-grey-3)]',
}

export default function GoalPage() {
    const { t } = useTranslation()
    const { api } = useAppContext()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { goalId } = useParams({ from: '/sessions/goals/$goalId' })
    const { goals, enabled, isLoading } = useTaskGoals(api)
    const { tasks } = useTasks(api, { includeArchived: true })
    const goal = goals.find((candidate) => candidate.id === goalId) ?? null
    const view = useMemo(
        () => goal ? buildGoalView(goal, new Map(tasks.map((task) => [task.id, task]))) : null,
        [goal, tasks]
    )

    // Prompts are not on list rows; fetch them for the cards that can still change.
    const editable = view ? view.steps.filter((step) => step.step.startedAt === null && step.task) : []
    const details = useQueries({
        queries: editable.map((step) => ({
            queryKey: queryKeys.task(step.step.taskId),
            queryFn: async () => {
                if (!api) throw new Error('API unavailable')
                return await api.getTask(step.step.taskId)
            },
            enabled: Boolean(api)
        }))
    })
    const prompts = new Map(details.flatMap((detail) => detail.data ? [[detail.data.task.id, detail.data.task.prompt] as const] : []))
    const promptsReady = details.every((detail) => detail.data !== undefined)

    // The editable list as the hub has it now; edits are compared to the copy they started from.
    const promptsKey = [...prompts.entries()].map((entry) => entry.join('\u0000')).join('\n')
    const fresh = useMemo(() => {
        if (!view || !promptsReady) return null
        return JSON.stringify(view.steps.filter((step) => step.task).map((step): Draft => ({
            taskId: step.step.taskId,
            title: step.task!.title,
            prompt: prompts.get(step.step.taskId) ?? '',
            doneWhen: step.step.doneWhen,
            locked: step.step.startedAt !== null
        })))
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [view, promptsReady, promptsKey])
    const [drafts, setDrafts] = useState<Draft[] | null>(null)
    const [baseline, setBaseline] = useState<string | null>(null)
    const [editing, setEditing] = useState(false)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const dirty = drafts !== null && baseline !== null && JSON.stringify(drafts) !== baseline

    useEffect(() => {
        if (!fresh || dirty || fresh === baseline) return
        setDrafts(JSON.parse(fresh) as Draft[])
        setBaseline(fresh)
    }, [fresh, dirty, baseline])

    const refresh = async () => {
        if (!goal) return
        await queryClient.invalidateQueries({ queryKey: queryKeys.taskGoals(goal.workspaceUserId) })
        await queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
    }

    const run = async (work: () => Promise<unknown>) => {
        setBusy(true)
        setError(null)
        try {
            await work()
            await refresh()
        } catch (cause) {
            setError(readableError(cause))
        } finally {
            setBusy(false)
        }
    }

    if (!enabled || (!isLoading && !goal)) {
        return <div className="px-6 py-10 text-[14px] text-[var(--app-hint)]">{t('goals.notFound')}</div>
    }
    if (!goal || !view) return null

    const live = goal.status !== 'done' && goal.status !== 'cancelled'
    // A draft is edited in place; a running goal's waiting cards open for editing on request.
    const editMode = live && (goal.status === 'draft' || editing)
    const hasUnstarted = view.steps.some((step) => step.task && step.step.startedAt === null)
    const act = (action: GoalAction) => run(async () => {
        if (action === 'cancel' && !window.confirm(t('goals.confirmCancel'))) return
        await api!.taskGoalAction(goal.id, action)
    })
    const save = () => run(async () => {
        if (!drafts) return
        await api!.updateTaskGoal(goal.id, {
            steps: drafts.map((draft) => ({ taskId: draft.taskId, title: draft.title.trim(), prompt: draft.prompt.trim(), doneWhen: draft.doneWhen }))
        })
        setBaseline(null)
        setEditing(false)
    })
    const update = (index: number, patch: Partial<Draft>) =>
        setDrafts((current) => current?.map((draft, i) => i === index ? { ...draft, ...patch } : draft) ?? current)
    const move = (index: number, delta: number) => setDrafts((current) => {
        if (!current) return current
        const next = [...current]
        const target = index + delta
        if (target < 0 || target >= next.length || next[target]!.locked || next[index]!.locked) return current
        ;[next[index], next[target]] = [next[target]!, next[index]!]
        return next
    })

    return (
        <div className="app-scroll-y h-full">
            <div className="mx-auto w-full max-w-content px-4 pb-16 pt-4 sm:px-8">
                <Link to="/sessions" {...PRESERVE_SESSION_SIDEBAR_SCROLL} className="mb-3 inline-flex text-[13px] font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)] split:hidden">
                    ← {t('goals.title')}
                </Link>
                <p className={`pw-eyebrow flex items-center gap-1.5 ${view.note.red ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>
                    <GoalIcon className="h-3 w-3" />
                    {t(view.note.key, view.note.params)}
                </p>
                <h1 className="pw-title mt-1">{goal.title}</h1>
                <p className="mt-1 text-[13px] text-[var(--app-hint)]">
                    {t('goals.progress', { done: view.progress.done, total: view.progress.total })}
                    {goal.pauseReason ? ` · ${goal.pauseReason}` : ''}
                </p>

                <div className="mt-4 flex flex-wrap items-center gap-2">
                    {goal.status === 'draft' ? (
                        <>
                            <Button size="sm" disabled={busy || dirty} onClick={() => void act('start')}>{t('goals.action.start')}</Button>
                            <button type="button" disabled={busy} className="px-2 text-[13px] font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                                onClick={() => void run(async () => {
                                    await api!.deleteTaskGoal(goal.id)
                                    void navigate({ to: '/sessions' })
                                })}>
                                {t('goals.action.delete')}
                            </button>
                        </>
                    ) : null}
                    {goal.status === 'active' ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void act('pause')}>{t('goals.action.pause')}</Button> : null}
                    {goal.status === 'paused' ? <Button size="sm" disabled={busy} onClick={() => void act('resume')}>{t('goals.action.resume')}</Button> : null}
                    {goal.status === 'review' ? <Button size="sm" disabled={busy} onClick={() => void act('accept')}>{t('goals.action.accept')}</Button> : null}
                    {goal.status !== 'draft' && live ? (
                        <button type="button" disabled={busy} onClick={() => void act('cancel')} className="px-2 text-[13px] font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]">
                            {t('goals.action.cancel')}
                        </button>
                    ) : null}
                </div>
                {error ? <p role="alert" className="mt-2 text-[13px] text-[var(--app-accent)]">{error}</p> : null}

                <GoalRuler view={view} />

                <h2 className="pw-eyebrow mt-8 flex justify-between border-b border-[var(--app-border)] pb-2 text-[var(--app-hint)]">
                    <span>{t('goals.section.cards')}</span>
                    <span>{t('goals.section.rule')}</span>
                </h2>
                <div className="flex flex-col">
                    {view.steps.map((step) => {
                        if (!step.task) return null
                        const draftIndex = drafts?.findIndex((draft) => draft.taskId === step.step.taskId) ?? -1
                        const draft = draftIndex >= 0 ? drafts![draftIndex] : null
                        if (editMode && draft && !draft.locked) return null
                        return (
                            <div key={step.step.taskId} className="grid grid-cols-[20px_10px_1fr] items-start gap-x-2.5 border-b border-[var(--app-border)] py-3 sm:grid-cols-[24px_12px_1fr_auto]">
                                <span className="pt-0.5 text-xs font-semibold tabular-nums text-[var(--app-hint)]">{step.number}</span>
                                <span className={`mt-[7px] h-1.5 w-1.5 rounded-full ${STATE_DOT[step.state]}`} aria-hidden="true" />
                                <div className="min-w-0">
                                    {step.task.currentSessionId ? (
                                        <Link to="/sessions/$sessionId" params={{ sessionId: step.task.currentSessionId }} {...PRESERVE_SESSION_SIDEBAR_SCROLL}
                                            className={`text-[15px] hover:underline ${step.state === 'removed' ? 'text-[var(--app-hint)] line-through' : 'text-[var(--app-fg)]'}`}>
                                            {step.task.title}
                                        </Link>
                                    ) : (
                                        <span className="text-[15px] text-[var(--app-fg)]">{step.task.title}</span>
                                    )}
                                    <p className="mt-0.5 text-[13px] text-[var(--app-hint)]">{t(`goals.doneWhen.${step.step.doneWhen}`)}</p>
                                </div>
                                <span className={`col-start-3 text-xs font-semibold sm:col-start-auto ${step.state === 'needs-you' ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>
                                    {t(`goals.step.${step.state}`)}
                                </span>
                            </div>
                        )
                    })}
                    {editMode && drafts ? drafts.map((draft, index) => draft.locked ? null : (
                        <div key={draft.taskId ?? `new-${index}`} className="grid grid-cols-[20px_1fr] items-start gap-x-2.5 border-b border-[var(--app-border)] py-3 sm:grid-cols-[24px_1fr_auto]">
                            <span className="pt-1 text-xs font-semibold tabular-nums text-[var(--app-hint)]">{index + 1}</span>
                            <div className="flex min-w-0 flex-col gap-1.5">
                                <input
                                    aria-label={t('goals.edit.title')}
                                    value={draft.title}
                                    onChange={(event) => update(index, { title: event.target.value })}
                                    className="w-full border-0 border-b border-[var(--app-border)] bg-transparent py-1 text-[15px] text-[var(--app-fg)] focus:border-[var(--app-fg)] focus:outline-none"
                                />
                                <textarea
                                    aria-label={t('goals.edit.prompt')}
                                    value={draft.prompt}
                                    rows={3}
                                    onChange={(event) => update(index, { prompt: event.target.value })}
                                    className="w-full resize-y border-0 border-b border-[var(--app-border)] bg-transparent py-1 text-[13px] text-[var(--app-hint)] focus:border-[var(--app-fg)] focus:text-[var(--app-fg)] focus:outline-none"
                                />
                                <select
                                    aria-label={t('goals.doneWhen.merged')}
                                    value={draft.doneWhen}
                                    onChange={(event) => update(index, { doneWhen: event.target.value as TaskGoalDoneWhen })}
                                    className="w-fit border-0 border-b border-[var(--app-fg)] bg-transparent py-0.5 text-[13px] text-[var(--app-fg)] focus:outline-none"
                                >
                                    {TASK_GOAL_DONE_WHEN.map((value) => <option key={value} value={value}>{t(`goals.doneWhen.${value}`)}</option>)}
                                </select>
                            </div>
                            <div className="col-start-2 flex gap-1 sm:col-start-auto">
                                <IconButton label={t('goals.action.moveUp')} disabled={index === 0 || drafts[index - 1]!.locked} onClick={() => move(index, -1)}>↑</IconButton>
                                <IconButton label={t('goals.action.moveDown')} disabled={index === drafts.length - 1} onClick={() => move(index, 1)}>↓</IconButton>
                                <IconButton label={t('goals.action.remove')} disabled={drafts.length === 1} onClick={() => setDrafts(drafts.filter((_, i) => i !== index))}>×</IconButton>
                            </div>
                        </div>
                    )) : null}
                </div>

                {live && !editMode && hasUnstarted ? (
                    <div className="mt-4">
                        <Button size="sm" variant="outline" disabled={busy || !drafts} onClick={() => setEditing(true)}>{t('goals.action.edit')}</Button>
                    </div>
                ) : null}
                {editMode && drafts ? (
                    <div className="mt-4 flex flex-wrap items-center gap-2">
                        <Button size="sm" variant="outline" disabled={busy}
                            onClick={() => setDrafts([...drafts, { title: t('goals.newCard'), prompt: t('goals.newCard'), doneWhen: 'merged', locked: false }])}>
                            {t('goals.action.addCard')}
                        </Button>
                        {dirty ? (
                            <>
                                <Button size="sm" disabled={busy || drafts.some((draft) => !draft.title.trim() || !draft.prompt.trim())} onClick={() => void save()}>
                                    {t('goals.action.save')}
                                </Button>
                                <span className="text-xs font-semibold text-[var(--app-hint)]">{t('goals.edit.unsaved')}</span>
                            </>
                        ) : null}
                    </div>
                ) : null}
            </div>
        </div>
    )
}

function IconButton(props: { label: string; disabled?: boolean; onClick: () => void; children: string }) {
    return (
        <button
            type="button"
            title={props.label}
            aria-label={props.label}
            disabled={props.disabled}
            onClick={props.onClick}
            className="inline-flex h-7 w-7 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors duration-300 hover:bg-[var(--app-fg)] hover:text-[var(--app-bg)] disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-[var(--app-hint)]"
        >
            {props.children}
        </button>
    )
}

/** Baseline with one tick per card: done ticks filled, the current one ringed (red when it waits on the person). */
function GoalRuler(props: { view: GoalView }) {
    const { steps, current, goal } = props.view
    const n = steps.length
    if (n === 0) return null
    const currentIndex = current ? steps.indexOf(current) : n - 1
    const fill = goal.status === 'draft' || n === 1 ? 0 : (Math.max(0, currentIndex) / (n - 1)) * 100
    const hot = goal.status === 'paused' || current?.state === 'needs-you'
    return (
        <div className="relative mx-2 mt-7 h-10" aria-hidden="true">
            <div className="absolute inset-x-0 top-[10px] h-px bg-[var(--app-border)]" />
            <div className="absolute left-0 top-[9px] h-[3px] bg-[var(--app-fg)] transition-[width] duration-[var(--dur)]" style={{ width: `${props.view.progress.done > 0 ? fill : 0}%` }} />
            {steps.map((step, index) => {
                const left = n === 1 ? 50 : (index / (n - 1)) * 100
                const isCurrent = step === current && goal.status !== 'draft'
                const ring = step.state === 'done'
                    ? 'border-[var(--app-fg)] bg-[var(--app-fg)]'
                    : isCurrent
                        ? hot ? 'border-2 border-[var(--app-accent)] bg-[var(--app-bg)]' : 'border-2 border-[var(--app-fg)] bg-[var(--app-bg)]'
                        : 'border-[var(--p-grey-3)] bg-[var(--app-bg)]'
                return (
                    <div key={step.step.taskId} className="absolute top-1 flex -translate-x-1/2 flex-col items-center gap-1.5" style={{ left: `${left}%` }}>
                        <span className={`h-[13px] w-[13px] rounded-full border ${ring}`} />
                        <span className={`text-[11px] font-semibold tabular-nums ${isCurrent && hot ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>{step.number}</span>
                    </div>
                )
            })}
        </div>
    )
}
