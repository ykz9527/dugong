import { getReasoningStreamId } from '@hapi/protocol/messages'
import type { ApiClient } from '@/api/client'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import type { DecryptedMessage, MessageStatus, MessagesResponse } from '@/types/api'
import { isQueuedForInvocation, mergeMessages } from '@/lib/messages'

export type MessageViewMode = 'tail' | 'history'

export type OlderLoadOutcome =
    | {
        kind: 'applied'
        historyVersion: number
        hasMore: boolean
        addedRenderableCount: number
    }
    | {
        kind: 'stopped'
        reason: 'unavailable' | 'busy' | 'invalidated' | 'epoch-reset' | 'exhausted'
    }
    | {
        kind: 'failed'
        error: Error
    }

export type MessageWindowState = {
    sessionId: string
    messages: DecryptedMessage[]
    hasMore: boolean
    oldestSeq: number | null
    newestSeq: number | null
    epoch: number | null
    isSyncingTail: boolean
    isLoadingMore: boolean
    warning: string | null
    viewMode: MessageViewMode
    messagesVersion: number
    historyVersion: number
    tailRevision: number
}

export const VISIBLE_WINDOW_SIZE = 400
export const HISTORY_WINDOW_SIZE = 600
const AGENT_RUN_WINDOW_SIZE = 800
export const OLDER_LOAD_WINDOW_SIZE = 800
// A window opened on one turn holds the whole turn, up to this many rows;
// subagent-heavy turns run to a few thousand.
const TURN_WINDOW_CAP = 3000
export const MESSAGE_PAGE_SIZE = 200
const PAGE_SIZE = MESSAGE_PAGE_SIZE
// Opening a session used to wait for the newest 200 rows (up to ~1 MB with
// tool output and screenshots, 15s+ through the relay). Open on the newest 30
// so a tool-heavy final turn still leaves room for context; if the viewport is
// still short, HappyThread backfills older rows immediately without waiting.
const LATEST_PAGE_SIZE = 30

export type MessagePosition = {
    at: number
    seq: number
}

type InternalState = MessageWindowState & {
    oldestPositionAt: number | null
    oldestPositionSeq: number | null
    newestPositionAt: number | null
    newestPositionSeq: number | null
    confirmedMaxSeq: number | null
    pendingAheadPositions: MessagePosition[]
    requiresLatestReset: boolean
    preferLatestOnActivation: boolean
    tailWindowLimit: number
    syncGeneration: number
    olderGeneration: number
}

type PersistedMessageWindowState = {
    messages: DecryptedMessage[]
    hasMore: boolean
    oldestPositionAt: number | null
    oldestPositionSeq: number | null
    newestPositionAt: number | null
    newestPositionSeq: number | null
    epoch: number | null
}

type TailSyncController = {
    api: ApiClient
    running: Promise<void> | null
    trailingRequested: boolean
    runningPrefersLatest: boolean
    gapHealTimer: ReturnType<typeof setTimeout> | null
    gapHealAnchorKey: string | null
    gapHealAttempts: number
    lastGapHealAt: number
}

const GAP_HEAL_DEBOUNCE_MS = 50
const GAP_HEAL_RETRY_COOLDOWN_MS = 2_000
const MAX_GAP_HEAL_ATTEMPTS = 2
const MAX_PENDING_AHEAD_POSITIONS = 1_000

const states = new Map<string, InternalState>()
const listeners = new Map<string, Set<() => void>>()
const tailSyncControllers = new Map<string, TailSyncController>()

const NOTIFY_THROTTLE_MS = 150
// Persisting stringifies the whole window (tool outputs included, often
// several MB) and writes it synchronously, so doing it every 200 ms while an
// agent streams blocked the main thread. The copy only serves a reload, and
// everything but unsent rows can be fetched again: write rarely, and flush
// whenever the page may be going away.
const PERSIST_THROTTLE_MS = 2_000
const STORAGE_KEY_PREFIX = 'hapi:message-window:v2:'
const pendingNotifySessionIds = new Set<string>()
const pendingPersistSessionIds = new Set<string>()
let notifyRafId: ReturnType<typeof requestAnimationFrame> | null = null
let notifyTimerId: ReturnType<typeof setTimeout> | null = null
let persistTimerId: ReturnType<typeof setTimeout> | null = null
let lastNotifyAt = 0

function requestNotifyFrame(): void {
    if (notifyRafId !== null) {
        return
    }
    if (typeof requestAnimationFrame === 'function') {
        notifyRafId = requestAnimationFrame(flushNotifications)
        return
    }
    notifyRafId = setTimeout(flushNotifications, 0) as unknown as ReturnType<typeof requestAnimationFrame>
}

function scheduleNotify(sessionId: string): void {
    pendingNotifySessionIds.add(sessionId)
    if (notifyRafId !== null || notifyTimerId !== null) {
        return
    }
    const remaining = NOTIFY_THROTTLE_MS - (Date.now() - lastNotifyAt)
    if (remaining <= 0) {
        requestNotifyFrame()
        return
    }
    notifyTimerId = setTimeout(() => {
        notifyTimerId = null
        requestNotifyFrame()
    }, remaining)
}

function flushNotifications(): void {
    notifyRafId = null
    lastNotifyAt = Date.now()
    const sessionIds = [...pendingNotifySessionIds]
    pendingNotifySessionIds.clear()
    for (const sessionId of sessionIds) {
        const subscribers = listeners.get(sessionId)
        if (!subscribers) continue
        for (const listener of subscribers) {
            listener()
        }
    }
}

function getStorageKey(sessionId: string): string {
    return `${STORAGE_KEY_PREFIX}${sessionId}`
}

function isSessionStorageAvailable(): boolean {
    try {
        return typeof sessionStorage?.getItem === 'function'
    } catch {
        return false
    }
}

function toNullableNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function readPosition(at: unknown, seq: unknown): MessagePosition | null {
    const positionAt = toNullableNumber(at)
    const positionSeq = toNullableNumber(seq)
    return positionAt !== null && positionSeq !== null
        ? { at: positionAt, seq: positionSeq }
        : null
}

function shouldPersistState(state: InternalState): boolean {
    return state.messages.length > 0
        || state.hasMore
        || state.epoch !== null
        || state.oldestPositionAt !== null
        || state.newestPositionAt !== null
}

function persistState(sessionId: string, state: InternalState): void {
    if (!isSessionStorageAvailable()) {
        return
    }
    try {
        if (!shouldPersistState(state)) {
            sessionStorage.removeItem(getStorageKey(sessionId))
            return
        }
        const persisted: PersistedMessageWindowState = {
            messages: state.messages,
            hasMore: state.hasMore,
            oldestPositionAt: state.oldestPositionAt,
            oldestPositionSeq: state.oldestPositionSeq,
            newestPositionAt: state.newestPositionAt,
            newestPositionSeq: state.newestPositionSeq,
            epoch: state.epoch
        }
        sessionStorage.setItem(getStorageKey(sessionId), JSON.stringify(persisted))
    } catch {
        // Over the storage quota (a long window, e.g. a whole turn opened from
        // the outline). Silently keeping the previous copy meant a reload
        // showed a stale window. Keep only what cannot be fetched again, the
        // sends the hub may not have; with no cursor, a reload fetches the
        // latest page.
        persistPinnedOnly(sessionId, state)
    }
}

function persistPinnedOnly(sessionId: string, state: InternalState): void {
    try {
        sessionStorage.removeItem(getStorageKey(sessionId))
        const pinned = state.messages.filter((message) => isQueuedForInvocation(message) || message.status === 'failed')
        if (pinned.length === 0) {
            return
        }
        const persisted: PersistedMessageWindowState = {
            messages: pinned,
            hasMore: true,
            oldestPositionAt: null,
            oldestPositionSeq: null,
            newestPositionAt: null,
            newestPositionSeq: null,
            epoch: null
        }
        sessionStorage.setItem(getStorageKey(sessionId), JSON.stringify(persisted))
    } catch {
    }
}

function clearPersistedState(sessionId: string): void {
    pendingPersistSessionIds.delete(sessionId)
    if (!isSessionStorageAvailable()) {
        return
    }
    try {
        sessionStorage.removeItem(getStorageKey(sessionId))
    } catch {
    }
}

function flushPersistedStates(): void {
    persistTimerId = null
    const sessionIds = [...pendingPersistSessionIds]
    pendingPersistSessionIds.clear()
    for (const sessionId of sessionIds) {
        const state = states.get(sessionId)
        if (state) {
            persistState(sessionId, state)
        } else {
            clearPersistedState(sessionId)
        }
    }
}

function flushPendingPersistence(): void {
    if (persistTimerId !== null) {
        clearTimeout(persistTimerId)
    }
    flushPersistedStates()
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    window.addEventListener('pagehide', flushPendingPersistence)
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            flushPendingPersistence()
        }
    })
}

function schedulePersist(sessionId: string): void {
    if (!isSessionStorageAvailable()) {
        return
    }
    pendingPersistSessionIds.add(sessionId)
    if (persistTimerId === null) {
        persistTimerId = setTimeout(flushPersistedStates, PERSIST_THROTTLE_MS)
    }
}

function createState(sessionId: string): InternalState {
    return {
        sessionId,
        messages: [],
        hasMore: false,
        oldestSeq: null,
        newestSeq: null,
        epoch: null,
        isSyncingTail: false,
        isLoadingMore: false,
        warning: null,
        viewMode: 'tail',
        messagesVersion: 0,
        historyVersion: 0,
        tailRevision: 0,
        oldestPositionAt: null,
        oldestPositionSeq: null,
        newestPositionAt: null,
        newestPositionSeq: null,
        confirmedMaxSeq: null,
        pendingAheadPositions: [],
        requiresLatestReset: false,
        preferLatestOnActivation: false,
        tailWindowLimit: VISIBLE_WINDOW_SIZE,
        syncGeneration: 0,
        olderGeneration: 0
    }
}

function hydrateState(sessionId: string): InternalState | null {
    if (!isSessionStorageAvailable()) {
        return null
    }
    try {
        const raw = sessionStorage.getItem(getStorageKey(sessionId))
        if (!raw) {
            return null
        }
        const parsed = JSON.parse(raw) as Partial<PersistedMessageWindowState> | null
        if (!parsed || !Array.isArray(parsed.messages)) {
            clearPersistedState(sessionId)
            return null
        }
        const restoreMessage = (message: DecryptedMessage): DecryptedMessage => {
            if (message.status !== 'sending') {
                return message
            }
            return {
                ...message,
                status: message.invokedAt === null ? 'queued' : 'sent'
            }
        }
        const oldest = readPosition(parsed.oldestPositionAt, parsed.oldestPositionSeq)
        const newest = readPosition(parsed.newestPositionAt, parsed.newestPositionSeq)
        const epoch = typeof parsed.epoch === 'number' && Number.isInteger(parsed.epoch) && parsed.epoch >= 0
            ? parsed.epoch
            : null
        const restoredMessages = mergeMessages([], parsed.messages.map(restoreMessage))
        const restoredBounds = deriveSeqBounds(restoredMessages)
        const requiresLatestReset = parsed.messages.length > 0 && (newest === null || epoch === null)
        const confirmedMaxSeq = requiresLatestReset || epoch === null
            ? null
            : maxNullableSeq(newest?.seq ?? null, restoredBounds.newestSeq)
        return buildState(createState(sessionId), {
            messages: restoredMessages,
            hasMore: parsed.hasMore === true,
            oldestPositionAt: oldest?.at ?? null,
            oldestPositionSeq: oldest?.seq ?? null,
            newestPositionAt: newest?.at ?? null,
            newestPositionSeq: newest?.seq ?? null,
            confirmedMaxSeq,
            pendingAheadPositions: [],
            epoch,
            requiresLatestReset
        })
    } catch {
        clearPersistedState(sessionId)
        return null
    }
}

function getState(sessionId: string): InternalState {
    const existing = states.get(sessionId)
    if (existing) {
        return existing
    }
    const created = hydrateState(sessionId) ?? createState(sessionId)
    states.set(sessionId, created)
    return created
}

function notifyImmediate(sessionId: string): void {
    const subscribers = listeners.get(sessionId)
    if (!subscribers) return
    for (const listener of subscribers) {
        listener()
    }
}

function setState(sessionId: string, next: InternalState, immediate = false): void {
    states.set(sessionId, next)
    schedulePersist(sessionId)
    if (immediate) {
        notifyImmediate(sessionId)
    } else {
        scheduleNotify(sessionId)
    }
}

function updateState(
    sessionId: string,
    updater: (previous: InternalState) => InternalState,
    immediate = false
): void {
    const previous = getState(sessionId)
    const next = updater(previous)
    if (next !== previous) {
        setState(sessionId, next, immediate)
    }
}

function deriveSeqBounds(messages: DecryptedMessage[]): { oldestSeq: number | null; newestSeq: number | null } {
    let oldestSeq: number | null = null
    let newestSeq: number | null = null
    for (const message of messages) {
        if (typeof message.seq !== 'number') continue
        oldestSeq = oldestSeq === null ? message.seq : Math.min(oldestSeq, message.seq)
        newestSeq = newestSeq === null ? message.seq : Math.max(newestSeq, message.seq)
    }
    return { oldestSeq, newestSeq }
}

function messagePosition(message: DecryptedMessage): MessagePosition | null {
    return typeof message.seq === 'number'
        ? { at: message.invokedAt ?? message.createdAt, seq: message.seq }
        : null
}

function comparePosition(left: MessagePosition, right: MessagePosition): number {
    return left.at !== right.at ? left.at - right.at : left.seq - right.seq
}

function derivePosition(
    messages: DecryptedMessage[],
    direction: 'oldest' | 'newest'
): MessagePosition | null {
    let selected: MessagePosition | null = null
    for (const message of messages) {
        const candidate = messagePosition(message)
        if (!candidate) continue
        if (!selected) {
            selected = candidate
            continue
        }
        const comparison = comparePosition(candidate, selected)
        if ((direction === 'oldest' && comparison < 0) || (direction === 'newest' && comparison > 0)) {
            selected = candidate
        }
    }
    return selected
}

function getNewestCursor(state: InternalState): MessagePosition | null {
    return readPosition(state.newestPositionAt, state.newestPositionSeq)
}

function maxNullableSeq(left: number | null, right: number | null): number | null {
    if (left === null) return right
    if (right === null) return left
    return Math.max(left, right)
}

function maxPosition(left: MessagePosition | null, right: MessagePosition | null): MessagePosition | null {
    if (!left) return right
    if (!right) return left
    return comparePosition(left, right) >= 0 ? left : right
}

function deriveMaxSeq(messages: readonly DecryptedMessage[]): number | null {
    let maxSeq: number | null = null
    for (const message of messages) {
        if (typeof message.seq !== 'number') continue
        maxSeq = maxSeq === null ? message.seq : Math.max(maxSeq, message.seq)
    }
    return maxSeq
}

function extractMessagePositions(messages: readonly DecryptedMessage[]): MessagePosition[] {
    const positions: MessagePosition[] = []
    for (const message of messages) {
        const position = messagePosition(message)
        if (position) positions.push(position)
    }
    return positions
}

function capPendingAheadPositions(positions: MessagePosition[]): MessagePosition[] {
    if (positions.length <= MAX_PENDING_AHEAD_POSITIONS) {
        return positions
    }
    const head = positions.slice(0, MAX_PENDING_AHEAD_POSITIONS - 1)
    let newest = positions[MAX_PENDING_AHEAD_POSITIONS - 1]!
    for (let index = MAX_PENDING_AHEAD_POSITIONS; index < positions.length; index += 1) {
        const candidate = positions[index]!
        if (comparePosition(candidate, newest) > 0) {
            newest = candidate
        }
    }
    head.push(newest)
    return head
}

/**
 * Advance the tail cursor (`newestPosition`) and contiguous `confirmedMaxSeq`
 * only across rows with no unexplained `seq` gap. Any row whose `seq` jumps
 * past `confirmedMaxSeq + 1` stays in `pendingAheadPositions` so the tail
 * cursor remains pinned before the gap until a tail sync or missing live row
 * closes it (or an authoritative REST scan proves the missing seqs do not
 * exist on the hub).
 */
function advanceContiguousCursor(
    baseCursor: MessagePosition | null,
    baseConfirmedMaxSeq: number | null,
    existingPending: readonly MessagePosition[],
    additions: readonly MessagePosition[],
    options: {
        authoritativeHead?: MessagePosition | null
        confirmedSeqFloor?: number | null
    } = {}
): {
    newestCursor: MessagePosition | null
    confirmedMaxSeq: number | null
    pendingAheadPositions: MessagePosition[]
} {
    let cursor = baseCursor
    let confirmedMaxSeq = maxNullableSeq(
        maxNullableSeq(baseConfirmedMaxSeq, baseCursor?.seq ?? null),
        options.confirmedSeqFloor ?? null
    )
    if (options.authoritativeHead) {
        cursor = maxPosition(cursor, options.authoritativeHead)
        confirmedMaxSeq = maxNullableSeq(confirmedMaxSeq, options.authoritativeHead.seq)
    }

    const bySeq = new Map<number, MessagePosition>()
    for (const position of existingPending) {
        const previous = bySeq.get(position.seq)
        bySeq.set(position.seq, previous ? maxPosition(previous, position)! : position)
    }
    for (const position of additions) {
        const previous = bySeq.get(position.seq)
        bySeq.set(position.seq, previous ? maxPosition(previous, position)! : position)
    }

    const sorted = [...bySeq.values()].sort((left, right) => left.seq - right.seq)
    const remaining: MessagePosition[] = []

    for (const position of sorted) {
        if (options.authoritativeHead && comparePosition(position, options.authoritativeHead) <= 0) {
            confirmedMaxSeq = maxNullableSeq(confirmedMaxSeq, position.seq)
            cursor = maxPosition(cursor, position)
            continue
        }
        if (confirmedMaxSeq === null) {
            if (position.seq <= 1) {
                confirmedMaxSeq = position.seq
                cursor = maxPosition(cursor, position)
            } else {
                remaining.push(position)
            }
            continue
        }
        if (position.seq <= confirmedMaxSeq + 1) {
            confirmedMaxSeq = Math.max(confirmedMaxSeq, position.seq)
            cursor = maxPosition(cursor, position)
        } else {
            remaining.push(position)
        }
    }

    return {
        newestCursor: cursor,
        confirmedMaxSeq,
        pendingAheadPositions: capPendingAheadPositions(remaining)
    }
}

function getGapHealAnchorKey(state: InternalState): string {
    return `${state.epoch ?? 'none'}:${state.confirmedMaxSeq ?? 'none'}`
}

function clearGapHealTimer(controller: TailSyncController | undefined): void {
    if (controller?.gapHealTimer != null) {
        clearTimeout(controller.gapHealTimer)
        controller.gapHealTimer = null
    }
}

function resetGapHealBudget(controller: TailSyncController | undefined): void {
    if (!controller) return
    clearGapHealTimer(controller)
    controller.gapHealAnchorKey = null
    controller.gapHealAttempts = 0
    controller.lastGapHealAt = 0
}

function canAttemptGapHeal(controller: TailSyncController, anchorKey: string): boolean {
    if (controller.gapHealAnchorKey !== anchorKey) {
        return true
    }
    return controller.gapHealAttempts < MAX_GAP_HEAL_ATTEMPTS
}

function scheduleGapHeal(sessionId: string): void {
    const controller = tailSyncControllers.get(sessionId)
    if (!controller) return
    const state = getState(sessionId)
    if (
        state.pendingAheadPositions.length === 0
        || state.epoch === null
        || state.requiresLatestReset
        || state.preferLatestOnActivation
    ) {
        clearGapHealTimer(controller)
        return
    }
    if (controller.running || controller.gapHealTimer !== null) {
        return
    }
    const anchorKey = getGapHealAnchorKey(state)
    if (!canAttemptGapHeal(controller, anchorKey)) {
        return
    }
    const retryWaitMs = controller.gapHealAnchorKey === anchorKey && controller.gapHealAttempts > 0
        ? Math.max(0, GAP_HEAL_RETRY_COOLDOWN_MS - (Date.now() - controller.lastGapHealAt))
        : 0
    const delayMs = Math.max(GAP_HEAL_DEBOUNCE_MS, retryWaitMs)
    controller.gapHealTimer = setTimeout(() => {
        controller.gapHealTimer = null
        if (tailSyncControllers.get(sessionId) !== controller || controller.running) {
            return
        }
        const current = getState(sessionId)
        if (
            current.pendingAheadPositions.length === 0
            || current.epoch === null
            || current.requiresLatestReset
            || current.preferLatestOnActivation
        ) {
            return
        }
        const currentAnchorKey = getGapHealAnchorKey(current)
        if (!canAttemptGapHeal(controller, currentAnchorKey)) {
            return
        }
        if (controller.gapHealAnchorKey === currentAnchorKey) {
            controller.gapHealAttempts += 1
        } else {
            controller.gapHealAnchorKey = currentAnchorKey
            controller.gapHealAttempts = 1
        }
        controller.lastGapHealAt = Date.now()
        void startTailSync(sessionId, controller)
    }, delayMs)
}

function buildState(
    previous: InternalState,
    updates: Partial<Pick<InternalState,
        | 'messages'
        | 'hasMore'
        | 'epoch'
        | 'isSyncingTail'
        | 'isLoadingMore'
        | 'warning'
        | 'viewMode'
        | 'oldestPositionAt'
        | 'oldestPositionSeq'
        | 'newestPositionAt'
        | 'newestPositionSeq'
        | 'confirmedMaxSeq'
        | 'pendingAheadPositions'
        | 'requiresLatestReset'
        | 'preferLatestOnActivation'
        | 'tailWindowLimit'
        | 'syncGeneration'
        | 'olderGeneration'
        | 'historyVersion'
        | 'tailRevision'
    >>
): InternalState {
    const messages = updates.messages ?? previous.messages
    const bounds = deriveSeqBounds(messages)
    return {
        ...previous,
        ...updates,
        messages,
        oldestSeq: bounds.oldestSeq,
        newestSeq: bounds.newestSeq,
        messagesVersion: messages === previous.messages
            ? previous.messagesVersion
            : previous.messagesVersion + 1
    }
}

function sliceForTrim<T>(
    items: T[],
    limit: number,
    mode: 'append' | 'prepend'
): { kept: T[]; dropped: T[] } {
    if (items.length <= limit) {
        return { kept: items, dropped: [] }
    }
    if (limit <= 0) {
        return { kept: [], dropped: items }
    }
    return mode === 'prepend'
        ? { kept: items.slice(0, limit), dropped: items.slice(limit) }
        : { kept: items.slice(items.length - limit), dropped: items.slice(0, items.length - limit) }
}

function isCodexAgentRunMessage(message: DecryptedMessage): boolean {
    const outer = message.content
    if (!outer || typeof outer !== 'object' || (outer as { role?: unknown }).role !== 'agent') {
        return false
    }
    const content = (outer as { content?: unknown }).content
    if (!content || typeof content !== 'object') return false
    const payload = content as { type?: unknown; data?: unknown }
    if (payload.type !== 'codex' || !payload.data || typeof payload.data !== 'object') {
        return false
    }
    const type = (payload.data as { type?: unknown }).type
    return type === 'agent-run-start' || type === 'agent-run-update' || type === 'agent-run-trace'
}

/** Collapse a reasoning stream down to the one snapshot that still says
 *  something.
 *
 *  The CLI re-sends a growing reasoning buffer under a stable stream id every
 *  few hundred milliseconds, and the timeline already folds those snapshots
 *  into a single block by that id. Sessions recorded before the hub started
 *  retiring them still carry every intermediate, and spending window budget on
 *  rows that render as one block is what pushes the surrounding conversation
 *  out of reach. Messages with no stream id are left alone. */
function dropSupersededReasoningSnapshots(messages: DecryptedMessage[]): DecryptedMessage[] {
    const newestByStream = new Map<string, DecryptedMessage>()
    for (const message of messages) {
        const streamId = getReasoningStreamId(message.content)
        if (streamId === null) continue
        const incumbent = newestByStream.get(streamId)
        if (!incumbent) {
            newestByStream.set(streamId, message)
            continue
        }
        // Fall back to arrival order when either row predates seq numbering:
        // `messages` is kept in display order, so later still means newer.
        const challengerAt = messagePosition(message)
        const incumbentAt = messagePosition(incumbent)
        const newer = challengerAt && incumbentAt
            ? comparePosition(challengerAt, incumbentAt) >= 0
            : true
        if (newer) newestByStream.set(streamId, message)
    }
    if (newestByStream.size === 0) return messages

    const survivors = new Set<string>()
    for (const message of newestByStream.values()) survivors.add(message.id)
    return messages.filter((message) =>
        getReasoningStreamId(message.content) === null || survivors.has(message.id))
}

/** Pick the dropped Agent/Task tool calls that spawned sidechain rows still in
 *  the window. The tracer can only attach sidechain rows to their parent card,
 *  so trimming the parent away hides every row of a long subagent run and can
 *  leave the tail showing a single message. */
function findDroppedSubagentParents(
    kept: DecryptedMessage[],
    dropped: DecryptedMessage[]
): DecryptedMessage[] {
    if (dropped.length === 0) return []
    const parentToolUseIds = new Set<string>()
    for (const message of kept) {
        const normalized = normalizeDecryptedMessage(message)
        if (normalized?.isSidechain && normalized.parentToolUseId) {
            parentToolUseIds.add(normalized.parentToolUseId)
        }
    }
    if (parentToolUseIds.size === 0) return []
    return dropped.filter((message) => {
        const normalized = normalizeDecryptedMessage(message)
        return normalized?.role === 'agent' && normalized.content.some((content) => (
            content.type === 'tool-call' && parentToolUseIds.has(content.id)
        ))
    })
}

function trimPreservingQueued(
    incoming: DecryptedMessage[],
    regularLimit: number,
    mode: 'append' | 'prepend'
): { kept: DecryptedMessage[]; dropped: DecryptedMessage[]; oldest: MessagePosition | null } {
    const messages = dropSupersededReasoningSnapshots(incoming)
    const queued = messages.filter(isQueuedForInvocation)
    const queuedIds = new Set(queued.map((message) => message.id))
    const nonQueued = messages.filter((message) => !queuedIds.has(message.id))
    const agentRuns = nonQueued.filter(isCodexAgentRunMessage)
    const regular = nonQueued.filter((message) => !isCodexAgentRunMessage(message))
    const regularTrim = sliceForTrim(regular, Math.max(0, regularLimit - queued.length), mode)
    const agentRunTrim = sliceForTrim(agentRuns, AGENT_RUN_WINDOW_SIZE, mode)
    const kept = mergeMessages([...regularTrim.kept, ...agentRunTrim.kept], queued)
    const parents = findDroppedSubagentParents(regularTrim.kept, regularTrim.dropped)
    const parentIds = new Set(parents.map((message) => message.id))
    return {
        kept: parents.length > 0 ? mergeMessages(kept, parents) : kept,
        dropped: [
            ...regularTrim.dropped.filter((message) => !parentIds.has(message.id)),
            ...agentRunTrim.dropped
        ],
        // Pinned parents sit outside the contiguous window; paging older must
        // resume from the window edge, not from them, or the gap is skipped.
        oldest: derivePosition(kept, 'oldest')
    }
}

function optimisticMessage(message: DecryptedMessage): boolean {
    return Boolean(message.localId && message.id === message.localId)
}

function shouldRetainWindowMessage(message: DecryptedMessage): boolean {
    return isQueuedForInvocation(message) || normalizeDecryptedMessage(message) !== null
}

function countNewRenderableMessages(
    previous: InternalState,
    incoming: DecryptedMessage[]
): number {
    const representedIds = new Set(previous.messages.map((message) => message.id))
    const representedLocalIds = new Set(
        previous.messages.flatMap((message) => message.localId ? [message.localId] : [])
    )
    let count = 0
    for (const message of incoming) {
        if (!shouldRetainWindowMessage(message)) continue
        if (representedIds.has(message.id)) continue
        if (message.localId && representedLocalIds.has(message.localId)) continue
        count += 1
        representedIds.add(message.id)
        if (message.localId) representedLocalIds.add(message.localId)
    }
    return count
}

function mergeIntoWindow(
    previous: InternalState,
    incoming: DecryptedMessage[],
    options: {
        mode?: 'append' | 'prepend'
        regularLimit?: number
        advanceTailRevision?: boolean
    } = {}
): InternalState {
    const retainedIncoming = incoming.filter(shouldRetainWindowMessage)
    if (retainedIncoming.length === 0) {
        return previous
    }
    const mode = options.mode ?? (previous.viewMode === 'history' ? 'prepend' : 'append')
    const regularLimit = options.regularLimit
        ?? (previous.viewMode === 'history' ? HISTORY_WINDOW_SIZE : VISIBLE_WINDOW_SIZE)
    const merged = mergeMessages(previous.messages, retainedIncoming)
    const { kept, dropped, oldest: oldestKept } = trimPreservingQueued(merged, regularLimit, mode)
    let next = buildState(previous, {
        messages: kept,
        ...(options.advanceTailRevision
            ? { tailRevision: previous.tailRevision + 1 }
            : {})
    })
    if (dropped.length === 0) {
        return next
    }
    if (mode === 'append') {
        return buildState(next, {
            hasMore: true,
            oldestPositionAt: oldestKept?.at ?? next.oldestPositionAt,
            oldestPositionSeq: oldestKept?.seq ?? next.oldestPositionSeq
        })
    }
    const newest = derivePosition(kept, 'newest')
    next = buildState(next, {
        requiresLatestReset: true,
        newestPositionAt: newest?.at ?? null,
        newestPositionSeq: newest?.seq ?? null,
        confirmedMaxSeq: null,
        pendingAheadPositions: []
    })
    return next
}

/** While someone reads history, newer rows never trim away what is on screen
 *  (e.g. a whole turn opened from the outline). In tail mode, keep any
 *  expanded budget from underfill backfill (up to OLDER_LOAD_WINDOW_SIZE) and
 *  never trim the oldest edge while an older-page request is in flight against
 *  it, or the returning page would open a gap in the window. */
function windowLimit(previous: InternalState, incomingCount = 0): number {
    if (previous.viewMode === 'history') {
        return Math.min(Math.max(HISTORY_WINDOW_SIZE, previous.messages.length), TURN_WINDOW_CAP)
    }
    if (previous.isLoadingMore) {
        return Math.min(
            Math.max(previous.tailWindowLimit, previous.messages.length + incomingCount),
            TURN_WINDOW_CAP
        )
    }
    return previous.tailWindowLimit
}

function pagePosition(at: number | null, seq: number | null): MessagePosition | null {
    return at !== null && seq !== null ? { at, seq } : null
}

function applyLatestResponse(
    previous: InternalState,
    response: MessagesResponse,
    options: {
        replaceServerRows: boolean
        requestBaseline: Map<string, DecryptedMessage>
    }
): InternalState {
    const retainedResponseMessages = response.messages.filter(shouldRetainWindowMessage)
    const concurrentServerRows = previous.messages.filter((message) => (
        !optimisticMessage(message)
        && options.requestBaseline.get(message.id) !== message
    ))
    const preserved = options.replaceServerRows
        ? previous.messages.filter((message) => (
            optimisticMessage(message)
            || options.requestBaseline.get(message.id) !== message
        ))
        : previous.messages
    const authoritative = mergeMessages(preserved, retainedResponseMessages)
    const incoming = mergeMessages(authoritative, concurrentServerRows)
    const nextTailWindowLimit = options.replaceServerRows ? VISIBLE_WINDOW_SIZE : previous.tailWindowLimit
    const { kept, dropped, oldest: oldestKept } = trimPreservingQueued(incoming, nextTailWindowLimit, 'append')
    const snapshotHead = pagePosition(response.page.snapshotHeadAt, response.page.snapshotHeadSeq)
        ?? derivePosition(response.messages, 'newest')
    const cursorUpdate = advanceContiguousCursor(
        snapshotHead,
        maxNullableSeq(snapshotHead?.seq ?? null, deriveMaxSeq(response.messages)),
        options.replaceServerRows ? [] : previous.pendingAheadPositions,
        extractMessagePositions(concurrentServerRows),
        {
            authoritativeHead: snapshotHead,
            confirmedSeqFloor: deriveMaxSeq(response.messages)
        }
    )
    const responseOldest = pagePosition(response.page.nextBeforeAt, response.page.nextBeforeSeq)
    const previousOldest = readPosition(previous.oldestPositionAt, previous.oldestPositionSeq)
    const oldest = dropped.length > 0
        ? oldestKept
        : options.replaceServerRows
            ? responseOldest
            : responseOldest ?? previousOldest
    return buildState(previous, {
        messages: kept,
        hasMore: response.page.hasMore || (!options.replaceServerRows && previous.hasMore) || dropped.length > 0,
        epoch: response.page.epoch,
        oldestPositionAt: oldest?.at ?? null,
        oldestPositionSeq: oldest?.seq ?? null,
        newestPositionAt: cursorUpdate.newestCursor?.at ?? null,
        newestPositionSeq: cursorUpdate.newestCursor?.seq ?? null,
        confirmedMaxSeq: cursorUpdate.confirmedMaxSeq,
        pendingAheadPositions: cursorUpdate.pendingAheadPositions,
        tailRevision: previous.tailRevision + 1,
        tailWindowLimit: nextTailWindowLimit,
        requiresLatestReset: false,
        isLoadingMore: options.replaceServerRows ? false : previous.isLoadingMore,
        olderGeneration: options.replaceServerRows
            ? previous.olderGeneration + 1
            : previous.olderGeneration,
        warning: null
    })
}

function beginTailSync(sessionId: string): number {
    let generation = 0
    updateState(sessionId, (previous) => {
        generation = previous.syncGeneration + 1
        return buildState(previous, {
            syncGeneration: generation,
            // Tail reconciliation owns the authoritative epoch. An older-page
            // response captured before this point must not commit while the tail
            // request is in flight, or a reset can mistake it for concurrent SSE.
            olderGeneration: previous.olderGeneration + 1,
            isSyncingTail: true,
            isLoadingMore: false,
            warning: null
        })
    })
    return generation
}

function isCurrentTailSync(sessionId: string, generation: number): boolean {
    return getState(sessionId).syncGeneration === generation
}

function finishTailSync(sessionId: string, generation: number, warning: string | null): void {
    updateState(sessionId, (previous) => {
        if (previous.syncGeneration !== generation) {
            return previous
        }
        return buildState(previous, { isSyncingTail: false, warning })
    })
}

async function runTailSync(api: ApiClient, sessionId: string): Promise<void> {
    // The person is reading history cut off from the latest messages (a turn
    // opened from the outline, or older pages that pushed the newest rows
    // out). A reconnect must not swap it for the latest page; the tail
    // catches up when they go back down. A lost epoch still resets.
    const current = getState(sessionId)
    if (current.viewMode === 'history' && current.requiresLatestReset && current.epoch !== null) {
        return
    }
    const generation = beginTailSync(sessionId)
    try {
        const initial = getState(sessionId)
        const initialCursor = getNewestCursor(initial)
        const preferLatestOnActivation = initial.preferLatestOnActivation
        const canIncrement = initialCursor !== null
            && initial.epoch !== null
            && !initial.requiresLatestReset
            && !preferLatestOnActivation

        if (!canIncrement) {
            const requestBaseline = new Map(getState(sessionId).messages.map((message) => [message.id, message]))
            const response = await api.getMessages(sessionId, { limit: LATEST_PAGE_SIZE })
            if (!isCurrentTailSync(sessionId, generation)) return
            updateState(sessionId, (previous) => {
                if (previous.syncGeneration !== generation) return previous
                const next = applyLatestResponse(previous, response, {
                    replaceServerRows: initial.requiresLatestReset
                        || preferLatestOnActivation
                        || response.page.reset,
                    requestBaseline
                })
                return buildState(next, { preferLatestOnActivation: false })
            })
            finishTailSync(sessionId, generation, null)
            return
        }

        let after = initialCursor
        let until: MessagePosition | null = null
        while (true) {
            const requestBaseline = new Map(getState(sessionId).messages.map((message) => [message.id, message]))
            const response = await api.getMessages(sessionId, {
                afterAt: after.at,
                afterSeq: after.seq,
                untilAt: until?.at ?? null,
                untilSeq: until?.seq ?? null,
                epoch: initial.epoch,
                limit: PAGE_SIZE
            })
            if (!isCurrentTailSync(sessionId, generation)) return

            if (response.page.reset || response.page.direction === 'latest') {
                updateState(sessionId, (previous) => {
                    if (previous.syncGeneration !== generation) return previous
                    return applyLatestResponse(previous, response, {
                        replaceServerRows: true,
                        requestBaseline
                    })
                })
                break
            }

            const nextAfter = pagePosition(response.page.nextAfterAt, response.page.nextAfterSeq)
            const snapshotHead = pagePosition(response.page.snapshotHeadAt, response.page.snapshotHeadSeq)
            if (
                until === null
                && snapshotHead
                && response.page.hasMore
                && getState(sessionId).viewMode === 'tail'
                && snapshotHead.seq - after.seq > VISIBLE_WINDOW_SIZE
            ) {
                // Far behind, e.g. a phone that slept through a long turn. The
                // tail window keeps only the newest rows, so fetch those rather
                // than page through every missed message (thousands of rows,
                // tool output included) just to drop them again.
                const latestBaseline = new Map(getState(sessionId).messages.map((message) => [message.id, message]))
                const latest = await api.getMessages(sessionId, { limit: LATEST_PAGE_SIZE })
                if (!isCurrentTailSync(sessionId, generation)) return
                updateState(sessionId, (previous) => {
                    if (previous.syncGeneration !== generation) return previous
                    return applyLatestResponse(previous, latest, {
                        replaceServerRows: true,
                        requestBaseline: latestBaseline
                    })
                })
                break
            }
            if (until === null) {
                until = snapshotHead
            }

            const isFinalPage = !response.page.hasMore
            const authoritativeHead = isFinalPage
                ? maxPosition(nextAfter, snapshotHead)
                : nextAfter
            const responseMaxSeq = deriveMaxSeq(response.messages)
            updateState(sessionId, (previous) => {
                if (previous.syncGeneration !== generation) return previous
                const merged = mergeIntoWindow(previous, response.messages, {
                    advanceTailRevision: true,
                    regularLimit: windowLimit(previous, response.messages.length)
                })
                if (merged.requiresLatestReset) {
                    return buildState(merged, {
                        epoch: response.page.epoch,
                        confirmedMaxSeq: null,
                        pendingAheadPositions: [],
                        warning: null
                    })
                }
                const cursorUpdate = advanceContiguousCursor(
                    getNewestCursor(merged),
                    merged.confirmedMaxSeq,
                    merged.pendingAheadPositions,
                    extractMessagePositions(response.messages),
                    {
                        authoritativeHead,
                        confirmedSeqFloor: maxNullableSeq(responseMaxSeq, nextAfter?.seq ?? null)
                    }
                )
                return buildState(merged, {
                    epoch: response.page.epoch,
                    newestPositionAt: cursorUpdate.newestCursor?.at ?? null,
                    newestPositionSeq: cursorUpdate.newestCursor?.seq ?? null,
                    confirmedMaxSeq: cursorUpdate.confirmedMaxSeq,
                    pendingAheadPositions: cursorUpdate.pendingAheadPositions,
                    warning: null
                })
            })

            const current = getState(sessionId)
            if (
                current.requiresLatestReset
                || current.preferLatestOnActivation
                || !response.page.hasMore
                || !nextAfter
            ) {
                break
            }
            if (comparePosition(nextAfter, after) <= 0) {
                throw new Error('Message tail cursor did not advance')
            }
            after = nextAfter
        }

        finishTailSync(sessionId, generation, null)
    } catch (error) {
        if (!isCurrentTailSync(sessionId, generation)) return
        finishTailSync(
            sessionId,
            generation,
            error instanceof Error ? error.message : 'Failed to synchronize messages'
        )
    }
}

function startTailSync(sessionId: string, controller: TailSyncController): Promise<void> {
    const runningPrefersLatest = getState(sessionId).preferLatestOnActivation
    const running = runTailSync(controller.api, sessionId)
    controller.running = running
    controller.runningPrefersLatest = runningPrefersLatest
    const finish = () => {
        if (tailSyncControllers.get(sessionId) !== controller || controller.running !== running) {
            return
        }
        controller.running = null
        controller.runningPrefersLatest = false
        if (controller.trailingRequested) {
            controller.trailingRequested = false
            startTailSync(sessionId, controller)
            return
        }
        const settled = getState(sessionId)
        if (settled.pendingAheadPositions.length === 0) {
            resetGapHealBudget(controller)
            return
        }
        if (settled.warning !== null) {
            return
        }
        const anchorKey = getGapHealAnchorKey(settled)
        if (controller.gapHealAnchorKey !== anchorKey || controller.gapHealAttempts === 0) {
            scheduleGapHeal(sessionId)
        }
    }
    void running.then(finish, finish)
    return running
}

async function waitForTailSyncDrain(
    sessionId: string,
    controller: TailSyncController,
    observed: Promise<void>
): Promise<void> {
    await observed
    if (tailSyncControllers.get(sessionId) !== controller) {
        return
    }
    const current = controller.running
    if (current && current !== observed) {
        await waitForTailSyncDrain(sessionId, controller, current)
    }
}

function enterTailMode(previous: InternalState): InternalState {
    const { kept, dropped, oldest: oldestKept } = trimPreservingQueued(previous.messages, VISIBLE_WINDOW_SIZE, 'append')
    const forceLatest = previous.requiresLatestReset
    const oldest = dropped.length > 0
        ? oldestKept
        : readPosition(previous.oldestPositionAt, previous.oldestPositionSeq)
    return buildState(previous, {
        messages: kept,
        hasMore: previous.hasMore || dropped.length > 0,
        viewMode: 'tail',
        tailWindowLimit: VISIBLE_WINDOW_SIZE,
        epoch: forceLatest ? null : previous.epoch,
        oldestPositionAt: oldest?.at ?? null,
        oldestPositionSeq: oldest?.seq ?? null,
        newestPositionAt: forceLatest ? null : previous.newestPositionAt,
        newestPositionSeq: forceLatest ? null : previous.newestPositionSeq,
        confirmedMaxSeq: forceLatest ? null : previous.confirmedMaxSeq,
        pendingAheadPositions: forceLatest ? [] : previous.pendingAheadPositions
    })
}

export function activateMessageWindow(sessionId: string): void {
    let requestedLatest = false
    updateState(sessionId, (previous) => {
        const { kept } = trimPreservingQueued(previous.messages, VISIBLE_WINDOW_SIZE, 'append')
        const forceLatest = previous.requiresLatestReset
        const hasUsableCursor = getNewestCursor(previous) !== null
            && previous.epoch !== null
            && !forceLatest
        const preferLatestOnActivation = hasUsableCursor && kept.length > 0
        requestedLatest = preferLatestOnActivation && !previous.preferLatestOnActivation
        const invalidateRunningSync = requestedLatest && previous.isSyncingTail
        const activationUpdates = preferLatestOnActivation
            ? {
                preferLatestOnActivation: true,
                ...(invalidateRunningSync
                    ? {
                        syncGeneration: previous.syncGeneration + 1,
                        olderGeneration: previous.olderGeneration + 1
                    }
                    : {})
            }
            : {}
        // A persisted cursor may be many pages behind after another client
        // has added messages. Fetch the current tail first on re-entry;
        // `runTailSync` will reconcile the response through the same
        // optimistic/concurrent-row preservation path as a reset response.
        if (
            previous.viewMode === 'tail'
            && kept.length === previous.messages.length
            && !forceLatest
        ) {
            return preferLatestOnActivation
                ? buildState(previous, activationUpdates)
                : previous
        }
        const next = enterTailMode(previous)
        return preferLatestOnActivation
            ? buildState(next, activationUpdates)
            : next
    }, true)
    if (requestedLatest) {
        const controller = tailSyncControllers.get(sessionId)
        clearGapHealTimer(controller)
        if (controller?.running) {
            controller.trailingRequested = true
        }
    }
}

export function syncTailMessages(
    api: ApiClient,
    sessionId: string,
    options: { ensureAfterCurrent?: boolean } = {}
): Promise<void> {
    let controller = tailSyncControllers.get(sessionId)
    if (!controller) {
        controller = {
            api,
            running: null,
            trailingRequested: false,
            runningPrefersLatest: false,
            gapHealTimer: null,
            gapHealAnchorKey: null,
            gapHealAttempts: 0,
            lastGapHealAt: 0
        }
        tailSyncControllers.set(sessionId, controller)
    }
    controller.api = api
    resetGapHealBudget(controller)
    if (!controller.running) {
        return startTailSync(sessionId, controller)
    }
    if (getState(sessionId).preferLatestOnActivation) {
        if (controller.runningPrefersLatest) {
            return controller.running
        }
        controller.trailingRequested = false
        return startTailSync(sessionId, controller)
    }
    const observed = controller.running
    if (!options.ensureAfterCurrent) {
        return observed
    }
    controller.trailingRequested = true
    return waitForTailSyncDrain(sessionId, controller, observed)
}

export async function fetchOlderMessages(
    api: ApiClient,
    sessionId: string,
    options: {
        onBeforeApply?: (historyVersion: number) => boolean
    } = {}
): Promise<OlderLoadOutcome> {
    const initial = getState(sessionId)
    const before = readPosition(initial.oldestPositionAt, initial.oldestPositionSeq)
    if (initial.isSyncingTail || initial.isLoadingMore) {
        return { kind: 'stopped', reason: 'busy' }
    }
    if (!initial.hasMore) {
        return { kind: 'stopped', reason: 'exhausted' }
    }
    if (!before) {
        return { kind: 'stopped', reason: 'unavailable' }
    }
    const generation = initial.olderGeneration + 1
    updateState(sessionId, (previous) => buildState(previous, {
        olderGeneration: generation,
        isLoadingMore: true,
        warning: null
    }))

    try {
        const response = await api.getMessages(sessionId, {
            beforeAt: before.at,
            beforeSeq: before.seq,
            limit: PAGE_SIZE
        })
        if (getState(sessionId).olderGeneration !== generation) {
            return { kind: 'stopped', reason: 'invalidated' }
        }

        if (initial.epoch !== null && response.page.epoch !== initial.epoch) {
            updateState(sessionId, (previous) => {
                if (previous.olderGeneration !== generation) return previous
                return buildState(previous, {
                    isLoadingMore: false,
                    epoch: null,
                    newestPositionAt: null,
                    newestPositionSeq: null,
                    confirmedMaxSeq: null,
                    pendingAheadPositions: [],
                    requiresLatestReset: true
                })
            })
            await syncTailMessages(api, sessionId, { ensureAfterCurrent: true })
            return { kind: 'stopped', reason: 'epoch-reset' }
        }

        let historyVersion = 0
        let addedRenderableCount = 0
        let applyRejected = false
        // Prepend trimming and its prepared scroll restore must reach the UI
        // in one publication; the normal 150ms notification throttle would
        // expose rows that this state has already evicted.
        updateState(sessionId, (previous) => {
            if (previous.olderGeneration !== generation) return previous
            addedRenderableCount = countNewRenderableMessages(previous, response.messages)
            const nextHistoryVersion = previous.historyVersion + 1
            if (options.onBeforeApply && !options.onBeforeApply(nextHistoryVersion)) {
                applyRejected = true
                return buildState(previous, {
                    olderGeneration: previous.olderGeneration + 1,
                    isLoadingMore: false,
                    warning: null
                })
            }
            const merged = mergeIntoWindow(previous, response.messages, {
                mode: 'prepend',
                // Never cut a window opened on a long turn below its size:
                // the rows dropped here would be that turn's reply.
                regularLimit: Math.min(
                    Math.max(OLDER_LOAD_WINDOW_SIZE, previous.messages.length),
                    TURN_WINDOW_CAP
                )
            })
            historyVersion = nextHistoryVersion
            // Once prepending older pages evicts the newest tail rows, the
            // window is cut off from live messages and must enter history mode
            // so incoming SSE cannot splice across the gap or reset beforeSeq.
            const nextViewMode = merged.requiresLatestReset && response.page.epoch !== null
                ? 'history'
                : merged.viewMode
            return buildState(merged, {
                viewMode: nextViewMode,
                tailWindowLimit: nextViewMode === 'tail'
                    ? Math.max(previous.tailWindowLimit, OLDER_LOAD_WINDOW_SIZE)
                    : previous.tailWindowLimit,
                hasMore: response.page.hasMore,
                epoch: response.page.epoch,
                oldestPositionAt: response.page.nextBeforeAt,
                oldestPositionSeq: response.page.nextBeforeSeq,
                isLoadingMore: false,
                historyVersion,
                warning: null
            })
        }, true)
        if (applyRejected || historyVersion === 0) {
            return { kind: 'stopped', reason: 'invalidated' }
        }
        return {
            kind: 'applied',
            historyVersion,
            hasMore: response.page.hasMore,
            addedRenderableCount
        }
    } catch (error) {
        if (getState(sessionId).olderGeneration !== generation) {
            return { kind: 'stopped', reason: 'invalidated' }
        }
        const loadError = error instanceof Error
            ? error
            : new Error('Failed to load older messages')
        updateState(sessionId, (previous) => {
            if (previous.olderGeneration !== generation) return previous
            return buildState(previous, {
                isLoadingMore: false,
                warning: loadError.message
            })
        })
        return { kind: 'failed', error: loadError }
    }
}

/**
 * Replace the window with one whole turn: from the person's message at
 * `target` up to (not including) `end`, the next person-written message, or
 * up to the latest message when `end` is null. Long sessions are mostly tool
 * and subagent rows, so paging back 200 rows per scroll rarely reaches an
 * early turn; this lets the outline open any turn directly, reply included.
 * Pages are read backwards from `end`, so a turn longer than the cap keeps
 * its end, where the reply is, and scrolling up continues from there.
 */
export async function loadTurnWindow(
    api: ApiClient,
    sessionId: string,
    target: MessagePosition,
    end: MessagePosition | null
): Promise<boolean> {
    let generation = 0
    updateState(sessionId, (previous) => {
        generation = previous.olderGeneration + 1
        return buildState(previous, {
            olderGeneration: generation,
            // Results of a tail sync already in flight belong to the old window.
            syncGeneration: previous.syncGeneration + 1,
            isSyncingTail: false,
            isLoadingMore: true,
            warning: null
        })
    }, true)

    const rows: DecryptedMessage[] = []
    let last: MessagesResponse | null = null
    let before = end
    try {
        while (true) {
            const response: MessagesResponse = await api.getMessages(sessionId, before
                ? { beforeAt: before.at, beforeSeq: before.seq, limit: PAGE_SIZE }
                : { limit: PAGE_SIZE })
            if (getState(sessionId).olderGeneration !== generation) return false
            last = response
            rows.push(...response.messages)
            const next = pagePosition(response.page.nextBeforeAt, response.page.nextBeforeSeq)
            if (
                !response.page.hasMore
                || !next
                || comparePosition(next, target) <= 0
                || rows.length >= TURN_WINDOW_CAP
            ) {
                break
            }
            before = next
        }
    } catch (error) {
        updateState(sessionId, (previous) => {
            if (previous.olderGeneration !== generation) return previous
            return buildState(previous, {
                isLoadingMore: false,
                warning: error instanceof Error ? error.message : 'Failed to load messages'
            })
        }, true)
        return false
    }

    const page = last
    clearGapHealTimer(tailSyncControllers.get(sessionId))
    updateState(sessionId, (previous) => {
        if (previous.olderGeneration !== generation || !page) return previous
        const oldest = pagePosition(page.page.nextBeforeAt, page.page.nextBeforeSeq)
        const newest = end === null
            ? pagePosition(page.page.snapshotHeadAt, page.page.snapshotHeadSeq) ?? derivePosition(rows, 'newest')
            : null
        const confirmedMaxSeq = end === null
            ? maxNullableSeq(newest?.seq ?? null, deriveMaxSeq(rows))
            : null
        return buildState(previous, {
            // Unsent and queued rows stay pinned, as every other window keeps them.
            messages: mergeMessages(
                dropSupersededReasoningSnapshots(rows.filter(shouldRetainWindowMessage)),
                previous.messages.filter((message) => isQueuedForInvocation(message) || message.status === 'failed')
            ),
            viewMode: 'history',
            tailWindowLimit: VISIBLE_WINDOW_SIZE,
            hasMore: page.page.hasMore,
            epoch: page.page.epoch,
            oldestPositionAt: oldest?.at ?? null,
            oldestPositionSeq: oldest?.seq ?? null,
            newestPositionAt: newest?.at ?? null,
            newestPositionSeq: newest?.seq ?? null,
            confirmedMaxSeq,
            pendingAheadPositions: [],
            // Cut off from the latest messages until the person goes back down.
            requiresLatestReset: end !== null,
            preferLatestOnActivation: false,
            isLoadingMore: false,
            tailRevision: previous.tailRevision + 1,
            warning: null
        })
    }, true)
    return true
}

export function cancelOlderMessageLoad(sessionId: string): void {
    updateState(sessionId, (previous) => {
        if (!previous.isLoadingMore) {
            return previous
        }
        return buildState(previous, {
            olderGeneration: previous.olderGeneration + 1,
            isLoadingMore: false,
            warning: null
        })
    }, true)
}

export function setMessageViewMode(sessionId: string, mode: MessageViewMode): void {
    updateState(sessionId, (previous) => {
        if (previous.viewMode === mode) {
            return previous
        }
        if (mode === 'history') {
            return buildState(previous, { viewMode: 'history' })
        }
        return enterTailMode(previous)
    }, true)
}

export function ingestIncomingMessages(sessionId: string, incoming: DecryptedMessage[]): void {
    if (incoming.length === 0) return
    let hasUnresolvedGap = false
    updateState(sessionId, (previous) => {
        const reading = previous.viewMode === 'history'
        // A history window already cut off from the latest messages has a gap
        // before anything live; only always-pinned queued sends belong in it.
        const accepted = reading && previous.requiresLatestReset
            ? incoming.filter(isQueuedForInvocation)
            : incoming
        if (accepted.length === 0) return previous
        let merged = mergeIntoWindow(previous, accepted, {
            advanceTailRevision: true,
            regularLimit: windowLimit(previous, accepted.length)
        })
        if (merged.epoch === null || merged.requiresLatestReset) {
            return merged
        }
        const incomingPositions = extractMessagePositions(incoming)
        if (incomingPositions.length === 0) {
            return merged
        }
        const cursorUpdate = advanceContiguousCursor(
            getNewestCursor(merged),
            merged.confirmedMaxSeq,
            merged.pendingAheadPositions,
            incomingPositions
        )
        hasUnresolvedGap = cursorUpdate.pendingAheadPositions.length > 0
        merged = buildState(merged, {
            newestPositionAt: cursorUpdate.newestCursor?.at ?? null,
            newestPositionSeq: cursorUpdate.newestCursor?.seq ?? null,
            confirmedMaxSeq: cursorUpdate.confirmedMaxSeq,
            pendingAheadPositions: cursorUpdate.pendingAheadPositions
        })
        return merged
    })
    if (hasUnresolvedGap) {
        scheduleGapHeal(sessionId)
    } else {
        const controller = tailSyncControllers.get(sessionId)
        if (controller && getState(sessionId).pendingAheadPositions.length === 0) {
            resetGapHealBudget(controller)
        }
    }
}

export function getMessageWindowState(sessionId: string): MessageWindowState {
    return getState(sessionId)
}

export function subscribeMessageWindow(sessionId: string, listener: () => void): () => void {
    const subscribers = listeners.get(sessionId) ?? new Set()
    subscribers.add(listener)
    listeners.set(sessionId, subscribers)
    return () => {
        const current = listeners.get(sessionId)
        if (!current) return
        current.delete(listener)
        if (current.size === 0) {
            listeners.delete(sessionId)
        }
    }
}

export function clearMessageWindow(sessionId: string): void {
    clearGapHealTimer(tailSyncControllers.get(sessionId))
    tailSyncControllers.delete(sessionId)
    clearPersistedState(sessionId)
    const previous = states.get(sessionId)
    if (!previous) return
    setState(sessionId, {
        ...createState(sessionId),
        syncGeneration: previous.syncGeneration + 1,
        olderGeneration: previous.olderGeneration + 1
    }, true)
}

export function seedMessageWindowFromSession(fromSessionId: string, toSessionId: string): void {
    if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) return
    const source = getState(fromSessionId)
    const target = getState(toSessionId)
    const seeded = buildState(createState(toSessionId), {
        messages: [...source.messages],
        hasMore: source.hasMore,
        tailRevision: source.tailRevision,
        oldestPositionAt: source.oldestPositionAt,
        oldestPositionSeq: source.oldestPositionSeq,
        requiresLatestReset: true,
        syncGeneration: target.syncGeneration + 1,
        olderGeneration: target.olderGeneration + 1
    })
    clearGapHealTimer(tailSyncControllers.get(toSessionId))
    tailSyncControllers.delete(toSessionId)
    setState(toSessionId, seeded, true)
}

function isQueuedReconcileCandidate(message: DecryptedMessage): boolean {
    if (!message.localId || !isQueuedForInvocation(message)) return false
    if (!optimisticMessage(message)) return true
    return message.status === 'queued' || message.status === 'sent'
}

export function getQueuedReconcileCandidateLocalIds(sessionId: string): string[] {
    const localIds = new Set<string>()
    for (const message of getState(sessionId).messages) {
        if (isQueuedReconcileCandidate(message)) {
            localIds.add(message.localId!)
        }
    }
    return [...localIds]
}

export function reconcileQueuedLocalIds(
    sessionId: string,
    candidateLocalIds: string[],
    queuedLocalIds: string[]
): void {
    if (candidateLocalIds.length === 0) return
    const candidates = new Set(candidateLocalIds)
    const queued = new Set(queuedLocalIds)
    updateState(sessionId, (previous) => {
        let changed = false
        const messages: DecryptedMessage[] = []
        for (const message of previous.messages) {
            if (
                !message.localId
                || !candidates.has(message.localId)
                || queued.has(message.localId)
                || !isQueuedReconcileCandidate(message)
            ) {
                messages.push(message)
                continue
            }
            changed = true
            // The hub has never stored this local send (the page died or went
            // offline before the POST landed). Keep the text as a failed row
            // the person can retry instead of dropping it without a word.
            // Stored rows the hub no longer knows were cancelled: drop them.
            if (optimisticMessage(message)) {
                messages.push({ ...message, status: 'failed' })
            }
        }
        return changed
            ? buildState(previous, { messages })
            : previous
    }, true)
}

export function appendOptimisticMessage(sessionId: string, message: DecryptedMessage): void {
    updateState(sessionId, (previous) => {
        return mergeIntoWindow(previous, [message], {
            mode: previous.viewMode === 'history' ? 'prepend' : 'append',
            advanceTailRevision: true,
            regularLimit: windowLimit(previous, 1)
        })
    }, true)
}

export function updateMessageStatus(sessionId: string, localId: string, status: MessageStatus): void {
    if (!localId) return
    updateState(sessionId, (previous) => {
        let changed = false
        const messages = previous.messages.map((message) => {
            if (message.localId !== localId) return message
            // The send response can land after the CLI already consumed the
            // message; a late 'queued' must not put the clock back on it.
            const next = status === 'queued' && message.invokedAt != null ? 'sent' : status
            if (message.status === next) return message
            changed = true
            return { ...message, status: next }
        })
        return changed ? buildState(previous, { messages }) : previous
    })
}

export function removeOptimisticMessage(sessionId: string, localId: string): void {
    if (!localId) return
    updateState(sessionId, (previous) => {
        const messages = previous.messages.filter(
            (message) => message.localId !== localId && message.id !== localId
        )
        return messages.length === previous.messages.length
            ? previous
            : buildState(previous, { messages })
    }, true)
}

export function markMessagesIndeterminate(sessionId: string, localIds: string[]): void {
    if (localIds.length === 0) return
    const idSet = new Set(localIds)
    updateState(sessionId, (previous) => {
        let changed = false
        const messages = previous.messages.map((message) => {
            if (!message.localId || !idSet.has(message.localId) || message.deliveryState === 'indeterminate') {
                return message
            }
            changed = true
            return { ...message, deliveryState: 'indeterminate' as const }
        })
        return changed ? buildState(previous, { messages }) : previous
    }, true)
}

export function markMessagesRequeued(sessionId: string, localIds: string[]): void {
    if (localIds.length === 0) return
    const idSet = new Set(localIds)
    updateState(sessionId, (previous) => {
        let changed = false
        const messages = previous.messages.map((message) => {
            if (!message.localId || !idSet.has(message.localId) || message.deliveryState === undefined) {
                return message
            }
            changed = true
            const { deliveryState: _deliveryState, ...requeued } = message
            return requeued
        })
        return changed ? buildState(previous, { messages }) : previous
    }, true)
}

export function markMessagesConsumed(
    sessionId: string,
    localIds: string[],
    invokedAt: number,
    steered?: boolean
): void {
    if (localIds.length === 0) return
    const idSet = new Set(localIds)
    updateState(sessionId, (previous) => {
        let changed = false
        const updated = previous.messages.map((message) => {
            if (!message.localId || !idSet.has(message.localId) || message.status === 'failed') {
                return message
            }
            const needsStatus = message.status !== 'sent'
            const needsInvokedAt = message.invokedAt === null
            const needsSteered = steered === true && message.steered !== true
            if (!needsStatus && !needsInvokedAt && !needsSteered) return message
            changed = true
            const { deliveryState: _deliveryState, ...withoutDeliveryState } = message
            return {
                ...withoutDeliveryState,
                ...(needsStatus ? { status: 'sent' as MessageStatus } : {}),
                ...(needsInvokedAt ? { invokedAt } : {}),
                ...(needsSteered ? { steered: true } : {})
            }
        })
        if (!changed) return previous
        return buildState(previous, {
            messages: mergeMessages([], updated),
            tailRevision: previous.tailRevision + 1
        })
    })
}
