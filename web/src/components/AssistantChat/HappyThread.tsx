import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ThreadPrimitive, unstable_useThreadMessageIds, useAuiState } from '@assistant-ui/react'
import type { ComponentProps, CSSProperties } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { HappyRuntimeExtras } from '@/lib/assistant-runtime'
import type { Session, SessionMetadataSummary } from '@/types/api'
import type { ConversationOutlineItem } from '@/chat/outline'
import { getConversationMessageAnchorId } from '@/chat/outline'
import { formatMessageTimestampTitle, formatOutlineTimestamp } from '@/chat/presentation'
import {
    HappyChatProvider,
    type AutoSavedChatMemoryState,
    type HappyChatContextValue,
    type OlderHistoryLoadResult
} from '@/components/AssistantChat/context'
import { HappyAssistantMessage } from '@/components/AssistantChat/messages/AssistantMessage'
import { HappyUserMessage } from '@/components/AssistantChat/messages/UserMessage'
import { HappySystemMessage } from '@/components/AssistantChat/messages/SystemMessage'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/Spinner'
import { useTerminalToolDisplayMode } from '@/hooks/useTerminalToolDisplayMode'
import { useTranslation } from '@/lib/use-translation'
import { CloseIcon } from '@/components/icons'
import { ShareTurnDialog } from '@/components/AssistantChat/ShareTurnDialog'
import { MarkCorrectionDialog, type MarkCorrectionRequest } from '@/components/AssistantChat/MarkCorrectionDialog'
import {
    MAX_AUTO_MEMORY_PER_SESSION,
    correctionHintKey,
    loadDismissedCorrectionHints,
    loadHandledAutoMemories,
    saveDismissedCorrectionHint,
    saveHandledAutoMemory
} from '@/components/AssistantChat/correctionDetection'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { useFue } from '@/lib/use-fue'
import { getSessionModelLabel } from '@/lib/sessionModelLabel'
import { getSessionTitle } from '@/lib/sessionTitle'
import { isFastServiceTier } from '@/components/AssistantChat/codexFastMode'
import {
    MESSAGE_PAGE_SIZE,
    OLDER_LOAD_WINDOW_SIZE,
    type MessagePosition,
    type OlderLoadOutcome
} from '@/lib/message-window-store'
import { useSessionHeaderMetadata } from '@/hooks/useSessionHeaderMetadata'
import { useMachines } from '@/hooks/queries/useMachines'
import { useMachineLabels } from '@/hooks/useMachineLabels'
import { resolveSessionHeaderMachineLabel } from '@/components/SessionHeader'
import { formatRelativeTime } from '@/lib/relativeTime'
import { formatSessionHeaderTimestamp } from '@/lib/sessionHeaderTimestamp'
import { getShareTurnReasoningLabel, selectShareTurnMetadata } from '@/lib/shareTurnMetadata'
import { useMinuteTick } from '@/hooks/useMinuteTick'
import { queryKeys } from '@/lib/query-keys'
import { matchesSearchQuery } from '@hapi/protocol'

type ScrollAnchor = {
    id: string
    topOffset: number
}

type PendingScrollRestore = {
    runId: number
    anchors: ScrollAnchor[]
    scrollTop: number
    scrollHeight: number
    targetHistoryVersion: number | null
    /** Initial screen was underfilled at the bottom: stay pinned to the bottom after backfill. */
    pinToBottom: boolean
}

type HistoryLoadSource = 'coverage' | 'user' | 'consumer'
type PullToLoadState = 'idle' | 'pulling' | 'ready'

type HistoryLoaderState = {
    runId: number
    phase: 'idle' | 'loading' | 'backoff' | 'awaiting-render'
    source: HistoryLoadSource | null
    failureCount: number
    underfillPages: number
    autoPaused: boolean
}

type ShareTurnState = {
    id: number
    snapshots: ShareTurnSnapshot[]
    sourceContentWidth: number | null
} | null

type ShareTurnSnapshot = {
    html: string
    text: string
    role?: 'user' | 'assistant'
}

export function isNestedScrollEvent(event: Event): boolean {
    const target = event.target
    const element = typeof Element !== 'undefined' && target instanceof Element
        ? target
        : typeof Node !== 'undefined' && target instanceof Node
            ? target.parentElement
            : null
    return element?.closest('[data-hapi-nested-scroll="true"]') != null
}

function findNearestMessageElement(content: HTMLElement, clientY?: number): HTMLElement | null {
    const messages = Array.from(content.querySelectorAll('.happy-thread-messages > [id]'))
        .filter((element): element is HTMLElement => element instanceof HTMLElement)
    if (messages.length === 0) return null
    if (typeof clientY !== 'number' || !Number.isFinite(clientY)) {
        return messages[messages.length - 1] ?? null
    }

    let best: HTMLElement | null = null
    let bestDistance = Number.POSITIVE_INFINITY
    for (const message of messages) {
        const rect = message.getBoundingClientRect()
        const distance = clientY < rect.top
            ? rect.top - clientY
            : clientY > rect.bottom
                ? clientY - rect.bottom
                : 0
        if (distance < bestDistance) {
            best = message
            bestDistance = distance
        }
    }
    return best
}

export function prependMissingUserSnapshot(
    snapshots: ShareTurnSnapshot[],
    fallbackSnapshot?: ShareTurnSnapshot
): ShareTurnSnapshot[] {
    const hasUser = snapshots.some((snapshot) =>
        snapshot.role === 'user' || snapshot.html.includes('data-hapi-message-role="user"')
    )
    if (hasUser || fallbackSnapshot?.role !== 'user' || fallbackSnapshot.text.trim().length === 0) {
        return snapshots
    }
    return [fallbackSnapshot, ...snapshots]
}

const MESSAGE_ANCHOR_SELECTOR = '.happy-thread-messages > [id]'
// Resume tail-following only once the user has actually reached the bottom.
// Allow a small subpixel tolerance (125%/150% browser zoom can leave 1.x-2.x px
// residuals) without making a downward-reading user enter tail mode early.
const AUTO_SCROLL_RESUME_THRESHOLD_PX = 4
const MANUAL_SCROLL_EPSILON_PX = 1
const SCROLL_TO_BOTTOM_BUTTON_THRESHOLD_PX = 120
const INITIAL_SCROLL_SETTLE_MS = 1800
const INITIAL_SCROLL_SETTLE_DELAYS_MS = [0, 16, 50, 120, 250, 500, 900, 1400, 1800] as const
const TAIL_SYNC_SETTLE_MS = 900
const TAIL_SYNC_SETTLE_DELAYS_MS = [0, 16, 50, 120, 250, 500, 900] as const
const HISTORY_PRELOAD_MARGIN_PX = 200
// Bounded backoff for the same logical history load. A failed page leaves the
// viewport geometry unchanged, so no new scroll/resize signal is guaranteed.
const COVERAGE_FAILURE_RETRY_DELAY_MS = 1000
const MAX_COVERAGE_LOAD_RETRIES = 3
// A single collapsed tool group can span 200+ raw rows; allow up to 3 automatic
// underfill pages (30 + 3 * 200 = 630 rows, safely below OLDER_LOAD_WINDOW_SIZE
// 800 so newest tail messages are never evicted while filling the first screen).
export const MAX_UNDERFILL_COVERAGE_PAGES = 3
// Show feedback early, but require a deliberate pull before release loads.
const TOP_PULL_FEEDBACK_PX = 16
const TOP_PULL_TRIGGER_PX = 64
// Silence between wheel events that marks the end of one upward gesture.
// Trackpads emit a burst per swipe; one signal is enough to restart a paused
// run after its bounded retry budget is exhausted.
const WHEEL_GESTURE_GAP_MS = 250
const KEYBOARD_SCROLL_INTENT_WINDOW_MS = 750
const POINTER_CANCEL_INTENT_WINDOW_MS = 750
const UPWARD_SCROLL_KEYS = new Set(['ArrowUp', 'PageUp', 'Home'])
const DOWNWARD_SCROLL_KEYS = new Set(['ArrowDown', 'PageDown', 'End', ' '])
const TOUCH_MOMENTUM_WINDOW_MS = 2500

export function getPullToLoadState(distancePx: number): PullToLoadState {
    if (distancePx >= TOP_PULL_TRIGGER_PX) {
        return 'ready'
    }
    if (distancePx >= TOP_PULL_FEEDBACK_PX) {
        return 'pulling'
    }
    return 'idle'
}

type ScrollIntent = {
    distanceFromBottom: number
    isNearBottom: boolean
    isScrollingUp: boolean
}

type LocateOutlineTargetOptions = {
    targetMessageId: string
    findTarget: (anchorId: string) => HTMLElement | null
    hasMoreMessages: () => boolean
    loadOlderPreservingScroll: () => Promise<boolean>
}

export function getScrollIntent(params: {
    scrollTop: number
    scrollHeight: number
    clientHeight: number
    previousScrollTop: number
    thresholdPx?: number
}): ScrollIntent {
    const thresholdPx = params.thresholdPx ?? AUTO_SCROLL_RESUME_THRESHOLD_PX
    const distanceFromBottom = params.scrollHeight - params.scrollTop - params.clientHeight
    return {
        distanceFromBottom,
        isNearBottom: distanceFromBottom <= thresholdPx,
        isScrollingUp: params.scrollTop < params.previousScrollTop - MANUAL_SCROLL_EPSILON_PX
    }
}

export function shouldCancelInitialScrollSettling(
    intent: ScrollIntent,
    hasExplicitUpwardIntent: boolean
): boolean {
    return hasExplicitUpwardIntent
        && intent.isScrollingUp
        && intent.distanceFromBottom > MANUAL_SCROLL_EPSILON_PX
}

function shouldPinCoverageLoadToBottom(params: {
    source: HistoryLoadSource | null
    atBottom: boolean
    autoScrollEnabled: boolean
}): boolean {
    return params.source === 'coverage'
        && params.atBottom
        && params.autoScrollEnabled
}

function shouldPreserveTailOnNonUpwardScroll(params: {
    atBottom: boolean
    autoScrollEnabled: boolean
    scrollTop: number
    previousScrollTop: number
    hasActiveUpwardInput: boolean
}): boolean {
    return params.atBottom
        && params.autoScrollEnabled
        && params.scrollTop >= params.previousScrollTop
        && !params.hasActiveUpwardInput
}

function shouldShowScrollToBottomButton(params: {
    atBottom: boolean
    distanceFromBottom: number
    thresholdPx?: number
}): boolean {
    if (params.atBottom) {
        return false
    }
    const thresholdPx = params.thresholdPx ?? SCROLL_TO_BOTTOM_BUTTON_THRESHOLD_PX
    return params.distanceFromBottom >= thresholdPx
}

export function captureScrollAnchor(viewport: HTMLElement): ScrollAnchor | null {
    const viewportRect = viewport.getBoundingClientRect()
    const messages = Array.from(viewport.querySelectorAll<HTMLElement>(MESSAGE_ANCHOR_SELECTOR))
    for (const message of messages) {
        const rect = message.getBoundingClientRect()
        if (rect.bottom > viewportRect.top && rect.top < viewportRect.bottom) {
            return {
                id: message.id,
                topOffset: rect.top - viewportRect.top
            }
        }
    }
    return null
}

// Rows below the first visible one, kept as spare anchors.
const SPARE_SCROLL_ANCHORS = 5

/**
 * The first visible row plus a few after it. The top row is often a grouped
 * agent turn whose id comes from its first message, so prepending older rows
 * of that same turn renames it; a spare row below still pins the view.
 */
export function captureScrollAnchors(viewport: HTMLElement): ScrollAnchor[] {
    const viewportRect = viewport.getBoundingClientRect()
    const anchors: ScrollAnchor[] = []
    for (const message of viewport.querySelectorAll<HTMLElement>(MESSAGE_ANCHOR_SELECTOR)) {
        const rect = message.getBoundingClientRect()
        if (rect.bottom <= viewportRect.top) continue
        anchors.push({ id: message.id, topOffset: rect.top - viewportRect.top })
        if (anchors.length > SPARE_SCROLL_ANCHORS) break
    }
    return anchors
}

export function restoreScrollAnchors(viewport: HTMLElement, anchors: readonly ScrollAnchor[]): boolean {
    return anchors.some((anchor) => restoreScrollAnchor(viewport, anchor))
}

export function restoreScrollAnchor(viewport: HTMLElement, anchor: ScrollAnchor): boolean {
    const target = document.getElementById(anchor.id)
    if (!target || !viewport.contains(target)) {
        return false
    }
    const viewportRect = viewport.getBoundingClientRect()
    const targetRect = target.getBoundingClientRect()
    viewport.scrollTop += targetRect.top - viewportRect.top - anchor.topOffset
    return true
}

export function hasAppliedHistoryVersion(
    pendingHistoryVersion: number,
    appliedHistoryVersion: number
): boolean {
    return appliedHistoryVersion > pendingHistoryVersion
}

export async function locateOutlineTargetMessage(options: LocateOutlineTargetOptions): Promise<HTMLElement | null> {
    const anchorId = getConversationMessageAnchorId(options.targetMessageId)
    let target = options.findTarget(anchorId)
    while (!target && options.hasMoreMessages()) {
        const loaded = await options.loadOlderPreservingScroll()
        if (!loaded) {
            break
        }
        target = options.findTarget(anchorId)
    }
    return target
}

/**
 * Keep `element` at the top of `viewport` while the freshly loaded rows above
 * it finish laying out (collapsed groups can shrink after the first paint and
 * drag it out of view). Stops at the first sign of the person scrolling.
 */
function holdAtTop(viewport: HTMLElement, element: HTMLElement, durationMs = 1500): void {
    let stopped = false
    const stop = () => {
        stopped = true
    }
    const viewportEvents = ['wheel', 'touchstart', 'pointerdown'] as const
    for (const type of viewportEvents) viewport.addEventListener(type, stop, { passive: true })
    window.addEventListener('keydown', stop)
    const deadline = Date.now() + durationMs
    const tick = () => {
        if (!stopped && element.isConnected) {
            const offset = element.getBoundingClientRect().top - viewport.getBoundingClientRect().top
            if (Math.abs(offset) > 1) {
                viewport.scrollTop += offset
            }
        }
        if (!stopped && Date.now() < deadline) {
            requestAnimationFrame(tick)
            return
        }
        for (const type of viewportEvents) viewport.removeEventListener(type, stop)
        window.removeEventListener('keydown', stop)
    }
    requestAnimationFrame(tick)
}

/** Resolve once the row for `anchorId` is rendered, or null after `timeoutMs`. */
function waitForAnchor(anchorId: string, timeoutMs = 3000): Promise<HTMLElement | null> {
    const deadline = Date.now() + timeoutMs
    return new Promise((resolve) => {
        const check = () => {
            const element = document.getElementById(anchorId)
            if (element || Date.now() >= deadline) {
                resolve(element)
                return
            }
            requestAnimationFrame(check)
        }
        check()
    })
}

export function shouldLoadOlderForViewport(params: {
    scrollHeight: number
    clientHeight: number
    viewportTop: number
    sentinelTop: number
    sentinelBottom: number
    preloadMarginPx?: number
}): boolean {
    const preloadMarginPx = params.preloadMarginPx ?? HISTORY_PRELOAD_MARGIN_PX
    if (params.scrollHeight <= params.clientHeight + 1) {
        return true
    }
    return params.sentinelBottom >= params.viewportTop - preloadMarginPx
        && params.sentinelTop <= params.viewportTop + preloadMarginPx
}

export function isViewportUnderfilled(params: {
    scrollHeight: number
    clientHeight: number
}): boolean {
    return params.clientHeight > 0 && params.scrollHeight <= params.clientHeight + 1
}

/**
 * Overflowing sessions wait for the initial scroll-to-bottom settle window so
 * layout shifts don't trigger a false top-edge load. An underfilled viewport
 * has nothing to scroll yet — backfill immediately instead of stalling 1.8s.
 */
export function shouldDeferCoverageForSettling(params: {
    isSettling: boolean
    scrollHeight: number
    clientHeight: number
}): boolean {
    return params.isSettling && !isViewportUnderfilled(params)
}

/**
 * When a collapsed tool turn spans more than one 200-row page, the first
 * backfill still leaves the viewport underfilled. Keep chaining up to
 * MAX_UNDERFILL_COVERAGE_PAGES while pinned at the bottom so the screen does
 * not stall blank waiting for a manual scroll gesture.
 */
export function shouldContinueUnderfillCoverage(params: {
    pinToBottom: boolean
    atBottom: boolean
    autoScrollEnabled: boolean
    hasMoreMessages: boolean
    scrollHeight: number
    clientHeight: number
    underfillPages: number
    rawMessagesCount?: number
}): boolean {
    const withinTailBudget = (params.rawMessagesCount ?? 0) + MESSAGE_PAGE_SIZE <= OLDER_LOAD_WINDOW_SIZE
    return params.pinToBottom
        && params.atBottom
        && params.autoScrollEnabled
        && params.hasMoreMessages
        && isViewportUnderfilled(params)
        && params.underfillPages < MAX_UNDERFILL_COVERAGE_PAGES
        && withinTailBudget
}

export function getHistoryCoverageRetryDelay(deadline: number, now: number): number {
    return Math.max(0, deadline - now) + 16
}

function NewMessagesIndicator(props: {
    count: number
    showJumpToBottom: boolean
    onClick: () => void
}) {
    const { t } = useTranslation()
    if (props.count > 0) {
        return (
            <button
                type="button"
                onClick={props.onClick}
                className="pw-sweep pw-bump absolute bottom-20 left-1/2 z-10 h-8 -translate-x-1/2 rounded-full bg-[var(--app-button)] px-3.5 text-[13px] font-semibold text-[var(--app-button-text)]"
            >
                {t('misc.newMessage', { n: props.count, s: props.count === 1 ? '' : 's' })} &#8595;
            </button>
        )
    }

    if (!props.showJumpToBottom) {
        return null
    }

    const label = t('misc.scrollToBottom')
    return (
        <button
            type="button"
            onClick={props.onClick}
            aria-label={label}
            title={label}
            className="pw-ghost-sweep absolute bottom-4 right-4 z-10 flex h-8 w-8 items-center justify-center rounded-full border border-[var(--app-rule)] bg-[var(--app-bg)] text-[var(--app-fg)]"
        >
            <svg
                xmlns="http://www.w3.org/2000/svg"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
            >
                <path d="M12 5v14" />
                <path d="m19 12-7 7-7-7" />
            </svg>
        </button>
    )
}

function MessageSkeleton() {
    const { t } = useTranslation()
    const rows = [
        { align: 'end', width: 'w-2/3', height: 'h-10' },
        { align: 'start', width: 'w-3/4', height: 'h-12' },
        { align: 'end', width: 'w-1/2', height: 'h-9' },
        { align: 'start', width: 'w-5/6', height: 'h-14' }
    ]

    return (
        <div role="status" aria-live="polite">
            <p className="mb-3 text-[13px] text-[var(--app-hint)]">{t('misc.loadingMessages')}</p>
            <div className="space-y-3 animate-pulse" aria-hidden="true">
                {rows.map((row, index) => (
                    <div key={`skeleton-${index}`} className={row.align === 'end' ? 'flex justify-end' : 'flex justify-start'}>
                        <div className={`${row.height} ${row.width} bg-[var(--app-subtle-bg)]`} />
                    </div>
                ))}
            </div>
        </div>
    )
}

const THREAD_MESSAGE_COMPONENTS = {
    UserMessage: HappyUserMessage,
    AssistantMessage: HappyAssistantMessage,
    SystemMessage: HappySystemMessage
} as const

type ThreadMessageComponents = ComponentProps<typeof ThreadPrimitive.Unstable_MessageById>['components']

/**
 * Render messages by stable id instead of their current array index.
 *
 * Rewind can replace a non-empty transcript with an empty one in a single
 * external-runtime update. Index-based providers may then ask assistant-ui
 * for message 0 while its lookup table is already empty. Stable id providers
 * unmount removed rows without consulting a stale index.
 */
export function ThreadMessagesById({ components }: { components: ThreadMessageComponents }) {
    const messageIds = unstable_useThreadMessageIds()

    return (
        <>
            {messageIds.map((messageId) => (
                <ThreadPrimitive.Unstable_MessageById
                    key={messageId}
                    messageId={messageId}
                    components={components}
                />
            ))}
        </>
    )
}

export function ConversationOutlinePanel(props: {
    items: readonly ConversationOutlineItem[]
    hasMoreMessages: boolean
    isLoadingMoreMessages: boolean
    onLoadMore: () => void
    onSelect: (item: ConversationOutlineItem) => void
    onClose: () => void
}) {
    const { t, locale } = useTranslation()
    const [searchQuery, setSearchQuery] = useState('')
    const normalizedSearchQuery = searchQuery.trim()
    const filteredItems = useMemo(() => {
        if (normalizedSearchQuery.length === 0) {
            return props.items
        }
        return props.items.filter((item) => (
            matchesSearchQuery(item.label, normalizedSearchQuery)
        ))
    }, [normalizedSearchQuery, props.items])

    return (
        <aside
            className="pw-panel-in absolute inset-y-0 right-0 z-30 flex w-full max-w-[24rem] flex-col bg-[var(--app-bg)] sm:w-[24rem]"
            aria-label={t('session.outline.title')}
        >
            <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 -left-px w-px bg-[var(--app-rule)]" />
            <div className="border-b border-[var(--app-rule)] p-3">
                <div className="flex items-center gap-2">
                    <div className="relative min-w-0 flex-1">
                        <svg
                            xmlns="http://www.w3.org/2000/svg"
                            width="16"
                            height="16"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className="pointer-events-none absolute left-0 top-1/2 -translate-y-1/2 text-[var(--app-hint)]"
                            aria-hidden="true"
                        >
                            <circle cx="11" cy="11" r="8" />
                            <path d="m21 21-4.3-4.3" />
                        </svg>
                        <input
                            type="search"
                            value={searchQuery}
                            onChange={(event) => setSearchQuery(event.target.value)}
                            placeholder={t('session.outline.searchPlaceholder')}
                            aria-label={t('session.outline.searchLabel')}
                            className="h-9 w-full border-0 border-b border-[var(--app-rule)] bg-transparent py-2 pl-6 pr-1 text-[15px] text-[var(--app-fg)] outline-none placeholder:text-[var(--app-hint)] focus:border-[var(--app-accent)]"
                        />
                    </div>
                    {props.hasMoreMessages ? (
                        <Button
                            variant="outline"
                            onClick={props.onLoadMore}
                            disabled={props.isLoadingMoreMessages}
                            aria-busy={props.isLoadingMoreMessages}
                            aria-label={props.isLoadingMoreMessages ? t('misc.loading') : t('session.outline.loadOlder')}
                            title={props.isLoadingMoreMessages ? t('misc.loading') : t('session.outline.loadOlder')}
                            className="h-9 w-9 shrink-0 px-0"
                        >
                            {props.isLoadingMoreMessages ? (
                                <Spinner size="sm" label={null} className="text-current" />
                            ) : (
                                <span className="text-base leading-none" aria-hidden="true">↑</span>
                            )}
                        </Button>
                    ) : null}
                    <Button
                        variant="outline"
                        type="button"
                        onClick={props.onClose}
                        aria-label={t('button.close')}
                        title={t('button.close')}
                        className="h-9 w-9 shrink-0 px-0"
                    >
                        <CloseIcon className="h-4 w-4" />
                    </Button>
                </div>
                {normalizedSearchQuery.length > 0 ? (
                    <div className="mt-1.5 text-right text-xs text-[var(--app-hint)]" aria-live="polite">
                        {t('session.outline.searchResults', {
                            matched: filteredItems.length,
                            total: props.items.length
                        })}
                    </div>
                ) : null}
            </div>

            <div className="app-scroll-y min-h-0 flex-1 px-3 py-2">
                {props.items.length === 0 ? (
                    <div className="px-2 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('session.outline.empty')}
                    </div>
                ) : filteredItems.length === 0 ? (
                    <div className="px-2 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('session.outline.noSearchResults')}
                    </div>
                ) : (
                    <div className="border-b border-[var(--app-border)]">
                        {filteredItems.map((item, index) => {
                            const createdAt = new Date(item.createdAt)
                            return (
                                <button
                                    key={item.id}
                                    type="button"
                                    onClick={() => props.onSelect(item)}
                                    style={{ '--i': index } as CSSProperties}
                                    className="pw-ledger pw-row-fill group block w-full min-w-0 px-1 py-2.5 text-left"
                                >
                                    <span className="pw-eyebrow flex min-w-0 items-center gap-2 tabular-nums text-[var(--app-hint)]">
                                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--app-fg)]" aria-hidden="true" />
                                        <time
                                            dateTime={createdAt.toISOString()}
                                            title={formatMessageTimestampTitle(createdAt)}
                                            className="truncate"
                                        >
                                            {formatOutlineTimestamp(createdAt, locale)}
                                        </time>
                                    </span>
                                    <span className="mt-0.5 line-clamp-2 pl-3.5 text-[15px] leading-snug text-[var(--app-fg)]">
                                        {item.label}
                                    </span>
                                </button>
                            )
                        })}
                    </div>
                )}
            </div>
        </aside>
    )
}

function useThreadBottomSettling(params: {
    sessionId: string
    isSyncingTail: boolean
    rawMessagesCount: number
    messagesVersion: number
    initialScrollSessionRef: { current: string | null }
    initialScrollDeadlineRef: { current: number }
    initialScrollTimersRef: { current: number[] }
    wasSyncingTailRef: { current: boolean }
    autoScrollEnabledRef: { current: boolean }
    atBottomRef: { current: boolean }
    tailScrollInProgressRef: { current: boolean }
    pendingScrollRef: { current: PendingScrollRestore | null }
    onViewModeChangeRef: { current: (mode: 'tail' | 'history') => void }
    scrollToBottomInstant: () => void
    clearInitialScrollTimers: () => void
    updateShowScrollToBottom: (next: boolean) => void
}) {
    const {
        sessionId,
        isSyncingTail,
        rawMessagesCount,
        messagesVersion,
        initialScrollSessionRef,
        initialScrollDeadlineRef,
        initialScrollTimersRef,
        wasSyncingTailRef,
        autoScrollEnabledRef,
        atBottomRef,
        tailScrollInProgressRef,
        pendingScrollRef,
        onViewModeChangeRef,
        scrollToBottomInstant,
        clearInitialScrollTimers,
        updateShowScrollToBottom
    } = params

    const armBottomScrollSettling = useCallback((
        targetSessionId: string,
        durationMs: number,
        delaysMs: readonly number[]
    ) => {
        tailScrollInProgressRef.current = false
        scrollToBottomInstant()
        const now = Date.now()
        const nextDeadline = Math.max(initialScrollDeadlineRef.current, now + durationMs)
        initialScrollDeadlineRef.current = nextDeadline
        const remainingToDeadline = nextDeadline - now
        const scheduledDelays = remainingToDeadline > durationMs
            ? [...delaysMs, remainingToDeadline]
            : delaysMs
        clearInitialScrollTimers()
        initialScrollTimersRef.current = scheduledDelays.map((delay) => window.setTimeout(() => {
            if (
                initialScrollSessionRef.current !== targetSessionId
                || !autoScrollEnabledRef.current
                || !atBottomRef.current
                || pendingScrollRef.current
            ) {
                return
            }
            scrollToBottomInstant()
        }, delay))
    }, [
        atBottomRef,
        autoScrollEnabledRef,
        clearInitialScrollTimers,
        initialScrollDeadlineRef,
        initialScrollSessionRef,
        initialScrollTimersRef,
        pendingScrollRef,
        scrollToBottomInstant,
        tailScrollInProgressRef
    ])

    useLayoutEffect(() => {
        if (isSyncingTail) {
            wasSyncingTailRef.current = true
            return
        }
        const finishedTailSync = wasSyncingTailRef.current
        wasSyncingTailRef.current = false

        if (rawMessagesCount === 0 || pendingScrollRef.current) {
            return
        }

        if (initialScrollSessionRef.current !== sessionId) {
            initialScrollSessionRef.current = sessionId
            autoScrollEnabledRef.current = true
            atBottomRef.current = true
            updateShowScrollToBottom(false)
            onViewModeChangeRef.current('tail')
            armBottomScrollSettling(sessionId, INITIAL_SCROLL_SETTLE_MS, INITIAL_SCROLL_SETTLE_DELAYS_MS)
            return
        }

        if (finishedTailSync && atBottomRef.current && autoScrollEnabledRef.current) {
            updateShowScrollToBottom(false)
            armBottomScrollSettling(sessionId, TAIL_SYNC_SETTLE_MS, TAIL_SYNC_SETTLE_DELAYS_MS)
        }
    }, [
        sessionId,
        isSyncingTail,
        rawMessagesCount,
        messagesVersion,
        armBottomScrollSettling,
        atBottomRef,
        autoScrollEnabledRef,
        initialScrollSessionRef,
        onViewModeChangeRef,
        pendingScrollRef,
        updateShowScrollToBottom,
        wasSyncingTailRef
    ])
}

function useThreadViewportResizeObserver(params: {
    contentRef: { current: HTMLDivElement | null }
    viewportRef: { current: HTMLDivElement | null }
    autoScrollEnabledRef: { current: boolean }
    atBottomRef: { current: boolean }
    tailScrollInProgressRef: { current: boolean }
    pendingScrollRef: { current: PendingScrollRestore | null }
    requestOlderRef: { current: (source: HistoryLoadSource) => Promise<OlderHistoryLoadResult> }
    scrollToBottomInstant: () => void
    updateShowScrollToBottom: (next: boolean) => void
    isInitialScrollSettling: () => boolean
    needsViewportCoverage: () => boolean
    scheduleCoverageAfterSettling: () => void
}) {
    const {
        contentRef,
        viewportRef,
        autoScrollEnabledRef,
        atBottomRef,
        tailScrollInProgressRef,
        pendingScrollRef,
        requestOlderRef,
        scrollToBottomInstant,
        updateShowScrollToBottom,
        isInitialScrollSettling,
        needsViewportCoverage,
        scheduleCoverageAfterSettling
    } = params

    useEffect(() => {
        const content = contentRef.current
        const viewport = viewportRef.current
        if ((!content && !viewport) || typeof ResizeObserver === 'undefined') {
            return
        }

        const observer = new ResizeObserver(() => {
            const currentViewport = viewportRef.current
            if (currentViewport && currentViewport.clientHeight === 0) {
                return
            }
            // Message DOM can grow after messagesVersion commits (assistant-ui
            // updates its external runtime in an effect, then markdown/tool
            // content may resize), and the viewport itself can shrink when
            // headers/banners appear or the composer grows. Keep following
            // while the user is at bottom.
            if (
                autoScrollEnabledRef.current
                && atBottomRef.current
                && (!pendingScrollRef.current || pendingScrollRef.current.pinToBottom)
            ) {
                scrollToBottomInstant()
            } else if (currentViewport && !atBottomRef.current && !tailScrollInProgressRef.current) {
                const distanceFromBottom = currentViewport.scrollHeight
                    - currentViewport.scrollTop
                    - currentViewport.clientHeight
                updateShowScrollToBottom(shouldShowScrollToBottomButton({
                    atBottom: false,
                    distanceFromBottom
                }))
            }
            // Late content growth or viewport resize can leave the viewport
            // near the top without a scroll event. Submit demand through the
            // same controller; an in-flight load, backoff, or paused run
            // remains exclusive.
            if (!pendingScrollRef.current && needsViewportCoverage()) {
                const deferForSettling = currentViewport
                    ? shouldDeferCoverageForSettling({
                        isSettling: isInitialScrollSettling(),
                        scrollHeight: currentViewport.scrollHeight,
                        clientHeight: currentViewport.clientHeight
                    })
                    : isInitialScrollSettling()
                if (deferForSettling) {
                    scheduleCoverageAfterSettling()
                } else {
                    void requestOlderRef.current('coverage')
                }
            }
        })
        if (content) observer.observe(content)
        if (viewport) observer.observe(viewport)
        return () => observer.disconnect()
    }, [
        atBottomRef,
        autoScrollEnabledRef,
        contentRef,
        isInitialScrollSettling,
        needsViewportCoverage,
        pendingScrollRef,
        requestOlderRef,
        scheduleCoverageAfterSettling,
        scrollToBottomInstant,
        tailScrollInProgressRef,
        updateShowScrollToBottom,
        viewportRef
    ])
}

export function HappyThread(props: {
    api: ApiClient
    session: Session
    serviceTier?: string | null
    sessionId: string
    metadata: SessionMetadataSummary | null
    disabled: boolean
    onRefresh: () => void
    onRetryMessage?: (localId: string) => void
    historyActionPending?: boolean
    onForkConversation?: (messageLocalId?: string) => Promise<void>
    onRewindConversation?: (messageLocalId: string) => Promise<void>
    isLatestCompletedBoundary?: (messageId: string) => boolean
    onViewModeChange: (mode: 'tail' | 'history') => void
    isSyncingTail: boolean
    messagesWarning: string | null
    hasMoreMessages: boolean
    isLoadingMoreMessages: boolean
    onLoadMore: (onBeforeApply?: (historyVersion: number) => boolean) => Promise<OlderLoadOutcome>
    onCancelLoadMore: () => void
    unseenCount: number
    rawMessagesCount: number
    normalizedMessagesCount: number
    messagesVersion: number
    historyVersion: number
    forceScrollToken: number
    outlineOpen: boolean
    outlineItems: readonly ConversationOutlineItem[]
    onOutlineOpenChange: (open: boolean) => void
    onOutlineItemClick?: (item: ConversationOutlineItem) => void
    /** Replace the window with one turn; resolves false if it did not load. */
    onOpenTurn?: (target: MessagePosition, end: MessagePosition | null) => Promise<boolean>
    onRunInTerminal?: (command: string) => void
}) {
    const { t, locale } = useTranslation()
    const { preferences: headerMetadata } = useSessionHeaderMetadata()
    const { machines } = useMachines(props.api, true)
    const machineLabelsById = useMachineLabels(machines)
    const [shareTurn, setShareTurn] = useState<ShareTurnState>(null)
    const shareDialogOpen = shareTurn !== null
    const shareTitle = shareTurn ? getSessionTitle(props.session) : ''
    const shareRelativeTimeTick = useMinuteTick(headerMetadata.lastActive && shareDialogOpen)
    const shareMetadataItems = useMemo(() => {
        const agentFlavor = props.session.metadata?.flavor ?? null
        const agentLabel = agentFlavor?.trim() || null
        const machineLabel = resolveSessionHeaderMachineLabel(props.session, machineLabelsById)
        const modelLabel = getSessionModelLabel(props.session)
        const reasoningLabel = getShareTurnReasoningLabel(
            agentFlavor,
            props.session.modelReasoningEffort,
            props.session.effort,
            headerMetadata.showLabels
        )
        const lastActiveAt = props.session.activeAt || props.session.updatedAt || props.session.createdAt
        const lastActiveLabel = lastActiveAt > 0 ? formatRelativeTime(lastActiveAt, t) : null
        const createdAtLabel = formatSessionHeaderTimestamp(props.session.createdAt, locale)
        const updatedAtLabel = formatSessionHeaderTimestamp(props.session.updatedAt, locale)
        const worktreeBranch = props.session.metadata?.worktree?.branch?.trim() || null
        const showFastBadge = agentFlavor === 'codex'
            && isFastServiceTier(props.serviceTier ?? props.session.serviceTier)

        return selectShareTurnMetadata(headerMetadata, {
            agent: agentLabel ? { text: agentLabel, flavor: agentFlavor } : undefined,
            machine: machineLabel ? {
                text: `${headerMetadata.showLabels ? `${t('session.item.machine')}: ` : ''}${machineLabel}`,
            } : undefined,
            lastActive: lastActiveLabel ? { text: lastActiveLabel } : undefined,
            model: modelLabel ? {
                text: `${headerMetadata.showLabels ? `${t(modelLabel.key)}: ` : ''}${modelLabel.value}`,
            } : undefined,
            reasoning: reasoningLabel ? { text: reasoningLabel } : undefined,
            fastMode: showFastBadge ? { text: 'fast' } : undefined,
            createdAt: createdAtLabel ? {
                text: `${headerMetadata.showLabels ? `${t('session.header.createdAt')}: ` : ''}${createdAtLabel}`,
            } : undefined,
            updatedAt: updatedAtLabel ? {
                text: `${headerMetadata.showLabels ? `${t('session.header.updatedAt')}: ` : ''}${updatedAtLabel}`,
            } : undefined,
            worktree: worktreeBranch ? {
                text: `${headerMetadata.showLabels ? `${t('session.item.worktree')}: ` : ''}${worktreeBranch}`,
            } : undefined,
        })
    }, [headerMetadata, locale, machineLabelsById, props.serviceTier, props.session, shareDialogOpen, shareRelativeTimeTick, t])
    const { terminalToolDisplayMode } = useTerminalToolDisplayMode()
    const hubSettingsQuery = useQuery({
        queryKey: queryKeys.hubSettings,
        queryFn: async () => props.api.getHubSettings(),
        enabled: Boolean(props.api),
        staleTime: 30_000,
        refetchInterval: 30_000,
        retry: false,
    })
    const showSessionSummaryInChat = hubSettingsQuery.data?.sessionSummaryInChat === true
    const runtimeExtras = useAuiState((s) => s.thread.extras) as HappyRuntimeExtras | undefined
    const appliedMessagesVersion = runtimeExtras?.messagesVersion ?? props.messagesVersion
    const appliedHistoryVersion = runtimeExtras?.historyVersion ?? props.historyVersion
    const viewportRef = useRef<HTMLDivElement | null>(null)
    const contentRef = useRef<HTMLDivElement | null>(null)
    const [pullToLoadState, setPullToLoadState] = useState<PullToLoadState>('idle')
    const pullToLoadStateRef = useRef<PullToLoadState>('idle')
    const [showScrollToBottom, setShowScrollToBottom] = useState(false)
    const showScrollToBottomRef = useRef(false)
    const shareTurnIdRef = useRef(0)
    const topSentinelRef = useRef<HTMLDivElement | null>(null)
    const pendingScrollRef = useRef<PendingScrollRestore | null>(null)
    const isLoadingMoreRef = useRef(props.isLoadingMoreMessages)
    const hasMoreMessagesRef = useRef(props.hasMoreMessages)
    const isSyncingTailRef = useRef(props.isSyncingTail)
    const rawMessagesCountRef = useRef(props.rawMessagesCount)
    const onLoadMoreRef = useRef(props.onLoadMore)
    const onCancelLoadMoreRef = useRef(props.onCancelLoadMore)
    const pendingLoadPromiseRef = useRef<Promise<OlderHistoryLoadResult> | null>(null)
    const pendingLoadResolveRef = useRef<((value: OlderHistoryLoadResult) => void) | null>(null)
    const coverageCheckTimerRef = useRef<number | null>(null)
    const failureRetryTimerRef = useRef<number | null>(null)
    const tailScrollInProgressRef = useRef(false)
    const historyLoaderRef = useRef<HistoryLoaderState>({
        runId: 0,
        phase: 'idle',
        source: null,
        failureCount: 0,
        underfillPages: 0,
        autoPaused: false
    })

    useLayoutEffect(() => {
        const viewport = viewportRef.current
        if (!viewport) return

        const updateScrollbarGutter = () => {
            const supportsStableBothEdges = typeof CSS !== 'undefined'
                && typeof CSS.supports === 'function'
                && CSS.supports('scrollbar-gutter: stable both-edges')
            const gutter = supportsStableBothEdges
                ? Math.max(0, (viewport.offsetWidth - viewport.clientWidth) / 2)
                : 0
            viewport.style.setProperty('--chat-scroll-gutter-inline', `${gutter}px`)
        }

        updateScrollbarGutter()
        if (typeof ResizeObserver === 'undefined') return

        const observer = new ResizeObserver(updateScrollbarGutter)
        observer.observe(viewport)
        return () => observer.disconnect()
    }, [])
    const requestOlderRef = useRef<(source: HistoryLoadSource) => Promise<OlderHistoryLoadResult>>(
        () => Promise.resolve('transient-stop')
    )
    const startHistoryLoadAttemptRef = useRef<(runId: number) => void>(() => {})
    const needsViewportCoverageRef = useRef<() => boolean>(() => false)
    const atBottomRef = useRef(true)
    const onViewModeChangeRef = useRef(props.onViewModeChange)
    const forceScrollTokenRef = useRef(props.forceScrollToken)
    const lastScrollTopRef = useRef(0)
    const sessionIdRef = useRef(props.sessionId)
    const initialScrollSessionRef = useRef<string | null>(null)
    const initialScrollDeadlineRef = useRef(0)
    const initialScrollTimersRef = useRef<number[]>([])
    const wasSyncingTailRef = useRef(false)

    // Smart scroll state: enabled only while the user is intentionally at the bottom.
    const autoScrollEnabledRef = useRef(true)
    const updateShowScrollToBottom = useCallback((next: boolean) => {
        if (showScrollToBottomRef.current === next) {
            return
        }
        showScrollToBottomRef.current = next
        setShowScrollToBottom(next)
    }, [])

    const scrollToBottomInstant = useCallback(() => {
        const viewport = viewportRef.current
        if (viewport) {
            viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'instant' })
            lastScrollTopRef.current = viewport.scrollTop
        }
    }, [])
    useEffect(() => {
        onViewModeChangeRef.current = props.onViewModeChange
    }, [props.onViewModeChange])
    useLayoutEffect(() => {
        hasMoreMessagesRef.current = props.hasMoreMessages
        isSyncingTailRef.current = props.isSyncingTail
        isLoadingMoreRef.current = props.isLoadingMoreMessages
        rawMessagesCountRef.current = props.rawMessagesCount
    }, [props.hasMoreMessages, props.isSyncingTail, props.isLoadingMoreMessages, props.rawMessagesCount])
    useEffect(() => {
        onLoadMoreRef.current = props.onLoadMore
    }, [props.onLoadMore])
    useEffect(() => {
        onCancelLoadMoreRef.current = props.onCancelLoadMore
    }, [props.onCancelLoadMore])

    useEffect(() => {
        sessionIdRef.current = props.sessionId
    }, [props.sessionId])

    const isInitialScrollSettling = useCallback(() => {
        return initialScrollSessionRef.current === sessionIdRef.current && Date.now() < initialScrollDeadlineRef.current
    }, [])

    const clearInitialScrollTimers = useCallback(() => {
        for (const timer of initialScrollTimersRef.current) {
            window.clearTimeout(timer)
        }
        initialScrollTimersRef.current = []
    }, [])

    const clearCoverageCheckTimer = useCallback(() => {
        if (coverageCheckTimerRef.current !== null) {
            window.clearTimeout(coverageCheckTimerRef.current)
            coverageCheckTimerRef.current = null
        }
    }, [])

    const clearFailureRetryTimer = useCallback(() => {
        if (failureRetryTimerRef.current !== null) {
            window.clearTimeout(failureRetryTimerRef.current)
            failureRetryTimerRef.current = null
        }
    }, [])

    const settlePendingLoad = useCallback((result: OlderHistoryLoadResult) => {
        const resolve = pendingLoadResolveRef.current
        pendingLoadResolveRef.current = null
        pendingLoadPromiseRef.current = null
        resolve?.(result)
    }, [])

    const cancelActiveHistoryLoad = useCallback(() => {
        const state = historyLoaderRef.current
        // `awaiting-render` is pre-armed by onBeforeApply and published with an
        // immediate store notification, so browser input cannot observe the
        // old DOM after trimming. Only network/backoff work is cancellable.
        if (
            state.source === 'consumer'
            || (state.phase !== 'loading' && state.phase !== 'backoff')
        ) {
            return
        }
        onCancelLoadMoreRef.current()
        isLoadingMoreRef.current = false
        pendingScrollRef.current = null
        clearCoverageCheckTimer()
        clearFailureRetryTimer()
        historyLoaderRef.current = {
            ...state,
            runId: state.runId + 1,
            phase: 'idle',
            source: null,
            failureCount: 0,
            autoPaused: true
        }
        settlePendingLoad('transient-stop')
    }, [clearCoverageCheckTimer, clearFailureRetryTimer, settlePendingLoad])

    // Track scroll position to toggle autoScroll (stable listener using refs)
    useEffect(() => {
        const viewport = viewportRef.current
        if (!viewport) return

        lastScrollTopRef.current = viewport.scrollTop

        const setAutoScrollMode = (enabled: boolean) => {
            if (autoScrollEnabledRef.current === enabled) {
                return
            }
            autoScrollEnabledRef.current = enabled
        }

        const setAtBottomMode = (atBottom: boolean, distanceFromBottom = 0) => {
            updateShowScrollToBottom(shouldShowScrollToBottomButton({ atBottom, distanceFromBottom }))
            if (atBottom === atBottomRef.current) {
                return
            }
            atBottomRef.current = atBottom
            if (atBottom && historyLoaderRef.current.phase === 'idle') {
                historyLoaderRef.current = {
                    ...historyLoaderRef.current,
                    underfillPages: 0,
                    autoPaused: false
                }
            }
            onViewModeChangeRef.current(atBottom ? 'tail' : 'history')
        }

        let pointerResumeActive = false
        let pointerResumeUntil = 0
        let pointerResumeLatched = false
        let keyboardResumeUntil = 0
        let lastWheelAt = 0
        let wheelIntentUntil = 0
        let wheelLatched = false
        // When the person last moved toward newer rows by hand.
        let downwardInputUntil = 0
        const markDownwardInput = (windowMs = KEYBOARD_SCROLL_INTENT_WINDOW_MS) => {
            downwardInputUntil = Math.max(downwardInputUntil, Date.now() + windowMs)
        }
        let touchStartY: number | null = null

        const hasExplicitUpwardIntent = (intent: ScrollIntent): boolean => {
            return intent.isScrollingUp && (
                pointerResumeActive
                || pointerResumeUntil >= Date.now()
                || keyboardResumeUntil >= Date.now()
                || wheelIntentUntil >= Date.now()
            )
        }

        const consumeExplicitUpwardIntent = (intent: ScrollIntent): boolean => {
            if (!hasExplicitUpwardIntent(intent)) {
                return false
            }
            if ((pointerResumeActive || pointerResumeUntil >= Date.now()) && !pointerResumeLatched) {
                pointerResumeLatched = true
                return true
            }
            if (keyboardResumeUntil >= Date.now()) {
                keyboardResumeUntil = 0
                return true
            }
            if (wheelIntentUntil >= Date.now() && !wheelLatched) {
                wheelLatched = true
                return true
            }
            return false
        }

        // Rows shorter than the viewport cannot scroll, so a downward gesture
        // never produces a scroll event; read it here as "back to the latest".
        const leaveHistoryIfUnscrollable = () => {
            if (atBottomRef.current || viewport.scrollHeight > viewport.clientHeight + 1) {
                return
            }
            tailScrollInProgressRef.current = false
            setAutoScrollMode(true)
            setAtBottomMode(true)
        }

        const handleScroll = () => {
            const previousScrollTop = lastScrollTopRef.current
            const intent = getScrollIntent({
                scrollTop: viewport.scrollTop,
                scrollHeight: viewport.scrollHeight,
                clientHeight: viewport.clientHeight,
                previousScrollTop
            })
            lastScrollTopRef.current = viewport.scrollTop

            // A slow older-page request must not restore the position from
            // when it started after the user has already scrolled elsewhere.
            // Keep the pending baseline aligned with the latest visible row;
            // the eventual prepend will preserve that row instead.
            const pending = pendingScrollRef.current
            if (pending && historyLoaderRef.current.runId === pending.runId) {
                pending.anchors = captureScrollAnchors(viewport)
                pending.scrollTop = viewport.scrollTop
                pending.scrollHeight = viewport.scrollHeight
            }

            const needsCoverage = needsViewportCoverageRef.current()
            if (!needsCoverage) {
                // Older pages retain the oldest side of the bounded window.
                // Once the user reverses toward newer history, applying this
                // request could evict their new anchor. Invalidate it instead;
                // a later fresh approach can request the page again.
                cancelActiveHistoryLoad()
            }
            // Keep the keyboard/pointer intent armed while the user moves
            // through ordinary history. Consume it only when the viewport
            // actually reaches the preload area.
            const hadExplicitUpwardIntent = hasExplicitUpwardIntent(intent)
            const explicitUpwardIntent = needsCoverage && consumeExplicitUpwardIntent(intent)

            if (isInitialScrollSettling()) {
                if (shouldCancelInitialScrollSettling(intent, hadExplicitUpwardIntent)) {
                    initialScrollDeadlineRef.current = 0
                    clearInitialScrollTimers()
                    setAutoScrollMode(false)
                    setAtBottomMode(false, intent.distanceFromBottom)
                    if (explicitUpwardIntent) {
                        void requestOlderRef.current('user')
                    }
                }
                return
            }

            // Scroll position is the source of truth. The loader controller
            // decides whether this demand may start a request; programmatic
            // scroll events cannot bypass backoff or a paused coverage run.
            if (needsCoverage) {
                void requestOlderRef.current(explicitUpwardIntent ? 'user' : 'coverage')
            }

            if (intent.isScrollingUp && !intent.isNearBottom) {
                tailScrollInProgressRef.current = false
                setAutoScrollMode(false)
                setAtBottomMode(false, intent.distanceFromBottom)
                return
            }

            // Leave history only when the person scrolls down to the end by
            // hand. Rows can also land "at the bottom" without that: content
            // shorter than the viewport, or an older page that pushed the
            // newest rows out of the window and restored the anchor near the
            // end. Treating those as "back to the latest" threw people out of
            // the history they were paging through.
            const overflows = viewport.scrollHeight > viewport.clientHeight + 1
            const scrolledDownByHand = overflows && (
                downwardInputUntil >= Date.now()
                || pointerResumeActive
                || pointerResumeUntil >= Date.now()
            )
            if (intent.isNearBottom && (atBottomRef.current || scrolledDownByHand)) {
                tailScrollInProgressRef.current = false
                setAutoScrollMode(true)
                setAtBottomMode(true)
                return
            }

            // An explicit jump-to-tail uses native smooth scrolling. Its
            // intermediate scroll events are still far from the bottom and
            // must not be mistaken for ordinary history browsing. Keep tail
            // mode armed until the animation arrives or the user reverses it.
            if (tailScrollInProgressRef.current) {
                updateShowScrollToBottom(false)
                return
            }

            // Already pinned to the bottom in tail mode, and scrollTop did not
            // move upward: distanceFromBottom grew from async content growth,
            // viewport shrinking, or a queued programmatic scroll racing layout.
            // Stay in tail mode and re-pin rather than kicking into history.
            if (shouldPreserveTailOnNonUpwardScroll({
                atBottom: atBottomRef.current,
                autoScrollEnabled: autoScrollEnabledRef.current,
                scrollTop: viewport.scrollTop,
                previousScrollTop,
                hasActiveUpwardInput: wheelIntentUntil >= Date.now() || keyboardResumeUntil >= Date.now()
            })) {
                if (!pendingScrollRef.current || pendingScrollRef.current.pinToBottom) {
                    scrollToBottomInstant()
                }
                updateShowScrollToBottom(false)
                return
            }

            setAutoScrollMode(false)
            setAtBottomMode(false, intent.distanceFromBottom)
        }

        // Gesture fallback: at scrollTop=0 no further scroll events fire. Give
        // touch users progressive feedback, then load only when they release
        // after crossing the threshold.
        let pullStartY: number | null = null

        const updatePullToLoadState = (state: PullToLoadState) => {
            if (pullToLoadStateRef.current === state) {
                return
            }
            pullToLoadStateRef.current = state
            setPullToLoadState(state)
        }

        const handleKeyDown = (event: KeyboardEvent) => {
            if (isNestedScrollEvent(event)) return
            const target = event.target
            if (
                DOWNWARD_SCROLL_KEYS.has(event.key)
                && !(target instanceof HTMLInputElement)
                && !(target instanceof HTMLTextAreaElement)
                && !(target instanceof HTMLElement && target.isContentEditable)
            ) {
                markDownwardInput()
                leaveHistoryIfUnscrollable()
            }
            if (
                event.defaultPrevented
                || event.repeat
                || event.altKey
                || event.ctrlKey
                || event.metaKey
                || !UPWARD_SCROLL_KEYS.has(event.key)
                || target instanceof HTMLInputElement
                || target instanceof HTMLTextAreaElement
                || (target instanceof HTMLElement && target.isContentEditable)
            ) {
                return
            }
            keyboardResumeUntil = Date.now() + KEYBOARD_SCROLL_INTENT_WINDOW_MS
            if (needsViewportCoverageRef.current()) {
                keyboardResumeUntil = 0
                void requestOlderRef.current('user')
            }
        }

        const armPointerIntent = () => {
            pointerResumeActive = true
            pointerResumeUntil = 0
            pointerResumeLatched = false
        }

        const handlePointerDown = (event: PointerEvent) => {
            if (isNestedScrollEvent(event) || event.button !== 0) {
                return
            }
            armPointerIntent()
        }

        const isInsideViewport = (clientX: number, clientY: number) => {
            const rect = viewport.getBoundingClientRect()
            return clientX >= rect.left
                && clientX <= rect.right
                && clientY >= rect.top
                && clientY <= rect.bottom
        }

        // Native scrollbar interaction may bypass the viewport's own event
        // listeners. Capture pointer and mouse input at the window boundary,
        // then scope it back to the chat viewport by coordinates.
        const handleWindowPointerDown = (event: PointerEvent) => {
            if (isNestedScrollEvent(event)) return
            if (event.button === 0 && isInsideViewport(event.clientX, event.clientY)) {
                armPointerIntent()
            }
        }

        const handleWindowMouseDown = (event: MouseEvent) => {
            if (isNestedScrollEvent(event)) return
            if (event.button === 0 && isInsideViewport(event.clientX, event.clientY)) {
                armPointerIntent()
            }
        }

        const clearPointerIntent = () => {
            pointerResumeActive = false
            pointerResumeUntil = 0
            pointerResumeLatched = false
        }

        const handlePointerCancel = (event: PointerEvent) => {
            if (isNestedScrollEvent(event)) return
            const hadActivePointer = pointerResumeActive
            pointerResumeActive = false
            if (hadActivePointer && (event.pointerType === 'touch' || event.pointerType === 'pen')) {
                // Native panning cancels the pointer before some mobile browsers
                // dispatch the resulting scroll event. Retain that explicit input
                // briefly so initial bottom-settling cannot reclaim the viewport.
                pointerResumeUntil = Date.now() + POINTER_CANCEL_INTENT_WINDOW_MS
                return
            }
            pointerResumeUntil = 0
            pointerResumeLatched = false
        }

        const handleWheel = (event: WheelEvent) => {
            if (isNestedScrollEvent(event)) return
            if (event.deltaY > 0) {
                markDownwardInput()
                leaveHistoryIfUnscrollable()
            }
            if (event.deltaY >= 0) {
                wheelIntentUntil = 0
                return
            }
            // One trigger per gesture: a trackpad swipe is a burst of wheel
            // events. Remember the gesture before the following scroll event
            // so an approach from outside the preload area is also classified
            // as explicit user intent.
            const now = Date.now()
            if (now - lastWheelAt > WHEEL_GESTURE_GAP_MS) {
                wheelLatched = false
            }
            lastWheelAt = now
            wheelIntentUntil = now + WHEEL_GESTURE_GAP_MS
            if (!needsViewportCoverageRef.current() || wheelLatched) {
                return
            }
            wheelLatched = true
            void requestOlderRef.current('user')
        }

        const handleTouchStart = (event: TouchEvent) => {
            if (isNestedScrollEvent(event)) return
            touchStartY = event.touches[0]?.clientY ?? null
            updatePullToLoadState('idle')
            pullStartY = (
                viewport.scrollTop <= 0
                && hasMoreMessagesRef.current
                && !isSyncingTailRef.current
                && !isLoadingMoreRef.current
                && !pendingLoadPromiseRef.current
            )
                ? event.touches[0]?.clientY ?? null
                : null
        }

        const handleTouchMove = (event: TouchEvent) => {
            if (isNestedScrollEvent(event)) return
            // Momentum keeps scrolling after the finger lifts.
            markDownwardInput(TOUCH_MOMENTUM_WINDOW_MS)
            const touchY = event.touches[0]?.clientY
            if (touchStartY !== null && touchY !== undefined && touchStartY - touchY > TOP_PULL_TRIGGER_PX) {
                leaveHistoryIfUnscrollable()
            }
            if (pullStartY === null) {
                return
            }
            if (viewport.scrollTop > 0) {
                pullStartY = null
                updatePullToLoadState('idle')
                return
            }
            const currentY = event.touches[0]?.clientY
            if (currentY !== undefined) {
                updatePullToLoadState(getPullToLoadState(currentY - pullStartY))
            }
        }

        const handleTouchEnd = (event: TouchEvent) => {
            if (isNestedScrollEvent(event)) return
            const shouldLoad = pullStartY !== null
                && pullToLoadStateRef.current === 'ready'
                && viewport.scrollTop <= 0
            pullStartY = null
            updatePullToLoadState('idle')
            if (shouldLoad) {
                void requestOlderRef.current('user')
            }
        }

        const handleTouchCancel = (event: TouchEvent) => {
            if (isNestedScrollEvent(event)) return
            pullStartY = null
            updatePullToLoadState('idle')
        }

        viewport.addEventListener('scroll', handleScroll, { passive: true })
        viewport.addEventListener('keydown', handleKeyDown)
        viewport.addEventListener('pointerdown', handlePointerDown, { passive: true })
        viewport.addEventListener('wheel', handleWheel, { passive: true })
        viewport.addEventListener('touchstart', handleTouchStart, { passive: true })
        viewport.addEventListener('touchmove', handleTouchMove, { passive: true })
        viewport.addEventListener('touchend', handleTouchEnd, { passive: true })
        viewport.addEventListener('touchcancel', handleTouchCancel, { passive: true })
        window.addEventListener('pointerdown', handleWindowPointerDown, { capture: true, passive: true })
        window.addEventListener('mousedown', handleWindowMouseDown, { capture: true, passive: true })
        window.addEventListener('pointerup', clearPointerIntent, { passive: true })
        window.addEventListener('mouseup', clearPointerIntent, { passive: true })
        window.addEventListener('pointercancel', handlePointerCancel, { passive: true })
        window.addEventListener('blur', clearPointerIntent)
        return () => {
            viewport.removeEventListener('scroll', handleScroll)
            viewport.removeEventListener('keydown', handleKeyDown)
            viewport.removeEventListener('pointerdown', handlePointerDown)
            viewport.removeEventListener('wheel', handleWheel)
            viewport.removeEventListener('touchstart', handleTouchStart)
            viewport.removeEventListener('touchmove', handleTouchMove)
            viewport.removeEventListener('touchend', handleTouchEnd)
            viewport.removeEventListener('touchcancel', handleTouchCancel)
            window.removeEventListener('pointerdown', handleWindowPointerDown, true)
            window.removeEventListener('mousedown', handleWindowMouseDown, true)
            window.removeEventListener('pointerup', clearPointerIntent)
            window.removeEventListener('mouseup', clearPointerIntent)
            window.removeEventListener('pointercancel', handlePointerCancel)
            window.removeEventListener('blur', clearPointerIntent)
        }
    }, [scrollToBottomInstant, updateShowScrollToBottom]) // Stable: callbacks have empty deps, reads from refs

    const handleNestedScrollFollowChange = useCallback((followLatest: boolean) => {
        if (!followLatest) {
            clearInitialScrollTimers()
        }
        autoScrollEnabledRef.current = followLatest && atBottomRef.current
    }, [clearInitialScrollTimers])

    // Scroll to bottom handler for the indicator button
    const scrollToBottom = useCallback(() => {
        const viewport = viewportRef.current
        if (viewport) {
            viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'smooth' })
            lastScrollTopRef.current = viewport.scrollTop
            const remaining = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
            tailScrollInProgressRef.current = remaining > AUTO_SCROLL_RESUME_THRESHOLD_PX
        }
        autoScrollEnabledRef.current = true
        updateShowScrollToBottom(false)
        if (!atBottomRef.current) {
            atBottomRef.current = true
            if (historyLoaderRef.current.phase === 'idle') {
                historyLoaderRef.current = {
                    ...historyLoaderRef.current,
                    underfillPages: 0,
                    autoPaused: false
                }
            }
            onViewModeChangeRef.current('tail')
        }
    }, [updateShowScrollToBottom])

    // Reset state when session changes
    useLayoutEffect(() => {
        autoScrollEnabledRef.current = true
        tailScrollInProgressRef.current = false
        lastScrollTopRef.current = viewportRef.current?.scrollTop ?? 0
        atBottomRef.current = true
        updateShowScrollToBottom(false)
        onViewModeChangeRef.current('tail')
        forceScrollTokenRef.current = props.forceScrollToken
        pendingScrollRef.current = null
        pullToLoadStateRef.current = 'idle'
        setPullToLoadState('idle')
        historyLoaderRef.current = {
            runId: historyLoaderRef.current.runId + 1,
            phase: 'idle',
            source: null,
            failureCount: 0,
            underfillPages: 0,
            autoPaused: false
        }
        initialScrollSessionRef.current = null
        initialScrollDeadlineRef.current = 0
        wasSyncingTailRef.current = false
        clearInitialScrollTimers()
        clearCoverageCheckTimer()
        clearFailureRetryTimer()
        settlePendingLoad('transient-stop')
    }, [
        props.sessionId,
        updateShowScrollToBottom,
        clearInitialScrollTimers,
        clearCoverageCheckTimer,
        clearFailureRetryTimer,
        settlePendingLoad
    ])

    useThreadBottomSettling({
        sessionId: props.sessionId,
        isSyncingTail: props.isSyncingTail,
        rawMessagesCount: props.rawMessagesCount,
        messagesVersion: props.messagesVersion,
        initialScrollSessionRef,
        initialScrollDeadlineRef,
        initialScrollTimersRef,
        wasSyncingTailRef,
        autoScrollEnabledRef,
        atBottomRef,
        tailScrollInProgressRef,
        pendingScrollRef,
        onViewModeChangeRef,
        scrollToBottomInstant,
        clearInitialScrollTimers,
        updateShowScrollToBottom
    })

    useEffect(() => {
        return () => {
            if (historyLoaderRef.current.phase !== 'idle') {
                onCancelLoadMoreRef.current()
            }
            isLoadingMoreRef.current = false
            pendingScrollRef.current = null
            historyLoaderRef.current = {
                runId: historyLoaderRef.current.runId + 1,
                phase: 'idle',
                source: null,
                failureCount: 0,
                underfillPages: 0,
                autoPaused: false
            }
            clearInitialScrollTimers()
            clearCoverageCheckTimer()
            clearFailureRetryTimer()
            settlePendingLoad('transient-stop')
        }
    }, [clearInitialScrollTimers, clearCoverageCheckTimer, clearFailureRetryTimer, settlePendingLoad])

    useEffect(() => {
        if (forceScrollTokenRef.current === props.forceScrollToken) {
            return
        }
        forceScrollTokenRef.current = props.forceScrollToken
        scrollToBottom()
    }, [props.forceScrollToken, scrollToBottom])

    const needsViewportCoverage = useCallback((): boolean => {
        const viewport = viewportRef.current
        const sentinel = topSentinelRef.current
        if (!viewport || !sentinel) {
            return false
        }
        const viewportRect = viewport.getBoundingClientRect()
        const sentinelRect = sentinel.getBoundingClientRect()
        return shouldLoadOlderForViewport({
            scrollHeight: viewport.scrollHeight,
            clientHeight: viewport.clientHeight,
            viewportTop: viewportRect.top,
            sentinelTop: sentinelRect.top,
            sentinelBottom: sentinelRect.bottom
        })
    }, [])
    needsViewportCoverageRef.current = needsViewportCoverage

    const scheduleCoverageAfterSettling = useCallback(() => {
        clearCoverageCheckTimer()
        if (historyLoaderRef.current.autoPaused) {
            return
        }
        const delay = getHistoryCoverageRetryDelay(initialScrollDeadlineRef.current, Date.now())
        coverageCheckTimerRef.current = window.setTimeout(() => {
            coverageCheckTimerRef.current = null
            if (needsViewportCoverage()) {
                void requestOlderRef.current('coverage')
            }
        }, delay)
    }, [clearCoverageCheckTimer, needsViewportCoverage])

    const startHistoryLoadAttempt = useCallback((runId: number): void => {
        const state = historyLoaderRef.current
        if (state.runId !== runId || !pendingLoadPromiseRef.current) {
            return
        }
        const finishStoppedAttempt = (
            current: HistoryLoaderState,
            result: Exclude<OlderHistoryLoadResult, 'loaded'>,
            autoPaused = current.autoPaused
        ) => {
            clearFailureRetryTimer()
            pendingScrollRef.current = null
            historyLoaderRef.current = {
                ...current,
                phase: 'idle',
                source: null,
                failureCount: 0,
                autoPaused
            }
            settlePendingLoad(result)
            if (
                result === 'transient-stop'
                && !isSyncingTailRef.current
                && !isLoadingMoreRef.current
            ) {
                scheduleCoverageAfterSettling()
            }
        }

        if (state.source !== 'consumer' && !needsViewportCoverage()) {
            finishStoppedAttempt(state, 'transient-stop')
            return
        }
        if (isSyncingTailRef.current || isLoadingMoreRef.current) {
            finishStoppedAttempt(state, 'transient-stop')
            return
        }
        if (!hasMoreMessagesRef.current) {
            finishStoppedAttempt(state, 'terminal-stop', true)
            return
        }

        const viewport = viewportRef.current
        if (!viewport) {
            finishStoppedAttempt(state, 'transient-stop')
            return
        }

        const pinCoverageToBottom = shouldPinCoverageLoadToBottom({
            source: state.source,
            atBottom: atBottomRef.current,
            autoScrollEnabled: autoScrollEnabledRef.current
        })

        clearFailureRetryTimer()
        pendingScrollRef.current = {
            runId,
            anchors: captureScrollAnchors(viewport),
            scrollTop: viewport.scrollTop,
            scrollHeight: viewport.scrollHeight,
            targetHistoryVersion: null,
            pinToBottom: pinCoverageToBottom
        }
        if (!pinCoverageToBottom) {
            autoScrollEnabledRef.current = false
            // Explicit upward paging ('user' wheel/key/pull or 'consumer'
            // outline/tool-group) can fire with no native scroll event when the
            // viewport is underfilled or already at scrollTop=0. Transition to
            // history mode immediately so live SSE does not evict loaded pages
            // and anchor restoration near the bottom does not snap back to tail.
            if (state.source !== 'coverage' && atBottomRef.current) {
                atBottomRef.current = false
                onViewModeChangeRef.current('history')
            }
        }
        historyLoaderRef.current = { ...state, phase: 'loading' }

        void (async () => {
            let outcome: OlderLoadOutcome
            try {
                outcome = await onLoadMoreRef.current((historyVersion) => {
                    const current = historyLoaderRef.current
                    const pending = pendingScrollRef.current
                    if (
                        current.runId !== runId
                        || !pendingLoadPromiseRef.current
                        || !pending
                        || pending.runId !== runId
                    ) {
                        return false
                    }
                    if (current.source !== 'consumer' && !needsViewportCoverage()) {
                        return false
                    }
                    pending.targetHistoryVersion = historyVersion
                    historyLoaderRef.current = { ...current, phase: 'awaiting-render' }
                    return true
                })
            } catch (error) {
                outcome = {
                    kind: 'failed',
                    error: error instanceof Error
                        ? error
                        : new Error('Failed to load older messages')
                }
            }

            const current = historyLoaderRef.current
            if (current.runId !== runId || !pendingLoadPromiseRef.current) {
                return
            }

            if (outcome.kind === 'applied') {
                const pending = pendingScrollRef.current
                if (!pending || pending.runId !== runId) {
                    finishStoppedAttempt(current, 'transient-stop')
                    return
                }
                pending.targetHistoryVersion = outcome.historyVersion
                historyLoaderRef.current = { ...current, phase: 'awaiting-render' }
                return
            }

            pendingScrollRef.current = null
            if (outcome.kind === 'failed') {
                const failureCount = current.failureCount + 1
                console.error('Failed to load older messages:', outcome.error)
                if (failureCount <= MAX_COVERAGE_LOAD_RETRIES) {
                    historyLoaderRef.current = {
                        ...current,
                        phase: 'backoff',
                        failureCount
                    }
                    const delay = COVERAGE_FAILURE_RETRY_DELAY_MS * failureCount
                    failureRetryTimerRef.current = window.setTimeout(() => {
                        failureRetryTimerRef.current = null
                        const retryState = historyLoaderRef.current
                        if (retryState.runId !== runId || retryState.phase !== 'backoff') {
                            return
                        }
                        startHistoryLoadAttemptRef.current(runId)
                    }, delay)
                    return
                }
                finishStoppedAttempt(current, 'terminal-stop', true)
                return
            }

            const terminalStop = outcome.reason === 'epoch-reset'
                || outcome.reason === 'exhausted'
                || outcome.reason === 'unavailable'
            finishStoppedAttempt(
                current,
                terminalStop ? 'terminal-stop' : 'transient-stop',
                terminalStop ? true : current.autoPaused
            )
        })()
    }, [
        clearFailureRetryTimer,
        needsViewportCoverage,
        scheduleCoverageAfterSettling,
        settlePendingLoad
    ])
    startHistoryLoadAttemptRef.current = startHistoryLoadAttempt

    const requestOlder = useCallback((source: HistoryLoadSource): Promise<OlderHistoryLoadResult> => {
        if (pendingLoadPromiseRef.current) {
            return pendingLoadPromiseRef.current
        }

        let state = historyLoaderRef.current
        if (source === 'coverage') {
            if (state.autoPaused) {
                return Promise.resolve('terminal-stop')
            }
            const viewport = viewportRef.current
            const deferForSettling = viewport
                ? shouldDeferCoverageForSettling({
                    isSettling: isInitialScrollSettling(),
                    scrollHeight: viewport.scrollHeight,
                    clientHeight: viewport.clientHeight
                })
                : isInitialScrollSettling()
            if (deferForSettling || !needsViewportCoverage()) {
                return Promise.resolve('transient-stop')
            }
        } else {
            // Explicit consumers must not be swallowed by the initial
            // scroll-to-bottom settling window.
            initialScrollDeadlineRef.current = 0
            clearInitialScrollTimers()
            if (source === 'user' && state.autoPaused) {
                state = { ...state, autoPaused: false }
                historyLoaderRef.current = state
            }
        }

        if (
            state.phase !== 'idle'
            || isSyncingTailRef.current
            || isLoadingMoreRef.current
            || !viewportRef.current
        ) {
            return Promise.resolve('transient-stop')
        }
        if (!hasMoreMessagesRef.current) {
            return Promise.resolve('terminal-stop')
        }

        clearCoverageCheckTimer()
        clearFailureRetryTimer()
        const runId = state.runId + 1
        historyLoaderRef.current = {
            runId,
            phase: 'loading',
            source,
            failureCount: 0,
            underfillPages: state.underfillPages,
            autoPaused: source === 'user' ? false : state.autoPaused
        }
        const loadPromise = new Promise<OlderHistoryLoadResult>((resolve) => {
            pendingLoadResolveRef.current = resolve
        })
        pendingLoadPromiseRef.current = loadPromise
        startHistoryLoadAttemptRef.current(runId)
        return loadPromise
    }, [
        clearCoverageCheckTimer,
        clearFailureRetryTimer,
        clearInitialScrollTimers,
        isInitialScrollSettling,
        needsViewportCoverage
    ])
    requestOlderRef.current = requestOlder

    const loadOlderFromConsumer = useCallback((): Promise<OlderHistoryLoadResult> => {
        return requestOlder('consumer')
    }, [requestOlder])

    const loadOlderForOutline = useCallback(async (): Promise<boolean> => {
        return await loadOlderFromConsumer() === 'loaded'
    }, [loadOlderFromConsumer])

    const handleOutlineSelect = useCallback(async (item: ConversationOutlineItem) => {
        const anchorId = getConversationMessageAnchorId(item.targetMessageId)
        let target = document.getElementById(anchorId)
        let opened = false
        if (!target && item.jumpTo && props.onOpenTurn) {
            // Far from the loaded rows: open the window on that turn rather
            // than paging back 200 mostly-invisible rows at a time.
            autoScrollEnabledRef.current = false
            atBottomRef.current = false
            opened = await props.onOpenTurn(item.jumpTo.target, item.jumpTo.end)
            if (opened) {
                target = await waitForAnchor(anchorId)
            }
        }
        if (!target) {
            target = await locateOutlineTargetMessage({
                targetMessageId: item.targetMessageId,
                findTarget: (id) => document.getElementById(id),
                hasMoreMessages: () => hasMoreMessagesRef.current,
                loadOlderPreservingScroll: loadOlderForOutline
            })
        }
        if (target) {
            target.scrollIntoView({ block: 'start', behavior: opened ? 'auto' : 'smooth' })
            autoScrollEnabledRef.current = false
            if (opened && viewportRef.current) {
                holdAtTop(viewportRef.current, target)
            }
        }
        props.onOutlineItemClick?.(item)
        props.onOutlineOpenChange(false)
    }, [loadOlderForOutline, props.onOpenTurn, props.onOutlineItemClick, props.onOutlineOpenChange])

    useEffect(() => {
        if (
            !props.hasMoreMessages
            || props.isSyncingTail
            || props.isLoadingMoreMessages
        ) {
            clearCoverageCheckTimer()
            return
        }
        if (!needsViewportCoverage()) {
            return
        }
        const viewport = viewportRef.current
        const deferForSettling = viewport
            ? shouldDeferCoverageForSettling({
                isSettling: isInitialScrollSettling(),
                scrollHeight: viewport.scrollHeight,
                clientHeight: viewport.clientHeight
            })
            : isInitialScrollSettling()
        if (deferForSettling) {
            scheduleCoverageAfterSettling()
            return
        }
        void requestOlderRef.current('coverage')
    }, [
        props.hasMoreMessages,
        props.isSyncingTail,
        props.isLoadingMoreMessages,
        props.messagesVersion,
        appliedHistoryVersion,
        isInitialScrollSettling,
        needsViewportCoverage,
        scheduleCoverageAfterSettling,
        clearCoverageCheckTimer
    ])

    useThreadViewportResizeObserver({
        contentRef,
        viewportRef,
        autoScrollEnabledRef,
        atBottomRef,
        tailScrollInProgressRef,
        pendingScrollRef,
        requestOlderRef,
        scrollToBottomInstant,
        updateShowScrollToBottom,
        isInitialScrollSettling,
        needsViewportCoverage,
        scheduleCoverageAfterSettling
    })

    useLayoutEffect(() => {
        const pending = pendingScrollRef.current
        const viewport = viewportRef.current
        if (!viewport) {
            return
        }
        if (pending) {
            if (
                pending.targetHistoryVersion === null
                || appliedHistoryVersion < pending.targetHistoryVersion
            ) {
                if (pending.pinToBottom && atBottomRef.current && autoScrollEnabledRef.current) {
                    scrollToBottomInstant()
                }
                return
            }
            if (pending.pinToBottom && atBottomRef.current && autoScrollEnabledRef.current) {
                scrollToBottomInstant()
                autoScrollEnabledRef.current = true
            } else {
                const restoredByAnchor = restoreScrollAnchors(viewport, pending.anchors)
                if (!restoredByAnchor) {
                    const delta = viewport.scrollHeight - pending.scrollHeight
                    viewport.scrollTop = pending.scrollTop + delta
                }
            }
            const loaderState = historyLoaderRef.current
            if (loaderState.runId !== pending.runId || loaderState.phase !== 'awaiting-render') {
                pendingScrollRef.current = null
                return
            }
            lastScrollTopRef.current = viewport.scrollTop
            pendingScrollRef.current = null
            clearFailureRetryTimer()
            const nextUnderfillPages = pending.pinToBottom
                ? loaderState.underfillPages + 1
                : loaderState.underfillPages
            const continueUnderfill = shouldContinueUnderfillCoverage({
                pinToBottom: pending.pinToBottom,
                atBottom: atBottomRef.current,
                autoScrollEnabled: autoScrollEnabledRef.current,
                hasMoreMessages: hasMoreMessagesRef.current,
                scrollHeight: viewport.scrollHeight,
                clientHeight: viewport.clientHeight,
                underfillPages: nextUnderfillPages,
                rawMessagesCount: rawMessagesCountRef.current
            })
            historyLoaderRef.current = {
                ...loaderState,
                phase: 'idle',
                source: null,
                failureCount: 0,
                underfillPages: nextUnderfillPages,
                // A completed page consumes automatic demand once the viewport
                // overflows (or the underfill page cap is reached); further
                // paging then requires renewed wheel/touch/keyboard/scrollbar
                // intent.
                autoPaused: !continueUnderfill
            }
            settlePendingLoad('loaded')
            return
        }
        if (atBottomRef.current && autoScrollEnabledRef.current) {
            scrollToBottomInstant()
        } else if (!atBottomRef.current && !tailScrollInProgressRef.current) {
            const distanceFromBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
            updateShowScrollToBottom(shouldShowScrollToBottomButton({
                atBottom: false,
                distanceFromBottom
            }))
        }
    }, [
        appliedMessagesVersion,
        appliedHistoryVersion,
        scrollToBottomInstant,
        updateShowScrollToBottom,
        settlePendingLoad,
        clearFailureRetryTimer
    ])

    const showSkeleton = props.isSyncingTail && props.rawMessagesCount === 0
    const handleShareTurn = useCallback((
        messageTarget: HTMLElement | string | null,
        clientY?: number,
        fallbackSnapshot?: ShareTurnSnapshot
    ) => {
        const content = contentRef.current
        if (!content) return
        const messageContainer = content.querySelector<HTMLElement>('.happy-thread-messages')
        const sourceContentWidth = messageContainer?.getBoundingClientRect().width
            ?? content.getBoundingClientRect().width

        let target: HTMLElement | null = typeof messageTarget === 'string'
            ? document.getElementById(messageTarget)
            : messageTarget
        if (!(target instanceof HTMLElement) || !content.contains(target)) {
            target = findNearestMessageElement(content, clientY)
        }
        if (!(target instanceof HTMLElement) || !content.contains(target)) {
            setShareTurn({
                id: ++shareTurnIdRef.current,
                snapshots: fallbackSnapshot ? [fallbackSnapshot] : [],
                sourceContentWidth: sourceContentWidth > 0 ? sourceContentWidth : null,
            })
            return
        }

        let start: Element | null = target
        while (start?.previousElementSibling && start.getAttribute('data-hapi-message-role') !== 'user') {
            start = start.previousElementSibling
        }
        if (!start || start.getAttribute('data-hapi-message-role') !== 'user') {
            start = target
        }

        const snapshots: ShareTurnSnapshot[] = []
        let current: Element | null = start
        while (current instanceof HTMLElement) {
            if (current !== start && current.getAttribute('data-hapi-message-role') === 'user') {
                break
            }
            const role = current.getAttribute('data-hapi-message-role')
            if (role === 'user' || role === 'assistant') {
                snapshots.push({
                    html: current.outerHTML,
                    text: (current.innerText || current.textContent || '').trim()
                })
            }
            current = current.nextElementSibling
        }

        if (snapshots.length === 0 && target instanceof HTMLElement) {
            snapshots.push({
                html: target.outerHTML,
                text: (target.innerText || target.textContent || '').trim()
            })
        }
        if (snapshots.length === 0 && fallbackSnapshot) {
            snapshots.push(fallbackSnapshot)
        }
        const completeSnapshots = prependMissingUserSnapshot(snapshots, fallbackSnapshot)

        setShareTurn({
            id: ++shareTurnIdRef.current,
            snapshots: completeSnapshots,
            sourceContentWidth: sourceContentWidth > 0 ? sourceContentWidth : null,
        })
    }, [props.session])

    const queryClient = useQueryClient()
    const { activeUser } = useActiveWorkspaceUser(
        typeof props.api?.getWorkspaceUsers === 'function' ? props.api : null
    )
    const correctionFue = useFue('mark-correction')
    const [correctionRequest, setCorrectionRequest] = useState<MarkCorrectionRequest | null>(null)
    const [dismissedCorrectionHints, setDismissedCorrectionHints] = useState<Set<string>>(() => loadDismissedCorrectionHints())
    const [autoSavedMemories, setAutoSavedMemories] = useState<Record<string, AutoSavedChatMemoryState>>({})
    const autoSaveAttemptedRef = useRef<Set<string>>(new Set())
    const autoSaveSessionCountRef = useRef(0)

    useEffect(() => {
        setAutoSavedMemories({})
        autoSaveSessionCountRef.current = 0
    }, [props.sessionId])

    const canMarkCorrection = Boolean(activeUser?.id) && props.metadata?.role !== 'assistant'
    const canAutoSaveCorrection = canMarkCorrection && typeof props.api?.autoSaveCorrectionMemory === 'function'
    const handleMarkCorrection = useCallback((payload: { text: string; messageId?: string; preferRuleUpgrade?: boolean }) => {
        correctionFue.engage()
        setCorrectionRequest({
            text: payload.text,
            messageId: payload.messageId,
            ...(payload.preferRuleUpgrade ? { preferRuleUpgrade: true } : {})
        })
    }, [correctionFue.engage])
    const handleDismissCorrectionHint = useCallback((messageId: string) => {
        setDismissedCorrectionHints(saveDismissedCorrectionHint(correctionHintKey(props.sessionId, messageId)))
    }, [props.sessionId])
    const isCorrectionHintDismissed = useCallback((messageId: string) => (
        dismissedCorrectionHints.has(correctionHintKey(props.sessionId, messageId))
    ), [dismissedCorrectionHints, props.sessionId])

    const handleAutoSaveCorrectionMemory = useCallback((payload: { text: string; messageId: string }) => {
        if (!canAutoSaveCorrection || !activeUser?.id) return
        const key = correctionHintKey(props.sessionId, payload.messageId)
        if (autoSaveAttemptedRef.current.has(key)) return
        if (dismissedCorrectionHints.has(key) || loadHandledAutoMemories().has(key)) {
            autoSaveAttemptedRef.current.add(key)
            return
        }
        if (autoSaveSessionCountRef.current >= MAX_AUTO_MEMORY_PER_SESSION) {
            autoSaveAttemptedRef.current.add(key)
            return
        }

        autoSaveAttemptedRef.current.add(key)
        void props.api.autoSaveCorrectionMemory({
            workspaceUserId: activeUser.id,
            sessionId: props.sessionId,
            messageText: payload.text,
            messageId: payload.messageId
        }).then((res) => {
            if (res.saved && res.memory) {
                autoSaveSessionCountRef.current += 1
                saveHandledAutoMemory(key)
                setAutoSavedMemories((prev) => ({
                    ...prev,
                    [payload.messageId]: { memory: res.memory! }
                }))
                void queryClient.invalidateQueries({ queryKey: queryKeys.assistantMemories(activeUser.id) })
            } else if (res.deduped || res.skippedReason === 'session_cap') {
                saveHandledAutoMemory(key)
            }
        }).catch(() => {
            // Silent best-effort: keep manual correction controls available without bothering the user.
        })
    }, [canAutoSaveCorrection, activeUser?.id, props.sessionId, props.api, dismissedCorrectionHints, queryClient])

    const getAutoSavedMemory = useCallback((messageId: string) => (
        autoSavedMemories[messageId] ?? null
    ), [autoSavedMemories])

    const handleUndoAutoSavedMemory = useCallback((messageId: string) => {
        const entry = autoSavedMemories[messageId]
        if (!entry || entry.undoing || entry.undone) return
        setAutoSavedMemories((prev) => ({
            ...prev,
            [messageId]: { ...entry, undoing: true }
        }))
        void props.api.deleteAssistantMemory(entry.memory.id).then(() => {
            setAutoSavedMemories((prev) => ({
                ...prev,
                [messageId]: { ...entry, undoing: false, undone: true }
            }))
            handleDismissCorrectionHint(messageId)
            if (activeUser?.id) {
                void queryClient.invalidateQueries({ queryKey: queryKeys.assistantMemories(activeUser.id) })
            }
        }).catch(() => {
            setAutoSavedMemories((prev) => ({
                ...prev,
                [messageId]: { ...entry, undoing: false }
            }))
        })
    }, [autoSavedMemories, props.api, handleDismissCorrectionHint, activeUser?.id, queryClient])

    const handlePromoteAutoSavedMemory = useCallback((payload: { text: string; messageId: string }) => {
        handleMarkCorrection({
            text: payload.text,
            messageId: payload.messageId,
            preferRuleUpgrade: true
        })
    }, [handleMarkCorrection])

    const chatContextValue = useMemo<HappyChatContextValue>(() => ({
                api: props.api,
                sessionId: props.sessionId,
                metadata: props.metadata,
                terminalToolDisplayMode,
                permissionMode: props.session.permissionMode,
                activePermissionMode: props.session.activePermissionMode,
                showSessionSummaryInChat,
                disabled: props.disabled,
                onRefresh: props.onRefresh,
                onRetryMessage: props.onRetryMessage,
                historyActionPending: props.historyActionPending,
                onForkConversation: props.onForkConversation,
                onRewindConversation: props.onRewindConversation,
                isLatestCompletedBoundary: props.isLatestCompletedBoundary,
                onShareTurn: handleShareTurn,
                hasMoreMessages: props.hasMoreMessages,
                isSyncingTail: props.isSyncingTail,
                isLoadingMoreMessages: props.isLoadingMoreMessages,
                onNestedScrollFollowChange: handleNestedScrollFollowChange,
                loadOlderMessagesPreservingScroll: loadOlderFromConsumer,
                onRunInTerminal: props.onRunInTerminal,
                ...(canMarkCorrection ? {
                    onMarkCorrection: handleMarkCorrection,
                    correctionFueStatus: correctionFue.status,
                    isCorrectionHintDismissed,
                    onDismissCorrectionHint: handleDismissCorrectionHint,
                    ...(canAutoSaveCorrection ? {
                        onAutoSaveCorrectionMemory: handleAutoSaveCorrectionMemory,
                        getAutoSavedMemory,
                        onUndoAutoSavedMemory: handleUndoAutoSavedMemory,
                        onPromoteAutoSavedMemory: handlePromoteAutoSavedMemory
                    } : {})
                } : {})
    }), [
        props.api,
        props.sessionId,
        props.metadata,
        terminalToolDisplayMode,
        props.session.permissionMode,
        props.session.activePermissionMode,
        showSessionSummaryInChat,
        props.disabled,
        props.onRefresh,
        props.onRetryMessage,
        props.historyActionPending,
        props.onForkConversation,
        props.onRewindConversation,
        props.isLatestCompletedBoundary,
        handleShareTurn,
        props.hasMoreMessages,
        props.isSyncingTail,
        props.isLoadingMoreMessages,
        handleNestedScrollFollowChange,
        loadOlderFromConsumer,
        props.onRunInTerminal,
        canMarkCorrection,
        canAutoSaveCorrection,
        handleMarkCorrection,
        correctionFue.status,
        isCorrectionHintDismissed,
        handleDismissCorrectionHint,
        handleAutoSaveCorrectionMemory,
        getAutoSavedMemory,
        handleUndoAutoSavedMemory,
        handlePromoteAutoSavedMemory,
    ])

    return (
        <HappyChatProvider value={chatContextValue}>
            <ThreadPrimitive.Root className="flex min-h-0 flex-1 flex-col relative">
                {!props.isSyncingTail && (
                    props.isLoadingMoreMessages || pullToLoadState !== 'idle'
                ) ? (
                    <div
                        role="status"
                        aria-live="polite"
                        className="pointer-events-none absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--app-rule)] bg-[var(--app-bg)] px-2.5 py-1 text-xs text-[var(--app-hint)]"
                    >
                        {props.isLoadingMoreMessages ? (
                            <Spinner size="sm" label={null} className="text-current" />
                        ) : null}
                        <span>
                            {props.isLoadingMoreMessages
                                ? t('misc.loading')
                                : pullToLoadState === 'ready'
                                    ? t('misc.releaseToLoadOlder')
                                    : t('misc.pullToLoadOlder')}
                        </span>
                    </div>
                ) : null}
                <ThreadPrimitive.Viewport
                    asChild
                    autoScroll={false}
                    scrollToBottomOnInitialize={false}
                    scrollToBottomOnRunStart={false}
                    scrollToBottomOnThreadSwitch={false}
                >
                    <div
                        ref={viewportRef}
                        className="app-scroll-y chat-scroll-y min-h-0 flex-1 overflow-x-hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--app-link)]"
                        tabIndex={0}
                    >
                        <div ref={contentRef} className="chat-scroll-content mx-auto w-full max-w-content min-w-0 p-3">
                            <div ref={topSentinelRef} className="h-px w-full" aria-hidden="true" />
                            {showSkeleton ? (
                                <MessageSkeleton />
                            ) : (
                                <>
                                    {props.messagesWarning ? (
                                        <div className="mb-3 border-y border-[var(--app-border)] py-2 text-[13px] text-[var(--app-badge-warning-text)]">
                                            {props.messagesWarning}
                                        </div>
                                    ) : null}

                                    {import.meta.env.DEV && props.normalizedMessagesCount === 0 && props.rawMessagesCount > 0 ? (
                                        <div className="mb-2 border-y border-[var(--app-border)] py-2 text-[13px] text-[var(--app-badge-warning-text)]">
                                            Message normalization returned 0 items for {props.rawMessagesCount} messages (see `web/src/chat/normalize.ts`).
                                        </div>
                                    ) : null}
                                </>
                            )}
                            <div className="happy-thread-messages flex flex-col gap-3">
                                <ThreadMessagesById components={THREAD_MESSAGE_COMPONENTS} />
                            </div>
                        </div>
                    </div>
                </ThreadPrimitive.Viewport>
                <NewMessagesIndicator
                    count={props.unseenCount}
                    showJumpToBottom={showScrollToBottom}
                    onClick={scrollToBottom}
                />
                {props.outlineOpen ? (
                    <>
                        <button
                            type="button"
                            className="absolute inset-0 z-20 bg-black/20"
                            aria-label={t('session.outline.close')}
                            onClick={() => props.onOutlineOpenChange(false)}
                        />
                        <ConversationOutlinePanel
                            items={props.outlineItems}
                            hasMoreMessages={props.hasMoreMessages}
                            isLoadingMoreMessages={props.isLoadingMoreMessages}
                            onLoadMore={() => {
                                void loadOlderFromConsumer()
                            }}
                            onSelect={handleOutlineSelect}
                            onClose={() => props.onOutlineOpenChange(false)}
                        />
                    </>
                ) : null}
                <ShareTurnDialog
                    key={shareTurn?.id ?? 'closed'}
                    isOpen={shareTurn !== null}
                    title={shareTitle}
                    metadataItems={shareMetadataItems}
                    sourceSnapshots={shareTurn?.snapshots ?? []}
                    sourceContentWidth={shareTurn?.sourceContentWidth ?? null}
                    onClose={() => setShareTurn(null)}
                />
                {canMarkCorrection && activeUser ? (
                    <MarkCorrectionDialog
                        api={props.api}
                        workspaceUserId={activeUser.id}
                        sessionId={props.sessionId}
                        request={correctionRequest}
                        fueStatus={correctionFue.status}
                        onDismissFue={correctionFue.dismiss}
                        onApplied={(appliedRequest) => {
                            if (appliedRequest.messageId) {
                                handleDismissCorrectionHint(appliedRequest.messageId)
                            }
                        }}
                        onClose={() => setCorrectionRequest(null)}
                    />
                ) : null}
            </ThreadPrimitive.Root>
        </HappyChatProvider>
    )
}
