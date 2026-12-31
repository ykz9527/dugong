import {
    TaskSpawnConfigSchema,
    type OneShotPromptFlavor,
    type TaskAutoReview,
    type TaskAutoReviewFinding,
    type TaskPullRequest
} from '@hapi/protocol'
import type { Store, StoredTask } from '../store'
import type { TaskFeedbackKind, TaskFeedbackMeta } from './taskFeedback'
import { readStoredPull, type TaskReviewResult } from './taskReview'
import {
    AUTO_REVIEW_SYSTEM_PROMPT,
    autoReviewFeedbackMessage,
    buildAutoReviewPrompt,
    parseAutoReview,
    reviewTargetsFor,
    type AutoReviewTarget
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
const MAX_UNAVAILABLE_BANNER_CHARS = 400
const PROVIDER_UNAVAILABLE_PATTERNS: readonly RegExp[] = [
    /\byou(?:'ve| have)\s+hit\s+your\b[\s\S]{0,60}\blimit\b/i,
    /\busage\s+limit\s+(?:reached|exceeded)\b/i,
    /\b(?:weekly|daily|hourly|session)\s+limit\b[\s\S]{0,60}\b(?:resets?|reached|exceeded)\b/i,
    /\b(?:rate[_ ]?limit(?:ed)?\s+(?:exceeded|reached|hit|error)|too\s+many\s+requests|http\s*429|quota\s+exceeded|insufficient_quota|credit\s+balance\s+is\s+too\s+low|overloaded_error)\b/i,
    /\b(?:not\s+logged\s+in|please\s+(?:log\s?in|sign\s?in)|authentication\s+failed|invalid\s+api\s+key|oauth\s+token\s+(?:expired|invalid|not\s+found))\b/i
]

/**
 * Detects short plain-text quota, rate-limit, or authentication banners
 * returned as text instead of an RPC error so review can fall back to another
 * flavor instead of recording a permanent failed review.
 */
export function isProviderUnavailableReply(text: string): boolean {
    const trimmed = text.trim()
    if (!trimmed || trimmed.length > MAX_UNAVAILABLE_BANNER_CHARS) return false
    return PROVIDER_UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(trimmed))
}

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

export type AutoReviewUnavailableScope = 'flavor' | 'all'

/** Nothing can answer right now (no runner online, the model call failed): try again later. */
export class AutoReviewUnavailableError extends Error {
    readonly scope: AutoReviewUnavailableScope

    constructor(message: string, options?: { scope?: AutoReviewUnavailableScope }) {
        super(message)
        this.name = 'AutoReviewUnavailableError'
        this.scope = options?.scope ?? 'flavor'
    }
}

export type TaskAutoReviewDeps = {
    store: Store
    readDiff: (pull: TaskPullRequest) => Promise<TaskReviewResult<string>>
    /** One prompt, one answer. Throws `AutoReviewUnavailableError` when it should be retried later. */
    complete: (request: { system: string; prompt: string; flavor: OneShotPromptFlavor; model: string }) => Promise<string>
    /** Optional deterministic rule check (C2: ast-grep on added lines only). */
    checkRules?: TaskAutoReviewRuleChecker
    deliver: (task: StoredTask, text: string, kind: TaskFeedbackKind, meta?: TaskFeedbackMeta) => Promise<boolean>
    escalate: (task: StoredTask, message: string) => void
    /** `DUGONG_AUTO_REVIEW_FLAVOR`. */
    flavorOverride?: OneShotPromptFlavor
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
    private allPausedUntil = 0
    private readonly flavorPausedUntil = new Map<OneShotPromptFlavor, number>()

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
        const currentTime = now()
        if (currentTime < this.allPausedUntil) return null

        // An unreadable spawn config: assume a non-Claude author, so Claude reviews first.
        const spawn = TaskSpawnConfigSchema.safeParse(task.spawn)
        const targets = reviewTargetsFor(
            spawn.success ? spawn.data : { flavor: 'codex' },
            { flavor: this.deps.flavorOverride, model: this.deps.modelOverride }
        )
        const activeTargets = targets.filter((target) => currentTime >= (this.flavorPausedUntil.get(target.flavor) ?? 0))
        if (activeTargets.length === 0) return null

        const diff = await this.deps.readDiff(pull)
        if (diff.outcome !== 'ok') {
            if (diff.outcome === 'no-token' || diff.outcome === 'owner-only') return null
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
        const prompt = buildAutoReviewPrompt({ taskTitle: task.title, taskPrompt: task.prompt, prTitle: pull.title, diff: diff.value })

        let usedTarget: AutoReviewTarget | null = null
        let answer: ReturnType<typeof parseAutoReview> = null
        let lastText = ''
        for (let idx = 0; idx < activeTargets.length; idx += 1) {
            const target = activeTargets[idx]
            let unavailable = false
            let candidateAnswer: ReturnType<typeof parseAutoReview> = null
            let candidateText = ''
            for (let attempt = 0; attempt < 2 && !candidateAnswer; attempt += 1) {
                try {
                    candidateText = await this.deps.complete({
                        system: AUTO_REVIEW_SYSTEM_PROMPT,
                        prompt: attempt === 0 ? prompt : `${prompt}\n\nYour last answer was not one valid JSON object in the format above. Reply with the JSON object only.`,
                        flavor: target.flavor,
                        model: target.model
                    })
                } catch (error) {
                    if (error instanceof AutoReviewUnavailableError) {
                        unavailable = true
                        if (error.scope === 'all') {
                            this.allPausedUntil = now() + UNAVAILABLE_BACKOFF_MS
                            this.log(`review of ${task.id} postponed: ${error.message}`)
                            return null
                        }
                        this.flavorPausedUntil.set(target.flavor, now() + UNAVAILABLE_BACKOFF_MS)
                        const next = activeTargets[idx + 1]
                        if (next) {
                            this.log(`review of ${task.id} with ${target.flavor}/${target.model} unavailable (${error.message}); falling back to ${next.flavor}/${next.model}`)
                        } else {
                            this.log(`review of ${task.id} postponed: ${error.message}`)
                        }
                        break
                    }
                    throw error
                }
                candidateAnswer = parseAutoReview(candidateText)
                if (!candidateAnswer && isProviderUnavailableReply(candidateText)) {
                    unavailable = true
                    this.flavorPausedUntil.set(target.flavor, now() + UNAVAILABLE_BACKOFF_MS)
                    const reason = candidateText.trim().slice(0, 160)
                    const next = activeTargets[idx + 1]
                    if (next) {
                        this.log(`review of ${task.id} with ${target.flavor}/${target.model} unavailable (${reason}); falling back to ${next.flavor}/${next.model}`)
                    } else {
                        this.log(`review of ${task.id} postponed: ${reason}`)
                    }
                    break
                }
            }
            if (!unavailable) {
                usedTarget = target
                answer = candidateAnswer
                lastText = candidateText
                break
            }
        }
        if (!usedTarget) return null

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
            model: usedTarget.model,
            outcome: answer ? 'ok' : 'failed',
            summary: answer?.summary ?? null,
            findings,
            error: answer ? null : `unusable answer: ${lastText.slice(0, 200)}`,
            createdAt: now()
        }
        this.deps.store.taskAutoReviews.record(review)
        const majors = review.findings.filter((finding) => finding.severity === 'major').length
        const ruleNote = ruleFindings.length > 0 ? `, ${ruleFindings.length} from rules` : ''
        this.log(`reviewed ${task.id} PR #${pull.number} at ${pull.headSha.slice(0, 7)} with ${usedTarget.flavor}/${usedTarget.model}: ${review.outcome}, ${review.findings.length} findings (${majors} major${ruleNote})`)
        return this.deps.store.taskAutoReviews.get(task.id, pull.headSha)
    }

    /** Major findings back to the agent, once per commit; retried on later polls until delivered. */
    private async sendBack(task: StoredTask, pull: TaskPullRequest & { headSha: string }, review: TaskAutoReview): Promise<void> {
        if (review.outcome !== 'ok') return
        const current = this.deps.store.tasks.getByNamespace(task.id, task.namespace)
        if (current) {
            if (current.column === 'done') return
            const currentPull = readStoredPull(current)
            if (currentPull && (
                currentPull.state !== 'open'
                || currentPull.number !== pull.number
                || (currentPull.headSha && currentPull.headSha !== pull.headSha)
            )) {
                return
            }
        }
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
        const delivered = await this.deps.deliver(task, autoReviewFeedbackMessage(pull, majors), 'autoreview', {
            prNumber: pull.number,
            headSha: pull.headSha
        })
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
