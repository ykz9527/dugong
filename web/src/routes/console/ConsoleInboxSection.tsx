import { useMemo, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
    getTaskKind,
    type BatchMergeTasksResponse,
    type SessionSummary,
    type TaskGoal,
    type TaskQueuePulseResponse,
    type TaskSummary
} from '@hapi/protocol'
import { readableError, type ApiClient } from '@/api/client'
import { DiffBreakdownSummary } from '@/components/DiffBreakdownSummary'
import { countAttentionGoals, goalTaskIds, type GoalView } from '@/components/Goals/goalView'
import { StatusDot } from '@/components/Tasks/StatusDot'
import { settingsPillClass, settingsRowClass } from '@/components/settings/SettingsPrimitives'
import { Button } from '@/components/ui/button'
import { useBatchMergeTasks } from '@/hooks/queries/useTaskQueuePulse'
import { isImeComposing } from '@/lib/ime'
import { queryKeys } from '@/lib/query-keys'
import { formatTaskError } from '@/lib/taskError'
import { useTranslation } from '@/lib/use-translation'
import { InboxPermissionStrip } from './InboxPermissionStrip'
import type { InboxFilter, InboxItem } from './inboxScoring'
import type { OpenCard } from './useOpenCard'

/** A running agent silent for this long has probably hung. */
const QUIET_MS = 60 * 60 * 1000
/** Ignore synthetic tiny timestamps (< year 2001) when checking wall-clock silence. */
const REALISTIC_TIMESTAMP_MS = 1_000_000_000_000
const QUOTA_AUTH_ERROR_RE = /quota|rate[\s_-]*limit|429|limit reached|usage limit|credit|billing|unauthenticated|unauthorized|401|sign[\s_-]*in|login|re-?auth|token expired|配额|额度|限流|认证|登录|鉴权/i

type BatchMergeOutcome = {
    response: BatchMergeTasksResponse
    taskMeta: Map<string, { title: string; sessionId: string | null }>
}

type RejectFeedback = {
    title: string
    autoSavedMemory: boolean
}

export function computeStalledTasks(args: {
    tasks: readonly TaskSummary[]
    rows: ReadonlyArray<{ taskId: string | null; sessionId: string | null; lastActiveAt: number }>
    insightsUpdatedAt: number
    sessionsById: Map<string, SessionSummary>
    queuePulse: TaskQueuePulseResponse | null
    now: number
}): {
    quietRunningIds: Set<string>
    quotaAuthBlockedIds: Set<string>
    stalledTaskIds: Set<string>
} {
    const degradedByMachine = new Map<string, Set<string>>()
    for (const machine of args.queuePulse?.machines ?? []) {
        if (machine.quotaDegradedFlavors.length > 0) {
            degradedByMachine.set(machine.machineId, new Set(machine.quotaDegradedFlavors))
        }
    }

    const lastActive = new Map<string, number>()
    for (const row of args.rows) {
        if (row.taskId && row.sessionId) {
            lastActive.set(row.taskId, Math.max(row.lastActiveAt, lastActive.get(row.taskId) ?? 0))
        }
    }

    const quietRunningIds = new Set<string>()
    const quotaAuthBlockedIds = new Set<string>()

    for (const task of args.tasks) {
        if (task.archivedAt !== null) continue
        if (task.column === 'running') {
            if (lastActive.has(task.id) && args.insightsUpdatedAt > 0) {
                const at = Math.max(lastActive.get(task.id) ?? 0, task.updatedAt)
                if (args.insightsUpdatedAt - at > QUIET_MS) {
                    quietRunningIds.add(task.id)
                }
            } else {
                const session = task.currentSessionId ? args.sessionsById.get(task.currentSessionId) : undefined
                const at = Math.max(session?.activeAt ?? 0, session?.updatedAt ?? 0, task.updatedAt)
                if (at >= REALISTIC_TIMESTAMP_MS && args.now - at > QUIET_MS) {
                    quietRunningIds.add(task.id)
                }
            }
        }

        const hasQuotaAuthError = Boolean(task.lastError && QUOTA_AUTH_ERROR_RE.test(task.lastError))
        const onDegradedFlavor = Boolean(
            (task.column === 'running' || task.column === 'ready')
            && task.machineId
            && degradedByMachine.get(task.machineId)?.has(task.spawn.flavor)
        )
        if (hasQuotaAuthError || onDegradedFlavor) {
            quotaAuthBlockedIds.add(task.id)
        }
    }

    return {
        quietRunningIds,
        quotaAuthBlockedIds,
        stalledTaskIds: new Set<string>([...quietRunningIds, ...quotaAuthBlockedIds])
    }
}

export function computePulseDecisions(args: {
    allInboxItems: readonly InboxItem[]
    pendingBySession: Map<string, number>
    goalViews: readonly GoalView[]
    goals: readonly TaskGoal[]
    openProposalCount: number
}) {
    const heldTaskIds = args.goalViews.length > 0 ? goalTaskIds(args.goals) : null
    const standaloneInbox = heldTaskIds
        ? args.allInboxItems.filter((item) => !heldTaskIds.has(item.task.id))
        : args.allInboxItems
    const attentionGoals = countAttentionGoals(args.goalViews)
    let permissions = 0
    let mergeable = 0
    let reviews = 0
    for (const item of standaloneInbox) {
        const pending = item.task.currentSessionId ? args.pendingBySession.get(item.task.currentSessionId) ?? 0 : 0
        if (pending > 0) {
            permissions += 1
        } else if (item.lane === 'mergeable') {
            mergeable += 1
        } else {
            reviews += 1
        }
    }
    return {
        total: args.openProposalCount + standaloneInbox.length + attentionGoals,
        proposals: args.openProposalCount,
        permissions,
        reviews,
        mergeable,
        goals: attentionGoals
    }
}

function getActiveHandoffSummary(item: InboxItem) {
    const summary = item.task.handoffSummary
    if (!summary) return null
    if (summary.decision === null) return summary
    if (item.lane === 'mergeable' && summary.decision === 'accepted') return summary
    return null
}

function resolveInboxChangeSummary(
    item: InboxItem,
    t: ReturnType<typeof useTranslation>['t']
): { text: string; isError: boolean } | null {
    const handoffText = getActiveHandoffSummary(item)?.summary?.trim()
    if (handoffText) return { text: handoffText, isError: false }
    const prTitle = item.openPull?.title?.trim()
    if (prTitle) return { text: prTitle, isError: false }
    const progressText = item.task.progress?.text?.trim()
    if (progressText) return { text: progressText, isError: false }
    const errorText = formatTaskError(item.task.lastError, t)
    if (errorText) return { text: errorText, isError: true }
    return null
}

function formatAutoReviewVerdict(
    item: InboxItem,
    t: ReturnType<typeof useTranslation>['t']
): { text: string; red: boolean } | null {
    const review = item.task.autoReviewSummary
    if (!review) return null
    if (review.pending) return { text: t('console.inbox.meta.autoReviewPending'), red: false }
    if (review.outcome === 'failed') return { text: t('console.inbox.meta.autoReviewFailed'), red: true }
    if (review.outcome === 'ok') {
        return review.majors > 0
            ? { text: t('console.inbox.meta.autoReviewMajors', { count: review.majors }), red: true }
            : { text: t('console.inbox.meta.autoReviewPassed'), red: false }
    }
    return null
}

function ConsoleBatchMergeResult(props: {
    outcome: BatchMergeOutcome
    tasksById: Map<string, TaskSummary>
    onOpenTaskTarget: (taskId: string, sessionId: string | null) => void
    onDismiss: () => void
}) {
    const { outcome, tasksById, onOpenTaskTarget, onDismiss } = props
    const { t } = useTranslation()
    const { summary, results } = outcome.response
    const conflicts = results.filter((entry) => entry.status === 'conflict_requeued')
    const others = results.filter((entry) => entry.status === 'skipped' || entry.status === 'failed')

    return (
        <div
            role="status"
            data-testid="console-batch-merge-result"
            className="mt-3 border-l-2 border-[var(--app-fg)] bg-[var(--app-subtle-bg)] px-3 py-2.5 text-[12.5px]"
        >
            <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 font-medium text-[var(--app-fg)]">
                    <span>{t('console.inbox.batchMerge.summaryMerged', { count: summary.merged })}</span>
                    {summary.conflictRequeued > 0 ? (
                        <span className="font-semibold text-[var(--app-accent)]">
                            {t('console.inbox.batchMerge.summaryConflictRequeued', { count: summary.conflictRequeued })}
                        </span>
                    ) : null}
                    {summary.skipped > 0 ? (
                        <span className="text-[var(--app-hint)]">
                            {t('console.inbox.batchMerge.summarySkipped', { count: summary.skipped })}
                        </span>
                    ) : null}
                    {summary.failed > 0 ? (
                        <span className="font-semibold text-[var(--app-accent)]">
                            {t('console.inbox.batchMerge.summaryFailed', { count: summary.failed })}
                        </span>
                    ) : null}
                </div>
                <button
                    type="button"
                    onClick={onDismiss}
                    className="shrink-0 cursor-pointer text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                >
                    {t('button.dismiss')}
                </button>
            </div>

            {conflicts.map((entry) => {
                const meta = outcome.taskMeta.get(entry.taskId)
                const latestTask = tasksById.get(entry.taskId)
                const title = latestTask?.title ?? meta?.title ?? entry.taskId
                const sessionId = latestTask?.currentSessionId ?? meta?.sessionId ?? null
                return (
                    <div
                        key={`conflict-${entry.taskId}`}
                        data-testid={`batch-merge-conflict-${entry.taskId}`}
                        className="mt-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs"
                    >
                        <span className="font-semibold text-[var(--app-accent)]">
                            {t('console.inbox.batchMerge.conflictBadge')}
                        </span>
                        <button
                            type="button"
                            onClick={() => onOpenTaskTarget(entry.taskId, sessionId)}
                            className="pw-underline cursor-pointer font-medium text-[var(--app-fg)]"
                        >
                            {title}
                        </button>
                        {entry.prNumber ? (
                            <span className="font-mono text-[var(--app-hint)]">PR #{entry.prNumber}</span>
                        ) : null}
                        <span className="text-[var(--app-hint)]">{entry.message}</span>
                    </div>
                )
            })}

            {others.map((entry) => {
                const meta = outcome.taskMeta.get(entry.taskId)
                const title = tasksById.get(entry.taskId)?.title ?? meta?.title ?? entry.taskId
                return (
                    <div
                        key={`other-${entry.taskId}`}
                        className={`mt-1 text-xs ${entry.status === 'failed' ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}
                    >
                        <span className="font-medium">{title}</span>: {entry.message}
                    </div>
                )
            })}
        </div>
    )
}

function InboxRowMeta(props: {
    item: InboxItem
    inGoal: GoalView | undefined
    showEvidenceMeta: boolean
    evidenceCount: number
    openQuestionCount: number
    autoReviewVerdict: { text: string; red: boolean } | null
}) {
    const { item, inGoal, showEvidenceMeta, evidenceCount, openQuestionCount, autoReviewVerdict } = props
    const { t } = useTranslation()

    return (
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-[var(--app-hint)]">
            {inGoal ? (
                <>
                    <span className="inline-flex max-w-[16rem] items-center truncate rounded-full border border-[var(--app-border)] px-2 py-0 text-[11px] font-semibold">
                        <span className="truncate">{inGoal.goal.title}</span>
                    </span>
                    <span>·</span>
                </>
            ) : null}
            <span>{item.repoName}</span>
            {item.openPull ? (
                <>
                    <span>·</span>
                    <span className="font-mono">PR #{item.openPull.number}</span>
                </>
            ) : null}
            {item.openPull?.diffBreakdown ? (
                <>
                    <span>·</span>
                    <DiffBreakdownSummary breakdown={item.openPull.diffBreakdown} />
                </>
            ) : null}
            {showEvidenceMeta ? (
                <>
                    <span>·</span>
                    <span data-testid={`inbox-evidence-${item.task.id}`}>
                        {evidenceCount > 0
                            ? t('console.inbox.meta.evidence', { count: evidenceCount })
                            : t('console.inbox.meta.noEvidence')}
                    </span>
                </>
            ) : null}
            {openQuestionCount > 0 ? (
                <>
                    <span>·</span>
                    <span
                        data-testid={`inbox-questions-${item.task.id}`}
                        className="font-semibold text-[var(--app-accent)]"
                    >
                        {t('console.inbox.meta.questions', { count: openQuestionCount })}
                    </span>
                </>
            ) : null}
            {autoReviewVerdict ? (
                <>
                    <span>·</span>
                    <span
                        data-testid={`inbox-autoreview-${item.task.id}`}
                        className={autoReviewVerdict.red ? 'font-semibold text-[var(--app-accent)]' : ''}
                    >
                        {autoReviewVerdict.text}
                    </span>
                </>
            ) : null}
        </div>
    )
}

function InboxRowRejectForm(props: {
    taskId: string
    reason: string
    isBusy: boolean
    onReasonChange: (value: string) => void
    onSubmit: () => void
    onCancel: () => void
}) {
    const { taskId, reason, isBusy, onReasonChange, onSubmit, onCancel } = props
    const { t } = useTranslation()

    return (
        <form
            data-testid={`inbox-reject-form-${taskId}`}
            onSubmit={(event) => {
                event.preventDefault()
                onSubmit()
            }}
            className="flex flex-wrap items-center gap-2 border-t border-[var(--app-border)] pt-2"
        >
            <input
                type="text"
                value={reason}
                onChange={(event) => onReasonChange(event.target.value)}
                onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                        event.preventDefault()
                        onCancel()
                    }
                    if (event.key === 'Enter' && isImeComposing(event)) {
                        event.preventDefault()
                    }
                }}
                placeholder={t('console.inbox.reject.placeholder')}
                disabled={isBusy}
                autoFocus
                className="min-w-0 flex-1 border-0 border-b border-[var(--app-rule)] bg-transparent py-1 text-[13px] text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:border-[var(--app-accent)] focus:outline-none"
            />
            <Button
                type="submit"
                size="sm"
                data-testid={`inbox-reject-submit-${taskId}`}
                disabled={isBusy || reason.trim().length === 0}
            >
                {isBusy ? t('handoff.action.rejectSending') : t('console.inbox.reject.submit')}
            </Button>
            <button
                type="button"
                disabled={isBusy}
                onClick={onCancel}
                className="cursor-pointer px-2 py-1 text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
            >
                {t('common.cancel')}
            </button>
        </form>
    )
}

function ConsoleInboxRow(props: {
    api: ApiClient | null
    item: InboxItem
    isBusy: boolean
    batchMerging: boolean
    errorForRow: string | null
    pendingRequestsCount: number
    sessionSummary: SessionSummary | null
    inGoal: GoalView | undefined
    isSelectedForMerge: boolean
    isRejectOpen: boolean
    rejectReason: string
    onToggleSelectMerge: () => void
    onOpenTask: () => void
    onSingleAction: (action: 'merge' | 'accept') => void
    onToggleReject: () => void
    onRejectReasonChange: (value: string) => void
    onSubmitReject: () => void
    onCancelReject: () => void
}) {
    const { item, isBusy, batchMerging, errorForRow, pendingRequestsCount, sessionSummary } = props
    const { t } = useTranslation()
    const activeHandoff = getActiveHandoffSummary(item)
    const isAwaitingReply = item.lane === 'in-review'
        && getTaskKind(item.task) === 'conversation'
        && !activeHandoff
    const showEvidenceMeta = Boolean(activeHandoff || (item.lane === 'in-review' && !isAwaitingReply))
    const canInlineReject = Boolean(
        item.task.column === 'review'
        && item.task.archivedAt === null
        && !isAwaitingReply
        && (item.openPull !== null || item.task.handoffSummary?.decision == null)
    )
    const changeSummary = resolveInboxChangeSummary(item, t)
    const autoReviewVerdict = formatAutoReviewVerdict(item, t)

    return (
        <div
            data-dispatch-row={item.task.id}
            className={`${settingsRowClass} flex flex-col gap-2`}
        >
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    {item.batchAction === 'merge' ? (
                        <input
                            type="checkbox"
                            data-testid={`inbox-select-${item.task.id}`}
                            checked={props.isSelectedForMerge}
                            disabled={batchMerging}
                            aria-label={t('console.inbox.batch.selectTask', { title: item.task.title })}
                            onChange={props.onToggleSelectMerge}
                            className="mt-1 h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--app-fg)]"
                        />
                    ) : null}
                    <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                            <StatusDot column={item.task.column} />
                            <button
                                type="button"
                                onClick={props.onOpenTask}
                                className="min-w-0 cursor-pointer truncate text-left text-[14px] font-medium text-[var(--app-fg)] hover:underline"
                            >
                                {item.task.title}
                            </button>
                            {item.tags.slice(0, 3).map((tag) => (
                                <span
                                    key={tag.key}
                                    className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ${
                                        tag.red
                                            ? 'border border-[var(--app-accent)] text-[var(--app-accent)]'
                                            : item.lane === 'mergeable'
                                                ? 'bg-[var(--app-badge-success-bg)] text-[var(--app-badge-success-text)]'
                                                : 'bg-[var(--app-subtle-bg)] text-[var(--app-hint)]'
                                    }`}
                                >
                                    {t(tag.key, tag.params)}
                                </span>
                            ))}
                        </div>

                        {changeSummary ? (
                            <p
                                data-testid={`inbox-summary-${item.task.id}`}
                                title={changeSummary.text}
                                className={`mt-1 truncate text-[12.5px] ${
                                    changeSummary.isError ? 'text-[var(--app-accent)]' : 'text-[var(--app-fg)]'
                                }`}
                            >
                                {changeSummary.text}
                            </p>
                        ) : null}

                        <InboxRowMeta
                            item={item}
                            inGoal={props.inGoal}
                            showEvidenceMeta={showEvidenceMeta}
                            evidenceCount={activeHandoff?.evidenceCount ?? 0}
                            openQuestionCount={activeHandoff?.questionCount ?? 0}
                            autoReviewVerdict={autoReviewVerdict}
                        />

                        {errorForRow ? (
                            <p role="alert" className="mt-1 text-[12px] text-[var(--app-accent)]">
                                {errorForRow}
                            </p>
                        ) : null}
                    </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {item.canQuickMerge ? (
                        <Button type="button" size="sm" disabled={isBusy} onClick={() => props.onSingleAction('merge')}>
                            {t('console.inbox.action.merge')}
                        </Button>
                    ) : item.canQuickAccept ? (
                        <Button type="button" size="sm" disabled={isBusy} onClick={() => props.onSingleAction('accept')}>
                            {t('console.inbox.action.accept')}
                        </Button>
                    ) : null}
                    {canInlineReject ? (
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            data-testid={`inbox-reject-trigger-${item.task.id}`}
                            disabled={isBusy}
                            onClick={props.onToggleReject}
                        >
                            {t('console.inbox.action.reject')}
                        </Button>
                    ) : null}
                    <button
                        type="button"
                        onClick={props.onOpenTask}
                        className="shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-border)] px-3 py-1 text-[12.5px] font-semibold text-[var(--app-fg)] transition-colors hover:border-[var(--app-fg)]"
                    >
                        {item.task.currentSessionId
                            ? t('console.dispatch.action.openSession')
                            : t('console.dispatch.action.details')}
                    </button>
                </div>
            </div>

            {pendingRequestsCount > 0 && item.task.currentSessionId ? (
                <InboxPermissionStrip
                    api={props.api}
                    sessionId={item.task.currentSessionId}
                    sessionSummary={sessionSummary}
                    disabled={isBusy}
                    onOpenSession={props.onOpenTask}
                />
            ) : null}

            {props.isRejectOpen ? (
                <InboxRowRejectForm
                    taskId={item.task.id}
                    reason={props.rejectReason}
                    isBusy={isBusy}
                    onReasonChange={props.onRejectReasonChange}
                    onSubmit={props.onSubmitReject}
                    onCancel={props.onCancelReject}
                />
            ) : null}
        </div>
    )
}

function ConsoleInboxHeader(props: {
    allCount: number
    highRiskCount: number
    batchMergeableCount: number
    selectedCount: number
    allMergeSelected: boolean
    batchMerging: boolean
    actionBusy: boolean
    onToggleSelectAll: () => void
    onBatchMerge: () => void
}) {
    const { t } = useTranslation()
    return (
        <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--app-rule)] pb-2.5">
            <div className="flex flex-wrap items-baseline gap-2.5">
                <h3 className="text-[15px] font-semibold text-[var(--app-fg)]">
                    {t('console.dispatch.waiting.title')}
                </h3>
                {props.allCount > 0 ? (
                    <span className={`pw-eyebrow tabular-nums ${props.highRiskCount > 0 ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>
                        {t('console.dispatch.waiting.count', { count: props.allCount })}
                    </span>
                ) : null}
            </div>
            {props.batchMergeableCount > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                    <button
                        type="button"
                        data-testid="inbox-select-all-merge"
                        disabled={props.batchMerging}
                        onClick={props.onToggleSelectAll}
                        className="cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-border)] px-3 py-1 text-[12px] font-semibold text-[var(--app-fg)] transition-colors hover:border-[var(--app-fg)] disabled:opacity-50"
                    >
                        {props.allMergeSelected
                            ? t('console.inbox.batch.clearSelection')
                            : t('console.inbox.batchMerge.selectAll', { count: props.batchMergeableCount })}
                    </button>
                    <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid="inbox-batch-merge-btn"
                        disabled={props.batchMerging || props.actionBusy || props.selectedCount === 0}
                        onClick={props.onBatchMerge}
                    >
                        {props.batchMerging
                            ? t('console.inbox.batchMerge.running')
                            : t('console.inbox.batchMerge.run', { count: props.selectedCount })}
                    </Button>
                </div>
            ) : null}
        </div>
    )
}

function ConsoleInboxNotices(props: {
    rejectFeedback: RejectFeedback | null
    batchMergeError: string | null
    batchMergeOutcome: BatchMergeOutcome | null
    tasksById: Map<string, TaskSummary>
    onDismissReject: () => void
    onDismissBatchError: () => void
    onDismissBatchOutcome: () => void
    onOpenTaskTarget: (taskId: string, sessionId: string | null) => void
}) {
    const { t } = useTranslation()
    return (
        <>
            {props.rejectFeedback ? (
                <div
                    role="status"
                    data-testid="inbox-reject-notice"
                    className="mt-3 flex items-center justify-between gap-2 border-l-2 border-[var(--app-fg)] bg-[var(--app-subtle-bg)] px-3 py-2 text-[12.5px] text-[var(--app-fg)]"
                >
                    <span>
                        {props.rejectFeedback.autoSavedMemory
                            ? t('console.inbox.reject.sentWithMemory', { title: props.rejectFeedback.title })
                            : t('console.inbox.reject.sent', { title: props.rejectFeedback.title })}
                    </span>
                    <button
                        type="button"
                        onClick={props.onDismissReject}
                        className="shrink-0 cursor-pointer text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                    >
                        {t('button.dismiss')}
                    </button>
                </div>
            ) : null}

            {props.batchMergeError ? (
                <div
                    role="alert"
                    className="mt-3 flex items-center justify-between gap-2 border-l-2 border-[var(--app-accent)] bg-[var(--app-subtle-bg)] px-3 py-2 text-[12.5px] text-[var(--app-accent)]"
                >
                    <span>{props.batchMergeError}</span>
                    <button
                        type="button"
                        onClick={props.onDismissBatchError}
                        className="shrink-0 cursor-pointer text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                    >
                        {t('button.dismiss')}
                    </button>
                </div>
            ) : null}

            {props.batchMergeOutcome ? (
                <ConsoleBatchMergeResult
                    outcome={props.batchMergeOutcome}
                    tasksById={props.tasksById}
                    onOpenTaskTarget={props.onOpenTaskTarget}
                    onDismiss={props.onDismissBatchOutcome}
                />
            ) : null}
        </>
    )
}

function useInboxActions(args: {
    api: ApiClient | null
    activeWorkspaceUserId: string | null
    tasksById: Map<string, TaskSummary>
    activeSelectedMergeIds: string[]
    clearSelection: () => void
}) {
    const { api, activeWorkspaceUserId, tasksById, activeSelectedMergeIds, clearSelection } = args
    const queryClient = useQueryClient()
    const batchMergeMutation = useBatchMergeTasks(api, activeWorkspaceUserId)

    const [busyTaskId, setBusyTaskId] = useState<string | null>(null)
    const [rowError, setRowError] = useState<{ taskId: string; message: string } | null>(null)
    const [rejectingTaskId, setRejectingTaskId] = useState<string | null>(null)
    const [rejectReason, setRejectReason] = useState('')
    const [rejectFeedback, setRejectFeedback] = useState<RejectFeedback | null>(null)
    const [batchMergeOutcome, setBatchMergeOutcome] = useState<BatchMergeOutcome | null>(null)
    const [batchMergeError, setBatchMergeError] = useState<string | null>(null)

    const handleSingleAction = async (item: InboxItem, action: 'merge' | 'accept') => {
        if (!api) return
        setBusyTaskId(item.task.id)
        setRowError(null)
        setBatchMergeOutcome(null)
        setBatchMergeError(null)
        try {
            if (action === 'merge') {
                await api.mergeTaskPullRequest(item.task.id, { method: 'squash', deploy: false })
            } else {
                await api.acceptTaskHandoff(item.task.id)
            }
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.tasks }),
                queryClient.invalidateQueries({ queryKey: queryKeys.taskHandoffs(item.task.id) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.taskQueuePulseAll })
            ])
        } catch (error) {
            setRowError({ taskId: item.task.id, message: readableError(error) })
        } finally {
            setBusyTaskId(null)
        }
    }

    const handleInlineRejectSubmit = async (item: InboxItem) => {
        const trimmed = rejectReason.trim()
        if (!api || !trimmed) return
        setBusyTaskId(item.task.id)
        setRowError(null)
        setRejectFeedback(null)
        try {
            const result = await api.rejectTaskHandoff(item.task.id, trimmed)
            setRejectingTaskId(null)
            setRejectReason('')
            setRejectFeedback({ title: item.task.title, autoSavedMemory: Boolean(result?.autoSavedMemory) })
            const invalidations: Array<Promise<unknown>> = [
                queryClient.invalidateQueries({ queryKey: queryKeys.tasks }),
                queryClient.invalidateQueries({ queryKey: queryKeys.taskHandoffs(item.task.id) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.taskQueuePulseAll })
            ]
            if (result?.autoSavedMemory && activeWorkspaceUserId) {
                invalidations.push(queryClient.invalidateQueries({ queryKey: queryKeys.assistantMemories(activeWorkspaceUserId) }))
            }
            await Promise.all(invalidations)
        } catch (error) {
            setRowError({ taskId: item.task.id, message: readableError(error) })
        } finally {
            setBusyTaskId(null)
        }
    }

    const handleSerialBatchMerge = async () => {
        if (!api || activeSelectedMergeIds.length === 0) return
        setRowError(null)
        setBatchMergeError(null)
        setBatchMergeOutcome(null)
        const taskMeta = new Map<string, { title: string; sessionId: string | null }>()
        for (const taskId of activeSelectedMergeIds) {
            const task = tasksById.get(taskId)
            taskMeta.set(taskId, { title: task?.title ?? taskId, sessionId: task?.currentSessionId ?? null })
        }
        try {
            const response = await batchMergeMutation.batchMerge({ taskIds: activeSelectedMergeIds, method: 'squash' })
            clearSelection()
            setBatchMergeOutcome({ response, taskMeta })
        } catch (error) {
            setBatchMergeError(readableError(error))
        }
    }

    return {
        batchMerging: batchMergeMutation.isPending,
        busyTaskId,
        rowError,
        setRowError,
        rejectingTaskId,
        setRejectingTaskId,
        rejectReason,
        setRejectReason,
        rejectFeedback,
        setRejectFeedback,
        batchMergeOutcome,
        setBatchMergeOutcome,
        batchMergeError,
        setBatchMergeError,
        handleSingleAction,
        handleInlineRejectSubmit,
        handleSerialBatchMerge
    }
}

export function ConsoleInboxSection(props: {
    api: ApiClient | null
    activeWorkspaceUserId: string | null
    tasksLoading: boolean
    allInboxItems: InboxItem[]
    visibleInboxItems: InboxItem[]
    inboxByTaskId: Map<string, InboxItem>
    tasksById: Map<string, TaskSummary>
    sessionsById: Map<string, SessionSummary>
    pendingBySession: Map<string, number>
    goalByTask: Map<string, GoalView>
    waitingRows: TaskSummary[]
    openCard: OpenCard | null
    renderWindow: (card: OpenCard) => ReactNode
    filter: InboxFilter
    onFilterChange: (next: InboxFilter) => void
    stalledFilterActive: boolean
    stalledCount: number
    onClearStalledFilter: () => void
    hasMatchingTaskFilter: boolean
    filterChips: ReactNode
    onOpenTask: (task: TaskSummary) => void
    onOpenTaskTarget: (taskId: string, sessionId: string | null) => void
}) {
    const { api, activeWorkspaceUserId, allInboxItems, visibleInboxItems, waitingRows, openCard } = props
    const { t } = useTranslation()
    const [selectedMergeIds, setSelectedMergeIds] = useState<string[]>([])

    const highRiskCount = useMemo(
        () => allInboxItems.filter((item) => item.riskLevel === 'high').length,
        [allInboxItems]
    )
    const batchMergeableItems = useMemo(
        () => visibleInboxItems.filter((item) => item.batchAction === 'merge'),
        [visibleInboxItems]
    )
    const batchMergeableIdSet = useMemo(
        () => new Set(batchMergeableItems.map((item) => item.task.id)),
        [batchMergeableItems]
    )
    const activeSelectedMergeIds = useMemo(
        () => selectedMergeIds.filter((id) => batchMergeableIdSet.has(id)),
        [selectedMergeIds, batchMergeableIdSet]
    )
    const selectedMergeIdSet = useMemo(() => new Set(activeSelectedMergeIds), [activeSelectedMergeIds])
    const allMergeSelected = batchMergeableItems.length > 0 && activeSelectedMergeIds.length === batchMergeableItems.length

    const actions = useInboxActions({
        api,
        activeWorkspaceUserId,
        tasksById: props.tasksById,
        activeSelectedMergeIds,
        clearSelection: () => setSelectedMergeIds([])
    })

    return (
        <section className="pw-section" data-testid="dispatch-waiting-section">
            <ConsoleInboxHeader
                allCount={allInboxItems.length}
                highRiskCount={highRiskCount}
                batchMergeableCount={batchMergeableItems.length}
                selectedCount={activeSelectedMergeIds.length}
                allMergeSelected={allMergeSelected}
                batchMerging={actions.batchMerging}
                actionBusy={actions.busyTaskId !== null}
                onToggleSelectAll={() => setSelectedMergeIds(allMergeSelected ? [] : batchMergeableItems.map((item) => item.task.id))}
                onBatchMerge={() => void actions.handleSerialBatchMerge()}
            />

            {allInboxItems.length >= 4 ? (
                <div className="mt-3 flex flex-wrap gap-1.5" role="tablist" aria-label={t('console.dispatch.waiting.title')}>
                    {(['all', 'high', 'review', 'mergeable'] as const).map((key) => (
                        <button
                            key={key}
                            type="button"
                            role="tab"
                            aria-selected={props.filter === key}
                            onClick={() => props.onFilterChange(key)}
                            className={settingsPillClass(props.filter === key)}
                        >
                            {t(`console.inbox.filter.${key}`)}
                        </button>
                    ))}
                </div>
            ) : null}

            {props.stalledFilterActive ? (
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    <span
                        data-testid="stalled-filter-chip"
                        className="inline-flex items-center gap-2 rounded-full border border-[var(--app-accent)] px-2.5 py-0.5 text-xs font-semibold text-[var(--app-accent)]"
                    >
                        <span>{t('console.pulse.stalled.filterChip', { count: props.stalledCount })}</span>
                        <button
                            type="button"
                            onClick={props.onClearStalledFilter}
                            className="cursor-pointer underline-offset-2 hover:underline"
                        >
                            {t('console.pulse.stalled.clearFilter')}
                        </button>
                    </span>
                </div>
            ) : null}

            {props.filterChips}

            <ConsoleInboxNotices
                rejectFeedback={actions.rejectFeedback}
                batchMergeError={actions.batchMergeError}
                batchMergeOutcome={actions.batchMergeOutcome}
                tasksById={props.tasksById}
                onDismissReject={() => actions.setRejectFeedback(null)}
                onDismissBatchError={() => actions.setBatchMergeError(null)}
                onDismissBatchOutcome={() => actions.setBatchMergeOutcome(null)}
                onOpenTaskTarget={props.onOpenTaskTarget}
            />

            <div className="border-b border-[var(--app-border)]">
                {props.tasksLoading ? (
                    <div className={`${settingsRowClass} text-[13px] text-[var(--app-hint)]`}>
                        {t('common.loading')}
                    </div>
                ) : waitingRows.length === 0 ? (
                    <div className={`${settingsRowClass} text-[13.5px] text-[var(--app-hint)]`}>
                        {props.hasMatchingTaskFilter || props.stalledFilterActive
                            ? t('console.dispatch.waiting.noMatch')
                            : t('console.dispatch.waiting.empty')}
                    </div>
                ) : (
                    waitingRows.map((task) => {
                        if (openCard?.task.id === task.id) return props.renderWindow(openCard)
                        const item = props.inboxByTaskId.get(task.id)
                        if (!item) return null
                        const sessionId = item.task.currentSessionId
                        const isRejectOpen = actions.rejectingTaskId === item.task.id
                        return (
                            <ConsoleInboxRow
                                key={item.task.id}
                                api={api}
                                item={item}
                                isBusy={actions.batchMerging || actions.busyTaskId === item.task.id}
                                batchMerging={actions.batchMerging}
                                errorForRow={actions.rowError?.taskId === item.task.id ? actions.rowError.message : null}
                                pendingRequestsCount={sessionId ? props.pendingBySession.get(sessionId) ?? 0 : 0}
                                sessionSummary={sessionId ? props.sessionsById.get(sessionId) ?? null : null}
                                inGoal={props.goalByTask.get(item.task.id)}
                                isSelectedForMerge={selectedMergeIdSet.has(item.task.id)}
                                isRejectOpen={isRejectOpen}
                                rejectReason={actions.rejectReason}
                                onToggleSelectMerge={() => setSelectedMergeIds((current) => (
                                    current.includes(item.task.id)
                                        ? current.filter((id) => id !== item.task.id)
                                        : [...current, item.task.id]
                                ))}
                                onOpenTask={() => props.onOpenTask(item.task)}
                                onSingleAction={(action) => void actions.handleSingleAction(item, action)}
                                onToggleReject={() => {
                                    actions.setRejectingTaskId(isRejectOpen ? null : item.task.id)
                                    actions.setRejectReason('')
                                    actions.setRowError(null)
                                }}
                                onRejectReasonChange={actions.setRejectReason}
                                onSubmitReject={() => void actions.handleInlineRejectSubmit(item)}
                                onCancelReject={() => {
                                    actions.setRejectingTaskId(null)
                                    actions.setRejectReason('')
                                }}
                            />
                        )
                    })
                )}
            </div>
        </section>
    )
}
