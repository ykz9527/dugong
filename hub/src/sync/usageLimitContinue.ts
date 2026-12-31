import { unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol/messages'
import type { UsageLimitContinueState } from '@hapi/protocol/types'

export const USAGE_LIMIT_CONTINUE_MAX_OVERDUE_MS = 24 * 60 * 60 * 1000
export const USAGE_LIMIT_CONTINUE_PROMPT =
    'Usage limit has reset. First check whether the interrupted step already completed before continuing; do not repeat work that is already done.'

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

export type ParsedUsageLimitReset = {
    resetsAtMs: number
    rateLimitType: string | null
}

export type UsageLimitContinueSessionSnapshot = {
    id: string
    active: boolean
    thinking: boolean
    archived: boolean
}

export type UsageLimitContinueControllerOptions = {
    getSession: (sessionId: string) => UsageLimitContinueSessionSnapshot | null
    sendContinueMessage: (
        sessionId: string,
        text: string,
        meta: { cutId: string; resetsAtMs: number; rateLimitType: string | null }
    ) => Promise<void> | void
    onStateChange?: (sessionId: string, state: UsageLimitContinueState | null) => void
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

export function parseUsageLimitResetFromText(text: string): ParsedUsageLimitReset | null {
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
    if (!payload) {
        return null
    }

    const data = asRecord(payload.data)
    if (!data || data.isSidechain === true) {
        return null
    }

    if (payload.type === 'output') {
        if (data.type === 'rate_limit_event') {
            return extractStructuredReset(data, { requireRejectedStatus: true })
        }
        if (data.type === 'assistant') {
            const message = asRecord(data.message)
            const text = extractTextFromAssistantBlocks(message?.content)
            return text ? parseUsageLimitResetFromText(text) : null
        }
        if (data.type === 'result' && data.is_error === true) {
            const structured = extractStructuredReset(data)
            if (structured) return structured
            return typeof data.result === 'string' ? parseUsageLimitResetFromText(data.result) : null
        }
        if (data.type === 'error') {
            const structured = extractStructuredReset(data)
            if (structured) return structured
            return typeof data.message === 'string' ? parseUsageLimitResetFromText(data.message) : null
        }
        if (data.type === 'system' && data.subtype === 'api_error') {
            const retryAttempt = typeof data.retryAttempt === 'number' ? data.retryAttempt : null
            const maxRetries = typeof data.maxRetries === 'number' ? data.maxRetries : null
            if (retryAttempt !== null && maxRetries !== null && retryAttempt < maxRetries) {
                return null
            }
            const errRecord = asRecord(data.error)
            if (errRecord) {
                const structured = extractStructuredReset(errRecord)
                if (structured) return structured
                if (typeof errRecord.message === 'string') {
                    return parseUsageLimitResetFromText(errRecord.message)
                }
            }
        }
        return null
    }

    if (payload.type === 'codex') {
        if (data.type === 'rate_limit_event') {
            return extractStructuredReset(data, { requireRejectedStatus: true })
        }
        if (data.type === 'message' || data.type === 'error') {
            const structured = extractStructuredReset(data)
            if (structured) return structured
            return typeof data.message === 'string' ? parseUsageLimitResetFromText(data.message) : null
        }
        return null
    }

    if (payload.type === 'event') {
        if (data.type === 'limit-reached') {
            return extractStructuredReset(data)
        }
        if (data.type === 'rate_limit_event') {
            return extractStructuredReset(data, { requireRejectedStatus: true })
        }
        if (data.type === 'error' || data.type === 'message') {
            const structured = extractStructuredReset(data)
            if (structured) return structured
            return typeof data.message === 'string' ? parseUsageLimitResetFromText(data.message) : null
        }
    }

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
    private readonly now: () => number
    private readonly maxOverdueMs: number

    private readonly pendingBySession = new Map<string, PendingUsageLimitContinue>()
    private readonly handledCutKeys = new Set<string>()
    private readonly generationBySession = new Map<string, number>()
    private disposed = false

    constructor(options: UsageLimitContinueControllerOptions) {
        this.getSession = options.getSession
        this.sendContinueMessage = options.sendContinueMessage
        this.onStateChange = options.onStateChange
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
        return publicState
    }

    cancelForSession(sessionId: string): boolean {
        this.bumpGeneration(sessionId)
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
