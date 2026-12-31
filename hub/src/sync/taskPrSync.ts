import { unwrapRoleWrappedRecordEnvelope, type TaskPullRequest } from '@hapi/protocol'
import { GIT_HOST_OWNER_NAMESPACE, isGitHostOwner } from '../gitHost'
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
import { readStoredPull, type TaskReviewService } from './taskReview'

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
const MAX_DEPTH = 12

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
    /** A claim and a poll can land on the same card at once; only one may talk to its agent. */
    private readonly feedbackInFlight = new Set<string>()
    private readonly undeliveredLogged = new Set<string>()

    constructor(deps: TaskPrSyncDeps) {
        this.deps = deps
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
                if (result.outcome === 'rate-limited') {
                    this.pausedUntil = result.retryAt
                    this.log(`rate limited until ${new Date(result.retryAt).toISOString()}`)
                    return
                }
                if (result.outcome === 'no-token' || result.outcome === 'unsupported-host' || result.outcome === 'owner-only') {
                    continue
                }
                if (result.outcome !== 'ok') {
                    this.log(`refresh ${task.id}: ${result.outcome}`)
                    continue
                }
                await this.afterRead(task, result.value)
            }
        } finally {
            this.polling = false
        }
    }

    private async claim(taskId: string, namespace: string, urls: string[]): Promise<void> {
        if (!isGitHostOwner(namespace)) return
        // `gh pr create` prints exactly one; if several show up, the last is the newest.
        for (const url of urls.reverse()) {
            const result = await this.deps.review.adoptPullRequest(taskId, namespace, url)
            if (result.outcome === 'ok') {
                const task = this.deps.store.tasks.getByNamespace(taskId, namespace)
                if (task) await this.afterRead(task, result.value)
                return
            }
            if (result.outcome === 'no-token' || result.outcome === 'unsupported-host' || result.outcome === 'owner-only') {
                continue
            }
            this.log(`claim ${url} for ${taskId}: ${'message' in result ? result.message : result.outcome}`)
        }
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
