import * as Popover from '@radix-ui/react-popover'
import { useEffect, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
    getTaskKind,
    type AcceptTaskHandoffResponse,
    type AutoSavedMemorySummary,
    type MergeTaskPullRequestResponse,
    type TaskAutoReview,
    type TaskHandoff,
    type TaskHandoffEvidence,
    type TaskSummary
} from '@hapi/protocol'
import { ApiError, readableError, type ApiClient } from '@/api/client'
import { DiffBreakdownSummary } from '@/components/DiffBreakdownSummary'
import { MarkCorrectionDialog, type MarkCorrectionRequest } from '@/components/AssistantChat/MarkCorrectionDialog'
import { ZoomableLightbox } from '@/components/ZoomableLightbox'
import { useTaskGoals } from '@/hooks/queries/useTaskGoals'
import { useTasks } from '@/hooks/queries/useTasks'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { TaskUnprCommitsBar } from './TaskUnprCommitsBar'
import { queryKeys } from '@/lib/query-keys'
import { useOptionalToast } from '@/lib/toast-context'
import { useFue } from '@/lib/use-fue'
import { useTranslation } from '@/lib/use-translation'

/**
 * Unified task review & handoff banner shown directly under the session header
 * for all users whenever the session's task is waiting for review:
 * - structured handoff card, open PR, or automatic review;
 * - worktree tasks that entered `review` without a submitted handoff/PR (formal
 *   binary approve vs. send-back strip);
 * - ordinary `simple` (non-worktree) tasks without a handoff/PR/auto-review
 *   (lightweight wrap-up strip without approval jargon or send-back).
 *
 * Keeps non-archiving secondary actions tucked behind the `▾` menu, and keeps
 * post-closure notices (undo archive / finish dirty worktree / deploy status)
 * visible even after auto-archive completes.
 */
type ClosureNoticePayload = {
    text: string
    isError: boolean
    showDeployLink?: boolean
    showMarkDone?: boolean
    showUndoArchive?: boolean
    dirtyWorktree?: {
        changedFiles: number
        branch?: string
    }
}

type PostMergeNotice = ClosureNoticePayload & {
    taskId: string
}

type PostRejectPrompt = {
    taskId: string
    reason: string
    autoSavedMemory?: AutoSavedMemorySummary | null
    memoryUndone?: boolean
    undoingMemory?: boolean
    undoError?: string | null
}

type SecondaryAction = {
    key: string
    label: string
    onClick: () => void
}

type TranslateFn = (key: string, params?: Record<string, string | number>) => string

function buildAcceptClosureNotice(
    result: AcceptTaskHandoffResponse | undefined,
    isConversation: boolean,
    hasOpenPull: boolean,
    pullNumber: number | undefined,
    branch: string | undefined,
    t: TranslateFn,
    isLightweightWrapUp = false
): ClosureNoticePayload | null {
    if (hasOpenPull && pullNumber !== undefined) {
        return { text: t('handoff.acceptedOpenPullNotice', { number: pullNumber }), isError: false }
    }
    if (isConversation) {
        return { text: t('handoff.acceptedConversationNotice'), isError: false, showMarkDone: true }
    }
    if (result?.archiveSkipped?.reason === 'dirty') {
        return {
            text: t('handoff.dirtyArchiveSkipped', { count: result.archiveSkipped.changedFiles }),
            isError: false,
            dirtyWorktree: { changedFiles: result.archiveSkipped.changedFiles, branch }
        }
    }
    if (result?.autoArchived) {
        return {
            text: t(isLightweightWrapUp ? 'handoff.finishedAndArchivedNotice' : 'handoff.acceptedAndArchivedNotice'),
            isError: false,
            showUndoArchive: true
        }
    }
    return null
}

function buildMergeClosureNotice(
    result: MergeTaskPullRequestResponse | undefined,
    deploy: boolean,
    isConversation: boolean,
    branch: string | undefined,
    t: TranslateFn
): ClosureNoticePayload | null {
    const dirty = result?.archiveSkipped?.reason === 'dirty' ? result.archiveSkipped : null
    const autoArchived = result?.autoArchived === true
    if (deploy && result?.deploy) {
        const started = result.deploy.started
        const queued = result.deploy.queued === true
        const deployMessage = result.deploy.message ?? ''
        const deployError = result.deploy.error ?? ''
        if (started) {
            if (dirty) {
                return {
                    text: t('handoff.dirtyArchiveSkippedDeployStarted', { count: dirty.changedFiles }),
                    isError: false,
                    showDeployLink: true,
                    dirtyWorktree: { changedFiles: dirty.changedFiles, branch }
                }
            }
            if (autoArchived) {
                return {
                    text: t('handoff.mergedArchivedDeployStarted'),
                    isError: false,
                    showDeployLink: true,
                    showUndoArchive: true
                }
            }
            return {
                text: t('handoff.deployStarted'),
                isError: false,
                showDeployLink: true,
                showMarkDone: isConversation
            }
        }
        if (queued) {
            if (dirty) {
                return {
                    text: t('handoff.dirtyArchiveSkippedDeployQueued', { count: dirty.changedFiles, message: deployMessage }),
                    isError: false,
                    showDeployLink: true,
                    dirtyWorktree: { changedFiles: dirty.changedFiles, branch }
                }
            }
            if (autoArchived) {
                return {
                    text: t('handoff.mergedArchivedDeployQueued', { message: deployMessage }),
                    isError: false,
                    showDeployLink: true,
                    showUndoArchive: true
                }
            }
            return {
                text: t('handoff.deployQueued', { message: deployMessage }),
                isError: false,
                showDeployLink: true,
                showMarkDone: isConversation
            }
        }
        if (dirty) {
            return {
                text: t('handoff.dirtyArchiveSkippedDeploySkipped', { count: dirty.changedFiles, error: deployError }),
                isError: true,
                showDeployLink: true,
                dirtyWorktree: { changedFiles: dirty.changedFiles, branch }
            }
        }
        if (autoArchived) {
            return {
                text: t('handoff.mergedArchivedDeploySkipped', { error: deployError }),
                isError: true,
                showDeployLink: true,
                showUndoArchive: true
            }
        }
        return {
            text: t('handoff.deploySkipped', { error: deployError }),
            isError: true,
            showDeployLink: true,
            showMarkDone: isConversation
        }
    }
    if (isConversation) {
        return { text: t('handoff.mergedConversationNotice'), isError: false, showMarkDone: true }
    }
    if (dirty) {
        return {
            text: t('handoff.dirtyArchiveSkipped', { count: dirty.changedFiles }),
            isError: false,
            dirtyWorktree: { changedFiles: dirty.changedFiles, branch }
        }
    }
    if (autoArchived) {
        return {
            text: t('handoff.acceptedAndArchivedNotice'),
            isError: false,
            showUndoArchive: true
        }
    }
    return null
}

export function TaskHandoffBanner(props: {
    api: ApiClient | null
    sessionId: string
    onOpenDeploys?: () => void
    /** Accepted, sent back or merged, with nothing left to answer here. */
    onSettled?: () => void
}) {
    const { api, sessionId, onOpenDeploys } = props
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const { activeUser } = useActiveWorkspaceUser(api)
    const { tasks } = useTasks(api, { includeArchived: true })
    const { goals } = useTaskGoals(api && typeof api.getTaskGoals === 'function' ? api : null)
    const correctionFue = useFue('mark-correction')
    const [postMergeNotice, setPostMergeNotice] = useState<PostMergeNotice | null>(null)
    const [markingDone, setMarkingDone] = useState(false)
    const [undoingArchive, setUndoingArchive] = useState(false)
    const [finishingWorktree, setFinishingWorktree] = useState(false)
    const [postRejectPrompt, setPostRejectPrompt] = useState<PostRejectPrompt | null>(null)
    const [correctionRequest, setCorrectionRequest] = useState<MarkCorrectionRequest | null>(null)

    useEffect(() => {
        setPostMergeNotice(null)
        setPostRejectPrompt(null)
        setCorrectionRequest(null)
        setMarkingDone(false)
        setUndoingArchive(false)
        setFinishingWorktree(false)
    }, [sessionId])

    const task = useMemo(
        () => tasks.find((row) => row.currentSessionId === sessionId) ?? null,
        [tasks, sessionId]
    )
    const isGoalLead = Boolean(
        task && (task.isGoalLead === true || goals.some((goal) => goal.leadTaskId === task.id))
    )

    // Goal lead conversations have their own header and finish/reopen flow and
    // must never show ordinary task review / handoff closure actions.
    if (!api || !task || isGoalLead) {
        return null
    }

    const canSaveCorrection = Boolean(activeUser?.id)

    const openCorrection = (text: string, options?: { preferRuleUpgrade?: boolean }) => {
        if (!canSaveCorrection) return
        setPostRejectPrompt(null)
        correctionFue.engage()
        setCorrectionRequest({ text, ...(options?.preferRuleUpgrade ? { preferRuleUpgrade: true } : {}) })
    }

    const handleUndoRejectMemory = async () => {
        const memoryId = postRejectPrompt?.autoSavedMemory?.id
        if (!memoryId || postRejectPrompt?.undoingMemory) return
        setPostRejectPrompt((prev) => (prev ? { ...prev, undoingMemory: true, undoError: null } : prev))
        try {
            await api.deleteAssistantMemory(memoryId)
            setPostRejectPrompt((prev) => (prev ? { ...prev, undoingMemory: false, memoryUndone: true } : prev))
            if (activeUser?.id) {
                await queryClient.invalidateQueries({ queryKey: queryKeys.assistantMemories(activeUser.id) })
            }
        } catch (error) {
            setPostRejectPrompt((prev) => (prev ? { ...prev, undoingMemory: false, undoError: readableError(error) } : prev))
        }
    }

    const handleUndoArchive = () => {
        setUndoingArchive(true)
        void api.unarchiveTask(task.id)
            .then(async () => {
                setPostMergeNotice(null)
                await queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
            })
            .catch((error) => {
                setPostMergeNotice({
                    taskId: task.id,
                    text: readableError(error),
                    isError: true
                })
            })
            .finally(() => setUndoingArchive(false))
    }

    const handleFinishDirtyWorktree = (branch?: string) => {
        setFinishingWorktree(true)
        void api.finishTaskWorktree(task.id, {
            reason: 'dirty',
            branch
        })
            .then(async () => {
                setPostMergeNotice(null)
                await queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
            })
            .catch((error) => {
                setPostMergeNotice({
                    taskId: task.id,
                    text: readableError(error),
                    isError: true
                })
            })
            .finally(() => setFinishingWorktree(false))
    }

    const activeMergeNotice = postMergeNotice && postMergeNotice.taskId === task.id ? postMergeNotice : null
    const activeRejectPrompt = canSaveCorrection && postRejectPrompt && postRejectPrompt.taskId === task.id ? postRejectPrompt : null
    const hasActivePostNotice = Boolean(
        activeMergeNotice
        || activeRejectPrompt
        || (canSaveCorrection && correctionRequest)
    )

    const correctionDialog = canSaveCorrection && activeUser ? (
        <MarkCorrectionDialog
            api={api}
            workspaceUserId={activeUser.id}
            sessionId={sessionId}
            request={correctionRequest}
            fueStatus={correctionFue.status}
            onDismissFue={correctionFue.dismiss}
            onClose={() => setCorrectionRequest(null)}
        />
    ) : null

    const hasOpenPull = task.pullRequest?.state === 'open'
    const isAutoReviewing = task.autoReviewSummary?.pending === true
    const handoffDecision = task.handoffSummary?.decision ?? null
    // Conversation cards return to `review` after merge/accept, and any card
    // may return to `review` after a rejection or a direct follow-up message
    // (`superseded`) if the agent pauses without submitting a new handoff. Once
    // this round's deliverable is decided or superseded and no open PR or
    // automatic review is active, collapse the full handoff card into the slim
    // notice bar until fresh work arrives.
    const deliverableSettled = !hasOpenPull
        && !isAutoReviewing
        && (
            handoffDecision !== null
            || (task.handoffSummary == null && task.pullRequest !== null && task.pullRequest.state !== 'open')
        )

    if (task.archivedAt !== null || task.column !== 'review' || deliverableSettled) {
        return (
            <>
                <TaskUnprCommitsBar api={api} task={task} />
                {hasActivePostNotice ? (
                    <>
                        {activeMergeNotice ? (
                    <section
                        aria-label={t('handoff.title')}
                        data-testid="task-handoff-merge-notice"
                        className="border-b border-[var(--app-rule)] bg-[var(--app-bg)]"
                    >
                        <div className="mx-auto flex w-full max-w-content flex-wrap items-center gap-2.5 px-4 py-2 text-xs sm:px-6">
                            <span
                                role={activeMergeNotice.isError ? 'alert' : 'status'}
                                className={activeMergeNotice.isError ? 'font-medium text-[var(--app-accent)]' : 'text-[var(--app-fg)]'}
                            >
                                {activeMergeNotice.text}
                            </span>
                            {activeMergeNotice.showUndoArchive ? (
                                <button
                                    type="button"
                                    data-testid="task-handoff-undo-archive"
                                    disabled={undoingArchive}
                                    onClick={handleUndoArchive}
                                    className="pw-ghost-sweep cursor-pointer rounded-full border border-[var(--app-fg)] px-3 py-0.5 text-xs font-semibold hover:text-[var(--app-bg)] disabled:opacity-50"
                                >
                                    {undoingArchive ? t('handoff.action.undoingArchive') : t('handoff.action.undoArchive')}
                                </button>
                            ) : null}
                            {activeMergeNotice.dirtyWorktree ? (
                                <button
                                    type="button"
                                    data-testid="task-handoff-finish-worktree"
                                    disabled={finishingWorktree}
                                    onClick={() => handleFinishDirtyWorktree(activeMergeNotice.dirtyWorktree!.branch)}
                                    className="pw-sweep cursor-pointer rounded-full border border-[var(--app-fg)] bg-[var(--app-fg)] px-3 py-0.5 text-xs font-semibold text-[var(--app-bg)] disabled:opacity-50"
                                >
                                    {finishingWorktree ? t('handoff.action.finishingWorktree') : t('handoff.action.finishWorktree')}
                                </button>
                            ) : null}
                            {activeMergeNotice.showDeployLink && onOpenDeploys ? (
                                <button
                                    type="button"
                                    data-testid="task-handoff-open-deploys"
                                    onClick={onOpenDeploys}
                                    className="pw-ghost-sweep cursor-pointer rounded-full border border-[var(--app-fg)] px-3 py-0.5 text-xs font-semibold hover:text-[var(--app-bg)]"
                                >
                                    {t('handoff.action.viewDeploys')}
                                </button>
                            ) : null}
                            {activeMergeNotice.showMarkDone ? (
                                <button
                                    type="button"
                                    data-testid="task-handoff-mark-done"
                                    disabled={markingDone}
                                    onClick={() => {
                                        setMarkingDone(true)
                                        void api.moveTask(task.id, 'done')
                                            .then(async () => {
                                                setPostMergeNotice(null)
                                                await queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
                                            })
                                            .finally(() => setMarkingDone(false))
                                    }}
                                    className="pw-ghost-sweep cursor-pointer rounded-full border border-[var(--app-border)] px-3 py-0.5 text-xs font-semibold text-[var(--app-fg)] hover:border-[var(--app-fg)] hover:text-[var(--app-bg)] disabled:opacity-50"
                                >
                                    {t('handoff.action.markDone')}
                                </button>
                            ) : null}
                            <button
                                type="button"
                                onClick={() => setPostMergeNotice(null)}
                                className="ml-auto cursor-pointer text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                            >
                                {activeMergeNotice.dirtyWorktree ? t('handoff.action.ignoreForNow') : t('button.dismiss')}
                            </button>
                        </div>
                    </section>
                ) : null}

                {activeRejectPrompt ? (
                    <section
                        aria-label={t('correction.action')}
                        data-testid="task-handoff-reject-correction-bar"
                        className="border-b border-[var(--app-rule)] bg-[var(--app-bg)]"
                    >
                        <div className="mx-auto flex w-full max-w-content flex-wrap items-center gap-2 px-4 py-2 text-xs sm:px-6">
                            {activeRejectPrompt.autoSavedMemory && !activeRejectPrompt.memoryUndone ? (
                                <>
                                    <span role="status" className="text-[var(--app-fg)]">
                                        {t('correction.autoMemory.saved')}
                                    </span>
                                    <span aria-hidden="true" className="text-[var(--app-hint)]">·</span>
                                    <button
                                        type="button"
                                        data-testid="handoff-auto-memory-undo"
                                        disabled={activeRejectPrompt.undoingMemory}
                                        onClick={() => void handleUndoRejectMemory()}
                                        className="pw-underline cursor-pointer font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)] disabled:opacity-50"
                                    >
                                        {t('correction.done.undo')}
                                    </button>
                                    <span aria-hidden="true" className="text-[var(--app-hint)]">/</span>
                                    <button
                                        type="button"
                                        data-testid="handoff-auto-memory-promote"
                                        onClick={() => openCorrection(activeRejectPrompt.reason, { preferRuleUpgrade: true })}
                                        className="pw-underline cursor-pointer font-semibold text-[var(--app-fg)]"
                                    >
                                        {t('correction.autoMemory.promote')}
                                    </button>
                                </>
                            ) : activeRejectPrompt.memoryUndone ? (
                                <>
                                    <span role="status" className="text-[var(--app-hint)]">
                                        {t('correction.done.undone')}
                                    </span>
                                    <button
                                        type="button"
                                        onClick={() => openCorrection(activeRejectPrompt.reason, { preferRuleUpgrade: true })}
                                        className="pw-underline cursor-pointer font-semibold text-[var(--app-fg)]"
                                    >
                                        {t('correction.autoMemory.promote')}
                                    </button>
                                </>
                            ) : (
                                <>
                                    <span role="status" className="text-[var(--app-fg)]">
                                        {t('handoff.rejectSavedPrompt')}
                                    </span>
                                    <button
                                        type="button"
                                        onClick={() => openCorrection(activeRejectPrompt.reason)}
                                        className="pw-ghost-sweep cursor-pointer rounded-full border border-[var(--app-fg)] px-3 py-0.5 text-xs font-semibold hover:text-[var(--app-bg)]"
                                    >
                                        {t('correction.action')}
                                    </button>
                                </>
                            )}
                            {activeRejectPrompt.undoError ? (
                                <span role="alert" className="text-[var(--app-accent)]">
                                    {activeRejectPrompt.undoError}
                                </span>
                            ) : null}
                            <button
                                type="button"
                                onClick={() => setPostRejectPrompt(null)}
                                className="ml-auto cursor-pointer text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                            >
                                {t('button.dismiss')}
                            </button>
                        </div>
                    </section>
                ) : null}

                {correctionDialog}
                    </>
                ) : null}
            </>
        )
    }

    return (
        <>
            <TaskUnprCommitsBar api={api} task={task} />
            <TaskHandoffBannerInner
                key={task.id}
                api={api}
                task={task}
                canSaveCorrection={canSaveCorrection}
                postRejectPrompt={activeRejectPrompt}
                onDismissRejectPrompt={() => setPostRejectPrompt(null)}
                onUndoRejectMemory={handleUndoRejectMemory}
                onOpenCorrection={canSaveCorrection ? openCorrection : undefined}
                onOpenDeploys={onOpenDeploys}
                onUndoArchive={handleUndoArchive}
                undoingArchive={undoingArchive}
                onFinishDirtyWorktree={handleFinishDirtyWorktree}
                finishingWorktree={finishingWorktree}
                onSettled={props.onSettled}
                onMergeNotice={(notice) => setPostMergeNotice(notice ? { taskId: task.id, ...notice } : null)}
                onRejected={canSaveCorrection ? (reason, saveAsRule, autoSavedMemory) => {
                    if (autoSavedMemory && activeUser?.id) {
                        void queryClient.invalidateQueries({ queryKey: queryKeys.assistantMemories(activeUser.id) })
                    }
                    if (saveAsRule) {
                        openCorrection(reason, autoSavedMemory ? { preferRuleUpgrade: true } : undefined)
                    } else {
                        setPostRejectPrompt({ taskId: task.id, reason, autoSavedMemory: autoSavedMemory ?? null })
                    }
                } : undefined}
            />
            {correctionDialog}
        </>
    )
}

export function TaskHandoffBannerInner(props: {
    api: ApiClient
    task: TaskSummary
    canSaveCorrection?: boolean
    postRejectPrompt?: PostRejectPrompt | null
    onDismissRejectPrompt?: () => void
    onUndoRejectMemory?: () => void | Promise<void>
    onOpenCorrection?: (text: string, options?: { preferRuleUpgrade?: boolean }) => void
    onOpenDeploys?: () => void
    onUndoArchive?: () => void
    undoingArchive?: boolean
    onFinishDirtyWorktree?: (branch?: string) => void
    finishingWorktree?: boolean
    onSettled?: () => void
    onMergeNotice?: (notice: ClosureNoticePayload | null) => void
    onRejected?: (reason: string, saveAsRule: boolean, autoSavedMemory?: AutoSavedMemorySummary | null) => void
}) {
    const {
        api,
        task,
        canSaveCorrection = true,
        postRejectPrompt,
        onDismissRejectPrompt,
        onUndoRejectMemory,
        onOpenCorrection,
        onOpenDeploys,
        onUndoArchive,
        undoingArchive = false,
        onFinishDirtyWorktree,
        finishingWorktree = false,
        onSettled,
        onMergeNotice,
        onRejected
    } = props
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const toast = useOptionalToast()

    const isGoalLead = task.isGoalLead === true
    const handoffsQuery = useQuery({
        queryKey: queryKeys.taskHandoffs(task.id),
        queryFn: async () => await api.getTaskHandoffs(task.id),
        enabled: !isGoalLead
    })

    const hasPull = task.pullRequest !== null
    const reviewsQuery = useQuery({
        queryKey: queryKeys.taskAutoReviews(task.id),
        queryFn: async () => await api.getTaskAutoReviews(task.id),
        enabled: !isGoalLead && hasPull
    })

    const handoffs = handoffsQuery.data?.handoffs ?? []
    const deployAvailable = handoffsQuery.data?.deployAvailable === true
    const reviews = reviewsQuery.data?.reviews ?? []
    const latest: TaskHandoff | null = handoffs[0] ?? null
    const latestReview: TaskAutoReview | null = reviews[0] ?? null
    const isAutoReviewing = task.autoReviewSummary?.pending === true
    const hasOpenPull = task.pullRequest?.state === 'open'
    // A rejected, superseded, or earlier merged handoff is no longer an active
    // deliverable. Keep an accepted handoff visible only while its open PR is
    // still waiting to merge. Prefer a newer non-null summary decision on the
    // same version so SSE updates take effect before the detail handoff query
    // finishes refetching.
    const latestDecision = latest
        ? (task.handoffSummary?.version === latest.version && task.handoffSummary.decision !== null
            ? task.handoffSummary.decision
            : latest.decision)
        : (task.handoffSummary?.decision ?? null)
    const activeHandoff: TaskHandoff | null = latest && (
        latestDecision === null || (latestDecision === 'accepted' && hasOpenPull)
    )
        ? { ...latest, decision: latestDecision }
        : null
    const previous: TaskHandoff | null = activeHandoff ? (handoffs[1] ?? null) : null
    const handoffAlreadyDecided = latestDecision !== null && !(latestDecision === 'merged' && hasOpenPull)

    const [collapsed, setCollapsed] = useState(false)
    const [detailsOpen, setDetailsOpen] = useState(false)
    const [diffOnly, setDiffOnly] = useState(false)
    const [showFindings, setShowFindings] = useState(false)
    const [moreMenuOpen, setMoreMenuOpen] = useState(false)
    const [rejectOpen, setRejectOpen] = useState(false)
    const [rejectReason, setRejectReason] = useState('')
    const [saveAsRule, setSaveAsRule] = useState(false)
    const [busyAction, setBusyAction] = useState<'accept' | 'reject' | 'merge' | null>(null)
    const [actionError, setActionError] = useState<string | null>(null)
    const [actionNotice, setActionNotice] = useState<ClosureNoticePayload | null>(null)
    const [lightboxItem, setLightboxItem] = useState<{ url: string; label: string } | null>(null)

    const isConversation = getTaskKind(task) === 'conversation'
    const isPlainReviewTask = !isConversation && task.column === 'review' && !handoffAlreadyDecided
    const shouldRender = !isGoalLead && Boolean(activeHandoff || hasOpenPull || isAutoReviewing || isPlainReviewTask)
    const isPlainReviewOnly = !activeHandoff && !hasOpenPull && !isAutoReviewing
    const hasPendingFormalHandoff = Boolean(
        activeHandoff || (task.handoffSummary != null && task.handoffSummary.decision === null)
    )
    const isLightweightWrapUp = isPlainReviewOnly && !hasPendingFormalHandoff && task.isolation === 'simple'

    const prevChangeSet = useMemo(
        () => new Set(previous?.changes ?? []),
        [previous]
    )
    const visibleChanges = useMemo(() => {
        if (!activeHandoff) return []
        if (!diffOnly || !previous) return activeHandoff.changes
        const added = activeHandoff.changes.filter((item) => !prevChangeSet.has(item))
        return added.length > 0 ? added : activeHandoff.changes
    }, [activeHandoff, diffOnly, previous, prevChangeSet])

    const screenshotItems = useMemo(
        () => (activeHandoff?.evidence ?? []).filter((item) => item.kind === 'screenshot' && Boolean(item.assetId)),
        [activeHandoff]
    )
    const otherEvidenceItems = useMemo(
        () => (activeHandoff?.evidence ?? []).filter((item) => !(item.kind === 'screenshot' && Boolean(item.assetId))),
        [activeHandoff]
    )
    const attentionChecks = useMemo(
        () => (activeHandoff?.checks ?? []).filter((check) => check.status !== 'pass'),
        [activeHandoff]
    )

    useEffect(() => {
        setLightboxItem(null)
    }, [activeHandoff?.id])

    if (!shouldRender) return null

    const majors = latestReview
        ? latestReview.findings.filter((f) => f.severity === 'major').length
        : (task.autoReviewSummary?.majors ?? 0)
    const minors = latestReview
        ? latestReview.findings.length - majors
        : (task.autoReviewSummary?.minors ?? 0)

    const reviewText = (() => {
        if (isAutoReviewing) return t('handoff.review.pending')
        if (!latestReview) return hasPull ? t('handoff.review.none') : null
        if (latestReview.outcome === 'failed') return t('handoff.review.failed')
        if (majors > 0) {
            return minors > 0
                ? t('handoff.review.majorsWithMinors', { model: latestReview.model, majors, minors })
                : t('handoff.review.majors', { model: latestReview.model, majors })
        }
        return minors > 0
            ? t('handoff.review.cleanWithMinors', { model: latestReview.model, minors })
            : t('handoff.review.clean', { model: latestReview.model })
    })()

    const refreshTaskQueries = async () => {
        await Promise.all([
            queryClient.invalidateQueries({ queryKey: queryKeys.tasks }),
            queryClient.invalidateQueries({ queryKey: queryKeys.taskHandoffs(task.id) })
        ])
    }

    const handleAccept = async (autoClose: boolean) => {
        setMoreMenuOpen(false)
        setBusyAction('accept')
        setActionError(null)
        setActionNotice(null)
        onMergeNotice?.(null)
        try {
            const result = await api.acceptTaskHandoff(task.id, { autoClose })
            setRejectOpen(false)
            const notice = buildAcceptClosureNotice(
                result,
                isConversation,
                hasOpenPull,
                task.pullRequest?.number,
                task.branch ?? undefined,
                t,
                isLightweightWrapUp
            )
            if (notice) {
                setActionNotice(notice)
                onMergeNotice?.(notice)
            }
            await refreshTaskQueries()
            if (!result?.archiveSkipped && !hasOpenPull) onSettled?.()
        } catch (error) {
            if (error instanceof ApiError && error.code === 'handoff_already_decided') {
                await refreshTaskQueries()
            }
            setActionError(readableError(error))
        } finally {
            setBusyAction(null)
        }
    }

    const handleRejectSubmit = async () => {
        const trimmed = rejectReason.trim()
        if (!trimmed) return
        const shouldSaveRule = canSaveCorrection && saveAsRule
        setBusyAction('reject')
        setActionError(null)
        setActionNotice(null)
        try {
            const result = await api.rejectTaskHandoff(task.id, trimmed)
            setRejectReason('')
            setSaveAsRule(false)
            setRejectOpen(false)
            onRejected?.(trimmed, shouldSaveRule, result?.autoSavedMemory ?? null)
            await refreshTaskQueries()
            // Saving a rule opens its dialog next; that is still to answer.
            if (!shouldSaveRule) onSettled?.()
        } catch (error) {
            if (error instanceof ApiError && error.code === 'handoff_already_decided') {
                setRejectOpen(false)
                await refreshTaskQueries()
            }
            setActionError(readableError(error))
        } finally {
            setBusyAction(null)
        }
    }

    const handleMerge = async (deploy: boolean, autoClose: boolean) => {
        setMoreMenuOpen(false)
        setBusyAction('merge')
        setActionError(null)
        setActionNotice(null)
        onMergeNotice?.(null)
        try {
            const result = await api.mergeTaskPullRequest(task.id, { method: 'squash', deploy, autoClose })
            const notice = buildMergeClosureNotice(result, deploy, isConversation, task.branch ?? undefined, t)
            if (notice) {
                setActionNotice(notice)
                onMergeNotice?.(notice)
            }
            if (deploy && result?.deploy) {
                const started = result.deploy.started
                const queued = result.deploy.queued === true
                const deployMessage = result.deploy.message ?? ''
                const deployError = result.deploy.error ?? ''
                toast?.addToast({
                    title: started
                        ? t('handoff.deployStartedTitle')
                        : queued
                            ? t('handoff.deployQueuedTitle')
                            : t('handoff.deploySkippedTitle'),
                    body: started
                        ? t('handoff.deployStartedBody')
                        : queued
                            ? t('handoff.deployQueuedBody', { message: deployMessage })
                            : t('handoff.deploySkippedBody', { error: deployError }),
                    sessionId: '',
                    url: '/console/deploy',
                    durationMs: started || queued ? 6000 : 12000
                })
            }
            await refreshTaskQueries()
            if ((!deploy || result?.deploy?.started || result?.deploy?.queued) && !result?.archiveSkipped) onSettled?.()
        } catch (error) {
            setActionError(readableError(error))
        } finally {
            setBusyAction(null)
        }
    }

    const isDraftPull = Boolean(hasOpenPull && task.pullRequest?.isDraft)
    const canMergePull = Boolean(hasOpenPull && !task.pullRequest?.isDraft)
    const prHasConflicts = canMergePull && task.pullRequest?.mergeState === 'dirty'
    const prChecksFailing = canMergePull && task.pullRequest?.checks === 'failing'
    const prChecksPending = canMergePull && task.pullRequest?.checks === 'pending'
    const prReadyToMerge = canMergePull && !prHasConflicts && !prChecksFailing && !prChecksPending

    const passCount = activeHandoff ? activeHandoff.checks.filter((c) => c.status === 'pass').length : 0
    const questionCount = activeHandoff ? activeHandoff.checks.filter((c) => c.status === 'question').length : 0
    const failCount = activeHandoff ? activeHandoff.checks.filter((c) => c.status === 'fail').length : 0

    const changeCount = activeHandoff?.changes.length ?? 0
    const hasDetailsContent = Boolean(
        changeCount > 0
        || (activeHandoff && activeHandoff.checks.length > 0)
        || task.pullRequest
    )

    const canReject = !handoffAlreadyDecided && !isLightweightWrapUp
    const readyMergeLabel = deployAvailable
        ? t('handoff.action.mergeAndDeploy')
        : handoffAlreadyDecided
            ? t('handoff.action.merge')
            : t('handoff.action.acceptAndMerge')

    const prBlockState: 'conflicts-and-failing' | 'conflicts' | 'failing' | 'pending' | 'draft' | null = (() => {
        if (prHasConflicts && prChecksFailing) return 'conflicts-and-failing'
        if (prHasConflicts) return 'conflicts'
        if (prChecksFailing) return 'failing'
        if (prChecksPending) return 'pending'
        if (isDraftPull) return 'draft'
        return null
    })()

    const prBlockedNeedsAttention = prBlockState === 'conflicts-and-failing'
        || prBlockState === 'conflicts'
        || prBlockState === 'failing'

    const prBlockHint: { text: string; isAccent: boolean } | null = (() => {
        switch (prBlockState) {
            case 'pending':
                return {
                    text: t('handoff.prBlocked.pending', { action: readyMergeLabel }),
                    isAccent: false
                }
            case 'conflicts-and-failing':
                return {
                    text: canReject
                        ? t('handoff.prBlocked.conflictsAndFailing')
                        : t('handoff.prBlocked.conflictsAndFailingDecided'),
                    isAccent: true
                }
            case 'conflicts':
                return {
                    text: canReject
                        ? t('handoff.prBlocked.conflicts')
                        : t('handoff.prBlocked.conflictsDecided'),
                    isAccent: true
                }
            case 'failing':
                return {
                    text: canReject
                        ? t('handoff.prBlocked.failing')
                        : t('handoff.prBlocked.failingDecided'),
                    isAccent: true
                }
            case 'draft':
                return {
                    text: t('handoff.prBlocked.draft'),
                    isAccent: false
                }
            default:
                return null
        }
    })()

    // Binary footer choice: one primary pill (with one-click closure) + optional
    // secondary dropdown (non-archiving / expert overrides) + Send back.
    // When an open PR is not ready to merge (pending CI, failing CI, conflicts,
    // or draft), NEVER fall back to "Accept & archive" as the primary button.
    type PrimaryAction =
        | { kind: 'action'; label: string; busyLabel: string; action: 'accept' | 'merge'; onClick: () => void }
        | { kind: 'disabled'; label: string; title: string }

    const primaryAction: PrimaryAction | null = (() => {
        if (hasOpenPull) {
            if (prReadyToMerge) {
                if (deployAvailable) {
                    return {
                        kind: 'action',
                        label: t('handoff.action.mergeAndDeploy'),
                        busyLabel: t('handoff.action.merging'),
                        action: 'merge',
                        onClick: () => void handleMerge(true, true)
                    }
                }
                return {
                    kind: 'action',
                    label: handoffAlreadyDecided ? t('handoff.action.merge') : t('handoff.action.acceptAndMerge'),
                    busyLabel: t('handoff.action.merging'),
                    action: 'merge',
                    onClick: () => void handleMerge(false, true)
                }
            }
            if (prBlockState === 'pending') {
                return {
                    kind: 'disabled',
                    label: t('handoff.action.ciPending'),
                    title: t('handoff.prBlocked.pending', { action: readyMergeLabel })
                }
            }
            return null
        }
        if (handoffAlreadyDecided) return null
        if (isLightweightWrapUp) {
            return {
                kind: 'action',
                label: t('handoff.action.finishAndArchive'),
                busyLabel: t('handoff.action.finishingAndArchiving'),
                action: 'accept',
                onClick: () => void handleAccept(true)
            }
        }
        return {
            kind: 'action',
            label: t('handoff.action.accept'),
            busyLabel: t('handoff.action.accepting'),
            action: 'accept',
            onClick: () => void handleAccept(true)
        }
    })()

    const acceptKeepPrOpenLabel = isConversation
        ? t('handoff.action.acceptNoMerge')
        : t('handoff.action.acceptNoMergeNoArchive')
    const canAcceptPendingHandoffOnly = Boolean(activeHandoff && activeHandoff.decision === null)

    const secondaryActions: SecondaryAction[] = (() => {
        const items: SecondaryAction[] = []
        if (!hasOpenPull) {
            if (!handoffAlreadyDecided && !isConversation) {
                items.push({
                    key: 'accept-no-archive',
                    label: isLightweightWrapUp
                        ? t('handoff.action.markDoneOnly')
                        : t('handoff.action.acceptNoArchive'),
                    onClick: () => void handleAccept(false)
                })
            }
            return items
        }
        if (!canMergePull) {
            if (canAcceptPendingHandoffOnly) {
                items.push({
                    key: 'accept-only',
                    label: acceptKeepPrOpenLabel,
                    onClick: () => void handleAccept(false)
                })
            }
            return items
        }
        if (prReadyToMerge) {
            if (deployAvailable) {
                items.push({
                    key: 'merge-only',
                    label: t('handoff.action.mergeOnly'),
                    onClick: () => void handleMerge(false, true)
                })
            }
            if (!isConversation) {
                items.push({
                    key: 'merge-no-archive',
                    label: t('handoff.action.mergeNoArchive'),
                    onClick: () => void handleMerge(false, false)
                })
            }
            if (canAcceptPendingHandoffOnly) {
                items.push({
                    key: 'accept-only',
                    label: acceptKeepPrOpenLabel,
                    onClick: () => void handleAccept(false)
                })
            }
            return items
        }
        if (deployAvailable) {
            items.push({
                key: 'merge-deploy',
                label: t('handoff.action.mergeAndDeploy'),
                onClick: () => void handleMerge(true, true)
            })
            items.push({
                key: 'merge-only',
                label: t('handoff.action.mergeOnly'),
                onClick: () => void handleMerge(false, true)
            })
            if (!isConversation) {
                items.push({
                    key: 'merge-no-archive',
                    label: t('handoff.action.mergeNoArchive'),
                    onClick: () => void handleMerge(false, false)
                })
            }
        } else {
            items.push({
                key: 'merge',
                label: t('handoff.action.merge'),
                onClick: () => void handleMerge(false, true)
            })
            if (!isConversation) {
                items.push({
                    key: 'merge-no-archive',
                    label: t('handoff.action.mergeNoArchive'),
                    onClick: () => void handleMerge(false, false)
                })
            }
        }
        if (canAcceptPendingHandoffOnly) {
            items.push({
                key: 'accept-only',
                label: acceptKeepPrOpenLabel,
                onClick: () => void handleAccept(false)
            })
        }
        return items
    })()

    if (collapsed) {
        return (
            <section
                aria-label={t('handoff.title')}
                data-testid="task-handoff-banner"
                className="border-b border-[var(--app-rule)] bg-[var(--app-bg)]"
            >
                <div className="mx-auto flex w-full max-w-content flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-xs sm:px-6">
                    <span className="pw-eyebrow text-[var(--app-fg)]">
                        {t('handoff.title')}
                        {activeHandoff ? ` v${activeHandoff.version}` : ''}
                    </span>
                    {activeHandoff && activeHandoff.checks.length > 0 ? (
                        <span className="tabular-nums text-[var(--app-hint)]">
                            ✓ {passCount}/{activeHandoff.checks.length}
                            {questionCount > 0 ? (
                                <span className="ml-1.5 font-semibold text-[var(--app-accent)]">? {questionCount}</span>
                            ) : null}
                            {failCount > 0 ? (
                                <span className="ml-1.5 font-semibold text-[var(--app-accent)]">✗ {failCount}</span>
                            ) : null}
                        </span>
                    ) : null}
                    {activeHandoff ? (
                        <span className="text-[var(--app-hint)]">
                            {activeHandoff.evidence.length > 0
                                ? t('lanes.badge.evidence', { n: activeHandoff.evidence.length })
                                : t('handoff.noEvidence')}
                        </span>
                    ) : null}
                    {reviewText ? (
                        <span className={majors > 0 || latestReview?.outcome === 'failed' ? 'font-semibold text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}>
                            {reviewText}
                        </span>
                    ) : null}
                    {task.pullRequest?.diffBreakdown ? (
                        <DiffBreakdownSummary breakdown={task.pullRequest.diffBreakdown} />
                    ) : null}
                    <button
                        type="button"
                        onClick={() => setCollapsed(false)}
                        className="ml-auto cursor-pointer text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                    >
                        {t('handoff.action.expand')} ⌄
                    </button>
                </div>
            </section>
        )
    }

    const showAttentionStrip = attentionChecks.length > 0 || screenshotItems.length > 0 || otherEvidenceItems.length > 0
    const safePrUrl = task.pullRequest?.url && /^https?:\/\//i.test(task.pullRequest.url)
        ? task.pullRequest.url
        : null
    const showViewPrAction = Boolean(
        task.pullRequest
        && safePrUrl
        && hasOpenPull
        && (prBlockedNeedsAttention || prBlockState === 'draft')
    )
    const rejectIsPrimary = canReject && prBlockedNeedsAttention
    const viewPrIsPrimary = showViewPrAction && !rejectIsPrimary
    const showFooter = Boolean(
        primaryAction
        || showViewPrAction
        || canReject
        || secondaryActions.length > 0
        || prBlockHint
        || (postRejectPrompt && onOpenCorrection)
    )

    const moreActionsPopover = secondaryActions.length > 0 ? (
        <Popover.Root open={moreMenuOpen} onOpenChange={setMoreMenuOpen}>
            <Popover.Trigger asChild>
                <button
                    type="button"
                    disabled={busyAction !== null}
                    data-testid="handoff-more-actions-button"
                    aria-label={t('handoff.action.moreActions')}
                    title={t('handoff.action.moreActions')}
                    className="pw-ghost-sweep cursor-pointer rounded-full border border-[var(--app-fg)] px-2 py-1 text-xs font-semibold hover:text-[var(--app-bg)] disabled:opacity-50"
                >
                    ▾
                </button>
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content
                    side="bottom"
                    align="start"
                    sideOffset={6}
                    collisionPadding={8}
                    className="pw-pop z-50 min-w-[140px] border border-[var(--app-rule)] bg-[var(--app-bg)] py-1"
                >
                    {secondaryActions.map((item) => (
                        <button
                            key={item.key}
                            type="button"
                            disabled={busyAction !== null}
                            onClick={item.onClick}
                            className="pw-row-fill flex w-full cursor-pointer items-center px-3 py-1.5 text-left text-xs font-medium text-[var(--app-fg)] disabled:opacity-50"
                        >
                            {item.label}
                        </button>
                    ))}
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    ) : null

    const rejectButton = canReject ? (
        <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => {
                setRejectOpen((v) => !v)
                setActionError(null)
            }}
            className={rejectIsPrimary
                ? 'pw-sweep cursor-pointer rounded-full border border-[var(--app-fg)] bg-[var(--app-fg)] px-3.5 py-1 text-xs font-semibold text-[var(--app-bg)] disabled:opacity-50'
                : 'pw-ghost-sweep cursor-pointer rounded-full border border-[var(--app-fg)] px-3.5 py-1 text-xs font-semibold hover:text-[var(--app-bg)] disabled:opacity-50'}
        >
            {t('handoff.action.reject')}
        </button>
    ) : null

    const viewPrAction = showViewPrAction && task.pullRequest && safePrUrl ? (
        <a
            href={safePrUrl}
            target="_blank"
            rel="noreferrer"
            data-testid="handoff-view-pr-link"
            className={viewPrIsPrimary
                ? 'pw-sweep inline-flex items-center rounded-full border border-[var(--app-fg)] bg-[var(--app-fg)] px-3.5 py-1 text-xs font-semibold text-[var(--app-bg)]'
                : 'pw-ghost-sweep inline-flex items-center rounded-full border border-[var(--app-fg)] px-3.5 py-1 text-xs font-semibold text-[var(--app-fg)] hover:text-[var(--app-bg)]'}
        >
            {t('handoff.action.viewPr', { number: task.pullRequest.number })}
        </a>
    ) : null

    const actionButtons = (
        <>
            {primaryAction ? (
                <div className="inline-flex items-center gap-1">
                    {primaryAction.kind === 'disabled' ? (
                        <button
                            type="button"
                            disabled
                            data-testid="handoff-primary-action"
                            title={primaryAction.title}
                            className="cursor-not-allowed rounded-full border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-3.5 py-1 text-xs font-semibold text-[var(--app-hint)]"
                        >
                            {busyAction === 'merge' ? t('handoff.action.merging') : primaryAction.label}
                        </button>
                    ) : (
                        <button
                            type="button"
                            data-testid="handoff-primary-action"
                            disabled={busyAction !== null}
                            onClick={primaryAction.onClick}
                            className="pw-sweep cursor-pointer rounded-full border border-[var(--app-fg)] bg-[var(--app-fg)] px-3.5 py-1 text-xs font-semibold text-[var(--app-bg)] disabled:opacity-50"
                        >
                            {busyAction === primaryAction.action ? primaryAction.busyLabel : primaryAction.label}
                        </button>
                    )}

                    {moreActionsPopover}
                </div>
            ) : (
                <>
                    {rejectIsPrimary ? rejectButton : null}
                    {viewPrAction}
                    {!rejectIsPrimary ? rejectButton : null}
                    {moreActionsPopover}
                </>
            )}

            {primaryAction ? rejectButton : null}

            {prBlockHint ? (
                <span
                    data-testid="handoff-pr-block-hint"
                    role={prBlockHint.isAccent ? 'alert' : 'status'}
                    className={prBlockHint.isAccent ? 'text-xs font-medium text-[var(--app-accent)]' : 'text-xs text-[var(--app-hint)]'}
                >
                    {prBlockHint.text}
                </span>
            ) : null}

            {postRejectPrompt && onOpenCorrection ? (
                <div
                    data-testid="task-handoff-reject-correction-bar"
                    className="ml-auto flex flex-wrap items-center gap-2 text-xs"
                >
                    {postRejectPrompt.autoSavedMemory && !postRejectPrompt.memoryUndone ? (
                        <>
                            <span role="status" className="text-[var(--app-hint)]">
                                {t('correction.autoMemory.saved')}
                            </span>
                            <span aria-hidden="true" className="text-[var(--app-hint)]">·</span>
                            {onUndoRejectMemory ? (
                                <button
                                    type="button"
                                    data-testid="handoff-auto-memory-undo"
                                    disabled={postRejectPrompt.undoingMemory}
                                    onClick={() => void onUndoRejectMemory()}
                                    className="pw-underline cursor-pointer font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)] disabled:opacity-50"
                                >
                                    {t('correction.done.undo')}
                                </button>
                            ) : null}
                            <span aria-hidden="true" className="text-[var(--app-hint)]">/</span>
                            <button
                                type="button"
                                data-testid="handoff-auto-memory-promote"
                                onClick={() => onOpenCorrection(postRejectPrompt.reason, { preferRuleUpgrade: true })}
                                className="pw-underline cursor-pointer font-semibold text-[var(--app-fg)]"
                            >
                                {t('correction.autoMemory.promote')}
                            </button>
                        </>
                    ) : postRejectPrompt.memoryUndone ? (
                        <>
                            <span role="status" className="text-[var(--app-hint)]">
                                {t('correction.done.undone')}
                            </span>
                            <button
                                type="button"
                                onClick={() => onOpenCorrection(postRejectPrompt.reason, { preferRuleUpgrade: true })}
                                className="pw-underline cursor-pointer font-semibold text-[var(--app-fg)]"
                            >
                                {t('correction.autoMemory.promote')}
                            </button>
                        </>
                    ) : (
                        <>
                            <span className="text-[var(--app-hint)]">{t('handoff.rejectSavedPrompt')}</span>
                            <button
                                type="button"
                                onClick={() => onOpenCorrection(postRejectPrompt.reason)}
                                className="pw-underline cursor-pointer font-semibold text-[var(--app-fg)]"
                            >
                                {t('correction.action')}
                            </button>
                        </>
                    )}
                    {onDismissRejectPrompt ? (
                        <button
                            type="button"
                            onClick={onDismissRejectPrompt}
                            className="cursor-pointer font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                        >
                            {t('button.dismiss')}
                        </button>
                    ) : null}
                </div>
            ) : null}
        </>
    )

    const rejectForm = canReject && rejectOpen ? (
        <form
            onSubmit={(event) => {
                event.preventDefault()
                void handleRejectSubmit()
            }}
            className="space-y-2 border-t border-[var(--app-border)] pb-3 pt-2.5"
        >
            <div className="flex flex-wrap items-center gap-2">
                <input
                    type="text"
                    value={rejectReason}
                    onChange={(event) => setRejectReason(event.target.value)}
                    placeholder={t('handoff.action.rejectPlaceholder')}
                    disabled={busyAction !== null}
                    autoFocus
                    className="min-w-0 flex-1 border-0 border-b border-[var(--app-rule)] bg-transparent py-1 text-[13px] text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:border-[var(--app-accent)] focus:outline-none"
                />
                <button
                    type="submit"
                    disabled={busyAction !== null || rejectReason.trim().length === 0}
                    className="pw-sweep cursor-pointer rounded-full border border-[var(--app-fg)] bg-[var(--app-fg)] px-3 py-1 text-xs font-semibold text-[var(--app-bg)] disabled:opacity-50"
                >
                    {busyAction === 'reject' ? t('handoff.action.rejectSending') : t('handoff.action.rejectSubmit')}
                </button>
                <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => setRejectOpen(false)}
                    className="cursor-pointer px-2 py-1 text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                >
                    {t('handoff.action.cancel')}
                </button>
            </div>
            {canSaveCorrection ? (
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--app-hint)] hover:text-[var(--app-fg)]">
                    <input
                        type="checkbox"
                        checked={saveAsRule}
                        onChange={(event) => setSaveAsRule(event.target.checked)}
                        disabled={busyAction !== null}
                        className="h-3.5 w-3.5 accent-[var(--app-fg)]"
                    />
                    <span>{t('handoff.action.saveAsRule')}</span>
                </label>
            ) : null}
        </form>
    ) : null

    const inlineStatusBlock = (
        <>
            {actionError ? (
                <p role="alert" className="pb-2.5 text-xs text-[var(--app-accent)]">{actionError}</p>
            ) : null}
            {actionNotice ? (
                <div className="flex flex-wrap items-center gap-2.5 pb-2.5 text-xs">
                    <span
                        role={actionNotice.isError ? 'alert' : 'status'}
                        className={actionNotice.isError ? 'font-medium text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}
                    >
                        {actionNotice.text}
                    </span>
                    {actionNotice.showUndoArchive && onUndoArchive ? (
                        <button
                            type="button"
                            data-testid="task-handoff-undo-archive"
                            disabled={undoingArchive}
                            onClick={onUndoArchive}
                            className="pw-ghost-sweep cursor-pointer rounded-full border border-[var(--app-fg)] px-3 py-0.5 text-xs font-semibold hover:text-[var(--app-bg)] disabled:opacity-50"
                        >
                            {undoingArchive ? t('handoff.action.undoingArchive') : t('handoff.action.undoArchive')}
                        </button>
                    ) : null}
                    {actionNotice.dirtyWorktree && onFinishDirtyWorktree ? (
                        <button
                            type="button"
                            data-testid="task-handoff-finish-worktree"
                            disabled={finishingWorktree}
                            onClick={() => onFinishDirtyWorktree(actionNotice.dirtyWorktree!.branch)}
                            className="pw-sweep cursor-pointer rounded-full border border-[var(--app-fg)] bg-[var(--app-fg)] px-3 py-0.5 text-xs font-semibold text-[var(--app-bg)] disabled:opacity-50"
                        >
                            {finishingWorktree ? t('handoff.action.finishingWorktree') : t('handoff.action.finishWorktree')}
                        </button>
                    ) : null}
                    {actionNotice.showDeployLink && onOpenDeploys ? (
                        <button
                            type="button"
                            data-testid="task-handoff-open-deploys"
                            onClick={onOpenDeploys}
                            className="pw-ghost-sweep cursor-pointer rounded-full border border-[var(--app-fg)] px-3 py-0.5 text-xs font-semibold hover:text-[var(--app-bg)]"
                        >
                            {t('handoff.action.viewDeploys')}
                        </button>
                    ) : null}
                </div>
            ) : null}
        </>
    )

    // Plain ordinary review task without a structured handoff, open PR, or auto-review:
    // - `simple` (non-worktree) sessions render a lightweight wrap-up strip without approval jargon;
    // - `worktree` sessions keep the formal binary review strip.
    if (isPlainReviewOnly) {
        const stripTitle = isLightweightWrapUp
            ? t('handoff.simpleWrapUpTitle')
            : t('handoff.plainReviewTitle')
        return (
            <section
                aria-label={stripTitle}
                data-testid="task-handoff-banner"
                className="border-b border-[var(--app-rule)] bg-[var(--app-bg)]"
            >
                <div className="mx-auto w-full max-w-content px-4 sm:px-6">
                    <div className="flex flex-wrap items-center gap-2 py-2">
                        <span
                            className={
                                isLightweightWrapUp
                                    ? 'pw-eyebrow mr-1 text-[var(--app-hint)]'
                                    : 'pw-eyebrow mr-1 text-[var(--app-fg)]'
                            }
                        >
                            {stripTitle}
                        </span>
                        {actionButtons}
                    </div>
                    {rejectForm}
                    {inlineStatusBlock}
                </div>
            </section>
        )
    }

    return (
        <section
            aria-label={t('handoff.title')}
            data-testid="task-handoff-banner"
            className="border-b border-[var(--app-rule)] bg-[var(--app-bg)]"
        >
            <div className="mx-auto w-full max-w-content px-4 sm:px-6">
                {/* Row 1: Compact verdict summary */}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2.5 text-xs">
                    <span className="pw-eyebrow text-[var(--app-fg)]">
                        {t('handoff.title')}
                        {activeHandoff ? ` v${activeHandoff.version}` : ''}
                    </span>

                    {!activeHandoff && task.pullRequest ? (
                        <a
                            href={task.pullRequest.url}
                            target="_blank"
                            rel="noreferrer"
                            className="pw-underline font-medium text-[var(--app-fg)]"
                        >
                            {t('handoff.prLink', { number: task.pullRequest.number })} · {task.pullRequest.title}
                        </a>
                    ) : null}

                    {activeHandoff && activeHandoff.checks.length > 0 ? (
                        <span className="tabular-nums text-[var(--app-hint)]">
                            ✓ {passCount}/{activeHandoff.checks.length}
                            {questionCount > 0 ? (
                                <span className="ml-1.5 font-semibold text-[var(--app-accent)]">? {questionCount}</span>
                            ) : null}
                            {failCount > 0 ? (
                                <span className="ml-1.5 font-semibold text-[var(--app-accent)]">✗ {failCount}</span>
                            ) : null}
                        </span>
                    ) : null}

                    {task.pullRequest?.checks && task.pullRequest.checks !== 'none' && task.pullRequest.checks !== 'passing' ? (
                        <span className={task.pullRequest.checks === 'failing' ? 'font-semibold text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}>
                            {t(`board.pr.checks.${task.pullRequest.checks}`)}
                        </span>
                    ) : null}

                    {task.pullRequest?.mergeState === 'dirty' ? (
                        <span className="font-semibold text-[var(--app-accent)]">{t('board.pr.conflicts')}</span>
                    ) : null}

                    {reviewText ? (
                        <span className={majors > 0 || latestReview?.outcome === 'failed' ? 'font-semibold text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}>
                            {reviewText}
                        </span>
                    ) : null}

                    {task.pullRequest?.diffBreakdown ? (
                        <DiffBreakdownSummary breakdown={task.pullRequest.diffBreakdown} />
                    ) : null}

                    {latestReview && latestReview.findings.length > 0 ? (
                        <button
                            type="button"
                            onClick={() => setShowFindings((v) => !v)}
                            className="pw-underline cursor-pointer font-semibold text-[var(--app-fg)]"
                        >
                            {showFindings
                                ? t('handoff.review.hideFindings')
                                : t('handoff.review.showFindings', { n: latestReview.findings.length })}
                        </button>
                    ) : null}

                    {activeHandoff?.decision ? (
                        <span className="rounded-full border border-[var(--app-border)] px-2 py-0 text-[10px] font-semibold leading-4 text-[var(--app-hint)]">
                            {t(`handoff.decision.${activeHandoff.decision}`)}
                        </span>
                    ) : null}

                    <div className="ml-auto flex shrink-0 items-center gap-3">
                        {hasDetailsContent ? (
                            <button
                                type="button"
                                data-testid="handoff-details-toggle"
                                onClick={() => setDetailsOpen((v) => !v)}
                                className="pw-underline cursor-pointer text-xs font-semibold text-[var(--app-fg)]"
                            >
                                {detailsOpen
                                    ? `${t('handoff.action.hideDetails')} ▴`
                                    : `${changeCount > 0 ? t('handoff.action.showDetailsCount', { n: changeCount }) : t('handoff.action.showDetails')} ▾`}
                            </button>
                        ) : null}
                        <button
                            type="button"
                            onClick={() => setCollapsed(true)}
                            className="cursor-pointer text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                        >
                            {t('handoff.action.collapse')} ⌃
                        </button>
                    </div>
                </div>

                {/* Row 2: What needs human eyes right now — attention checks + screenshots + evidence */}
                {showAttentionStrip ? (
                    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--app-border)] py-2">
                        {attentionChecks.length > 0 ? (
                            <ul className="min-w-0 flex-1 space-y-1 text-[13px] leading-snug text-[var(--app-fg)]">
                                {attentionChecks.map((check, idx) => (
                                    <li key={`${idx}-${check.text}`} className="flex gap-2 break-words">
                                        <span aria-hidden="true" className="shrink-0 font-semibold text-[var(--app-accent)]">
                                            {check.status === 'question' ? '?' : '✗'}
                                        </span>
                                        <span className="min-w-0 flex-1">
                                            <span>{check.text}</span>
                                            {check.detail ? (
                                                <span className="ml-1 text-xs text-[var(--app-hint)]">· {check.detail}</span>
                                            ) : null}
                                        </span>
                                    </li>
                                ))}
                            </ul>
                        ) : null}

                        {(screenshotItems.length > 0 || otherEvidenceItems.length > 0) ? (
                            <div className="flex flex-wrap items-center gap-1.5">
                                {activeHandoff && screenshotItems.map((item) => (
                                    <HandoffScreenshotThumb
                                        key={item.assetId}
                                        api={api}
                                        taskId={task.id}
                                        handoffId={activeHandoff.id}
                                        item={item}
                                        onOpen={(url, label) => setLightboxItem({ url, label })}
                                    />
                                ))}
                                {otherEvidenceItems.map((item, idx) => (
                                    <HandoffEvidenceChip key={`${idx}-${item.label}`} item={item} />
                                ))}
                            </div>
                        ) : null}
                    </div>
                ) : null}

                {/* Tier 2: Expandable changes & full acceptance checks */}
                {detailsOpen ? (
                    <div
                        data-testid="handoff-details-panel"
                        className="grid grid-cols-1 gap-4 border-t border-[var(--app-border)] py-3 md:grid-cols-2 md:gap-6"
                    >
                        <div className="min-w-0">
                            <div className="flex items-center gap-2">
                                <span className="pw-eyebrow text-[var(--app-hint)]">{t('handoff.changes')}</span>
                                {activeHandoff ? (
                                    <span className="rounded-full border border-[var(--app-border)] px-1.5 py-0 text-[10px] font-semibold leading-4 text-[var(--app-hint)]">
                                        v{activeHandoff.version}
                                    </span>
                                ) : null}
                                {previous ? (
                                    <button
                                        type="button"
                                        onClick={() => setDiffOnly((v) => !v)}
                                        className={`cursor-pointer rounded-full border px-2 py-0 text-[10px] font-semibold leading-4 transition-colors duration-300 ${
                                            diffOnly
                                                ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                                : 'border-[var(--app-border)] text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)]'
                                        }`}
                                    >
                                        {diffOnly
                                            ? t('handoff.showAll')
                                            : t('handoff.diffToggle', { version: previous.version })}
                                    </button>
                                ) : null}
                            </div>
                            {activeHandoff && visibleChanges.length > 0 ? (
                                <ul className="mt-1.5 space-y-1 text-[13px] leading-snug text-[var(--app-fg)]">
                                    {visibleChanges.map((item, idx) => {
                                        const isNew = Boolean(previous && !prevChangeSet.has(item))
                                        return (
                                            <li key={`${idx}-${item}`} className="flex gap-1.5 break-words">
                                                <span className="shrink-0 text-[var(--app-hint)]">·</span>
                                                <span className="min-w-0 flex-1">
                                                    {item}
                                                    {isNew && !diffOnly ? (
                                                        <span className="ml-1.5 rounded-full border border-[var(--app-fg)] px-1.5 py-0 text-[10px] font-semibold leading-4">
                                                            +
                                                        </span>
                                                    ) : null}
                                                </span>
                                            </li>
                                        )
                                    })}
                                </ul>
                            ) : (
                                <p className="mt-1.5 text-[13px] text-[var(--app-hint)]">
                                    {task.pullRequest ? (
                                        <a
                                            href={task.pullRequest.url}
                                            target="_blank"
                                            rel="noreferrer"
                                            className="pw-underline text-[var(--app-fg)]"
                                        >
                                            {t('handoff.prLink', { number: task.pullRequest.number })} · {task.pullRequest.title}
                                        </a>
                                    ) : t('handoff.noHandoffYet')}
                                </p>
                            )}
                        </div>

                        <div className="min-w-0">
                            <div className="pw-eyebrow text-[var(--app-hint)]">{t('handoff.checks')}</div>
                            {activeHandoff && activeHandoff.checks.length > 0 ? (
                                <ul className="mt-1.5 space-y-1 text-[13px] leading-snug text-[var(--app-fg)]">
                                    {activeHandoff.checks.map((check, idx) => (
                                        <li key={`${idx}-${check.text}`} className="flex gap-2 break-words">
                                            <span
                                                aria-hidden="true"
                                                className={`shrink-0 font-semibold ${
                                                    check.status === 'pass'
                                                        ? 'text-[var(--app-fg)]'
                                                        : 'text-[var(--app-accent)]'
                                                }`}
                                            >
                                                {check.status === 'pass' ? '✓' : check.status === 'question' ? '?' : '✗'}
                                            </span>
                                            <span className="min-w-0 flex-1">
                                                <span>{check.text}</span>
                                                {check.detail ? (
                                                    <span className="ml-1 text-xs text-[var(--app-hint)]">· {check.detail}</span>
                                                ) : null}
                                            </span>
                                        </li>
                                    ))}
                                </ul>
                            ) : task.pullRequest ? (
                                <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[13px]">
                                    <a
                                        href={task.pullRequest.url}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="pw-underline font-medium text-[var(--app-fg)]"
                                    >
                                        {t('handoff.prLink', { number: task.pullRequest.number })}
                                    </a>
                                    {task.pullRequest.checks && task.pullRequest.checks !== 'none' ? (
                                        <span className={task.pullRequest.checks === 'failing' ? 'font-semibold text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}>
                                            {t(`board.pr.checks.${task.pullRequest.checks}`)}
                                        </span>
                                    ) : null}
                                    {task.pullRequest.mergeState === 'dirty' ? (
                                        <span className="font-semibold text-[var(--app-accent)]">{t('board.pr.conflicts')}</span>
                                    ) : null}
                                </div>
                            ) : (
                                <p className="mt-1.5 text-[13px] text-[var(--app-hint)]">{t('handoff.noChecksYet')}</p>
                            )}
                        </div>
                    </div>
                ) : null}

                {/* Optional expandable auto-review findings ledger */}
                {showFindings && latestReview && latestReview.findings.length > 0 ? (
                    <div className="border-t border-[var(--app-border)] py-2">
                        <ul className="divide-y divide-[var(--app-border)]">
                            {latestReview.findings.map((finding, idx) => (
                                <li key={`${finding.file}:${finding.line ?? ''}:${idx}`} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 py-1.5 text-xs">
                                    <span className={`rounded-full border px-1.5 py-0 text-[10px] font-semibold leading-4 ${
                                        finding.severity === 'major'
                                            ? 'border-[var(--app-accent)] text-[var(--app-accent)]'
                                            : 'border-[var(--app-border)] text-[var(--app-hint)]'
                                    }`}>
                                        {t(`board.detail.autoReview.${finding.severity}`)}
                                    </span>
                                    <span className="font-medium text-[var(--app-fg)]">{finding.title}</span>
                                    <span className="font-mono text-[var(--app-hint)]">
                                        {finding.line ? `${finding.file}:${finding.line}` : finding.file}
                                    </span>
                                    <span className="w-full text-[var(--app-hint)]">{finding.detail}</span>
                                </li>
                            ))}
                        </ul>
                    </div>
                ) : null}

                {/* Footer binary actions */}
                {showFooter ? (
                    <div className="flex flex-wrap items-center gap-2 border-t border-[var(--app-border)] py-2">
                        {actionButtons}
                    </div>
                ) : null}

                {/* Inline rejection form with optional "also save as rule / memory" */}
                {rejectForm}
                {inlineStatusBlock}
            </div>

            {lightboxItem ? (
                <ZoomableLightbox
                    open
                    onClose={() => setLightboxItem(null)}
                    title={lightboxItem.label}
                    ariaLabel={lightboxItem.label}
                >
                    <img src={lightboxItem.url} alt={lightboxItem.label} className="max-h-full max-w-full object-contain" />
                </ZoomableLightbox>
            ) : null}
        </section>
    )
}

function HandoffScreenshotThumb(props: {
    api: ApiClient
    taskId: string
    handoffId: string
    item: TaskHandoffEvidence
    onOpen: (url: string, label: string) => void
}) {
    const { api, taskId, handoffId, item, onOpen } = props
    const [objectUrl, setObjectUrl] = useState<string | null>(null)

    useEffect(() => {
        setObjectUrl(null)
        if (!item.assetId) return
        let cancelled = false
        let createdUrl: string | null = null
        void api.fetchTaskHandoffAsset(taskId, handoffId, item.assetId)
            .then((blob) => {
                if (cancelled) return
                createdUrl = URL.createObjectURL(blob)
                setObjectUrl(createdUrl)
            })
            .catch(() => {
                if (!cancelled) setObjectUrl(null)
            })
        return () => {
            cancelled = true
            if (createdUrl) URL.revokeObjectURL(createdUrl)
        }
    }, [api, taskId, handoffId, item.assetId])

    return (
        <button
            type="button"
            disabled={!objectUrl}
            onClick={() => objectUrl && onOpen(objectUrl, item.label)}
            title={item.summary ? `${item.label} · ${item.summary}` : item.label}
            className="h-10 w-14 shrink-0 cursor-pointer overflow-hidden border border-[var(--app-border)] bg-[var(--app-subtle-bg)] hover:border-[var(--app-fg)] focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--app-accent)] disabled:cursor-default"
        >
            {objectUrl ? (
                <img src={objectUrl} alt={item.label} className="h-full w-full object-cover" />
            ) : (
                <span className="block truncate px-1 text-[10px] text-[var(--app-hint)]">{item.label}</span>
            )}
        </button>
    )
}

function HandoffEvidenceChip(props: { item: TaskHandoffEvidence }) {
    const { item } = props
    const mark = item.passed === false ? '✗' : item.passed === true ? '✓' : '·'
    const markClass = item.passed === false ? 'text-[var(--app-accent)]' : 'text-[var(--app-fg)]'
    const safeHref = item.url && /^https?:\/\//i.test(item.url) ? item.url : null
    const content = (
        <span
            title={item.summary ?? item.label}
            className="inline-flex h-10 max-w-[180px] items-center gap-1 border border-[var(--app-border)] bg-[var(--app-bg)] px-2 font-mono text-[11px] text-[var(--app-fg)]"
        >
            <span className={`shrink-0 font-semibold ${markClass}`}>{mark}</span>
            <span className="truncate">{item.label}</span>
        </span>
    )
    return safeHref ? (
        <a href={safeHref} target="_blank" rel="noreferrer" className="hover:opacity-80">
            {content}
        </a>
    ) : content
}
