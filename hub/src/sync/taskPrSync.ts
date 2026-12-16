import { unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol'
import { GIT_HOST_OWNER_NAMESPACE } from '../gitHost'
import type { Pilot } from '../pilot'
import type { Store } from '../store'
import type { SyncEvent } from './syncEngine'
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
    intervalMs?: number
    now?: () => number
    log?: (message: string) => void
}

export class TaskPrSync {
    private readonly deps: TaskPrSyncDeps
    private timer: ReturnType<typeof setInterval> | null = null
    private polling = false
    private pausedUntil = 0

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
        if (event.type !== 'message-received' || !this.deps.pilot.enabled) return
        const urls = extractPullRequestUrls(event.message.content)
        if (urls.length === 0) return
        const task = this.deps.store.tasks.getBySession(event.sessionId)
        if (!task || !this.deps.pilot.includesTask(task)) return
        void this.claim(task.id, task.namespace, urls)
    }

    /** One pass over every open PR on a pilot card. Exposed for tests. */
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
                if (result.outcome !== 'ok') this.log(`refresh ${task.id}: ${result.outcome}`)
            }
        } finally {
            this.polling = false
        }
    }

    private async claim(taskId: string, namespace: string, urls: string[]): Promise<void> {
        // `gh pr create` prints exactly one; if several show up, the last is the newest.
        for (const url of urls.reverse()) {
            const result = await this.deps.review.adoptPullRequest(taskId, namespace, url)
            if (result.outcome === 'ok') return
            this.log(`claim ${url} for ${taskId}: ${'message' in result ? result.message : result.outcome}`)
        }
    }

    private log(message: string): void {
        (this.deps.log ?? console.log)(`[TaskPrSync] ${message}`)
    }
}
