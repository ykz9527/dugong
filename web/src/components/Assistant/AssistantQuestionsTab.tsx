import { useState, type CSSProperties } from 'react'
import {
    getFlavorLabel,
    toAssistantToolId,
    type AssistantGrant,
    type AssistantProposal,
    type AssistantProposalAction,
    type AssistantQuestion
} from '@hapi/protocol'
import type {
    useAnswerAssistantQuestion,
    useApproveAssistantProposal,
    useRejectAssistantProposal
} from '@/hooks/queries/useAssistant'
import { formatRelativeTime } from '@/lib/relativeTime'
import { useTranslation } from '@/lib/use-translation'

/**
 * Proactive pre-execution proposals ("Sous-chef proposals") plus post-hoc
 * questions waiting for review.
 *
 * Proposals sit at the top: nothing runs until the person clicks Approve,
 * and executed/failed outcomes stay visible right below with clear details.
 * Questions sit underneath: the assistant already acted on its best pick and
 * only a differing answer sends it back to undo and redo.
 */

type Answer = ReturnType<typeof useAnswerAssistantQuestion>
type ApproveProposal = ReturnType<typeof useApproveAssistantProposal>
type RejectProposal = ReturnType<typeof useRejectAssistantProposal>

const ANSWERED_SHOWN = 20
const SETTLED_PROPOSALS_SHOWN = 12

/**
 * Without these the assistant stops on a confirm card each time it pushes a
 * task along. Only grantable tools: answering a task's prompt always asks.
 */
const DRIVING_TOOLS = ['ping_peer'].map(toAssistantToolId)

export function formatProposalActionPreview(
    action: AssistantProposalAction,
    taskTitles: Map<string, string>,
    t: ReturnType<typeof useTranslation>['t']
): string {
    const taskName = (id: string) => taskTitles.get(id) ?? id.slice(0, 8)
    switch (action.type) {
        case 'batch_merge': {
            const labels = action.taskIds.map(taskName).join(' · ')
            const base = t('assistant.proposals.preview.batchMerge', { count: action.taskIds.length, tasks: labels })
            return action.deploy ? `${base} · ${t('assistant.proposals.preview.withDeploy')}` : base
        }
        case 'recover_stalled': {
            const modeLabel = t(`assistant.proposals.recoverMode.${action.mode}`)
            const flavor = action.mode === 'handoff' && action.targetFlavor
                ? ` → ${getFlavorLabel(action.targetFlavor)}`
                : ''
            return `${modeLabel}${flavor} · ${taskName(action.taskId)}`
        }
        case 'recover_quota': {
            const flavor = action.targetFlavor
                ? getFlavorLabel(action.targetFlavor)
                : t('assistant.proposals.preview.autoAgent')
            return t('assistant.proposals.preview.recoverQuota', {
                task: taskName(action.taskId),
                agent: flavor
            })
        }
        case 'codify_correction': {
            const targetLabel = t(`correction.target.${action.target}`)
            return `${targetLabel} · ${action.workdir}`
        }
        case 'gardener_fix':
            return t('assistant.proposals.preview.gardenerFix', { workdir: action.workdir })
        case 'create_goal':
            return t('assistant.proposals.preview.createGoal', { workdir: action.workdir })
        case 'custom':
            return action.instruction
    }
}

export function AssistantQuestionsTab(props: {
    proposals?: AssistantProposal[]
    approveProposal?: ApproveProposal
    rejectProposal?: RejectProposal
    questions: AssistantQuestion[]
    grants: AssistantGrant[]
    taskTitles: Map<string, string>
    answer: Answer
}) {
    const { t } = useTranslation()
    // Lives here, not on the card: a card leaves the list as soon as it is answered.
    const [reworkError, setReworkError] = useState<string | null>(null)
    const proposals = props.proposals ?? []
    const openProposals = proposals.filter((proposal) => proposal.status === 'open')
    const settledProposals = proposals
        .filter((proposal) => proposal.status !== 'open')
        .slice(0, SETTLED_PROPOSALS_SHOWN)
    const open = props.questions.filter((question) => question.status === 'open')
    const answered = props.questions.filter((question) => question.status !== 'open').slice(0, ANSWERED_SHOWN)
    const granted = new Set(props.grants.map((grant) => grant.tool))
    const missingGrants = DRIVING_TOOLS.some((tool) => !granted.has(tool))
    const proposalError = props.approveProposal?.error ?? props.rejectProposal?.error ?? null
    const hasProposals = openProposals.length > 0 || settledProposals.length > 0

    return (
        <div className="app-scroll-y min-h-0 flex-1 px-4 pb-3 pt-2">
            {proposalError ? (
                <p role="alert" className="pb-2 text-xs text-[var(--app-accent)]">{proposalError}</p>
            ) : null}

            {hasProposals ? (
                <section className="mb-4 border-b border-[var(--app-rule)] pb-3" aria-label={t('assistant.proposals.heading')}>
                    <h3 className="pw-eyebrow flex items-baseline gap-2 pb-2 pt-1 text-[var(--app-fg)]">
                        {t('assistant.proposals.heading')}
                        {openProposals.length > 0 ? (
                            <span className="tabular-nums text-[var(--app-accent)]">{openProposals.length}</span>
                        ) : null}
                    </h3>
                    {openProposals.map((proposal, index) => (
                        <OpenProposalCard
                            key={proposal.id}
                            index={index}
                            proposal={proposal}
                            taskTitles={props.taskTitles}
                            approveProposal={props.approveProposal}
                            rejectProposal={props.rejectProposal}
                        />
                    ))}
                    {settledProposals.length > 0 ? (
                        <div className={openProposals.length > 0 ? 'mt-3 border-t border-[var(--app-border)] pt-2' : ''}>
                            <h4 className="pw-eyebrow flex items-baseline gap-2 pb-1.5 text-[var(--app-hint)]">
                                {t('assistant.proposals.recent')}
                                <span className="tabular-nums">{settledProposals.length}</span>
                            </h4>
                            {settledProposals.map((proposal, index) => (
                                <SettledProposalRow key={proposal.id} index={index} proposal={proposal} />
                            ))}
                        </div>
                    ) : null}
                </section>
            ) : null}

            {missingGrants ? (
                <p className="pb-2 text-xs text-[var(--app-hint)]">
                    {t('assistant.questions.grantHint')}
                </p>
            ) : null}
            {reworkError ? (
                <p className="pb-2 text-xs text-[var(--app-accent)]">
                    {t('assistant.questions.reworkFailed', { error: reworkError })}
                </p>
            ) : null}
            {props.answer.error ? (
                <p role="alert" className="pb-2 text-xs text-[var(--app-accent)]">{props.answer.error}</p>
            ) : null}

            {open.length === 0 ? (
                openProposals.length === 0 ? (
                    <div className="py-8 text-center text-[13px] text-[var(--app-hint)]">
                        <p className="text-[15px] text-[var(--app-fg)]">{t('assistant.questions.empty')}</p>
                        <p className="mt-1">{t('assistant.questions.emptyHint')}</p>
                    </div>
                ) : null
            ) : (
                <>
                    {hasProposals ? (
                        <h3 className="pw-eyebrow flex items-baseline gap-2 pb-2 pt-1 text-[var(--app-fg)]">
                            {t('assistant.tab.questions')}
                            <span className="tabular-nums text-[var(--app-hint)]">{open.length}</span>
                        </h3>
                    ) : null}
                    {open.map((question, index) => (
                        <OpenQuestion
                            key={question.id}
                            index={index}
                            question={question}
                            taskTitle={question.taskId ? props.taskTitles.get(question.taskId) ?? null : null}
                            answer={props.answer}
                            onReworkError={setReworkError}
                        />
                    ))}
                </>
            )}
            {open.length > 0 ? <div className="border-t border-[var(--app-border)]" /> : null}

            {answered.length > 0 ? (
                <section className="border-b border-[var(--app-border)]">
                    <h3 className="pw-eyebrow flex items-baseline gap-2 pb-2 pt-6 text-[var(--app-fg)]">
                        {t('assistant.questions.answered')}
                        <span className="tabular-nums text-[var(--app-hint)]">{answered.length}</span>
                    </h3>
                    {answered.map((question, index) => (
                        <div key={question.id} className="pw-ledger flex items-baseline gap-3 py-2 text-[13px]" style={{ '--i': index } as CSSProperties}>
                            <span className="min-w-0 flex-1 truncate text-[var(--app-fg)]" title={question.question}>{question.question}</span>
                            <span className="max-w-[45%] shrink-0 truncate text-xs text-[var(--app-hint)]">
                                {question.status === 'withdrawn'
                                    ? t('assistant.questions.status.withdrawn')
                                    : question.status === 'confirmed'
                                        ? t('assistant.questions.status.confirmed', { answer: question.answer ?? '' })
                                        : t('assistant.questions.status.overridden', { answer: question.answer ?? '' })}
                            </span>
                        </div>
                    ))}
                </section>
            ) : null}
        </div>
    )
}

function OpenProposalCard(props: {
    index: number
    proposal: AssistantProposal
    taskTitles: Map<string, string>
    approveProposal?: ApproveProposal
    rejectProposal?: RejectProposal
}) {
    const { t } = useTranslation()
    const { proposal } = props
    const isUrgent = proposal.severity === 'urgent'
    const isApproving = props.approveProposal?.pendingId === proposal.id
    const isRejecting = props.rejectProposal?.pendingId === proposal.id
    const busy = Boolean(props.approveProposal?.isPending || props.rejectProposal?.isPending)
    const preview = formatProposalActionPreview(proposal.action, props.taskTitles, t)

    const handleApprove = async () => {
        if (!props.approveProposal) return
        try {
            await props.approveProposal.approve(proposal.id)
        } catch {
            // Surfaced through approveProposal.error.
        }
    }

    const handleReject = async () => {
        if (!props.rejectProposal) return
        try {
            await props.rejectProposal.reject({ id: proposal.id })
        } catch {
            // Surfaced through rejectProposal.error.
        }
    }

    return (
        <article
            className="pw-ledger py-3 text-[13px]"
            style={{ '--i': props.index } as CSSProperties}
            data-testid={`assistant-proposal-${proposal.id}`}
        >
            <div className="flex items-center gap-2 text-xs text-[var(--app-hint)]">
                {isUrgent ? (
                    <span className="inline-flex items-center gap-1 font-semibold text-[var(--app-accent)]">
                        <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[var(--app-accent)]" />
                        {t('assistant.proposals.severity.urgent')}
                    </span>
                ) : null}
                <span className="pw-eyebrow text-[var(--app-hint)]">
                    {t(`assistant.proposals.kind.${proposal.kind}`)}
                </span>
                <span className="flex-1" />
                <span className="shrink-0">{formatRelativeTime(proposal.createdAt, t)}</span>
            </div>

            <p className="mt-1 text-[15px] font-medium tracking-[-0.005em] text-[var(--app-fg)]">
                {proposal.title}
            </p>
            <p className="mt-1 text-[13px] text-[var(--app-fg)]">
                {proposal.summary}
            </p>

            {proposal.rationale && proposal.rationale !== proposal.summary ? (
                <p className="mt-1 text-xs text-[var(--app-hint)]">
                    {proposal.rationale}
                </p>
            ) : null}

            <div className="mt-2 border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-2.5 py-1.5 text-xs text-[var(--app-fg)]">
                <span className="pw-eyebrow mr-2 text-[var(--app-hint)]">{t('assistant.proposals.actionLabel')}</span>
                <span className="font-mono break-words">{preview}</span>
            </div>

            <div className="mt-3 flex justify-end gap-2">
                <button
                    type="button"
                    disabled={busy || !props.rejectProposal}
                    onClick={() => void handleReject()}
                    className="pw-ghost-sweep rounded-full border border-[var(--app-fg)] px-3 py-1 text-xs font-semibold text-[var(--app-fg)] disabled:opacity-50"
                >
                    {isRejecting ? t('assistant.proposals.dismissing') : t('assistant.proposals.dismiss')}
                </button>
                <button
                    type="button"
                    disabled={busy || !props.approveProposal}
                    onClick={() => void handleApprove()}
                    className="pw-sweep rounded-full bg-[var(--app-button)] px-3 py-1 text-xs font-semibold text-[var(--app-button-text)] disabled:opacity-50"
                >
                    {isApproving ? t('assistant.proposals.running') : t('assistant.proposals.approve')}
                </button>
            </div>
        </article>
    )
}

function SettledProposalRow(props: {
    index: number
    proposal: AssistantProposal
}) {
    const { t } = useTranslation()
    const { proposal } = props
    const failed = proposal.status === 'failed'
    const result = proposal.executionResult

    return (
        <div
            className="pw-ledger py-2 text-[13px]"
            style={{ '--i': props.index } as CSSProperties}
            data-testid={`assistant-proposal-settled-${proposal.id}`}
        >
            <div className="flex items-baseline gap-3">
                <span className="min-w-0 flex-1 truncate text-[var(--app-fg)]" title={proposal.title}>
                    {proposal.title}
                </span>
                <span className={`shrink-0 text-xs font-semibold ${failed ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>
                    {t(`assistant.proposals.status.${proposal.status}`)}
                </span>
            </div>
            {result?.summary ? (
                <p className={`mt-0.5 text-xs ${failed ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>
                    {result.summary}
                </p>
            ) : null}
            {result?.details && result.details.length > 0 ? (
                <ul className="mt-1 space-y-0.5 text-xs text-[var(--app-hint)]">
                    {result.details.slice(0, 4).map((line, i) => (
                        <li key={i} className="truncate" title={line}>{line}</li>
                    ))}
                </ul>
            ) : null}
            {!result?.summary && proposal.decisionNote ? (
                <p className="mt-0.5 text-xs text-[var(--app-hint)]">{proposal.decisionNote}</p>
            ) : null}
        </div>
    )
}

function OpenQuestion(props: {
    index: number
    question: AssistantQuestion
    taskTitle: string | null
    answer: Answer
    onReworkError: (error: string | null) => void
}) {
    const { t } = useTranslation()
    const { question } = props
    const [picked, setPicked] = useState(question.chosen)
    const [other, setOther] = useState('')
    const isOther = picked === ''
    const reply = isOther ? other.trim() : picked
    const changed = reply !== question.chosen

    const submit = async (answer: string) => {
        try {
            const result = await props.answer.answer({ id: question.id, answer })
            props.onReworkError(result.reworkError)
        } catch {
            // Shown through `answer.error`; the question stays open to retry.
        }
    }

    return (
        <article className="pw-ledger py-3 text-[13px]" style={{ '--i': props.index } as CSSProperties}>
            <div className="flex items-baseline gap-2 text-xs text-[var(--app-hint)]">
                {props.taskTitle ? <span className="min-w-0 truncate">{props.taskTitle}</span> : null}
                <span className="flex-1" />
                <span className="shrink-0">{formatRelativeTime(question.createdAt, t)}</span>
            </div>
            <p className="mt-1 text-[15px] font-medium tracking-[-0.005em] text-[var(--app-fg)]">{question.question}</p>

            <div className="mt-2 flex flex-col gap-1.5" role="radiogroup">
                {question.options.map((option) => (
                    <label key={option} className="flex cursor-pointer items-baseline gap-2">
                        <input type="radio" className="accent-[var(--app-fg)]" name={question.id} checked={picked === option} onChange={() => setPicked(option)} />
                        <span className="text-[var(--app-fg)]">{option}</span>
                        {option === question.chosen ? (
                            <span className="pw-eyebrow text-[var(--app-hint)]">{t('assistant.questions.chosen')}</span>
                        ) : null}
                    </label>
                ))}
                <label className="flex cursor-pointer items-center gap-2">
                    <input type="radio" className="accent-[var(--app-fg)]" name={question.id} checked={isOther} onChange={() => setPicked('')} />
                    <input
                        value={other}
                        onFocus={() => setPicked('')}
                        onChange={(event) => setOther(event.target.value)}
                        placeholder={t('assistant.questions.other')}
                        className="min-w-0 flex-1 border-0 border-b border-[var(--app-rule)] bg-transparent px-0 py-0.5 text-[var(--app-fg)] placeholder-[var(--app-hint)] transition-[border-color] duration-300 focus:border-[var(--app-accent)] focus:outline-none"
                    />
                </label>
            </div>

            <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                <dt className="font-semibold text-[var(--app-hint)]">{t('assistant.questions.rationale')}</dt>
                <dd className="text-[var(--app-fg)]">{question.rationale}</dd>
                <dt className="font-semibold text-[var(--app-hint)]">{t('assistant.questions.rollback')}</dt>
                <dd className="text-[var(--app-fg)]">{question.rollback}</dd>
            </dl>

            <div className="mt-3 flex justify-end gap-2">
                <button
                    type="button"
                    disabled={props.answer.isPending}
                    onClick={() => void submit(question.chosen)}
                    className="pw-ghost-sweep rounded-full border border-[var(--app-fg)] px-3 py-1 text-xs font-semibold text-[var(--app-fg)] disabled:opacity-50"
                >
                    {t('assistant.questions.keep')}
                </button>
                <button
                    type="button"
                    disabled={props.answer.isPending || !changed || reply === ''}
                    onClick={() => void submit(reply)}
                    className="pw-sweep rounded-full bg-[var(--app-button)] px-3 py-1 text-xs font-semibold text-[var(--app-button-text)] disabled:opacity-50"
                >
                    {t('assistant.questions.change')}
                </button>
            </div>
        </article>
    )
}
