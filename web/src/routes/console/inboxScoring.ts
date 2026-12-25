import { getTaskKind, type TaskPullRequest, type TaskSummary } from '@hapi/protocol'
import { laneForTask, type TaskLane } from '@/components/Tasks/lanes'

/**
 * dugong 2.0 F13 Review Inbox risk scoring and filtering
 * (`docs/dugong-2.0/factory-gap-analysis.md` §2 F13, D7).
 *
 * Collects every non-archived pilot task waiting on a human (`needs-you`,
 * `in-review`, `mergeable`), ranks highest risk first, and marks genuinely
 * low-risk cards eligible for batch merge or batch accept.
 */

export type InboxRiskLevel = 'high' | 'medium' | 'low'
export type InboxFilter = 'all' | 'high' | 'review' | 'mergeable'
export type InboxBatchAction = 'merge' | 'accept'

export type InboxTag = {
    key: string
    params?: Record<string, number>
    red?: boolean
}

export type InboxItem = {
    task: TaskSummary
    lane: Extract<TaskLane, 'needs-you' | 'in-review' | 'mergeable'>
    riskLevel: InboxRiskLevel
    riskScore: number
    tags: InboxTag[]
    repoName: string
    openPull: TaskPullRequest | null
    /** Non-null only for low-risk cards safe to select for batch processing. */
    batchAction: InboxBatchAction | null
    canQuickMerge: boolean
    canQuickAccept: boolean
}

export function repoBasename(workdir: string): string {
    const trimmed = workdir.replace(/\/+$/, '')
    const idx = trimmed.lastIndexOf('/')
    return idx >= 0 ? trimmed.slice(idx + 1) : trimmed
}

function isInboxLane(lane: TaskLane): lane is InboxItem['lane'] {
    return lane === 'needs-you' || lane === 'in-review' || lane === 'mergeable'
}

export function scoreInboxTask(task: TaskSummary, pendingRequests: number): InboxItem | null {
    if (task.archivedAt !== null) return null
    const lane = laneForTask(task, pendingRequests)
    if (!isInboxLane(lane)) return null

    const openPull = task.pullRequest?.state === 'open' ? task.pullRequest : null
    const autoReview = task.autoReviewSummary ?? null
    const handoff = task.handoffSummary ?? null
    const pendingHandoff = handoff?.decision === null ? handoff : null
    const activeEvidenceHandoff = pendingHandoff
        ?? (lane === 'mergeable' && handoff?.decision === 'accepted' ? handoff : null)
    const tags: InboxTag[] = []
    let score = 0

    if (lane === 'needs-you') {
        score += 100
        if (pendingRequests > 0) {
            score += 40
            tags.push({ key: 'console.inbox.tag.permission', params: { n: pendingRequests }, red: true })
        }
        if (task.column === 'blocked') {
            score += 35
            tags.push({ key: 'console.inbox.tag.blocked', red: true })
        }
        if (openPull?.checks === 'failing') {
            score += 30
            tags.push({ key: 'lanes.note.problem.ci', red: true })
        }
        if (openPull?.mergeState === 'dirty') {
            score += 25
            tags.push({ key: 'lanes.note.problem.conflict', red: true })
        }
        if (openPull?.reviewDecision === 'changes_requested') {
            score += 20
            tags.push({ key: 'lanes.note.problem.review', red: true })
        }
    } else if (lane === 'in-review') {
        score += 50
    } else {
        score += 20
    }

    const majors = autoReview?.majors ?? 0
    const reviewFailed = autoReview?.outcome === 'failed'
    const reviewClean = autoReview?.outcome === 'ok' && majors === 0
    const openQuestions = pendingHandoff?.questionCount ?? 0
    const evidenceCount = activeEvidenceHandoff?.evidenceCount ?? 0

    if (majors > 0) {
        score += 25
        tags.push({ key: 'console.inbox.tag.majorReview', params: { n: majors }, red: true })
    } else if (reviewFailed) {
        score += 15
        tags.push({ key: 'console.inbox.tag.reviewFailed', red: true })
    }

    if (openQuestions > 0) {
        score += 20
        tags.push({ key: 'console.inbox.tag.questions', params: { n: openQuestions }, red: true })
    }

    if (lane === 'mergeable') {
        tags.push({ key: reviewClean ? 'lanes.note.mergeableReviewed' : 'lanes.note.mergeable' })
    }

    // A conversation card has nothing to show evidence for until it hands work
    // over; between rounds it is simply waiting for the next message.
    const awaitingReply = lane === 'in-review'
        && getTaskKind(task) === 'conversation'
        && !pendingHandoff
    if (awaitingReply) {
        tags.push({ key: 'console.inbox.tag.awaitingReply' })
    } else if (activeEvidenceHandoff) {
        if (evidenceCount > 0) {
            tags.push({ key: 'lanes.badge.evidence', params: { n: evidenceCount } })
        } else {
            score += 10
            tags.push({ key: 'lanes.badge.noEvidence' })
        }
    } else if (lane === 'in-review') {
        score += 10
        tags.push({ key: 'lanes.badge.noEvidence' })
    }

    const hasSevereIssue = lane === 'needs-you' || majors > 0 || openQuestions > 0
    const riskLevel: InboxRiskLevel = lane === 'needs-you'
        ? 'high'
        : (lane === 'mergeable' && !hasSevereIssue && !reviewFailed)
            ? 'low'
            : (lane === 'in-review' && !hasSevereIssue && !reviewFailed && evidenceCount > 0 && !openPull)
                ? 'low'
                : 'medium'

    const canQuickMerge = Boolean(
        lane === 'mergeable'
        && openPull
        && !openPull.isDraft
        && task.column === 'review'
    )
    const canQuickAccept = Boolean(
        !openPull
        && task.column === 'review'
        && lane === 'in-review'
        && !awaitingReply
        && handoff?.decision == null
    )

    const batchAction: InboxBatchAction | null = riskLevel === 'low'
        ? (canQuickMerge ? 'merge' : canQuickAccept && pendingHandoff ? 'accept' : null)
        : null

    return {
        task,
        lane,
        riskLevel,
        riskScore: score,
        tags,
        repoName: repoBasename(task.workdir),
        openPull,
        batchAction,
        canQuickMerge,
        canQuickAccept
    }
}

export function buildReviewInbox(
    tasks: readonly TaskSummary[],
    pendingFor: (task: TaskSummary) => number
): InboxItem[] {
    const items: InboxItem[] = []
    for (const task of tasks) {
        const item = scoreInboxTask(task, pendingFor(task))
        if (item) items.push(item)
    }
    return items.sort((a, b) => {
        if (b.riskScore !== a.riskScore) return b.riskScore - a.riskScore
        return b.task.updatedAt - a.task.updatedAt
    })
}

export function filterReviewInbox(items: readonly InboxItem[], filter: InboxFilter): InboxItem[] {
    if (filter === 'all') return [...items]
    if (filter === 'high') return items.filter((item) => item.riskLevel === 'high')
    if (filter === 'review') return items.filter((item) => item.lane === 'in-review')
    return items.filter((item) => item.lane === 'mergeable')
}
