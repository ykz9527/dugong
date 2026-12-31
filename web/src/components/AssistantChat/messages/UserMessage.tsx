import { useEffect } from 'react'
import { MessagePrimitive, useAuiState, type TextMessagePart } from '@assistant-ui/react'
import { assistantAnswerSummary, assistantProactiveSummary, assistantSystemNoticeKind, parseGoalLeadMessage } from '@hapi/protocol'
import { useHappyChatContext } from '@/components/AssistantChat/context'
import type { HappyChatMessageMetadata } from '@/lib/assistant-runtime'
import { MessageStatusIndicator } from '@/components/AssistantChat/messages/MessageStatusIndicator'
import { MessageAttachments } from '@/components/AssistantChat/messages/MessageAttachments'
import { UserBubbleContent, getUserBubbleClassName, shouldShowMessageStatus } from '@/components/AssistantChat/messages/user-bubble'
import { CliOutputBlock } from '@/components/CliOutputBlock'
import { getConversationMessageAnchorId } from '@/chat/outline'
import { BookmarkIcon } from '@/components/icons'
import { MessageActions } from '@/components/AssistantChat/messages/MessageActions'
import {
    canOfferManualCorrection,
    shouldAutoSaveCorrectionMemory,
    shouldShowCorrectionHint
} from '@/components/AssistantChat/correctionDetection'
import { useTranslation } from '@/lib/use-translation'

export function HappyUserMessage() {
    const ctx = useHappyChatContext()
    const { t } = useTranslation()
    const role = useAuiState((s) => s.message.role)
    const messageId = useAuiState((s) => s.message.id)
    const messageIndex = useAuiState((s) => s.message.index ?? 0)
    const threadLength = useAuiState((s) => s.thread?.messages?.length ?? 0)
    const elementId = getConversationMessageAnchorId(messageId)
    const rawText = useAuiState((s) => {
        if (s.message.role !== 'user') return ''
        return s.message.content.find((part): part is TextMessagePart => part.type === 'text')?.text ?? ''
    })
    // A goal lead's hub-written messages: the owner's own words, or card news; never the context block.
    const goalMessage = parseGoalLeadMessage(rawText)
    const text = goalMessage?.kind === 'kickoff' ? goalMessage.text : rawText
    const status = useAuiState((s) => {
        if (s.message.role !== 'user') return undefined
        const custom = s.message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
        return custom?.status
    })
    const localId = useAuiState((s) => {
        if (s.message.role !== 'user') return null
        const custom = s.message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
        return custom?.localId ?? null
    })
    const attachments = useAuiState((s) => {
        if (s.message.role !== 'user') return undefined
        const custom = s.message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
        return custom?.attachments
    })
    const isCliOutput = useAuiState((s) => {
        const custom = s.message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
        return custom?.kind === 'cli-output'
    })
    const steered = useAuiState(({ message }) => (
        message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
    )?.steered === true)
    const automation = useAuiState(({ message }) => (
        message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
    )?.automation)
    const cliText = useAuiState((s) => {
        const custom = s.message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined
        if (custom?.kind !== 'cli-output') return ''
        return s.message.content.find((part): part is TextMessagePart => part.type === 'text')?.text ?? ''
    })
    const systemNotice = ctx.metadata?.role === 'assistant' ? assistantSystemNoticeKind(text) : null
    const autoSavedMemory = ctx.getAutoSavedMemory?.(messageId) ?? null
    const isRegularUserTextMessage = role === 'user'
        && goalMessage?.kind !== 'events'
        && !systemNotice
        && !isCliOutput
        && !automation
        && text.length > 0
    const isHintDismissed = ctx.isCorrectionHintDismissed?.(messageId) === true
    const onAutoSaveCorrectionMemory = ctx.onAutoSaveCorrectionMemory

    useEffect(() => {
        if (
            !isRegularUserTextMessage
            || !onAutoSaveCorrectionMemory
            || autoSavedMemory !== null
            || isHintDismissed
        ) {
            return
        }
        if (!shouldAutoSaveCorrectionMemory({
            text,
            messageIndex,
            threadLength,
            hasMoreMessages: ctx.hasMoreMessages,
            status
        })) {
            return
        }
        onAutoSaveCorrectionMemory({ text, messageId })
    }, [
        isRegularUserTextMessage,
        onAutoSaveCorrectionMemory,
        autoSavedMemory,
        isHintDismissed,
        text,
        messageId,
        messageIndex,
        threadLength,
        ctx.hasMoreMessages,
        status
    ])

    if (role !== 'user') return null
    if (goalMessage?.kind === 'events') {
        return (
            <MessagePrimitive.Root
                id={elementId}
                data-hapi-message-role="user"
                data-hapi-goal-events
                className="happy-message flex flex-col items-start scroll-mt-4"
            >
                <div className="w-full max-w-[92%] border-t border-[var(--app-border)] pt-2 text-[13px] text-[var(--app-hint)]">
                    <span className="pw-eyebrow text-[var(--app-fg)]">{t('goals.lead.events')}</span>
                    <ul className="mt-1 flex flex-col gap-0.5">
                        {goalMessage.lines.map((line, index) => <li key={index}>{line}</li>)}
                    </ul>
                </div>
            </MessagePrimitive.Root>
        )
    }
    // The hub's own prompts to a task assistant (curate memory, compact):
    // a notice, not something the person said.
    if (systemNotice) {
        const proactiveSummary = systemNotice === 'proactive' ? assistantProactiveSummary(text) : ''
        return (
            <MessagePrimitive.Root className="flex justify-center py-1" data-hapi-assistant-notice={systemNotice}>
                <span className="rounded-full bg-[var(--app-subtle-bg)] px-3 py-0.5 text-xs text-[var(--app-hint)]">
                    {systemNotice === 'answer'
                        ? t('assistant.system.answer', { summary: assistantAnswerSummary(text) })
                        : systemNotice === 'proactive'
                            ? (proactiveSummary
                                ? t('assistant.system.proactiveWithSummary', { summary: proactiveSummary })
                                : t('assistant.system.proactive'))
                            : t(`assistant.system.${systemNotice}`)}
                </span>
            </MessagePrimitive.Root>
        )
    }
    const canRetry = status === 'failed' && typeof localId === 'string' && Boolean(ctx.onRetryMessage)
    const onRetry = canRetry ? () => ctx.onRetryMessage!(localId) : undefined
    const showStatus = shouldShowMessageStatus(status)

    const history = ctx.metadata?.capabilities?.conversationHistory
    const hasNativePoint = typeof localId === 'string'
        && localId.length > 0
        && ctx.metadata?.conversationHistoryPoints?.[localId] === true
    const isLatestBoundary = ctx.isLatestCompletedBoundary?.(messageId) === true
    const showCurrentFork = Boolean(
        history?.forkCurrent
        && isLatestBoundary
        && !ctx.disabled
        && ctx.onForkConversation
    )
    const showHistoricalFork = Boolean(
        history?.forkAtMessage
        && hasNativePoint
        && !isLatestBoundary
        && !ctx.disabled
        && ctx.onForkConversation
    )
    const showFork = showCurrentFork || showHistoricalFork
    const showRewind = Boolean(
        history?.rewindToMessage
        && hasNativePoint
        && !ctx.disabled
        && ctx.onRewindConversation
    )

    if (isCliOutput) {
        return (
            <MessagePrimitive.Root
                id={elementId}
                data-hapi-message-role="user"
                className="happy-message scroll-mt-4 px-1 min-w-0 max-w-full overflow-x-hidden"
            >
                <div className="ml-auto w-full max-w-[92%]">
                    <CliOutputBlock text={cliText} />
                    <MessageActions align="end" copyText={cliText} messageElementId={elementId} />
                </div>
            </MessagePrimitive.Root>
        )
    }

    const hasText = text.length > 0
    const hasAttachments = attachments && attachments.length > 0

    // The hub's own feedback (CI, conflicts, reviews): addressed to the agent,
    // so it sits on the agent's side in a frame, not in the person's grey block.
    if (automation) {
        return (
            <MessagePrimitive.Root
                id={elementId}
                data-hapi-message-role="user"
                data-hapi-automation={automation}
                className="happy-message flex flex-col items-start scroll-mt-4"
            >
                <div className="happy-chat-text w-full max-w-[92%] border border-[var(--app-rule)] px-4 py-2.5">
                    <span className="mb-1.5 inline-flex rounded-full border border-[var(--app-rule)] px-2 text-xs font-semibold">
                        {t(automationLabelKey(automation))}
                    </span>
                    <UserBubbleContent text={text} />
                </div>
                <MessageActions align="start" copyText={text} messageElementId={elementId} />
            </MessagePrimitive.Root>
        )
    }

    const showAutoMemoryFeedback = autoSavedMemory !== null
    const showCorrectionHint = Boolean(
        !showAutoMemoryFeedback
        && hasText
        && ctx.onMarkCorrection
        && !isHintDismissed
        && shouldShowCorrectionHint({
            text,
            messageIndex,
            threadLength,
            hasMoreMessages: ctx.hasMoreMessages,
            status
        })
    )
    const showManualCorrectionIcon = Boolean(
        !showAutoMemoryFeedback
        && !showCorrectionHint
        && hasText
        && ctx.onMarkCorrection
        && canOfferManualCorrection(text)
    )

    const messageActions = (
        <MessageActions
            align="end"
            className={showCorrectionHint || showAutoMemoryFeedback ? 'mt-0' : undefined}
            copyText={hasText ? text : undefined}
            messageElementId={elementId}
            showFork={showFork}
            showRewind={showRewind}
            historyActionPending={ctx.historyActionPending}
            onFork={showCurrentFork
                ? () => ctx.onForkConversation!()
                : showHistoricalFork && localId
                    ? () => ctx.onForkConversation!(localId)
                    : undefined}
            onRewind={showRewind && localId
                ? () => ctx.onRewindConversation!(localId)
                : undefined}
            onMarkCorrection={showManualCorrectionIcon
                ? () => ctx.onMarkCorrection!({ text, messageId })
                : undefined}
            showCorrectionFueDot={ctx.correctionFueStatus === 'unseen'}
        />
    )

    return (
        <MessagePrimitive.Root
            id={elementId}
            data-hapi-message-role="user"
            className="happy-message flex flex-col items-end scroll-mt-4"
        >
            <div className={getUserBubbleClassName(status)}>
                <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                        {hasText ? <UserBubbleContent text={text} /> : null}
                        {hasAttachments ? <MessageAttachments attachments={attachments} /> : null}
                    </div>
                    {showStatus && (
                        <div className="happy-message-actions-first-line flex shrink-0 items-center gap-1">
                            {showStatus ? <MessageStatusIndicator status={status} onRetry={onRetry} /> : null}
                        </div>
                    )}
                </div>
                {steered ? (
                    <span
                        title={t('queuedMessages.steeredBadgeTitle')}
                        className="mt-1 inline-flex items-center gap-0.5 text-[10px] leading-none text-[var(--app-hint)]"
                    >
                        {t('queuedMessages.steeredBadge')}
                    </span>
                ) : null}
            </div>
            {showAutoMemoryFeedback ? (
                <div className="mt-1 flex flex-wrap items-center justify-end gap-2">
                    {messageActions}
                    <span
                        data-hapi-share-action="true"
                        data-testid={autoSavedMemory.undone ? 'auto-memory-undone' : 'auto-memory-feedback'}
                        role="status"
                        className="inline-flex items-center gap-1.5 text-xs text-[var(--app-hint)]"
                    >
                        {autoSavedMemory.undone ? (
                            <span>{t('correction.done.undone')}</span>
                        ) : (
                            <>
                                <span>{t('correction.autoMemory.saved')}</span>
                                <span aria-hidden="true">·</span>
                                {ctx.onUndoAutoSavedMemory ? (
                                    <button
                                        type="button"
                                        data-testid="auto-memory-undo"
                                        disabled={autoSavedMemory.undoing}
                                        onClick={() => ctx.onUndoAutoSavedMemory!(messageId)}
                                        className="pw-underline cursor-pointer font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)] disabled:opacity-50"
                                    >
                                        {t('correction.done.undo')}
                                    </button>
                                ) : null}
                                {ctx.onUndoAutoSavedMemory && ctx.onPromoteAutoSavedMemory ? (
                                    <span aria-hidden="true">/</span>
                                ) : null}
                                {ctx.onPromoteAutoSavedMemory ? (
                                    <button
                                        type="button"
                                        data-testid="auto-memory-promote"
                                        onClick={() => ctx.onPromoteAutoSavedMemory!({ text, messageId })}
                                        className="pw-underline cursor-pointer font-semibold text-[var(--app-fg)]"
                                    >
                                        {t('correction.autoMemory.promote')}
                                    </button>
                                ) : null}
                            </>
                        )}
                    </span>
                </div>
            ) : showCorrectionHint ? (
                <div className="mt-1 flex flex-wrap items-center justify-end gap-1.5">
                    {messageActions}
                    <span
                        data-hapi-share-action="true"
                        data-testid="correction-hint"
                        className="inline-flex items-center rounded-full border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-semibold leading-4 text-[var(--app-hint)] transition-colors duration-300 hover:border-[var(--app-fg)]"
                    >
                        <button
                            type="button"
                            data-testid="correction-hint-action"
                            onClick={() => ctx.onMarkCorrection!({ text, messageId })}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-l-full py-0.5 pl-2.5 pr-1.5 text-[var(--app-fg)] transition-colors duration-300 hover:text-[var(--app-accent)]"
                        >
                            <BookmarkIcon className="h-3 w-3 shrink-0" />
                            <span>{t('correction.hint.action')}</span>
                        </button>
                        {ctx.onDismissCorrectionHint ? (
                            <button
                                type="button"
                                data-testid="correction-hint-dismiss"
                                title={t('correction.hint.dismiss')}
                                aria-label={t('correction.hint.dismiss')}
                                onClick={() => ctx.onDismissCorrectionHint!(messageId)}
                                className="cursor-pointer rounded-r-full border-l border-[var(--app-border)] px-1.5 py-0.5 text-[var(--app-hint)] transition-colors duration-300 hover:text-[var(--app-fg)]"
                            >
                                ×
                            </button>
                        ) : null}
                    </span>
                </div>
            ) : messageActions}
        </MessagePrimitive.Root>
    )
}

function automationLabelKey(kind: string): string {
    if (kind === 'usage-limit-continue') {
        return 'chat.automation.usageLimitContinue'
    }
    return kind === 'ci' || kind === 'conflict' || kind === 'review' || kind === 'autoreview'
        ? `chat.automation.${kind}`
        : 'chat.automation.feedback'
}
