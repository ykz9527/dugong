import { useState } from 'react'
import type { AssistantProposal, AssistantProposalExecutionResult } from '@hapi/protocol'
import { readableError } from '@/api/client'
import { formatProposalActionPreview } from '@/components/Assistant/AssistantQuestionsTab'
import { Button } from '@/components/ui/button'
import type {
    useApproveAssistantProposal,
    useRejectAssistantProposal
} from '@/hooks/queries/useAssistant'
import { isImeComposing } from '@/lib/ime'
import { formatRelativeTime } from '@/lib/relativeTime'
import { useTranslation } from '@/lib/use-translation'

type ApproveProposal = ReturnType<typeof useApproveAssistantProposal>
type RejectProposal = ReturnType<typeof useRejectAssistantProposal>

type ProposalFeedback =
    | { kind: 'approved'; title: string; result: AssistantProposalExecutionResult }
    | { kind: 'rejected'; title: string; note?: string }
    | { kind: 'error'; title: string; message: string }

function ProposalFeedbackBanner(props: {
    feedback: ProposalFeedback
    taskTitles: Map<string, string>
    onDismiss: () => void
    onOpenSession?: (sessionId: string) => void
    onOpenGoal?: (goalId: string) => void
    onOpenTask?: (taskId: string) => void
}) {
    const { feedback, taskTitles, onDismiss, onOpenSession, onOpenGoal, onOpenTask } = props
    const { t } = useTranslation()
    const isError = feedback.kind === 'error' || (feedback.kind === 'approved' && !feedback.result.ok)

    return (
        <div
            role={isError ? 'alert' : 'status'}
            data-testid="console-proposal-feedback"
            className={`mt-3 border-l-2 bg-[var(--app-subtle-bg)] px-3 py-2 text-[12.5px] ${
                isError ? 'border-[var(--app-accent)]' : 'border-[var(--app-fg)]'
            }`}
        >
            <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                    {feedback.kind === 'approved' ? (
                        <ApprovedFeedbackBody
                            title={feedback.title}
                            result={feedback.result}
                            taskTitles={taskTitles}
                            onOpenGoal={onOpenGoal}
                            onOpenSession={onOpenSession}
                            onOpenTask={onOpenTask}
                        />
                    ) : feedback.kind === 'rejected' ? (
                        <div className="text-[var(--app-fg)]">
                            {feedback.note
                                ? t('console.proposals.feedback.rejectedWithNote', { title: feedback.title, note: feedback.note })
                                : t('console.proposals.feedback.rejected', { title: feedback.title })}
                        </div>
                    ) : (
                        <div className="text-[var(--app-accent)]">
                            {feedback.title}: {feedback.message}
                        </div>
                    )}
                </div>
                <button
                    type="button"
                    onClick={onDismiss}
                    className="shrink-0 cursor-pointer text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                >
                    {t('button.dismiss')}
                </button>
            </div>
        </div>
    )
}

function ApprovedFeedbackBody(props: {
    title: string
    result: AssistantProposalExecutionResult
    taskTitles: Map<string, string>
    onOpenSession?: (sessionId: string) => void
    onOpenGoal?: (goalId: string) => void
    onOpenTask?: (taskId: string) => void
}) {
    const { title, result, taskTitles, onOpenGoal, onOpenSession, onOpenTask } = props
    const { t } = useTranslation()
    const hasCreatedLinks = Boolean(result.createdGoalId || result.createdSessionId || result.createdTaskId)

    return (
        <>
            <div className={`font-semibold ${result.ok ? 'text-[var(--app-fg)]' : 'text-[var(--app-accent)]'}`}>
                {result.ok
                    ? t('console.proposals.feedback.executed', { title })
                    : t('console.proposals.feedback.failed', { title })}
            </div>
            {result.summary ? (
                <p className={`mt-0.5 ${result.ok ? 'text-[var(--app-fg)]' : 'text-[var(--app-accent)]'}`}>
                    {result.summary}
                </p>
            ) : null}
            {result.error && result.error !== result.summary ? (
                <p className="mt-0.5 text-[var(--app-accent)]">{result.error}</p>
            ) : null}
            {result.details && result.details.length > 0 ? (
                <ul className="mt-1 space-y-0.5 text-xs text-[var(--app-hint)]">
                    {result.details.slice(0, 5).map((line, index) => (
                        <li key={index} className="break-words">· {line}</li>
                    ))}
                </ul>
            ) : null}
            {result.failedItems && result.failedItems.length > 0 ? (
                <ul className="mt-1 space-y-0.5 text-xs text-[var(--app-accent)]">
                    {result.failedItems.map((entry) => (
                        <li key={entry.id} className="break-words">
                            {taskTitles.get(entry.id) ?? entry.id}: {entry.error}
                        </li>
                    ))}
                </ul>
            ) : null}
            {hasCreatedLinks ? (
                <div className="mt-1.5 flex flex-wrap gap-2">
                    {result.createdGoalId && onOpenGoal ? (
                        <button
                            type="button"
                            onClick={() => onOpenGoal(result.createdGoalId!)}
                            className="pw-underline cursor-pointer text-xs font-semibold text-[var(--app-fg)]"
                        >
                            {t('console.proposals.feedback.openGoal')}
                        </button>
                    ) : null}
                    {result.createdSessionId && onOpenSession ? (
                        <button
                            type="button"
                            onClick={() => onOpenSession(result.createdSessionId!)}
                            className="pw-underline cursor-pointer text-xs font-semibold text-[var(--app-fg)]"
                        >
                            {t('console.proposals.feedback.openSession')}
                        </button>
                    ) : result.createdTaskId && onOpenTask ? (
                        <button
                            type="button"
                            onClick={() => onOpenTask(result.createdTaskId!)}
                            className="pw-underline cursor-pointer text-xs font-semibold text-[var(--app-fg)]"
                        >
                            {t('console.proposals.feedback.openTask')}
                        </button>
                    ) : null}
                </div>
            ) : null}
        </>
    )
}

function ProposalCard(props: {
    proposal: AssistantProposal
    taskTitles: Map<string, string>
    busy: boolean
    isApproving: boolean
    isRejecting: boolean
    isRejectOpen: boolean
    rejectNote: string
    onRejectNoteChange: (note: string) => void
    onApprove: () => void
    onToggleReject: () => void
    onCancelReject: () => void
    onSubmitReject: () => void
}) {
    const { proposal, taskTitles, busy, isApproving, isRejecting, isRejectOpen, rejectNote } = props
    const { t } = useTranslation()
    const isUrgent = proposal.severity === 'urgent'
    const preview = formatProposalActionPreview(proposal.action, taskTitles, t)
    const relativeTime = formatRelativeTime(proposal.createdAt, t)

    return (
        <article data-testid={`console-proposal-${proposal.id}`} className="py-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span
                            className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                                isUrgent
                                    ? 'border-[var(--app-accent)] text-[var(--app-accent)]'
                                    : 'border-[var(--app-border)] text-[var(--app-fg)]'
                            }`}
                        >
                            {t(`assistant.proposals.kind.${proposal.kind}`)}
                        </span>
                        {isUrgent ? (
                            <span className="inline-flex items-center gap-1 font-semibold text-[var(--app-accent)]">
                                <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[var(--app-accent)]" />
                                {t('assistant.proposals.severity.urgent')}
                            </span>
                        ) : null}
                        {relativeTime ? (
                            <span className="text-[var(--app-hint)]">{relativeTime}</span>
                        ) : null}
                    </div>

                    <p className="mt-1.5 break-words text-[14px] font-medium text-[var(--app-fg)]">
                        {proposal.title}
                    </p>
                    <p className="mt-0.5 break-words text-[13px] text-[var(--app-fg)]">
                        {proposal.summary}
                    </p>
                    {proposal.rationale && proposal.rationale !== proposal.summary ? (
                        <p className="mt-0.5 break-words text-[12px] text-[var(--app-hint)]">
                            {proposal.rationale}
                        </p>
                    ) : null}

                    <div className="mt-2 border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-2.5 py-1.5 text-xs text-[var(--app-fg)]">
                        <span className="pw-eyebrow mr-2 text-[var(--app-hint)]">
                            {t('assistant.proposals.actionLabel')}
                        </span>
                        <span className="break-words font-mono">{preview}</span>
                    </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                        type="button"
                        size="sm"
                        data-testid={`console-proposal-approve-${proposal.id}`}
                        disabled={busy}
                        onClick={props.onApprove}
                    >
                        {isApproving ? t('assistant.proposals.running') : t('assistant.proposals.approve')}
                    </Button>
                    <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid={`console-proposal-reject-${proposal.id}`}
                        disabled={busy}
                        onClick={props.onToggleReject}
                    >
                        {isRejecting ? t('console.proposals.rejecting') : t('console.proposals.reject')}
                    </Button>
                </div>
            </div>

            {isRejectOpen ? (
                <form
                    data-testid={`console-proposal-reject-form-${proposal.id}`}
                    onSubmit={(event) => {
                        event.preventDefault()
                        props.onSubmitReject()
                    }}
                    className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-[var(--app-border)] pt-2"
                >
                    <input
                        type="text"
                        value={rejectNote}
                        onChange={(event) => props.onRejectNoteChange(event.target.value)}
                        onKeyDown={(event) => {
                            if (event.key === 'Escape') {
                                event.preventDefault()
                                props.onCancelReject()
                            }
                            if (event.key === 'Enter' && isImeComposing(event)) {
                                event.preventDefault()
                            }
                        }}
                        placeholder={t('console.proposals.rejectPlaceholder')}
                        disabled={busy}
                        autoFocus
                        className="min-w-0 flex-1 border-0 border-b border-[var(--app-rule)] bg-transparent py-1 text-[13px] text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:border-[var(--app-accent)] focus:outline-none"
                    />
                    <Button
                        type="submit"
                        size="sm"
                        data-testid={`console-proposal-reject-confirm-${proposal.id}`}
                        disabled={busy}
                    >
                        {isRejecting ? t('console.proposals.rejecting') : t('console.proposals.rejectConfirm')}
                    </Button>
                    <button
                        type="button"
                        disabled={busy}
                        onClick={props.onCancelReject}
                        className="cursor-pointer px-2 py-1 text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                    >
                        {t('common.cancel')}
                    </button>
                </form>
            ) : null}
        </article>
    )
}

export function ConsoleProposalsSection(props: {
    proposals: AssistantProposal[]
    taskTitles: Map<string, string>
    approveProposal: ApproveProposal
    rejectProposal: RejectProposal
    onOpenSession?: (sessionId: string) => void
    onOpenGoal?: (goalId: string) => void
    onOpenTask?: (taskId: string) => void
}) {
    const { t } = useTranslation()
    const [rejectingId, setRejectingId] = useState<string | null>(null)
    const [rejectNote, setRejectNote] = useState('')
    const [feedback, setFeedback] = useState<ProposalFeedback | null>(null)

    const openProposals = props.proposals.filter((proposal) => proposal.status === 'open')
    if (openProposals.length === 0 && !feedback) {
        return null
    }

    const busy = props.approveProposal.isPending || props.rejectProposal.isPending

    const handleApprove = async (proposal: AssistantProposal) => {
        setFeedback(null)
        try {
            const response = await props.approveProposal.approve(proposal.id)
            setRejectingId((current) => (current === proposal.id ? null : current))
            setFeedback({ kind: 'approved', title: proposal.title, result: response.result })
        } catch (error) {
            setFeedback({ kind: 'error', title: proposal.title, message: readableError(error) })
        }
    }

    const handleRejectSubmit = async (proposal: AssistantProposal) => {
        const trimmed = rejectNote.trim()
        setFeedback(null)
        try {
            await props.rejectProposal.reject({
                id: proposal.id,
                ...(trimmed ? { note: trimmed } : {})
            })
            setRejectingId(null)
            setRejectNote('')
            setFeedback({
                kind: 'rejected',
                title: proposal.title,
                ...(trimmed ? { note: trimmed } : {})
            })
        } catch (error) {
            setFeedback({ kind: 'error', title: proposal.title, message: readableError(error) })
        }
    }

    return (
        <section
            aria-label={t('console.proposals.title')}
            data-testid="console-proposals-section"
            className="pw-section"
        >
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--app-rule)] pb-2.5">
                <div className="flex flex-wrap items-baseline gap-2.5">
                    <h3 className="text-[15px] font-semibold text-[var(--app-fg)]">
                        {t('console.proposals.title')}
                    </h3>
                    {openProposals.length > 0 ? (
                        <span className="pw-eyebrow tabular-nums text-[var(--app-accent)]">
                            {t('console.proposals.count', { count: openProposals.length })}
                        </span>
                    ) : null}
                </div>
            </div>

            {feedback ? (
                <ProposalFeedbackBanner
                    feedback={feedback}
                    taskTitles={props.taskTitles}
                    onDismiss={() => setFeedback(null)}
                    onOpenGoal={props.onOpenGoal}
                    onOpenSession={props.onOpenSession}
                    onOpenTask={props.onOpenTask}
                />
            ) : null}

            {openProposals.length > 0 ? (
                <div className="divide-y divide-[var(--app-border)] border-b border-[var(--app-border)]">
                    {openProposals.map((proposal) => {
                        const isRejectOpen = rejectingId === proposal.id
                        return (
                            <ProposalCard
                                key={proposal.id}
                                proposal={proposal}
                                taskTitles={props.taskTitles}
                                busy={busy}
                                isApproving={props.approveProposal.pendingId === proposal.id}
                                isRejecting={props.rejectProposal.pendingId === proposal.id}
                                isRejectOpen={isRejectOpen}
                                rejectNote={rejectNote}
                                onRejectNoteChange={setRejectNote}
                                onApprove={() => void handleApprove(proposal)}
                                onToggleReject={() => {
                                    setRejectingId(isRejectOpen ? null : proposal.id)
                                    setRejectNote('')
                                }}
                                onCancelReject={() => {
                                    setRejectingId(null)
                                    setRejectNote('')
                                }}
                                onSubmitReject={() => void handleRejectSubmit(proposal)}
                            />
                        )
                    })}
                </div>
            ) : null}
        </section>
    )
}
