import { unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol/messages'
import type { UsageLimitContinueState } from '@hapi/protocol/types'

const USAGE_LIMIT_CONTINUE_MAX_OVERDUE_MS = 24 * 60 * 60 * 1000
const USAGE_LIMIT_CONTINUE_PROMPT =
    'Usage limit has reset. First check whether the interrupted step already completed before continuing; do not repeat work that is already done.'
const ACCOUNT_HOT_SWAP_CONTINUE_PROMPT =
    'Switched to a healthy backup account after hitting a usage limit. First check whether the interrupted step already completed before continuing; do not repeat work that is already done.'
const DEFAULT_MAX_HOT_SWAPS_PER_ROUND = 3
const DEFAULT_HOT_SWAP_ROUND_RESET_MS = 10 * 60 * 1000

const MAX_TIMEOUT_MS = 2_147_483_647
const MIN_VALID_EPOCH_MS = 1_000_000_000_000
const MIN_VALID_EPOCH_SEC = 1_000_000_000
const MAX_HANDLED_CUT_KEYS = 10_000

const PIPE_LIMIT_RE = /Claude AI usage limit reached\|(\d+)(?:\|([^\s|\r\n]+))?/
const LIMIT_CONTEXT_RE =
    /(?:usage|rate|quota)\s*limit\s*(?:reached|exceeded|hit)|hit\s+(?:your\s+)?(?:usage|rate)\s+limit|rate_limit_event|limit-reached/i
const LABELED_RESET_RE =
    /(?:resetsAt|resets_at|endsAt|reset_at)\s*[:=]\s*["']?(\d{10,13}|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))["']?/i
const ISO_RESET_AT_RE =
    /resets?\s+at\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/i
const LABELED_TYPE_RE = /(?:rateLimitType|rate_limit_type|limitType)\s*[:=]\s*["']?([a-zA-Z0-9_.-]+)["']?/i
const ISO_WITH_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/

type ParsedUsageLimitReset = {
    resetsAtMs: number
    rateLimitType: string | null
}

type UsageLimitContinueSessionSnapshot = {
    id: string
    active: boolean
    thinking: boolean
    archived: boolean
}

export type UsageLimitHotSwapContext = {
    cutId: string
    resetsAtMs: number
    rateLimitType: string | null
    triedAccountIds: readonly string[]
    attemptNumber: number
    isStillValid: () => boolean
    continuePrompt: string
}

export type UsageLimitHotSwapResult =
    | { outcome: 'swapped'; targetSessionId?: string; targetAccountId?: string }
    | { outcome: 'fallback' }

type HotSwapRoundState = {
    triedAccountIds: Set<string>
    swapCount: number
    lastSwapAtMs: number
}

type UsageLimitContinueControllerOptions = {
    getSession: (sessionId: string) => UsageLimitContinueSessionSnapshot | null
    sendContinueMessage: (
        sessionId: string,
        text: string,
        meta: { cutId: string; resetsAtMs: number; rateLimitType: string | null }
    ) => Promise<void> | void
    onStateChange?: (sessionId: string, state: UsageLimitContinueState | null) => void
    tryHotSwap?: (
        sessionId: string,
        context: UsageLimitHotSwapContext
    ) => Promise<UsageLimitHotSwapResult>
    getSessionAccountId?: (sessionId: string) => string
    maxHotSwapsPerRound?: number
    hotSwapRoundResetMs?: number
    now?: () => number
    maxOverdueMs?: number
}

type PendingUsageLimitContinue = {
    sessionId: string
    cutId: string
    resetsAtMs: number
    rateLimitType: string | null
    cutKeys: Set<string>
    generation: number
    timer: ReturnType<typeof setTimeout> | null
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null
}

function normalizeRateLimitType(value: unknown): string | null {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
}

function normalizeTimestampMs(raw: unknown): number | null {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        if (raw >= MIN_VALID_EPOCH_MS) {
            return Math.trunc(raw)
        }
        if (raw >= MIN_VALID_EPOCH_SEC && raw < MIN_VALID_EPOCH_MS) {
            return Math.trunc(raw * 1000)
        }
        return null
    }

    if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (/^\d{10,13}$/.test(trimmed)) {
            return normalizeTimestampMs(Number(trimmed))
        }
        if (ISO_WITH_TZ_RE.test(trimmed)) {
            const parsed = Date.parse(trimmed)
            if (Number.isFinite(parsed) && parsed >= MIN_VALID_EPOCH_MS) {
                return Math.trunc(parsed)
            }
        }
    }

    return null
}

function extractStructuredReset(
    record: Record<string, unknown>,
    options?: { requireRejectedStatus?: boolean }
): ParsedUsageLimitReset | null {
    const info = asRecord(record.rate_limit_info) ?? asRecord(record.rateLimitInfo) ?? record
    const status = typeof info.status === 'string' ? info.status.trim().toLowerCase() : null
    if (status === 'allowed' || status === 'allowed_warning' || status === 'warning') {
        return null
    }
    if (options?.requireRejectedStatus && status !== 'rejected') {
        return null
    }

    const resetsAtMs = normalizeTimestampMs(
        info.resetsAt ?? info.resets_at ?? info.endsAt ?? info.resetAt ?? info.reset_at
    )
    if (resetsAtMs === null) {
        return null
    }

    const rateLimitType = normalizeRateLimitType(
        info.rateLimitType ?? info.rate_limit_type ?? info.limitType ?? info.limit_type
    )
    return { resetsAtMs, rateLimitType }
}

function parseUsageLimitResetFromText(text: string): ParsedUsageLimitReset | null {
    if (!text) return null

    const pipeMatch = PIPE_LIMIT_RE.exec(text)
    if (pipeMatch) {
        const resetsAtMs = normalizeTimestampMs(pipeMatch[1])
        if (resetsAtMs === null) return null
        return {
            resetsAtMs,
            rateLimitType: normalizeRateLimitType(pipeMatch[2])
        }
    }

    if (/allowed_warning/i.test(text)) {
        return null
    }

    const trimmed = text.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
            const parsed = asRecord(JSON.parse(trimmed))
            if (parsed) {
                const isRateLimitObject = parsed.type === 'rate_limit_event'
                    || parsed.type === 'limit-reached'
                    || Boolean(asRecord(parsed.rate_limit_info) ?? asRecord(parsed.rateLimitInfo))
                if (isRateLimitObject) {
                    const extracted = extractStructuredReset(parsed, {
                        requireRejectedStatus: parsed.type !== 'limit-reached' && !('endsAt' in parsed)
                    })
                    if (extracted) return extracted
                }
            }
        } catch {
            // Fall through to text pattern matching.
        }
    }

    if (!LIMIT_CONTEXT_RE.test(text)) {
        return null
    }

    const labeledMatch = LABELED_RESET_RE.exec(text)
    if (labeledMatch) {
        const resetsAtMs = normalizeTimestampMs(labeledMatch[1])
        if (resetsAtMs !== null) {
            const typeMatch = LABELED_TYPE_RE.exec(text)
            return {
                resetsAtMs,
                rateLimitType: normalizeRateLimitType(typeMatch?.[1])
            }
        }
    }

    const isoMatch = ISO_RESET_AT_RE.exec(text)
    if (isoMatch) {
        const resetsAtMs = normalizeTimestampMs(isoMatch[1])
        if (resetsAtMs !== null) {
            const typeMatch = LABELED_TYPE_RE.exec(text)
            return {
                resetsAtMs,
                rateLimitType: normalizeRateLimitType(typeMatch?.[1])
            }
        }
    }

    return null
}

function extractTextFromAssistantBlocks(content: unknown): string | null {
    if (typeof content === 'string') {
        return content
    }
    if (!Array.isArray(content)) {
        return null
    }
    const parts: string[] = []
    for (const block of content) {
        const rec = asRecord(block)
        if (rec?.type === 'text' && typeof rec.text === 'string') {
            parts.push(rec.text)
        }
    }
    return parts.length > 0 ? parts.join('\n') : null
}

function extractFromStructuredOrMessage(
    data: Record<string, unknown>,
    textField: 'message' | 'result'
): ParsedUsageLimitReset | null {
    const structured = extractStructuredReset(data)
    if (structured) return structured
    const text = data[textField]
    return typeof text === 'string' ? parseUsageLimitResetFromText(text) : null
}

function extractFromOutputPayload(data: Record<string, unknown>): ParsedUsageLimitReset | null {
    if (data.type === 'rate_limit_event') {
        return extractStructuredReset(data, { requireRejectedStatus: true })
    }
    if (data.type === 'assistant') {
        const message = asRecord(data.message)
        const text = extractTextFromAssistantBlocks(message?.content)
        return text ? parseUsageLimitResetFromText(text) : null
    }
    if (data.type === 'result' && data.is_error === true) {
        return extractFromStructuredOrMessage(data, 'result')
    }
    if (data.type === 'error') {
        return extractFromStructuredOrMessage(data, 'message')
    }
    if (data.type === 'system' && data.subtype === 'api_error') {
        const retryAttempt = typeof data.retryAttempt === 'number' ? data.retryAttempt : null
        const maxRetries = typeof data.maxRetries === 'number' ? data.maxRetries : null
        if (retryAttempt !== null && maxRetries !== null && retryAttempt < maxRetries) {
            return null
        }
        const errRecord = asRecord(data.error)
        return errRecord ? extractFromStructuredOrMessage(errRecord, 'message') : null
    }
    return null
}

function extractFromCodexPayload(data: Record<string, unknown>): ParsedUsageLimitReset | null {
    if (data.type === 'rate_limit_event') {
        return extractStructuredReset(data, { requireRejectedStatus: true })
    }
    if (data.type === 'message' || data.type === 'error') {
        return extractFromStructuredOrMessage(data, 'message')
    }
    return null
}

function extractFromEventPayload(data: Record<string, unknown>): ParsedUsageLimitReset | null {
    if (data.type === 'limit-reached') {
        return extractStructuredReset(data)
    }
    if (data.type === 'rate_limit_event') {
        return extractStructuredReset(data, { requireRejectedStatus: true })
    }
    if (data.type === 'error' || data.type === 'message') {
        return extractFromStructuredOrMessage(data, 'message')
    }
    return null
}

/**
 * Extract a deterministic quota reset timestamp (epoch ms) from a persisted
 * dugong agent message. User-authored messages, sidechain transcripts, and
 * non-blocking quota warnings are ignored.
 */
export function extractUsageLimitReset(content: unknown): ParsedUsageLimitReset | null {
    const record = unwrapRoleWrappedRecordEnvelope(content)
    if (!record || record.role !== 'agent') {
        return null
    }
    if ((record as Record<string, unknown>).isSidechain === true) {
        return null
    }

    const payload = asRecord(record.content)
    const data = asRecord(payload?.data)
    if (!payload || !data || data.isSidechain === true) {
        return null
    }

    if (payload.type === 'output') return extractFromOutputPayload(data)
    if (payload.type === 'codex') return extractFromCodexPayload(data)
    if (payload.type === 'event') return extractFromEventPayload(data)
    return null
}

function makeCutKey(sessionId: string, cutId: string, resetsAtMs: number): string {
    return `${sessionId}\0${cutId}\0${resetsAtMs}`
}

function toPublicState(entry: PendingUsageLimitContinue): UsageLimitContinueState {
    return {
        resetsAt: entry.resetsAtMs,
        rateLimitType: entry.rateLimitType
    }
}

/**
 * On-demand auto-continue controller for usage-limit-interrupted sessions.
 *
 * Uses one-shot `setTimeout` timers (never polling intervals), `.unref?.()` so
 * idle timers never pin process exit, strict `(sessionId, cutId, resetsAtMs)`
 * deduplication, a 24-hour stale-reset guard, and immediate cancellation on
 * any user intervention or lifecycle teardown.
 */
export class UsageLimitContinueController {
    private readonly getSession: UsageLimitContinueControllerOptions['getSession']
    private readonly sendContinueMessage: UsageLimitContinueControllerOptions['sendContinueMessage']
    private readonly onStateChange?: UsageLimitContinueControllerOptions['onStateChange']
    private readonly tryHotSwap?: UsageLimitContinueControllerOptions['tryHotSwap']
    private readonly getSessionAccountId?: UsageLimitContinueControllerOptions['getSessionAccountId']
    private readonly maxHotSwapsPerRound: number
    private readonly hotSwapRoundResetMs: number
    private readonly now: () => number
    private readonly maxOverdueMs: number

    private readonly pendingBySession = new Map<string, PendingUsageLimitContinue>()
    private readonly handledCutKeys = new Set<string>()
    private readonly generationBySession = new Map<string, number>()
    private readonly hotSwapInFlight = new Set<string>()
    private readonly hotSwapRounds = new Map<string, HotSwapRoundState>()
    private disposed = false

    constructor(options: UsageLimitContinueControllerOptions) {
        this.getSession = options.getSession
        this.sendContinueMessage = options.sendContinueMessage
        this.onStateChange = options.onStateChange
        this.tryHotSwap = options.tryHotSwap
        this.getSessionAccountId = options.getSessionAccountId
        this.maxHotSwapsPerRound = options.maxHotSwapsPerRound ?? DEFAULT_MAX_HOT_SWAPS_PER_ROUND
        this.hotSwapRoundResetMs = options.hotSwapRoundResetMs ?? DEFAULT_HOT_SWAP_ROUND_RESET_MS
        this.now = options.now ?? (() => Date.now())
        this.maxOverdueMs = options.maxOverdueMs ?? USAGE_LIMIT_CONTINUE_MAX_OVERDUE_MS
    }

    getState(sessionId: string): UsageLimitContinueState | null {
        const entry = this.pendingBySession.get(sessionId)
        return entry ? toPublicState(entry) : null
    }

    getPendingCount(): number {
        return this.pendingBySession.size
    }

    observeMessage(
        sessionId: string,
        message: { id: string; content: unknown }
    ): UsageLimitContinueState | null {
        if (this.disposed) return null

        const parsed = extractUsageLimitReset(message.content)
        if (!parsed) return null

        const nowMs = this.now()
        if (nowMs - parsed.resetsAtMs > this.maxOverdueMs) {
            return null
        }

        const cutKey = makeCutKey(sessionId, message.id, parsed.resetsAtMs)
        if (this.handledCutKeys.has(cutKey)) {
            return null
        }

        const session = this.getSession(sessionId)
        if (!session || !session.active || session.archived) {
            return null
        }

        const existing = this.pendingBySession.get(sessionId)
        if (existing) {
            if (existing.resetsAtMs === parsed.resetsAtMs) {
                existing.cutKeys.add(cutKey)
                if (!existing.rateLimitType && parsed.rateLimitType) {
                    existing.rateLimitType = parsed.rateLimitType
                    this.onStateChange?.(sessionId, toPublicState(existing))
                }
                return toPublicState(existing)
            }
            if (existing.timer) {
                clearTimeout(existing.timer)
                existing.timer = null
            }
            for (const key of existing.cutKeys) {
                this.recordHandledCutKey(key)
            }
            this.pendingBySession.delete(sessionId)
        }

        const generation = this.bumpGeneration(sessionId)
        const entry: PendingUsageLimitContinue = {
            sessionId,
            cutId: message.id,
            resetsAtMs: parsed.resetsAtMs,
            rateLimitType: parsed.rateLimitType,
            cutKeys: new Set([cutKey]),
            generation,
            timer: null
        }

        this.pendingBySession.set(sessionId, entry)
        this.armTimer(entry)
        const publicState = toPublicState(entry)
        this.onStateChange?.(sessionId, publicState)
        this.maybeTriggerHotSwap(entry)
        return publicState
    }

    cancelForSession(sessionId: string): boolean {
        this.bumpGeneration(sessionId)
        this.hotSwapRounds.delete(sessionId)
        const entry = this.pendingBySession.get(sessionId)
        if (!entry) {
            return false
        }
        if (entry.timer) {
            clearTimeout(entry.timer)
            entry.timer = null
        }
        for (const key of entry.cutKeys) {
            this.recordHandledCutKey(key)
        }
        this.pendingBySession.delete(sessionId)
        this.onStateChange?.(sessionId, null)
        return true
    }

    dispose(): void {
        this.disposed = true
        for (const entry of this.pendingBySession.values()) {
            if (entry.timer) {
                clearTimeout(entry.timer)
                entry.timer = null
            }
        }
        this.pendingBySession.clear()
        this.generationBySession.clear()
        this.hotSwapInFlight.clear()
        this.hotSwapRounds.clear()
    }

    private getActiveHotSwapRound(sessionId: string, nowMs: number): HotSwapRoundState | null {
        const round = this.hotSwapRounds.get(sessionId)
        if (!round) return null
        if (nowMs - round.lastSwapAtMs > this.hotSwapRoundResetMs) {
            this.hotSwapRounds.delete(sessionId)
            return null
        }
        return round
    }

    private finalizeHotSwapSuccess(
        entry: PendingUsageLimitContinue,
        triedAccountIds: readonly string[],
        previousSwapCount: number,
        result: Extract<UsageLimitHotSwapResult, { outcome: 'swapped' }>
    ): void {
        const nextRound: HotSwapRoundState = {
            triedAccountIds: new Set(triedAccountIds),
            swapCount: previousSwapCount + 1,
            lastSwapAtMs: this.now()
        }
        const targetSessionId = result.targetSessionId?.trim() || entry.sessionId
        if (targetSessionId !== entry.sessionId) {
            this.hotSwapRounds.delete(entry.sessionId)
        }
        this.hotSwapRounds.set(targetSessionId, nextRound)

        const current = this.pendingBySession.get(entry.sessionId)
        if (!current || current.generation !== entry.generation) return
        if (current.timer) {
            clearTimeout(current.timer)
            current.timer = null
        }
        for (const key of current.cutKeys) {
            this.recordHandledCutKey(key)
        }
        this.pendingBySession.delete(entry.sessionId)
        this.onStateChange?.(entry.sessionId, null)
    }

    private maybeTriggerHotSwap(entry: PendingUsageLimitContinue): void {
        if (!this.tryHotSwap || this.disposed) return
        if (this.hotSwapInFlight.has(entry.sessionId)) return
        const nowMs = this.now()
        const round = this.getActiveHotSwapRound(entry.sessionId, nowMs)
        const previousSwapCount = round?.swapCount ?? 0
        if (previousSwapCount >= this.maxHotSwapsPerRound) {
            return
        }

        const currentAccountId = this.getSessionAccountId?.(entry.sessionId)?.trim() || 'system-default'
        const triedSet = new Set<string>(round ? [...round.triedAccountIds] : [])
        triedSet.add(currentAccountId)
        const triedAccountIds = [...triedSet]
        const isStillValid = (): boolean =>
            !this.disposed && this.pendingBySession.get(entry.sessionId)?.generation === entry.generation

        this.hotSwapInFlight.add(entry.sessionId)
        void this.runHotSwap(entry, triedAccountIds, previousSwapCount, isStillValid)
    }

    private async runHotSwap(
        entry: PendingUsageLimitContinue,
        triedAccountIds: readonly string[],
        previousSwapCount: number,
        isStillValid: () => boolean
    ): Promise<void> {
        try {
            const result = await this.tryHotSwap!(entry.sessionId, {
                cutId: entry.cutId,
                resetsAtMs: entry.resetsAtMs,
                rateLimitType: entry.rateLimitType,
                triedAccountIds,
                attemptNumber: previousSwapCount + 1,
                isStillValid,
                continuePrompt: ACCOUNT_HOT_SWAP_CONTINUE_PROMPT
            })
            if (!this.disposed && result.outcome === 'swapped') {
                this.finalizeHotSwapSuccess(entry, triedAccountIds, previousSwapCount, result)
            }
        } catch (error) {
            console.error('[usage-limit-continue] account hot-swap failed; falling back to scheduled continue', error)
        } finally {
            this.hotSwapInFlight.delete(entry.sessionId)
            if (!this.disposed) {
                const current = this.pendingBySession.get(entry.sessionId)
                if (current && current.generation === entry.generation && current.timer === null) {
                    this.armTimer(current)
                }
            }
        }
    }

    private armTimer(entry: PendingUsageLimitContinue): void {
        if (this.disposed) return
        const remainingMs = Math.max(0, entry.resetsAtMs - this.now())
        const delayMs = Math.min(remainingMs, MAX_TIMEOUT_MS)
        const timer = setTimeout(() => {
            this.handleTimerFired(entry.sessionId, entry.generation)
        }, delayMs)
        timer.unref?.()
        entry.timer = timer
    }

    private handleTimerFired(sessionId: string, expectedGeneration: number): void {
        if (this.disposed) return
        const entry = this.pendingBySession.get(sessionId)
        if (!entry || entry.generation !== expectedGeneration) {
            return
        }
        entry.timer = null
        if (this.hotSwapInFlight.has(sessionId)) {
            return
        }

        const nowMs = this.now()
        if (entry.resetsAtMs - nowMs > 0) {
            this.armTimer(entry)
            return
        }

        // Remove and record dedupe marks before attempting delivery so a single
        // cutoff can never trigger more than one automatic continue.
        this.pendingBySession.delete(sessionId)
        for (const key of entry.cutKeys) {
            this.recordHandledCutKey(key)
        }
        this.onStateChange?.(sessionId, null)

        if (nowMs - entry.resetsAtMs > this.maxOverdueMs) {
            return
        }

        const session = this.getSession(sessionId)
        if (!session || !session.active || session.archived || session.thinking) {
            return
        }

        void Promise.resolve(
            this.sendContinueMessage(sessionId, USAGE_LIMIT_CONTINUE_PROMPT, {
                cutId: entry.cutId,
                resetsAtMs: entry.resetsAtMs,
                rateLimitType: entry.rateLimitType
            })
        ).catch((error) => {
            console.error('[usage-limit-continue] failed to send continue prompt', error)
        })
    }

    private bumpGeneration(sessionId: string): number {
        const next = (this.generationBySession.get(sessionId) ?? 0) + 1
        this.generationBySession.set(sessionId, next)
        return next
    }

    private recordHandledCutKey(key: string): void {
        this.handledCutKeys.add(key)
        if (this.handledCutKeys.size > MAX_HANDLED_CUT_KEYS) {
            const oldest = this.handledCutKeys.values().next().value
            if (oldest !== undefined) {
                this.handledCutKeys.delete(oldest)
            }
        }
    }
}
