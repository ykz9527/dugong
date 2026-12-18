import { isObject, unwrapRoleWrappedRecordEnvelope, type TaskPullRequest } from '@hapi/protocol'

/**
 * dugong 2.0 step B2: what a card's agent should hear about its own PR.
 *
 * Three things a person used to relay by hand: CI went red, the branch
 * conflicts with its base, a reviewer asked for changes. Each is reported once
 * per head commit (the key carries the sha), so a fix that is pushed and goes
 * red again is a new round, while the same red build seen on every poll is
 * not news.
 *
 * Red rounds are capped (`CI_REWORK_LIMIT`, decision Q3): an agent that cannot
 * get CI green on its own after five pushes is not going to on the sixth, and
 * nobody is watching the tokens it burns trying. The streak ends on green.
 */

export const CI_REWORK_LIMIT = 5

export type TaskFeedbackKind = 'ci' | 'conflict' | 'review' | 'autoreview'

export type TaskFeedbackMeta = {
    prNumber?: number
    headSha?: string
}

const PR_AUTOMATION_KINDS = new Set<string>(['ci', 'conflict', 'review', 'autoreview'])

/**
 * Decide whether an uninvoked queued hub automation message is already stale
 * given the card's current column and PR snapshot. Human messages and non-PR
 * automation messages always return `false`.
 */
export function isQueuedAutomationFeedbackStale(
    content: unknown,
    context: { column: string; pull: TaskPullRequest | null }
): boolean {
    const record = unwrapRoleWrappedRecordEnvelope(content)
    if (!record || record.role !== 'user') return false
    const meta = isObject(record.meta) ? record.meta : null
    if (!meta || meta.sentFrom !== 'automation') return false
    const kind = typeof meta.automation === 'string' ? meta.automation : ''
    if (!PR_AUTOMATION_KINDS.has(kind)) return false

    if (context.column === 'done') return true
    const pull = context.pull
    if (!pull) return false
    if (pull.state !== 'open') return true

    const prNumber = typeof meta.automationPrNumber === 'number' ? meta.automationPrNumber : null
    if (prNumber !== null && prNumber !== pull.number) return true

    const headSha = typeof meta.automationHeadSha === 'string' && meta.automationHeadSha.length > 0
        ? meta.automationHeadSha
        : null
    if (headSha && pull.headSha && headSha !== pull.headSha) return true

    if (kind === 'ci' && pull.checks === 'passing') return true
    if (kind === 'conflict' && pull.mergeState !== undefined && pull.mergeState !== 'dirty') return true
    if (kind === 'review' && pull.reviewDecision !== undefined && pull.reviewDecision !== 'changes_requested') return true

    return false
}

export type TaskFeedbackItem = {
    kind: TaskFeedbackKind
    /** `ci:<sha>` etc.; see `TaskFeedbackStore`. */
    key: string
    text: string
}

/** Every key of a red round starts with this; `CI_LIMIT_KEY` too, so green clears both. */
export const CI_KEY_PREFIX = 'ci'
export const CI_ROUND_PREFIX = 'ci:'
export const CI_LIMIT_KEY = 'ci-limit'

/** What is wrong with this PR right now, one item per problem. */
export function feedbackFor(pull: TaskPullRequest): TaskFeedbackItem[] {
    if (pull.state !== 'open' || !pull.headSha) return []
    const sha = pull.headSha
    const commit = sha.slice(0, 7)
    const items: TaskFeedbackItem[] = []

    if (pull.checks === 'failing') {
        const failing = (pull.failingChecks ?? [])
            .map((check) => `- ${check.name}${check.url ? `: ${check.url}` : ''}`)
            .join('\n')
        items.push({
            kind: 'ci',
            key: `${CI_ROUND_PREFIX}${sha}`,
            text: [
                `CI failed on PR #${pull.number} at ${commit}.`,
                failing,
                'Read the failure (`gh run view --log-failed`, or the links above), fix it, and push. Do not ask first.'
            ].filter(Boolean).join('\n')
        })
    }
    if (pull.mergeState === 'dirty') {
        items.push({
            kind: 'conflict',
            key: `conflict:${sha}`,
            text: `PR #${pull.number} conflicts with ${pull.baseBranch}. Rebase onto origin/${pull.baseBranch}, resolve the conflicts, run the tests, and push.`
        })
    }
    if (pull.reviewDecision === 'changes_requested') {
        items.push({
            kind: 'review',
            key: `review:${sha}`,
            text: `A reviewer asked for changes on PR #${pull.number}. Read them with \`gh pr view ${pull.number} --comments\`, address each one, and push.`
        })
    }
    return items
}

/** One message for everything wrong at once: one turn for the agent, not three. */
export function feedbackMessage(items: readonly TaskFeedbackItem[]): string {
    return items.map((item) => item.text).join('\n\n')
}
