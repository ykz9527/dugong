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
})
