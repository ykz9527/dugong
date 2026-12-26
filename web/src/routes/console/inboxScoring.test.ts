import { describe, expect, it } from 'vitest'
import type { TaskPullRequest, TaskSummary } from '@hapi/protocol'
import { buildReviewInbox, filterReviewInbox } from './inboxScoring'

function makeTask(overrides: Partial<TaskSummary> = {}): TaskSummary {
    return {
        id: 't-1',
        namespace: 'default',
        title: 'Task',
        column: 'review',
        machineId: 'm1',
        workdir: '/home/kzz/dugong',
        isolation: 'worktree',
        worktreeName: null,
        baseRef: null,
        branch: null,
        worktreePath: null,
        spawn: { flavor: 'agy' },
        currentSessionId: 's-1',
        lastRunId: null,
        lastRunStatus: 'succeeded',
        lastError: null,
        pullRequest: null,
        archivedAt: null,
        createdAt: 1,
        updatedAt: 100,
        seq: 1,
        ...overrides
    }
}

function makePull(overrides: Partial<TaskPullRequest> = {}): TaskPullRequest {
    return {
        url: 'https://github.com/ykz9527/dugong/pull/70',
        number: 70,
        state: 'open',
        title: 'Fix bug',
        headBranch: 'fix/bug',
        baseBranch: 'main',
        isDraft: false,
        mergeable: true,
        checks: 'passing',
        mergeState: 'clean',
        checkedAt: 1,
        ...overrides
    }
}

describe('inboxScoring', () => {
    it('sorts highest-risk items first and excludes working/parked/done/archived cards', () => {
        const items = buildReviewInbox([
            makeTask({ id: 'working', column: 'running' }),
            makeTask({ id: 'parked', column: 'backlog' }),
            makeTask({ id: 'done', column: 'done' }),
            makeTask({ id: 'archived', column: 'review', archivedAt: 99 }),
            makeTask({
                id: 'mergeable-clean',
                pullRequest: makePull(),
                handoffSummary: { version: 1, evidenceCount: 2, questionCount: 0, decision: null },
                autoReviewSummary: { headSha: 'abc', outcome: 'ok', majors: 0, minors: 0, pending: false }
            }),
            makeTask({
                id: 'review-major',
                autoReviewSummary: { headSha: 'abc', outcome: 'ok', majors: 2, minors: 0, pending: false },
                handoffSummary: { version: 1, evidenceCount: 1, questionCount: 1, decision: null }
            }),
            makeTask({
                id: 'ci-red',
                pullRequest: makePull({ checks: 'failing', mergeState: 'unstable' })
            }),
            makeTask({
                id: 'perm-wait',
                column: 'running',
                currentSessionId: 's-perm'
            })
        ], (task) => (task.currentSessionId === 's-perm' ? 2 : 0))

        expect(items.map((item) => item.task.id)).toEqual([
            'perm-wait',
            'ci-red',
            'review-major',
            'mergeable-clean'
        ])
        expect(items[0].riskLevel).toBe('high')
        expect(items[1].riskLevel).toBe('high')
        expect(items[2].riskLevel).toBe('medium')
        expect(items[3].riskLevel).toBe('low')
        expect(items[3].batchAction).toBe('merge')
        expect(items[2].batchAction).toBeNull()
        expect(items[1].batchAction).toBeNull()
    })

    it('blocks batch-merge when a mergeable PR still has major auto-review findings', () => {
        const [item] = buildReviewInbox([
            makeTask({
                id: 'mergeable-with-major',
                pullRequest: makePull(),
                autoReviewSummary: { headSha: 'abc', outcome: 'ok', majors: 1, minors: 0, pending: false }
            })
        ], () => 0)

        expect(item.lane).toBe('mergeable')
        expect(item.riskLevel).toBe('medium')
        expect(item.batchAction).toBeNull()
        expect(item.canQuickMerge).toBe(true)
    })

    it('labels a conversation between rounds as waiting for a reply, not as missing evidence', () => {
        const conversation = { flavor: 'claude', kind: 'conversation' } as TaskSummary['spawn']
        const keys = buildReviewInbox([
            makeTask({ id: 'open', spawn: conversation }),
            makeTask({ id: 'settled', spawn: conversation, handoffSummary: { version: 1, evidenceCount: 0, questionCount: 0, decision: 'accepted' } })
        ], () => 0).map((item) => item.tags.map((tag) => tag.key))
        expect(keys).toEqual([['console.inbox.tag.awaitingReply'], ['console.inbox.tag.awaitingReply']])
    })

    it('marks evidenced non-PR review handoffs as batch-acceptable and filters cleanly', () => {
        const items = buildReviewInbox([
            makeTask({
                id: 'doc-ready',
                handoffSummary: { version: 1, evidenceCount: 1, questionCount: 0, decision: null }
            }),
            makeTask({
                id: 'doc-no-evidence',
                handoffSummary: { version: 1, evidenceCount: 0, questionCount: 0, decision: null }
            }),
            makeTask({
                id: 'pr-green',
                pullRequest: makePull()
            })
        ], () => 0)

        const ready = items.find((item) => item.task.id === 'doc-ready')
        const noEvidence = items.find((item) => item.task.id === 'doc-no-evidence')
        expect(ready?.riskLevel).toBe('low')
        expect(ready?.batchAction).toBe('accept')
        expect(noEvidence?.riskLevel).toBe('medium')
        expect(noEvidence?.batchAction).toBeNull()

        expect(filterReviewInbox(items, 'review').map((i) => i.task.id)).toEqual(['doc-no-evidence', 'doc-ready'])
        expect(filterReviewInbox(items, 'mergeable').map((i) => i.task.id)).toEqual(['pr-green'])
        expect(filterReviewInbox(items, 'high')).toEqual([])
    })

    it('ignores stale questions and evidence on rejected/decided handoffs until a new version is submitted', () => {
        const conversation = { flavor: 'claude', kind: 'conversation' } as TaskSummary['spawn']
        const items = buildReviewInbox([
            makeTask({
                id: 'conv-rejected',
                spawn: conversation,
                handoffSummary: { version: 4, evidenceCount: 2, questionCount: 2, decision: 'rejected' }
            }),
            makeTask({
                id: 'conv-accepted',
                spawn: conversation,
                handoffSummary: { version: 2, evidenceCount: 1, questionCount: 1, decision: 'accepted' }
            }),
            makeTask({
                id: 'task-rejected',
                handoffSummary: { version: 1, evidenceCount: 3, questionCount: 1, decision: 'rejected' }
            }),
            makeTask({
                id: 'pr-rejected',
                pullRequest: makePull(),
                handoffSummary: { version: 1, evidenceCount: 2, questionCount: 1, decision: 'rejected' }
            }),
            makeTask({
                id: 'conv-v5',
                spawn: conversation,
                handoffSummary: { version: 5, evidenceCount: 1, questionCount: 1, decision: null }
            })
        ], () => 0)

        const convRejected = items.find((i) => i.task.id === 'conv-rejected')!
        expect(convRejected.tags.map((tag) => tag.key)).toEqual(['console.inbox.tag.awaitingReply'])
        expect(convRejected.riskScore).toBe(50)
        expect(convRejected.riskLevel).toBe('medium')
        expect(convRejected.canQuickAccept).toBe(false)
        expect(convRejected.batchAction).toBeNull()

        const convAccepted = items.find((i) => i.task.id === 'conv-accepted')!
        expect(convAccepted.tags.map((tag) => tag.key)).toEqual(['console.inbox.tag.awaitingReply'])
        expect(convAccepted.riskScore).toBe(50)
        expect(convAccepted.canQuickAccept).toBe(false)

        const taskRejected = items.find((i) => i.task.id === 'task-rejected')!
        expect(taskRejected.tags.map((tag) => tag.key)).toEqual(['lanes.badge.noEvidence'])
        expect(taskRejected.riskScore).toBe(60)
        expect(taskRejected.riskLevel).toBe('medium')
        expect(taskRejected.canQuickAccept).toBe(false)
        expect(taskRejected.batchAction).toBeNull()

        const prRejected = items.find((i) => i.task.id === 'pr-rejected')!
        expect(prRejected.tags.map((tag) => tag.key)).toEqual(['lanes.note.mergeable'])
        expect(prRejected.riskScore).toBe(20)
        expect(prRejected.riskLevel).toBe('low')
        expect(prRejected.canQuickMerge).toBe(true)
        expect(prRejected.batchAction).toBe('merge')

        const convV5 = items.find((i) => i.task.id === 'conv-v5')!
        expect(convV5.tags.map((tag) => tag.key)).toEqual(['console.inbox.tag.questions', 'lanes.badge.evidence'])
        expect(convV5.riskScore).toBe(70)
        expect(convV5.canQuickAccept).toBe(true)
        expect(convV5.batchAction).toBeNull()

        // A plain review task with no handoff yet keeps canQuickAccept (non-batch),
        // while an awaiting-reply conversation with no handoff stays false.
        const noHandoffItems = buildReviewInbox([
            makeTask({ id: 'plain-no-handoff' }),
            makeTask({ id: 'conv-no-handoff', spawn: conversation })
        ], () => 0)
        const plainNoHandoff = noHandoffItems.find((i) => i.task.id === 'plain-no-handoff')!
        const convNoHandoff = noHandoffItems.find((i) => i.task.id === 'conv-no-handoff')!
        expect(plainNoHandoff.canQuickAccept).toBe(true)
        expect(plainNoHandoff.batchAction).toBeNull()
        expect(convNoHandoff.canQuickAccept).toBe(false)
        expect(convNoHandoff.batchAction).toBeNull()

        // Superseded handoffs also suppress stale questions, evidence badges, and quick-accept while preserving PR merge.
        const supersededItems = buildReviewInbox([
            makeTask({
                id: 'conv-superseded',
                spawn: conversation,
                handoffSummary: { version: 1, evidenceCount: 6, questionCount: 2, decision: 'superseded' }
            }),
            makeTask({
                id: 'task-superseded',
                handoffSummary: { version: 1, evidenceCount: 3, questionCount: 1, decision: 'superseded' }
            }),
            makeTask({
                id: 'pr-superseded',
                pullRequest: makePull(),
                handoffSummary: { version: 1, evidenceCount: 2, questionCount: 1, decision: 'superseded' }
            })
        ], () => 0)
        const convSup = supersededItems.find((i) => i.task.id === 'conv-superseded')!
        expect(convSup.tags.map((tag) => tag.key)).toEqual(['console.inbox.tag.awaitingReply'])
        expect(convSup.canQuickAccept).toBe(false)
        expect(convSup.batchAction).toBeNull()

        const taskSup = supersededItems.find((i) => i.task.id === 'task-superseded')!
        expect(taskSup.tags.map((tag) => tag.key)).toEqual(['lanes.badge.noEvidence'])
        expect(taskSup.canQuickAccept).toBe(false)
        expect(taskSup.batchAction).toBeNull()

        const prSup = supersededItems.find((i) => i.task.id === 'pr-superseded')!
        expect(prSup.tags.map((tag) => tag.key)).toEqual(['lanes.note.mergeable'])
        expect(prSup.canQuickMerge).toBe(true)
        expect(prSup.batchAction).toBe('merge')
    })
})
