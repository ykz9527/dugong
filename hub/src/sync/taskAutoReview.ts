import { TaskSpawnConfigSchema, type TaskAutoReview, type TaskAutoReviewFinding, type TaskPullRequest } from '@hapi/protocol'
import type { Store, StoredTask } from '../store'
import type { TaskFeedbackKind } from './taskFeedback'
import type { TaskReviewResult } from './taskReview'
import {
    AUTO_REVIEW_SYSTEM_PROMPT,
    autoReviewFeedbackMessage,
    buildAutoReviewPrompt,
    parseAutoReview,
    reviewModelFor
} from './taskAutoReviewPrompt'
import type { TaskAutoReviewRuleChecker } from './taskAutoReviewRules'

/**
 * dugong 2.0 step C1: a second model reviews a pilot card's PR before a
 * person does (`docs/dugong-2.0/borrow-plan.html`, prompt after PR-Agent).
 *
 * When a card with an open, non-draft PR sits in review, its head commit is
 * reviewed once: the hub fetches the diff and asks a model other than the
 * author's (one prompt, no tools; the diff is untrusted). The review is stored
 * per (card, commit), so a restart or the next poll does not review it again.
 *
 * Major findings are sent back to the card's agent like CI feedback, and the
 * card goes back to work; the next commit is reviewed afresh. Minor ones stay
 * on the card for the person (decision Q1: not on GitHub yet). Sending back is
 * capped like CI (`AUTO_REVIEW_REWORK_LIMIT`): after that the card waits for a
 * person, who is told once. A review with no major findings ends the streak.
 */

export const AUTO_REVIEW_REWORK_LIMIT = 5
/** Every key starts with this; the limit key too, so a clean review clears both. */
export const AUTO_REVIEW_KEY_PREFIX = 'autoreview'
export const AUTO_REVIEW_ROUND_PREFIX = 'autoreview:'
export const AUTO_REVIEW_LIMIT_KEY = 'autoreview-limit'
const UNAVAILABLE_BACKOFF_MS = 10 * 60_000
const MAX_COMBINED_FINDINGS = 12

/** Merge deterministic rule hits with model findings: deduplicate, keep major first. */
export function mergeReviewFindings(
    ruleFindings: readonly TaskAutoReviewFinding[],
    modelFindings: readonly TaskAutoReviewFinding[]
): TaskAutoReviewFinding[] {
    const merged: TaskAutoReviewFinding[] = []
    const seen = new Set<string>()
    for (const severity of ['major', 'minor'] as const) {
        for (const list of [ruleFindings, modelFindings]) {
            for (const finding of list) {
                if (finding.severity !== severity) continue
                const key = `${finding.file}:${finding.line ?? ''}:${finding.title.trim().toLowerCase()}`
                if (seen.has(key)) continue
                seen.add(key)
                merged.push(finding)
                if (merged.length >= MAX_COMBINED_FINDINGS) return merged
            }
        }
    }
    return merged
}

/** Nothing can answer right now (no runner online, the model call failed): try again later. */
export class AutoReviewUnavailableError extends Error {}

export type TaskAutoReviewDeps = {
    store: Store
    readDiff: (pull: TaskPullRequest) => Promise<TaskReviewResult<string>>
    /** One prompt, one answer. Throws `AutoReviewUnavailableError` when it should be retried later. */
    complete: (request: { system: string; prompt: string; model: string }) => Promise<string>
    /** Optional deterministic rule check (C2: ast-grep on added lines only). */
    checkRules?: TaskAutoReviewRuleChecker
    deliver: (task: StoredTask, text: string, kind: TaskFeedbackKind) => Promise<boolean>
    escalate: (task: StoredTask, message: string) => void
    /** `DUGONG_AUTO_REVIEW_MODEL`. */
    modelOverride?: string
    /** Called when a card's review starts or settles so SSE listeners refresh sidebar state. */
    onChanged?: (taskId: string) => void
    now?: () => number
    log?: (message: string) => void
}

export class TaskAutoReviewService {
    private readonly deps: TaskAutoReviewDeps
    private readonly inFlight = new Set<string>()
    private readonly undeliveredLogged = new Set<string>()
    private pausedUntil = 0

    constructor(deps: TaskAutoReviewDeps) {
        this.deps = deps
    }

    /** True while an automatic review is currently running for `taskId`. */
    isReviewing(taskId: string): boolean {
        return this.inFlight.has(taskId)
    }

    /**
     * Called after every poll of a pilot card's PR. Returns at once; the
     * review runs in the background (a model can take minutes). The promise
     * is for tests.
     */
    consider(task: StoredTask, pull: TaskPullRequest): Promise<void> {
        const sha = pull.headSha
        if (task.column !== 'review' || pull.state !== 'open' || pull.isDraft || !sha) return Promise.resolve()
        if (this.inFlight.has(task.id)) return Promise.resolve()
        this.inFlight.add(task.id)
        this.deps.onChanged?.(task.id)
        return this.run(task, { ...pull, headSha: sha })
            .catch((error) => this.log(`review of ${task.id} failed: ${error instanceof Error ? error.message : String(error)}`))
            .finally(() => {
                this.inFlight.delete(task.id)
                this.deps.onChanged?.(task.id)
            })
    }

    private async run(task: StoredTask, pull: TaskPullRequest & { headSha: string }): Promise<void> {
        const review = this.deps.store.taskAutoReviews.get(task.id, pull.headSha) ?? await this.review(task, pull)
        if (review) await this.sendBack(task, pull, review)
    }

    private async review(task: StoredTask, pull: TaskPullRequest & { headSha: string }): Promise<TaskAutoReview | null> {
        const now = this.deps.now ?? Date.now
        if (now() < this.pausedUntil) return null

        const diff = await this.deps.readDiff(pull)
        if (diff.outcome !== 'ok') {
            const reason = `diff of ${pull.url}: ${'message' in diff ? diff.message : diff.outcome}`
            this.log(reason)
            // A network blip or the rate limit passes; a diff GitHub will not
            // serve (too large, gone, no access) does not, and asking for it
            // every poll would only burn the rate limit. The next commit tries again.
            if (diff.outcome === 'network-error' || diff.outcome === 'rate-limited') return null
            const failed: TaskAutoReview = {
                taskId: task.id, headSha: pull.headSha, prNumber: pull.number, model: '-', outcome: 'failed',
                summary: null, findings: [], error: reason, createdAt: now()
            }
            this.deps.store.taskAutoReviews.record(failed)
            return failed
        }
        // An unreadable spawn config: assume a non-Claude author, so Claude reviews.
        const spawn = TaskSpawnConfigSchema.safeParse(task.spawn)
        const model = reviewModelFor(spawn.success ? spawn.data : { flavor: 'codex' }, this.deps.modelOverride)
        const prompt = buildAutoReviewPrompt({ taskTitle: task.title, taskPrompt: task.prompt, prTitle: pull.title, diff: diff.value })

        let answer: ReturnType<typeof parseAutoReview> = null
        let lastText = ''
        for (let attempt = 0; attempt < 2 && !answer; attempt += 1) {
            try {
                lastText = await this.deps.complete({
                    system: AUTO_REVIEW_SYSTEM_PROMPT,
                    prompt: attempt === 0 ? prompt : `${prompt}\n\nYour last answer was not one valid JSON object in the format above. Reply with the JSON object only.`,
                    model
                })
            } catch (error) {
                if (error instanceof AutoReviewUnavailableError) {
                    this.pausedUntil = now() + UNAVAILABLE_BACKOFF_MS
                    this.log(`review of ${task.id} postponed: ${error.message}`)
                    return null
                }
                throw error
            }
            answer = parseAutoReview(lastText)
        }

        let ruleFindings: TaskAutoReviewFinding[] = []
        if (this.deps.checkRules) {
            try {
                ruleFindings = await this.deps.checkRules(task, pull, diff.value)
            } catch (error) {
                this.log(`rule check of ${task.id} failed: ${error instanceof Error ? error.message : String(error)}`)
            }
        }

        const findings = mergeReviewFindings(ruleFindings, answer?.findings ?? [])
        const review: TaskAutoReview = {
            taskId: task.id,
            headSha: pull.headSha,
            prNumber: pull.number,
            model,
            outcome: answer ? 'ok' : 'failed',
            summary: answer?.summary ?? null,
            findings,
            error: answer ? null : `unusable answer: ${lastText.slice(0, 200)}`,
            createdAt: now()
        }
        this.deps.store.taskAutoReviews.record(review)
        const majors = review.findings.filter((finding) => finding.severity === 'major').length
        const ruleNote = ruleFindings.length > 0 ? `, ${ruleFindings.length} from rules` : ''
        this.log(`reviewed ${task.id} PR #${pull.number} at ${pull.headSha.slice(0, 7)} with ${model}: ${review.outcome}, ${review.findings.length} findings (${majors} major${ruleNote})`)
        return this.deps.store.taskAutoReviews.get(task.id, pull.headSha)
    }

    /** Major findings back to the agent, once per commit; retried on later polls until delivered. */
    private async sendBack(task: StoredTask, pull: TaskPullRequest & { headSha: string }, review: TaskAutoReview): Promise<void> {
        if (review.outcome !== 'ok') return
        const sent = this.deps.store.taskFeedback
        const majors = review.findings.filter((finding) => finding.severity === 'major')
        if (majors.length === 0) {
            sent.clear(task.id, AUTO_REVIEW_KEY_PREFIX)
            return
        }
        const key = `${AUTO_REVIEW_ROUND_PREFIX}${pull.headSha}`
        if (sent.has(task.id, key)) return
        if (sent.count(task.id, AUTO_REVIEW_ROUND_PREFIX) >= AUTO_REVIEW_REWORK_LIMIT) {
            if (!sent.has(task.id, AUTO_REVIEW_LIMIT_KEY)) {
                sent.record(task.id, AUTO_REVIEW_LIMIT_KEY)
                this.deps.escalate(task, `Automatic review still finds major problems in PR #${pull.number} after ${AUTO_REVIEW_REWORK_LIMIT} fixes; sending back stopped.`)
            }
            return
        }
        const delivered = await this.deps.deliver(task, autoReviewFeedbackMessage(pull, majors), 'autoreview')
        if (delivered) {
            sent.record(task.id, key)
            this.undeliveredLogged.delete(`${task.id} ${key}`)
            return
        }
        // Retried every poll; said once.
        if (!this.undeliveredLogged.has(`${task.id} ${key}`)) this.log(`could not send review of ${task.id} back; will retry`)
        this.undeliveredLogged.add(`${task.id} ${key}`)
    }

    private log(message: string): void {
        (this.deps.log ?? console.log)(`[TaskAutoReview] ${message}`)
    }
}
