import type { TaskProgress, TaskPullRequest, TaskSummary } from '@hapi/protocol'

/**
 * dugong 2.0 lanes (B2): the sidebar for a pilot user, grouped by what the
 * card needs instead of by column.
 *
 * Today `review` holds every card whose agent went quiet, so it is long and
 * says little. With the hub reading each card's PR and sending CI feedback back
 * to the agent (B1, B2), the PR says more than the column does:
 *
 *  - needs-you: blocked, a permission request, or a PR problem (red CI, a
 *    conflict, a change request) that the agent is not working on, either
 *    because the feedback could not reach it or because it gave up after
 *    five rounds;
 *  - in-review: settled `review` cards waiting on a person to review or accept;
 *  - working: actively running, or waiting on CI checks / cross-model
 *    automatic review (nothing for a person to do yet);
 *  - mergeable: open PR, CI green, nothing standing in the way;
 *  - parked: `ready` and `backlog` cards set aside for later (or sleeping
 *    between scheduled runs), kept out of `working` so active load stays clear;
 *  - done.
 *
 * Only shown for a workspace user in the pilot (`WorkspaceUser.pilot`);
 * everyone else keeps the column groups.
 */

export const TASK_LANES = ['needs-you', 'in-review', 'working', 'mergeable', 'parked', 'done'] as const
export type TaskLane = typeof TASK_LANES[number]

export type TaskLaneGroup = { lane: TaskLane; tasks: TaskSummary[] }

/** A short status beneath the title: what the card is doing about its PR or its self-reported progress. */
export type TaskLaneNote =
    | { key: string; red: boolean }
    | { text: string; percent?: number; red: false }

export function formatTaskProgress(progress: TaskProgress): string {
    return progress.percent != null
        ? `${progress.text} · ${progress.percent}%`
        : progress.text
}

/** A compact evidence pill shown beside pilot cards in review/mergeable lanes. */
export type TaskLaneBadge = { key: string; params?: Record<string, number> }

function openPull(task: TaskSummary): TaskPullRequest | null {
    return task.pullRequest?.state === 'open' ? task.pullRequest : null
}

function pullProblem(pull: TaskPullRequest): 'ci' | 'conflict' | 'review' | null {
    if (pull.checks === 'failing') return 'ci'
    if (pull.mergeState === 'dirty') return 'conflict'
    if (pull.reviewDecision === 'changes_requested') return 'review'
    return null
}

function isMergeable(pull: TaskPullRequest): boolean {
    if (pull.isDraft || pull.reviewDecision === 'changes_requested') return false
    if (pull.checks !== 'passing' && pull.checks !== 'none') return false
    return pull.mergeState === 'clean'
}

export function laneForTask(task: TaskSummary, pendingRequests: number): TaskLane {
    if (task.column === 'done') return 'done'
    if (task.column === 'blocked' || pendingRequests > 0) return 'needs-you'
    if (task.column === 'running') return 'working'
    if (task.column === 'ready' || task.column === 'backlog') return 'parked'
    const pull = openPull(task)
    if (pull && pullProblem(pull)) return 'needs-you'
    if (task.autoReviewSummary?.pending || pull?.checks === 'pending') return 'working'
    return pull && isMergeable(pull) ? 'mergeable' : 'in-review'
}

export function noteForTask(task: TaskSummary, lane: TaskLane): TaskLaneNote | null {
    if (lane === 'parked') return null
    const pull = openPull(task)
    const problem = pull ? pullProblem(pull) : null
    if (lane === 'working' && problem) return { key: `lanes.note.fixing.${problem}`, red: false }
    if (lane === 'needs-you' && problem) return { key: `lanes.note.problem.${problem}`, red: true }
    if (lane === 'needs-you' && task.column === 'blocked') return { key: 'console.inbox.tag.blocked', red: true }
    if (task.autoReviewSummary?.pending) return { key: 'lanes.note.autoReviewing', red: false }
    if (lane === 'working' && task.column === 'running' && task.progress?.text) {
        return {
            text: task.progress.text,
            ...(task.progress.percent != null ? { percent: task.progress.percent } : {}),
            red: false
        }
    }
    if (lane === 'working' && pull?.checks === 'pending') return { key: 'lanes.note.ciRunning', red: false }
    if (lane === 'mergeable') {
        const reviewedClean = task.autoReviewSummary?.outcome === 'ok' && task.autoReviewSummary.majors === 0
        return { key: reviewedClean ? 'lanes.note.mergeableReviewed' : 'lanes.note.mergeable', red: false }
    }
    if (lane === 'in-review' && task.handoffSummary && task.handoffSummary.decision === null) {
        return { key: 'lanes.note.awaitingAccept', red: false }
    }
    return null
}

/** Pilot attention count: non-archived tasks waiting on a human (`needs-you` or `in-review`). */
export function countPilotAttentionTasks(
    tasks: TaskSummary[],
    pendingFor: (task: TaskSummary) => number
): number {
    let count = 0
    for (const task of tasks) {
        if (task.archivedAt !== null) continue
        const lane = laneForTask(task, pendingFor(task))
        if (lane === 'needs-you' || lane === 'in-review') count += 1
    }
    return count
}

export function badgeForTask(task: TaskSummary, lane: TaskLane): TaskLaneBadge | null {
    if (lane !== 'in-review' && lane !== 'mergeable') return null
    const handoff = task.handoffSummary
    if (!handoff) return null
    // Settled or rejected rounds must not carry a stale evidence badge onto the
    // next turn; keep an accepted handoff's badge only while its open PR is
    // still waiting to merge.
    if (handoff.decision === 'rejected' || handoff.decision === 'merged') return null
    if (lane === 'in-review' && handoff.decision === 'accepted') return null
    return handoff.evidenceCount > 0
        ? { key: 'lanes.badge.evidence', params: { n: handoff.evidenceCount } }
        : { key: 'lanes.badge.noEvidence' }
}

/** Lanes in `TASK_LANES` order, newest first inside each, empty lanes and archived cards left out. */
export function groupTasksIntoLanes(tasks: TaskSummary[], pendingFor: (task: TaskSummary) => number): TaskLaneGroup[] {
    const byLane = new Map<TaskLane, TaskSummary[]>(TASK_LANES.map((lane) => [lane, []]))
    for (const task of tasks) {
        if (task.archivedAt !== null) continue
        byLane.get(laneForTask(task, pendingFor(task)))?.push(task)
    }
    return TASK_LANES
        .map((lane) => ({ lane, tasks: (byLane.get(lane) ?? []).sort((a, b) => b.updatedAt - a.updatedAt) }))
        .filter((group) => group.tasks.length > 0)
}
