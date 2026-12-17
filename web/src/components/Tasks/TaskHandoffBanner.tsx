import { useEffect, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { TaskAutoReview, TaskHandoff, TaskHandoffEvidence, TaskSummary } from '@hapi/protocol'
import { readableError, type ApiClient } from '@/api/client'
import { ZoomableLightbox } from '@/components/ZoomableLightbox'
import { useTasks } from '@/hooks/queries/useTasks'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { queryKeys } from '@/lib/query-keys'
import { useTranslation } from '@/lib/use-translation'

/**
 * dugong 2.0 handoff card (`docs/dugong-2.0/frontend-changes.html` §3,
 * `handoff-explained.html`).
 *
 * Shown directly under the session header only for pilot workspace users when
 * the session's task is in `review` and has a submitted handoff, an open PR,
 * or an automatic review. Collapsible to a one-line summary bar.
 */
type PostMergeNotice = {
    taskId: string
    text: string
    isError: boolean
}

export function TaskHandoffBanner(props: {
    api: ApiClient | null
    sessionId: string
}) {
    const { api, sessionId } = props
    const { t } = useTranslation()
    const { activeUser } = useActiveWorkspaceUser(api)
    const { tasks } = useTasks(api, { includeArchived: true })
    const [postMergeNotice, setPostMergeNotice] = useState<PostMergeNotice | null>(null)

    useEffect(() => {
        setPostMergeNotice(null)
    }, [sessionId])

    const task = useMemo(
        () => tasks.find((row) => row.currentSessionId === sessionId) ?? null,
        [tasks, sessionId]
    )

    if (!api || activeUser?.pilot !== true || !task || task.archivedAt !== null) {
        return null
    }

    if (task.column !== 'review') {
        if (!postMergeNotice || postMergeNotice.taskId !== task.id) return null
        return (
            <section
                aria-label={t('handoff.title')}
                data-testid="task-handoff-merge-notice"
                className="border-b border-[var(--app-rule)] bg-[var(--app-bg)]"
            >
                <div className="mx-auto flex w-full max-w-content items-center gap-3 px-4 py-2 text-xs sm:px-6">
                    <span
                        role={postMergeNotice.isError ? 'alert' : 'status'}
                        className={postMergeNotice.isError ? 'font-medium text-[var(--app-accent)]' : 'text-[var(--app-fg)]'}
                    >
                        {postMergeNotice.text}
                    </span>
                    <button
                        type="button"
                        onClick={() => setPostMergeNotice(null)}
                        className="ml-auto cursor-pointer text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                    >
                        {t('button.dismiss')}
                    </button>
                </div>
            </section>
        )
    }

    return (
        <TaskHandoffBannerInner
            key={task.id}
            api={api}
            task={task}
            onMergeNotice={(notice) => setPostMergeNotice(notice ? { taskId: task.id, ...notice } : null)}
        />
    )
}

export function TaskHandoffBannerInner(props: {
    api: ApiClient
    task: TaskSummary
    onMergeNotice?: (notice: { text: string; isError: boolean } | null) => void
}) {
    const { api, task, onMergeNotice } = props
    const { t } = useTranslation()
    const queryClient = useQueryClient()

    const handoffsQuery = useQuery({
        queryKey: queryKeys.taskHandoffs(task.id),
        queryFn: async () => await api.getTaskHandoffs(task.id),
        enabled: true
    })

    const hasPull = task.pullRequest !== null
    const reviewsQuery = useQuery({
        queryKey: queryKeys.taskAutoReviews(task.id),
        queryFn: async () => await api.getTaskAutoReviews(task.id),
        enabled: hasPull
    })

    const handoffs = handoffsQuery.data?.handoffs ?? []
    const deployAvailable = handoffsQuery.data?.deployAvailable === true
    const reviews = reviewsQuery.data?.reviews ?? []
    const latest: TaskHandoff | null = handoffs[0] ?? null
    const previous: TaskHandoff | null = handoffs[1] ?? null
    const latestReview: TaskAutoReview | null = reviews[0] ?? null
    const isAutoReviewing = task.autoReviewSummary?.pending === true
    const hasOpenPull = task.pullRequest?.state === 'open'

    const [collapsed, setCollapsed] = useState(false)
    const [diffOnly, setDiffOnly] = useState(false)
    const [showFindings, setShowFindings] = useState(false)
    const [rejectOpen, setRejectOpen] = useState(false)
    const [rejectReason, setRejectReason] = useState('')
    const [busyAction, setBusyAction] = useState<'accept' | 'reject' | 'merge' | null>(null)
    const [actionError, setActionError] = useState<string | null>(null)
    const [actionNotice, setActionNotice] = useState<string | null>(null)
    const [lightboxItem, setLightboxItem] = useState<{ url: string; label: string } | null>(null)

    const shouldRender = Boolean(latest || hasOpenPull || latestReview || isAutoReviewing)

    const prevChangeSet = useMemo(
        () => new Set(previous?.changes ?? []),
        [previous]
    )
    const visibleChanges = useMemo(() => {
        if (!latest) return []
        if (!diffOnly || !previous) return latest.changes
        const added = latest.changes.filter((item) => !prevChangeSet.has(item))
        return added.length > 0 ? added : latest.changes
    }, [latest, diffOnly, previous, prevChangeSet])

    const screenshotItems = useMemo(
        () => (latest?.evidence ?? []).filter((item) => item.kind === 'screenshot' && Boolean(item.assetId)),
        [latest]
    )
    const otherEvidenceItems = useMemo(
        () => (latest?.evidence ?? []).filter((item) => !(item.kind === 'screenshot' && Boolean(item.assetId))),
        [latest]
    )

    useEffect(() => {
        setLightboxItem(null)
    }, [latest?.id])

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
        await queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
    }

    const handleAccept = async () => {
        setBusyAction('accept')
        setActionError(null)
        setActionNotice(null)
        try {
            await api.acceptTaskHandoff(task.id)
            setRejectOpen(false)
            await refreshTaskQueries()
        } catch (error) {
            setActionError(readableError(error))
        } finally {
            setBusyAction(null)
        }
    }

    const handleRejectSubmit = async () => {
        const trimmed = rejectReason.trim()
        if (!trimmed) return
        setBusyAction('reject')
        setActionError(null)
        setActionNotice(null)
        try {
            await api.rejectTaskHandoff(task.id, trimmed)
            setRejectReason('')
            setRejectOpen(false)
            await refreshTaskQueries()
        } catch (error) {
            setActionError(readableError(error))
        } finally {
            setBusyAction(null)
        }
    }

    const handleMerge = async (deploy: boolean) => {
        setBusyAction('merge')
        setActionError(null)
        setActionNotice(null)
        onMergeNotice?.(null)
        try {
            const result = await api.mergeTaskPullRequest(task.id, { method: 'squash', deploy })
            if (deploy && result.deploy) {
                const notice = result.deploy.started
                    ? { text: t('handoff.deployStarted'), isError: false }
                    : { text: t('handoff.deploySkipped', { error: result.deploy.error ?? '' }), isError: true }
                setActionNotice(notice.text)
                onMergeNotice?.(notice)
            }
            await refreshTaskQueries()
        } catch (error) {
            setActionError(readableError(error))
        } finally {
            setBusyAction(null)
        }
    }

    const canMergePull = Boolean(task.pullRequest && task.pullRequest.state === 'open' && !task.pullRequest.isDraft)
    const passCount = latest ? latest.checks.filter((c) => c.status === 'pass').length : 0
    const questionCount = latest ? latest.checks.filter((c) => c.status === 'question').length : 0
    const failCount = latest ? latest.checks.filter((c) => c.status === 'fail').length : 0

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
                        {latest ? ` v${latest.version}` : ''}
                    </span>
                    {latest && latest.checks.length > 0 ? (
                        <span className="tabular-nums text-[var(--app-hint)]">
                            ✓ {passCount}/{latest.checks.length}
                            {questionCount > 0 ? (
                                <span className="ml-1.5 font-semibold text-[var(--app-accent)]">? {questionCount}</span>
                            ) : null}
                            {failCount > 0 ? (
                                <span className="ml-1.5 font-semibold text-[var(--app-accent)]">✗ {failCount}</span>
                            ) : null}
                        </span>
                    ) : null}
                    {latest ? (
                        <span className="text-[var(--app-hint)]">
                            {latest.evidence.length > 0
                                ? t('lanes.badge.evidence', { n: latest.evidence.length })
                                : t('handoff.noEvidence')}
                        </span>
                    ) : null}
                    {reviewText ? (
                        <span className={majors > 0 ? 'font-semibold text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}>
                            {reviewText}
                        </span>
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

    return (
        <section
            aria-label={t('handoff.title')}
            data-testid="task-handoff-banner"
            className="border-b border-[var(--app-rule)] bg-[var(--app-bg)]"
        >
            <div className="mx-auto w-full max-w-content px-4 sm:px-6">
                <div className="grid grid-cols-1 gap-4 py-3 md:grid-cols-3 md:gap-6">
                    {/* Column 1: Changes */}
                    <div className="min-w-0">
                        <div className="flex items-center gap-2">
                            <span className="pw-eyebrow text-[var(--app-hint)]">{t('handoff.changes')}</span>
                            {latest ? (
                                <span className="rounded-full border border-[var(--app-border)] px-1.5 py-0 text-[10px] font-semibold leading-4 text-[var(--app-hint)]">
                                    v{latest.version}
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
                        {latest && visibleChanges.length > 0 ? (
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

                    {/* Column 2: Acceptance checks */}
                    <div className="min-w-0">
                        <div className="pw-eyebrow text-[var(--app-hint)]">{t('handoff.checks')}</div>
                        {latest && latest.checks.length > 0 ? (
                            <ul className="mt-1.5 space-y-1 text-[13px] leading-snug text-[var(--app-fg)]">
                                {latest.checks.map((check, idx) => (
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

                    {/* Column 3: Evidence + Auto-review */}
                    <div className="min-w-0">
                        <div className="pw-eyebrow text-[var(--app-hint)]">{t('handoff.evidenceReview')}</div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            {latest && screenshotItems.map((item) => (
                                <HandoffScreenshotThumb
                                    key={item.assetId}
                                    api={api}
                                    taskId={task.id}
                                    handoffId={latest.id}
                                    item={item}
                                    onOpen={(url, label) => setLightboxItem({ url, label })}
                                />
                            ))}
                            {otherEvidenceItems.map((item, idx) => (
                                <HandoffEvidenceChip key={`${idx}-${item.label}`} item={item} />
                            ))}
                            {(!latest || latest.evidence.length === 0) ? (
                                <span className="text-xs text-[var(--app-hint)]">{t('handoff.noEvidence')}</span>
                            ) : null}
                        </div>
                        {reviewText ? (
                            <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                                <span className={majors > 0 ? 'font-semibold text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}>
                                    {reviewText}
                                </span>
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
                            </div>
                        ) : null}
                    </div>
                </div>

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

                {/* Footer actions */}
                <div className="flex flex-wrap items-center gap-2 border-t border-[var(--app-border)] pb-3 pt-2.5">
                    <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() => void handleAccept()}
                        className="pw-sweep cursor-pointer rounded-full border border-[var(--app-fg)] bg-[var(--app-fg)] px-3.5 py-1 text-xs font-semibold text-[var(--app-bg)] disabled:opacity-50"
                    >
                        {busyAction === 'accept' ? t('handoff.action.accepting') : t('handoff.action.accept')}
                    </button>

                    <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() => {
                            setRejectOpen((v) => !v)
                            setActionError(null)
                        }}
                        className="pw-ghost-sweep cursor-pointer rounded-full border border-[var(--app-fg)] px-3.5 py-1 text-xs font-semibold text-[var(--app-fg)] disabled:opacity-50"
                    >
                        {t('handoff.action.reject')}
                    </button>

                    {canMergePull ? (
                        deployAvailable ? (
                            <>
                                <button
                                    type="button"
                                    disabled={busyAction !== null}
                                    onClick={() => void handleMerge(true)}
                                    className="pw-ghost-sweep cursor-pointer rounded-full border border-[var(--app-fg)] px-3.5 py-1 text-xs font-semibold text-[var(--app-fg)] disabled:opacity-50"
                                >
                                    {busyAction === 'merge' ? t('handoff.action.merging') : t('handoff.action.mergeAndDeploy')}
                                </button>
                                <button
                                    type="button"
                                    disabled={busyAction !== null}
                                    onClick={() => void handleMerge(false)}
                                    className="cursor-pointer px-1 text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)] disabled:opacity-50"
                                >
                                    {t('handoff.action.mergeOnly')}
                                </button>
                            </>
                        ) : (
                            <button
                                type="button"
                                disabled={busyAction !== null}
                                onClick={() => void handleMerge(false)}
                                className="pw-ghost-sweep cursor-pointer rounded-full border border-[var(--app-fg)] px-3.5 py-1 text-xs font-semibold text-[var(--app-fg)] disabled:opacity-50"
                            >
                                {busyAction === 'merge' ? t('handoff.action.merging') : t('handoff.action.merge')}
                            </button>
                        )
                    ) : null}

                    {latest?.decision ? (
                        <span className="text-xs text-[var(--app-hint)]">
                            {t(`handoff.decision.${latest.decision}`)}
                        </span>
                    ) : null}

                    <button
                        type="button"
                        onClick={() => setCollapsed(true)}
                        className="ml-auto cursor-pointer text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                    >
                        {t('handoff.action.collapse')} ⌃
                    </button>
                </div>

                {/* Inline rejection input */}
                {rejectOpen ? (
                    <form
                        onSubmit={(event) => {
                            event.preventDefault()
                            void handleRejectSubmit()
                        }}
                        className="flex flex-wrap items-center gap-2 border-t border-[var(--app-border)] pb-3 pt-2.5"
                    >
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
                    </form>
                ) : null}

                {actionError ? (
                    <p role="alert" className="pb-2.5 text-xs text-[var(--app-accent)]">{actionError}</p>
                ) : null}
                {actionNotice ? (
                    <p role="status" className="pb-2.5 text-xs text-[var(--app-hint)]">{actionNotice}</p>
                ) : null}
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
            className="h-11 w-16 shrink-0 cursor-pointer overflow-hidden border border-[var(--app-border)] bg-[var(--app-subtle-bg)] hover:border-[var(--app-fg)] focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--app-accent)] disabled:cursor-default"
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
            className="inline-flex h-11 max-w-[180px] items-center gap-1 border border-[var(--app-border)] bg-[var(--app-bg)] px-2 font-mono text-[11px] text-[var(--app-fg)]"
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
