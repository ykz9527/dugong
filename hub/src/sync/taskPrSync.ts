import { unwrapRoleWrappedRecordEnvelope, type TaskPullRequest } from '@hapi/protocol'
import {
    GIT_HOST_OWNER_NAMESPACE,
    isGitHostOwner,
    remediationForGitHubError,
    type GitHubErrorKind
} from '../gitHost'
import type { Pilot } from '../pilot'
import type { Store, StoredTask } from '../store'
import type { SyncEvent } from './syncEngine'
import {
    CI_KEY_PREFIX,
    CI_LIMIT_KEY,
    CI_REWORK_LIMIT,
    CI_ROUND_PREFIX,
    feedbackFor,
    feedbackMessage,
    isQueuedAutomationFeedbackStale,
    type TaskFeedbackItem,
    type TaskFeedbackKind,
    type TaskFeedbackMeta
} from './taskFeedback'
import type { TaskAutoReviewService } from './taskAutoReview'
import { readStoredPull, type TaskReviewFailure, type TaskReviewService } from './taskReview'

/**
 * dugong 2.0 step B1: a card notices its own PR and keeps it current
 * (`docs/dugong-2.0/borrow-plan.html`, loop logic after agent-orchestrator).
 *
 * Two halves:
 *
 *  - **Claim.** Agents open PRs with `gh pr create` far more often than through
 *    the card's button, and often from a branch of their own, so the card's
 *    branch cannot find them. `gh` prints the new PR's URL on a line of its
 *    own; that line in the agent's output is the signal, checked against the
 *    forge by `TaskReviewService.adoptPullRequest`.
 *  - **Poll.** Every open PR on a pilot card is re-read every 30 s. Each PR is
 *    read on its own, by number, rather than from a list of open PRs, so one
 *    that was merged between two polls is still seen merged. A rate limit
 *    pauses polling until it lifts and leaves every snapshot as it was.
 *
 * After each read, B2's feedback (`taskFeedback.ts`) goes back into the card's
 * own session: red CI, a conflict, a change request. Each is sent once per head
 * commit and remembered in the database, so a hub restart does not repeat it.
 * Then C1's automatic review (`taskAutoReview.ts`) looks at the card.
 *
 * Pilot cards only; the hub is polled from the intranet because no webhook can
 * reach it.
 */

const POLL_INTERVAL_MS = 30_000
const NETWORK_TIMEOUT_BACKOFF_MS = 30_000
const ERROR_LOG_THROTTLE_MS = 60_000
const MAX_DEPTH = 12

type TaskPrSyncDiagnostic = {
    taskId: string
    context: 'poll' | 'claim'
    outcome: TaskReviewFailure['outcome']
    errorKind: GitHubErrorKind
    message: string
    remediation: string
    resetAtMs: number | null
    occurredAt: number
}

function resolveFailureErrorKind(failure: TaskReviewFailure): GitHubErrorKind {
    if ('errorKind' in failure && failure.errorKind) return failure.errorKind
    switch (failure.outcome) {
        case 'rate-limited':
            return 'rate_limit_rest'
        case 'network-error':
            return 'network_timeout'
        case 'unauthorized':
            return 'auth_unavailable'
        case 'not-found':
            return 'repo_unavailable'
        default:
            return 'unknown'
    }
}

function resolveFailureMessage(failure: TaskReviewFailure): string {
    if ('message' in failure && failure.message) return failure.message
    if ('host' in failure && failure.host) return `${failure.outcome} (${failure.host})`
    return failure.outcome
}

function resolveFailureRemediation(
    failure: TaskReviewFailure,
    errorKind: GitHubErrorKind,
    resetAtMs: number | null
): string {
    if ('remediation' in failure && failure.remediation) return failure.remediation
    return remediationForGitHubError(errorKind, resetAtMs ?? undefined)
}

/** A PR link alone on its line — what `gh pr create` prints. Prose that merely mentions a PR rarely looks like this. */
const PULL_URL_LINE = /^[ \t]*(https:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/pull\/\d+)\/?[ \t]*$/gm

/** PR URLs on lines of their own anywhere in an agent (not human) message, tool results included. */
export function extractPullRequestUrls(content: unknown): string[] {
    const message = unwrapRoleWrappedRecordEnvelope(content)
    if (!message || message.role === 'user') return []

    const urls = new Set<string>()
    const visit = (value: unknown, depth: number): void => {
        if (depth > MAX_DEPTH) return
        if (typeof value === 'string') {
            if (!value.includes('/pull/')) return
            for (const match of value.matchAll(PULL_URL_LINE)) urls.add(match[1])
            return
        }
        if (Array.isArray(value)) {
            for (const item of value) visit(item, depth + 1)
            return
        }
        if (value !== null && typeof value === 'object') {
            for (const item of Object.values(value)) visit(item, depth + 1)
        }
    }
    visit(message.content, 0)
    return [...urls]
}

export type TaskPrSyncDeps = {
    store: Store
    pilot: Pilot
    review: Pick<TaskReviewService, 'adoptPullRequest' | 'refreshPullRequest'>
    /**
     * Put feedback in front of the card's agent: its live session, or the
     * last one reopened. False when it could not be delivered; it is then
     * tried again on the next poll.
     */
    deliver: (task: StoredTask, text: string, kind: TaskFeedbackKind, meta?: TaskFeedbackMeta) => Promise<boolean>
    /** Cancel a queued (uninvoked) message when its PR feedback is no longer current. */
    cancelQueuedMessage?: (sessionId: string, messageId: string) => Promise<unknown>
    /** CI stayed red for `CI_REWORK_LIMIT` rounds: a person has to look. Once per streak. */
    escalate: (task: StoredTask, message: string) => void
    /** C1; absent in tests that are not about it. */
    autoReview?: Pick<TaskAutoReviewService, 'consider'>
    intervalMs?: number
    now?: () => number
    log?: (message: string) => void
}

export class TaskPrSync {
    private readonly deps: TaskPrSyncDeps
    private timer: ReturnType<typeof setInterval> | null = null
    private polling = false
    private pausedUntil = 0
    private lastDiagnostic: TaskPrSyncDiagnostic | null = null
    private readonly lastErrorLogAt = new Map<string, number>()
    /** A claim and a poll can land on the same card at once; only one may talk to its agent. */
    private readonly feedbackInFlight = new Set<string>()
    private readonly undeliveredLogged = new Set<string>()

    constructor(deps: TaskPrSyncDeps) {
        this.deps = deps
    }

    /** Most recent PR sync diagnostic (rate limit, network timeout, auth/access error), or null when healthy. */
    getLastDiagnostic(): TaskPrSyncDiagnostic | null {
        return this.lastDiagnostic ? { ...this.lastDiagnostic } : null
    }

    start(): void {
        if (!this.deps.pilot.enabled || this.timer) return
        this.timer = setInterval(() => void this.poll(), this.deps.intervalMs ?? POLL_INTERVAL_MS)
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer)
        this.timer = null
    }

    handleEvent(event: SyncEvent): void {
        if (!this.deps.pilot.enabled) return
        if (event.type === 'task-updated') {
            const task = event.namespace
                ? this.deps.store.tasks.getByNamespace(event.taskId, event.namespace)
                : this.deps.store.tasks.get(event.taskId)
            if (!task || !isGitHostOwner(task.namespace) || !this.deps.pilot.includesTask(task)) return
            const pull = readStoredPull(task)
            if (task.column === 'done' || (pull && pull.state !== 'open')) {
                void this.cancelStaleQueuedFeedback(task, pull)
            }
            return
        }
        if (event.type !== 'message-received') return
        const urls = extractPullRequestUrls(event.message.content)
        if (urls.length === 0) return
        const task = this.deps.store.tasks.getBySession(event.sessionId)
        if (!task || !isGitHostOwner(task.namespace) || !this.deps.pilot.includesTask(task)) return
        void this.claim(task.id, task.namespace, urls)
    }

    /** One pass over every open PR on active cards in the owner namespace. Exposed for tests. */
    async poll(): Promise<void> {
        const now = this.deps.now ?? Date.now
        if (this.polling || now() < this.pausedUntil) return
        this.polling = true
        try {
            const tasks = this.deps.store.tasks.list(GIT_HOST_OWNER_NAMESPACE).filter((task) =>
                readStoredPull(task)?.state === 'open' && this.deps.pilot.includesTask(task)
            )
            for (const task of tasks) {
                const result = await this.deps.review.refreshPullRequest(task.id, task.namespace)
                const currentTime = now()
                if (result.outcome === 'rate-limited') {
                    const resetAtMs = result.resetAtMs ?? result.retryAt
                    this.pausedUntil = Math.max(this.pausedUntil, resetAtMs)
                    this.recordSyncFailure('poll', task.id, result, currentTime, resetAtMs)
                    return
                }
                if (result.outcome === 'no-token' || result.outcome === 'unsupported-host' || result.outcome === 'owner-only') {
                    continue
                }
                if (result.outcome !== 'ok') {
                    const isTransientNetwork = result.outcome === 'network-error'
                        || ('errorKind' in result && result.errorKind === 'network_timeout')
                    const backoffUntil = isTransientNetwork
                        ? Math.max(this.pausedUntil, result.resetAtMs ?? (currentTime + NETWORK_TIMEOUT_BACKOFF_MS))
                        : null
                    if (backoffUntil !== null) {
                        this.pausedUntil = backoffUntil
                    }
                    this.recordSyncFailure('poll', task.id, result, currentTime, backoffUntil)
                    if (isTransientNetwork) return
                    continue
                }
                this.clearDiagnosticOnSuccess(task.id)
                await this.afterRead(task, result.value)
            }
        } finally {
            this.polling = false
        }
    }

    private async claim(taskId: string, namespace: string, urls: string[]): Promise<void> {
        if (!isGitHostOwner(namespace)) return
        const now = this.deps.now ?? Date.now
        // `gh pr create` prints exactly one; if several show up, the last is the newest.
        for (const url of [...urls].reverse()) {
            const result = await this.deps.review.adoptPullRequest(taskId, namespace, url)
            if (result.outcome === 'ok') {
                this.clearDiagnosticOnSuccess(taskId)
                const task = this.deps.store.tasks.getByNamespace(taskId, namespace)
                if (task) await this.afterRead(task, result.value)
                return
            }
            if (result.outcome === 'no-token' || result.outcome === 'unsupported-host' || result.outcome === 'owner-only') {
                continue
            }
            const currentTime = now()
            if (result.outcome === 'rate-limited') {
                const resetAtMs = result.resetAtMs ?? result.retryAt
                this.pausedUntil = Math.max(this.pausedUntil, resetAtMs)
                this.recordSyncFailure('claim', taskId, result, currentTime, resetAtMs, url)
                return
            }
            const isTransientNetwork = result.outcome === 'network-error'
                || ('errorKind' in result && result.errorKind === 'network_timeout')
            this.recordSyncFailure('claim', taskId, result, currentTime, null, url)
            if (isTransientNetwork) return
        }
    }

    private clearDiagnosticOnSuccess(taskId: string): void {
        if (!this.lastDiagnostic) return
        const kind = this.lastDiagnostic.errorKind
        if (
            kind === 'rate_limit_rest'
            || kind === 'rate_limit_graphql'
            || kind === 'network_timeout'
            || this.lastDiagnostic.taskId === taskId
        ) {
            this.lastDiagnostic = null
        }
    }

    private recordSyncFailure(
        context: 'poll' | 'claim',
        taskId: string,
        failure: TaskReviewFailure,
        nowMs: number,
        resetAtMs: number | null,
        targetUrl?: string
    ): void {
        const errorKind = resolveFailureErrorKind(failure)
        const message = resolveFailureMessage(failure)
        const remediation = resolveFailureRemediation(failure, errorKind, resetAtMs)

        this.lastDiagnostic = {
            taskId,
            context,
            outcome: failure.outcome,
            errorKind,
            message,
            remediation,
            resetAtMs,
            occurredAt: nowMs
        }

        const throttleKey = errorKind === 'rate_limit_rest' || errorKind === 'rate_limit_graphql'
            ? `${errorKind}:${resetAtMs ?? 0}`
            : errorKind === 'network_timeout'
                ? `${context}:${errorKind}`
                : `${context}:${errorKind}:${taskId}`
        const lastLogged = this.lastErrorLogAt.get(throttleKey)
        if (lastLogged !== undefined && nowMs - lastLogged < ERROR_LOG_THROTTLE_MS) {
            return
        }
        this.lastErrorLogAt.set(throttleKey, nowMs)
        if (this.lastErrorLogAt.size > 128) {
            for (const [key, loggedAt] of this.lastErrorLogAt.entries()) {
                if (nowMs - loggedAt >= ERROR_LOG_THROTTLE_MS) {
                    this.lastErrorLogAt.delete(key)
                }
            }
        }

        if (errorKind === 'rate_limit_rest' || errorKind === 'rate_limit_graphql') {
            const untilIso = resetAtMs !== null ? new Date(resetAtMs).toISOString() : 'unknown'
            this.log(
                `rate limited (${errorKind}) until ${untilIso} (resetAtMs=${resetAtMs ?? 'unknown'}); preserving cached PR snapshot. ${remediation}`
            )
            return
        }
        if (errorKind === 'network_timeout') {
            const backoffNote = resetAtMs !== null
                ? ` until ${new Date(resetAtMs).toISOString()} (resetAtMs=${resetAtMs})`
                : ''
            this.log(
                `transient ${errorKind} during ${context} ${taskId}${backoffNote}; preserving cached PR snapshot (${message}). ${remediation}`
            )
            return
        }
        const subject = targetUrl ? `claim ${targetUrl} for ${taskId}` : `refresh ${taskId}`
        this.log(`${subject}: ${failure.outcome} (${errorKind}: ${message}). ${remediation}`)
    }

    private async afterRead(task: StoredTask, pull: TaskPullRequest): Promise<void> {
        const latest = this.deps.store.tasks.getByNamespace(task.id, task.namespace) ?? task
        await this.cancelStaleQueuedFeedback(latest, pull)
        await this.sendFeedback(latest, pull)
        // Re-read: feedback that was just delivered sent the card back to work.
        const current = this.deps.store.tasks.getByNamespace(task.id, task.namespace)
        if (current) void this.deps.autoReview?.consider(current, pull)
    }

    /**
     * Cancel any queued (uninvoked) hub automation feedback for this card whose
     * PR has since merged/closed, moved to a newer commit, or turned green.
     */
    async cancelStaleQueuedFeedback(task: StoredTask, pull: TaskPullRequest | null): Promise<number> {
        const sessionId = task.currentSessionId
        const cancel = this.deps.cancelQueuedMessage
        if (!sessionId || !cancel) return 0

        const queued = this.deps.store.messages.getImmediateQueuedLocalMessages(sessionId)
        let cancelled = 0
        for (const msg of queued) {
            if (!isQueuedAutomationFeedbackStale(msg.content, { column: task.column, pull })) continue
            try {
                await cancel(sessionId, msg.id)
                cancelled += 1
            } catch (error) {
                this.log(`cancel stale queued feedback ${msg.id} for ${task.id} failed: ${error instanceof Error ? error.message : String(error)}`)
            }
        }
        return cancelled
    }

    /** Tell the agent what is wrong with its PR, once per problem per commit. */
    private async sendFeedback(task: StoredTask, pull: TaskPullRequest): Promise<void> {
        if (this.feedbackInFlight.has(task.id)) return
        this.feedbackInFlight.add(task.id)
        try {
            await this.sendFeedbackNow(task, pull)
        } finally {
            this.feedbackInFlight.delete(task.id)
        }
    }

    private async sendFeedbackNow(task: StoredTask, pull: TaskPullRequest): Promise<void> {
        const sent = this.deps.store.taskFeedback
        if (pull.checks === 'passing') sent.clear(task.id, CI_KEY_PREFIX)
        // Marked done by a person: the open PR is theirs to deal with now.
        if (task.column === 'done') return

        const items: TaskFeedbackItem[] = []
        for (const item of feedbackFor(pull)) {
            if (sent.has(task.id, item.key)) continue
            if (item.kind === 'ci' && sent.count(task.id, CI_ROUND_PREFIX) >= CI_REWORK_LIMIT) {
                if (!sent.has(task.id, CI_LIMIT_KEY)) {
                    sent.record(task.id, CI_LIMIT_KEY)
                    this.deps.escalate(task, `CI still failing on PR #${pull.number} after ${CI_REWORK_LIMIT} fixes; automatic rework stopped.`)
                }
                continue
            }
            items.push(item)
        }
        if (items.length === 0) return

        const keys = items.map((item) => item.key).join(', ')
        const delivered = await this.deps.deliver(task, feedbackMessage(items), items[0].kind, {
            prNumber: pull.number,
            headSha: pull.headSha
        })
        if (!delivered) {
            // Retried every poll; said once.
            if (!this.undeliveredLogged.has(`${task.id} ${keys}`)) this.log(`could not deliver ${keys} to ${task.id}; will retry`)
            this.undeliveredLogged.add(`${task.id} ${keys}`)
            return
        }
        this.undeliveredLogged.delete(`${task.id} ${keys}`)
        for (const item of items) sent.record(task.id, item.key)
    }

    private log(message: string): void {
        (this.deps.log ?? console.log)(`[TaskPrSync] ${message}`)
    }
}
