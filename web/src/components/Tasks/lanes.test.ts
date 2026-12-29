import { describe, expect, it } from 'vitest'
import { CREATABLE_AGENT_FLAVORS, type TaskPullRequest, type TaskSummary } from '@hapi/protocol'
import {
    SIDEBAR_TASK_LANES,
    TASK_LANES,
    badgeForTask,
    countPilotAttentionTasks,
    formatTaskProgress,
    groupTasksIntoLanes,
    laneForTask,
    noteForTask
} from './lanes'

function task(overrides: Partial<TaskSummary> = {}): TaskSummary {
    return {
        id: 't', namespace: 'default', title: 't', column: 'review', machineId: 'm', workdir: '/srv',
        isolation: 'worktree', worktreeName: null, baseRef: null, branch: null, worktreePath: null,
        spawn: { flavor: 'codex' }, currentSessionId: null, lastRunId: null, lastRunStatus: null,
        lastError: null, pullRequest: null, archivedAt: null, createdAt: 1, updatedAt: 1, seq: 0,
        ...overrides
    }
}

const pull = (overrides: Partial<TaskPullRequest> = {}): TaskPullRequest => ({
    url: 'https://github.com/a/b/pull/1', number: 1, state: 'open', title: 'x', headBranch: 'h', baseBranch: 'main',
    isDraft: false, mergeable: true, checks: 'passing', checkedAt: 1, mergeState: 'clean', ...overrides
})

describe('lanes', () => {
    it('puts a PR problem the agent is not working on in front of the person', () => {
        const red = task({ pullRequest: pull({ checks: 'failing', mergeState: 'unstable' }) })
        expect(laneForTask(red, 0)).toBe('needs-you')
        expect(noteForTask(red, 'needs-you')).toEqual({ key: 'lanes.note.problem.ci', red: true })

        // Once the feedback reaches the agent the card is running again: its work, not yours.
        const fixing = { ...red, column: 'running' as const }
        expect(laneForTask(fixing, 0)).toBe('working')
        expect(noteForTask(fixing, 'working')).toEqual({ key: 'lanes.note.fixing.ci', red: false })
    })

    it('tells a mergeable PR apart from working checks and settled review cards', () => {
        expect(laneForTask(task({ pullRequest: pull() }), 0)).toBe('mergeable')
        const pendingCi = task({ pullRequest: pull({ checks: 'pending', mergeState: 'unknown' }) })
        expect(laneForTask(pendingCi, 0)).toBe('working')
        expect(noteForTask(pendingCi, 'working')).toEqual({ key: 'lanes.note.ciRunning', red: false })
        expect(laneForTask(task({ pullRequest: pull({ checks: 'passing', mergeState: 'blocked' }) }), 0)).toBe('in-review')
        expect(laneForTask(task({ pullRequest: pull({ reviewDecision: 'changes_requested', mergeState: 'blocked' }) }), 0)).toBe('needs-you')
        expect(laneForTask(task({ pullRequest: pull({ state: 'merged' }) }), 0)).toBe('in-review')
        expect(laneForTask(task(), 0)).toBe('in-review')
    })

    it('keeps blocked cards and permission requests at the top, and separates parked cards from working', () => {
        expect(laneForTask(task({ column: 'blocked' }), 0)).toBe('needs-you')
        expect(laneForTask(task({ column: 'running' }), 2)).toBe('needs-you')
        expect(laneForTask(task({ column: 'ready' }), 1)).toBe('needs-you')
        expect(laneForTask(task({ column: 'ready' }), 0)).toBe('parked')
        expect(laneForTask(task({ column: 'backlog' }), 0)).toBe('parked')
        expect(noteForTask(task({ column: 'ready' }), 'parked')).toBeNull()
        expect(noteForTask(task({ column: 'backlog' }), 'parked')).toBeNull()

        const groups = groupTasksIntoLanes([
            task({ id: 'done', column: 'done' }),
            task({ id: 'later', column: 'backlog' }),
            task({ id: 'ready', column: 'ready' }),
            task({ id: 'run', column: 'running' }),
            task({ id: 'merge', pullRequest: pull() }),
            task({ id: 'block', column: 'blocked' }),
            task({ id: 'gone', archivedAt: 5 })
        ], () => 0)
        expect(groups.map((group) => [group.lane, group.tasks.map((t) => t.id)])).toEqual([
            ['needs-you', ['block']],
            ['in-review', ['merge']],
            ['working', ['run']],
            ['parked', ['later', 'ready']],
            ['done', ['done']]
        ])
    })

    it('folds mergeable PRs to the top of in-review without emitting a standalone mergeable sidebar lane', () => {
        expect(TASK_LANES).toContain('mergeable')
        expect(SIDEBAR_TASK_LANES).toEqual(['needs-you', 'in-review', 'working', 'parked', 'done'])

        const defaultFlavor = CREATABLE_AGENT_FLAVORS[0]
        const mergeOld = task({ id: 'merge-old', spawn: { flavor: defaultFlavor }, pullRequest: pull(), updatedAt: 10 })
        const mergeNew = task({ id: 'merge-new', spawn: { flavor: defaultFlavor }, pullRequest: pull(), updatedAt: 30 })
        const reviewOld = task({ id: 'review-old', spawn: { flavor: defaultFlavor }, updatedAt: 50 })
        const reviewNew = task({ id: 'review-new', spawn: { flavor: defaultFlavor }, updatedAt: 100 })
        const archivedMerge = task({ id: 'merge-archived', spawn: { flavor: defaultFlavor }, pullRequest: pull(), updatedAt: 200, archivedAt: 200 })

        expect(laneForTask(mergeOld, 0)).toBe('mergeable')
        expect(laneForTask(mergeNew, 0)).toBe('mergeable')
        expect(laneForTask(reviewNew, 0)).toBe('in-review')

        const groups = groupTasksIntoLanes([reviewOld, mergeOld, reviewNew, mergeNew, archivedMerge], () => 0)
        expect(groups.map((group) => [group.lane, group.tasks.map((t) => t.id)])).toEqual([
            ['in-review', ['merge-new', 'merge-old', 'review-new', 'review-old']]
        ])
    })

    it('counts pilot attention tasks from needs-you, in-review, and mergeable lanes', () => {
        const items = [
            task({ id: 'perm', column: 'running', currentSessionId: 's-perm' }),
            task({ id: 'review-settled', column: 'review' }),
            task({ id: 'review-ci-pending', column: 'review', pullRequest: pull({ checks: 'pending', mergeState: 'unknown' }) }),
            task({ id: 'mergeable', column: 'review', pullRequest: pull() }),
            task({ id: 'parked', column: 'backlog' }),
            task({ id: 'archived-blocked', column: 'blocked', archivedAt: 100 })
        ]
        const pending = new Map([['s-perm', 1]])
        expect(countPilotAttentionTasks(items, (t) => (t.currentSessionId ? pending.get(t.currentSessionId) ?? 0 : 0))).toBe(3)
    })

    it('surfaces auto-reviewing, awaiting-accept, mergeable-reviewed notes and evidence badges', () => {
        const reviewing = task({
            autoReviewSummary: { headSha: null, outcome: null, majors: 0, minors: 0, pending: true }
        })
        expect(laneForTask(reviewing, 0)).toBe('working')
        expect(noteForTask(reviewing, 'working')).toEqual({ key: 'lanes.note.autoReviewing', red: false })

        // A PR problem still escalates to needs-you even while an auto-review is pending.
        const redAndReviewing = task({
            pullRequest: pull({ checks: 'failing', mergeState: 'unstable' }),
            autoReviewSummary: { headSha: null, outcome: null, majors: 0, minors: 0, pending: true }
        })
        expect(laneForTask(redAndReviewing, 0)).toBe('needs-you')

        const withHandoff = task({
            handoffSummary: { version: 2, evidenceCount: 3, questionCount: 1, decision: null }
        })
        expect(noteForTask(withHandoff, 'in-review')).toEqual({ key: 'lanes.note.awaitingAccept', red: false })
        expect(badgeForTask(withHandoff, 'in-review')).toEqual({ key: 'lanes.badge.evidence', params: { n: 3 } })

        const noEvidence = task({
            handoffSummary: { version: 1, evidenceCount: 0, questionCount: 0, decision: null }
        })
        expect(badgeForTask(noEvidence, 'in-review')).toEqual({ key: 'lanes.badge.noEvidence' })

        const mergeableReviewed = task({
            pullRequest: pull(),
            autoReviewSummary: { headSha: 'abc', outcome: 'ok', majors: 0, minors: 1, pending: false }
        })
        expect(noteForTask(mergeableReviewed, 'mergeable')).toEqual({ key: 'lanes.note.mergeableReviewed', red: false })
        expect(badgeForTask(task({ column: 'running', handoffSummary: { version: 1, evidenceCount: 2, questionCount: 0, decision: null } }), 'working')).toBeNull()
    })

    it('renders agent self-reported progress in the working lane for running cards', () => {
        const withPct = { text: 'Writing unit tests', percent: 60, updatedAt: 10 }
        const textOnly = { text: 'Reproducing issue', updatedAt: 10 }
        expect(formatTaskProgress(withPct)).toBe('Writing unit tests · 60%')
        expect(formatTaskProgress(textOnly)).toBe('Reproducing issue')

        const running = task({ column: 'running', progress: withPct })
        expect(noteForTask(running, 'working')).toEqual({ text: 'Writing unit tests', percent: 60, red: false })

        const runningTextOnly = task({ column: 'running', progress: textOnly })
        expect(noteForTask(runningTextOnly, 'working')).toEqual({ text: 'Reproducing issue', red: false })

        // PR problems still explain why a working card is running when CI is red.
        const fixingCi = task({ column: 'running', pullRequest: pull({ checks: 'failing', mergeState: 'unstable' }), progress: withPct })
        expect(noteForTask(fixingCi, 'working')).toEqual({ key: 'lanes.note.fixing.ci', red: false })

        // Non-running cards waiting on CI show CI running rather than stale progress.
        const waitingCi = task({ column: 'review', pullRequest: pull({ checks: 'pending', mergeState: 'unknown' }), progress: withPct })
        expect(noteForTask(waitingCi, 'working')).toEqual({ key: 'lanes.note.ciRunning', red: false })

        // Blocked cards with no PR problem explain why they are in needs-you.
        const blocked = task({ column: 'blocked' })
        expect(noteForTask(blocked, 'needs-you')).toEqual({ key: 'console.inbox.tag.blocked', red: true })
    })

    it('routes conversation cards through standard working / review / mergeable lanes and hides settled handoff badges', () => {
        const settledConv = task({
            id: 'conv-merged',
            column: 'review',
            spawn: { flavor: 'agy', kind: 'conversation' },
            pullRequest: pull({ state: 'merged' }),
            handoffSummary: { version: 1, evidenceCount: 2, questionCount: 0, decision: 'merged' }
        })
        const workingConv = task({ id: 'conv-working', column: 'running', spawn: { flavor: 'agy', kind: 'conversation' } })
        const mergeableConv = task({
            id: 'conv-pr',
            column: 'review',
            spawn: { flavor: 'agy', kind: 'conversation' },
            pullRequest: pull()
        })

        expect(laneForTask(settledConv, 0)).toBe('in-review')
        expect(badgeForTask(settledConv, 'in-review')).toBeNull()
        expect(noteForTask(settledConv, 'in-review')).toBeNull()
        expect(laneForTask(workingConv, 0)).toBe('working')
        expect(laneForTask(mergeableConv, 0)).toBe('mergeable')
        expect(countPilotAttentionTasks([settledConv, workingConv, mergeableConv], () => 0)).toBe(2)

        const groups = groupTasksIntoLanes([workingConv, settledConv, mergeableConv], () => 0)
        expect(groups.map((group) => [group.lane, group.tasks.map((item) => item.id)])).toEqual([
            ['in-review', ['conv-pr', 'conv-merged']],
            ['working', ['conv-working']]
        ])
    })

    it('hides stale awaiting-accept notes and evidence badges for rejected handoffs and restores them on new versions', () => {
        const rejectedInReview = task({
            id: 'rejected-conv',
            column: 'review',
            spawn: { flavor: 'codex', kind: 'conversation' },
            handoffSummary: { version: 4, evidenceCount: 2, questionCount: 1, decision: 'rejected' }
        })
        const rejectedMergeable = task({
            id: 'rejected-pr',
            column: 'review',
            pullRequest: pull(),
            handoffSummary: { version: 2, evidenceCount: 3, questionCount: 1, decision: 'rejected' }
        })
        const acceptedMergeable = task({
            id: 'accepted-pr',
            column: 'review',
            pullRequest: pull(),
            handoffSummary: { version: 2, evidenceCount: 2, questionCount: 0, decision: 'accepted' }
        })
        const freshV5 = task({
            id: 'fresh-conv',
            column: 'review',
            spawn: { flavor: 'codex', kind: 'conversation' },
            handoffSummary: { version: 5, evidenceCount: 1, questionCount: 0, decision: null }
        })

        expect(noteForTask(rejectedInReview, 'in-review')).toBeNull()
        expect(badgeForTask(rejectedInReview, 'in-review')).toBeNull()
        expect(badgeForTask(rejectedMergeable, 'mergeable')).toBeNull()
        expect(badgeForTask(acceptedMergeable, 'mergeable')).toEqual({ key: 'lanes.badge.evidence', params: { n: 2 } })
        expect(noteForTask(freshV5, 'in-review')).toEqual({ key: 'lanes.note.awaitingAccept', red: false })
        expect(badgeForTask(freshV5, 'in-review')).toEqual({ key: 'lanes.badge.evidence', params: { n: 1 } })

        const supersededInReview = task({
            id: 'superseded-conv',
            column: 'review',
            spawn: { flavor: 'claude', kind: 'conversation' },
            handoffSummary: { version: 1, evidenceCount: 6, questionCount: 2, decision: 'superseded' }
        })
        const supersededMergeable = task({
            id: 'superseded-pr',
            column: 'review',
            pullRequest: pull(),
            handoffSummary: { version: 1, evidenceCount: 3, questionCount: 1, decision: 'superseded' }
        })
        expect(noteForTask(supersededInReview, 'in-review')).toBeNull()
        expect(badgeForTask(supersededInReview, 'in-review')).toBeNull()
        expect(badgeForTask(supersededMergeable, 'mergeable')).toBeNull()
    })

    it('places plain review cards without handoff or PR into in-review and counts them as needing attention', () => {
        const plainReview = task({
            id: 'plain-review',
            column: 'review',
            pullRequest: null,
            handoffSummary: null,
            autoReviewSummary: null
        })
        expect(laneForTask(plainReview, 0)).toBe('in-review')
        expect(noteForTask(plainReview, 'in-review')).toBeNull()
        expect(badgeForTask(plainReview, 'in-review')).toBeNull()
        expect(countPilotAttentionTasks([plainReview], () => 0)).toBe(1)
    })
})
