import { unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol/messages'
import type { QueuePauseReason, QueuePauseState } from '@hapi/protocol/types'
import { extractUsageLimitReset } from './usageLimitContinue'

export type QueuedMessagePauseControllerOptions = {
    hasDeliverableQueuedMessages: (sessionId: string) => boolean
    getLatestSeq?: (sessionId: string) => number | null
    onStateChange?: (sessionId: string, state: QueuePauseState | null) => void
    now?: () => number
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null
}

/**
 * Guard invariant: an `indeterminate` or `dispatching` queued message must
 * NEVER be auto-dispatched, auto-replayed, or auto-retried by any background
 * drain or queue resume path. Only an explicit human retry or cancel may touch
 * those rows.
 */
export function isMessageAutoDispatchEligible(message: {
    invokedAt: number | null
    deliveryState?: string | null
}): boolean {
    if (message.invokedAt !== null) return false
    if (message.deliveryState === 'indeterminate' || message.deliveryState === 'dispatching') {
        return false
    }
    return true
}

/**
 * Detect whether a persisted agent message represents a terminal turn failure
 * (error result, exhausted API error, fatal codex/event error, or usage-limit
 * cutoff). Individual tool errors inside a running turn are NOT treated as
 * turn failures.
 */
export function isTurnFailureMessage(content: unknown): boolean {
    const record = unwrapRoleWrappedRecordEnvelope(content)
    if (!record || record.role !== 'agent') {
        return false
    }
    if ((record as Record<string, unknown>).isSidechain === true) {
        return false
    }

    if (extractUsageLimitReset(content) !== null) {
        return true
    }

    const payload = asRecord(record.content)
    if (!payload) {
        return false
    }
    const data = asRecord(payload.data)
    if (!data || data.isSidechain === true) {
        return false
    }

    if (payload.type === 'output') {
        if (data.type === 'result' && data.is_error === true) {
            return true
        }
        if (data.type === 'system' && data.subtype === 'api_error') {
            const retryAttempt = typeof data.retryAttempt === 'number' ? data.retryAttempt : null
            const maxRetries = typeof data.maxRetries === 'number' ? data.maxRetries : null
            if (retryAttempt !== null && maxRetries !== null && retryAttempt < maxRetries) {
                return false
            }
            return true
        }
        if (data.type === 'error' && data.will_retry !== true && data.willRetry !== true) {
            return true
        }
        return false
    }

    if (payload.type === 'codex') {
        if (data.type === 'error' && data.will_retry !== true && data.willRetry !== true) {
            return true
        }
        if (data.type === 'turn_aborted' || data.type === 'task_failed') {
            return true
        }
        if (data.type === 'rate_limit_event') {
            const info = asRecord(data.rate_limit_info) ?? asRecord(data.rateLimitInfo) ?? data
            return info.status === 'rejected'
        }
        return false
    }

    if (payload.type === 'event') {
        if (data.type === 'error' && data.will_retry !== true && data.willRetry !== true) {
            return true
        }
        if (data.type === 'limit-reached') {
            return true
        }
    }

    return false
}

/**
 * Tracks per-session queue pause state to prevent queued prompts from
 * cascading into a broken context after a turn failure, explicit abort, or
 * unexpected disconnect/restart.
 */
export class QueuedMessagePauseController {
    private readonly hasDeliverableQueuedMessages: (sessionId: string) => boolean
    private readonly getLatestSeq?: (sessionId: string) => number | null
    private readonly onStateChange?: (sessionId: string, state: QueuePauseState | null) => void
    private readonly now: () => number
    private readonly pausedBySession = new Map<string, QueuePauseState>()

    constructor(options: QueuedMessagePauseControllerOptions) {
        this.hasDeliverableQueuedMessages = options.hasDeliverableQueuedMessages
        this.getLatestSeq = options.getLatestSeq
        this.onStateChange = options.onStateChange
        this.now = options.now ?? (() => Date.now())
    }

    getState(sessionId: string): QueuePauseState | null {
        return this.pausedBySession.get(sessionId) ?? null
    }

    isPaused(sessionId: string): boolean {
        return this.pausedBySession.has(sessionId)
    }

    /**
     * Decide whether background auto-dispatch (reconnect replay, mature
     * scheduled release, backfill) may emit a queued message for `sessionId`.
     * Enforces both the per-session pause flag and the indeterminate invariant.
     */
    canAutoDispatch(
        sessionId: string,
        message?: { invokedAt: number | null; deliveryState?: string | null }
    ): boolean {
        if (message && !isMessageAutoDispatchEligible(message)) {
            return false
        }
        return !this.pausedBySession.has(sessionId)
    }

    /**
     * Pause subsequent automatic queue draining for `sessionId` when uninvoked
     * deliverable queued rows (`delivery_state = 'queued'` and `invoked_at IS NULL`)
     * exist. If none exist, keeps the session unpaused.
     */
    pauseIfQueued(
        sessionId: string,
        reason: QueuePauseReason,
        options?: { pausedAtSeq?: number | null }
    ): QueuePauseState | null {
        if (!this.hasDeliverableQueuedMessages(sessionId)) {
            this.clearSession(sessionId)
            return null
        }

        const resolvedSeq = options?.pausedAtSeq !== undefined
            ? options.pausedAtSeq
            : (this.getLatestSeq?.(sessionId) ?? null)
        const state: QueuePauseState = {
            reason,
            pausedAt: this.now(),
            pausedAtSeq: resolvedSeq !== null && resolvedSeq > 0 ? resolvedSeq : null
        }
        this.pausedBySession.set(sessionId, state)
        this.onStateChange?.(sessionId, state)
        return state
    }

    observeAgentMessage(
        sessionId: string,
        message: { seq?: number | null; content: unknown }
    ): QueuePauseState | null {
        if (!isTurnFailureMessage(message.content)) {
            return null
        }
        return this.pauseIfQueued(sessionId, 'failed', {
            pausedAtSeq: message.seq ?? null
        })
    }

    resume(sessionId: string): boolean {
        if (!this.pausedBySession.delete(sessionId)) {
            return false
        }
        this.onStateChange?.(sessionId, null)
        return true
    }

    clearIfEmpty(sessionId: string): boolean {
        if (!this.pausedBySession.has(sessionId)) {
            return false
        }
        if (this.hasDeliverableQueuedMessages(sessionId)) {
            return false
        }
        return this.resume(sessionId)
    }

    clearSession(sessionId: string): boolean {
        return this.resume(sessionId)
    }
}
