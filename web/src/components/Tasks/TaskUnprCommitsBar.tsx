import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { TaskSummary } from '@hapi/protocol'
import { readableError, type ApiClient } from '@/api/client'
import { useTaskWorktreeCommits } from '@/hooks/queries/useTasks'
import { queryKeys } from '@/lib/query-keys'
import { useTranslation } from '@/lib/use-translation'

export function TaskUnprCommitsBar(props: {
    api: ApiClient
    task: TaskSummary
}) {
    const { api, task } = props
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const [openingPr, setOpeningPr] = useState(false)
    const [openPrError, setOpenPrError] = useState<string | null>(null)
    const [openPrNotice, setOpenPrNotice] = useState<{ taskId: string; text: string } | null>(null)

    useEffect(() => {
        setOpeningPr(false)
        setOpenPrError(null)
        setOpenPrNotice(null)
    }, [task.id])

    const hasOpenPull = task.pullRequest?.state === 'open'
    const isAutoReviewing = task.autoReviewSummary?.pending === true
    const shouldCheck = task.isolation === 'worktree'
        && task.archivedAt === null
        && task.column === 'review'
        && !hasOpenPull
        && !isAutoReviewing

    const { commits } = useTaskWorktreeCommits(api, task.id, shouldCheck)
    const hasUnprCommits = Boolean(shouldCheck && commits?.hasCommitsAhead === true && commits.aheadCount > 0)
    const activeNotice = openPrNotice && openPrNotice.taskId === task.id ? openPrNotice : null

    const handleOpenPullRequest = async () => {
        if (openingPr) return
        setOpeningPr(true)
        setOpenPrError(null)
        setOpenPrNotice(null)
        try {
            const result = await api.openTaskPullRequest(task.id)
            setOpenPrNotice({
                taskId: task.id,
                text: t('handoff.unprCommits.opened', { number: result.pullRequest.number })
            })
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.tasks }),
                queryClient.invalidateQueries({ queryKey: queryKeys.task(task.id) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.taskHandoffs(task.id) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.taskWorktreeCommits(task.id) })
            ])
        } catch (error) {
            setOpenPrError(readableError(error))
        } finally {
            setOpeningPr(false)
        }
    }

    if (!hasUnprCommits && !activeNotice) {
        return null
    }

    const branchLabel = commits?.branch ?? task.branch

    return (
        <>
            {hasUnprCommits && commits ? (
                <section
                    aria-label={t('handoff.unprCommits.ariaLabel')}
                    data-testid="task-handoff-unpr-commits-bar"
                    className="border-b border-[var(--app-rule)] bg-[var(--app-bg)]"
                >
                    <div className="mx-auto flex w-full max-w-content flex-col gap-1.5 px-4 py-2 text-xs sm:px-6">
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
                            {branchLabel ? (
                                <span className="max-w-[16rem] truncate font-mono font-semibold text-[var(--app-fg)]">
                                    {branchLabel}
                                </span>
                            ) : null}
                            <span className="text-[var(--app-fg)]">
                                {t('handoff.unprCommits.summary', { count: commits.aheadCount })}
                            </span>
                            {commits.dirty ? (
                                <span
                                    data-testid="task-handoff-unpr-dirty-hint"
                                    className="text-[var(--app-hint)]"
                                >
                                    · {t('handoff.unprCommits.dirtyHint')}
                                </span>
                            ) : null}
                            <button
                                type="button"
                                data-testid="task-handoff-open-pr-button"
                                disabled={openingPr}
                                onClick={() => void handleOpenPullRequest()}
                                className="pw-sweep ml-auto shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-fg)] bg-[var(--app-fg)] px-3.5 py-1 text-xs font-semibold text-[var(--app-bg)] disabled:opacity-50"
                            >
                                {openingPr ? t('handoff.unprCommits.opening') : t('handoff.unprCommits.openPr')}
                            </button>
                        </div>
                        {openPrError ? (
                            <p role="alert" className="text-xs text-[var(--app-accent)]">
                                {openPrError}
                            </p>
                        ) : null}
                    </div>
                </section>
            ) : null}

            {activeNotice ? (
                <section
                    aria-label={t('handoff.title')}
                    data-testid="task-handoff-open-pr-notice"
                    className="border-b border-[var(--app-border)] bg-[var(--app-subtle-bg)]"
                >
                    <div className="mx-auto flex w-full max-w-content items-center justify-between gap-2 px-4 py-1.5 text-xs sm:px-6">
                        <span role="status" className="text-[var(--app-fg)]">
                            {activeNotice.text}
                        </span>
                        <button
                            type="button"
                            onClick={() => setOpenPrNotice(null)}
                            className="shrink-0 cursor-pointer text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                        >
                            {t('button.dismiss')}
                        </button>
                    </div>
                </section>
            ) : null}
        </>
    )
}
