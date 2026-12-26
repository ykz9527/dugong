import { describe, expect, it } from 'bun:test'
import { TrustSummaryResponseSchema, type TaskPullRequest } from '@hapi/protocol'
import { Store } from '../store'
import { computeTrustSummary, TrustSessionTurnCache } from './metrics'

const DAY_MS = 86_400_000

function userMsg(text: string, meta?: Record<string, unknown>) {
    return {
        role: 'user',
        content: { type: 'text', text },
        ...(meta ? { meta } : {})
    }
}

function agentMsg(text: string) {
    return {
        role: 'agent',
        content: { type: 'text', text }
    }
}

describe('computeTrustSummary', () => {
    it('returns zeroed metrics and null rates when the user owns no tasks', async () => {
        const store = new Store(':memory:')
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const now = Date.now()

        const summary = await computeTrustSummary(store, user, '30d', { now, yieldToEventLoop: false })
        expect(TrustSummaryResponseSchema.safeParse(summary).success).toBe(true)
        expect(summary.overview).toEqual({ tasksTotal: 0, tasksDone: 0, tasksWithPr: 0, prsMerged: 0 })
        expect(summary.handoffs).toEqual({
            total: 0,
            withEvidence: 0,
            accepted: 0,
            merged: 0,
            rejected: 0,
            pending: 0,
            acceptanceRate: null,
            evidenceRate: null
        })
        expect(summary.autoReviews.cleanRate).toBeNull()
        expect(summary.automation).toEqual({
            reworkTotal: 0,
            ci: 0,
            conflict: 0,
            review: 0,
            autoreview: 0,
            escalatedTasks: 0
        })
        expect(summary.interventions).toEqual({
            tasksMeasured: 0,
            totalHumanFollowups: 0,
            avgPerTask: null,
            medianPerTask: null
        })
        expect(summary.byRepo).toEqual([])
    })

    it('aggregates handoffs, auto-reviews, ast-grep rules, automation rework, interventions, and repo breakdown', async () => {
        const store = new Store(':memory:')
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const other = store.workspaceUsers.create({ namespace: 'default', name: 'other', paths: ['/home/other'] })
        void other

        const baseNow = Date.now()

        // Task 1 (repo A): merged PR, 2 handoffs (v1 rejected w/o evidence, v2 merged w/ evidence),
        // 2 auto-reviews (sha1 had 1 major ast-grep finding + 1 minor, sha2 clean),
        // 1 CI automation message + 1 autoreview automation message, 3 human messages (= 2 followups) + 1 huge compressed human msg (= 3 followups).
        const s1 = store.sessions.getOrCreateSession('s1', { path: '/home/kzz/alpha/app' }, {}, 'default')
        const t1 = store.tasks.create({
            namespace: 'default',
            title: 'Task 1',
            prompt: 'Build alpha',
            workdir: '/home/kzz/alpha/app',
            spawn: { flavor: 'claude' },
            column: 'done'
        })
        store.tasks.startRun({ taskId: t1.id, namespace: 'default', origin: 'user', sessionId: s1.id, column: 'done' })
        const pr1: TaskPullRequest = {
            number: 11,
            url: 'https://github.com/org/alpha/pull/11',
            title: 'Alpha PR',
            state: 'merged',
            isDraft: false,
            mergeable: true,
            headBranch: 'feat/1',
            baseBranch: 'main',
            headSha: 'sha2',
            checks: 'passing',
            reviewDecision: 'approved',
            checkedAt: baseNow
        }
        store.tasks.setPullRequest(t1.id, 'default', pr1)
        const h1 = store.taskHandoffs.create({
            taskId: t1.id,
            changes: ['first pass'],
            checks: [],
            evidence: [],
            createdAt: baseNow - 2 * DAY_MS
        })
        store.taskHandoffs.decide(h1.id, 'rejected', 'Add screenshot', baseNow - 2 * DAY_MS + 1000)
        const h2 = store.taskHandoffs.create({
            taskId: t1.id,
            changes: ['fixed pass'],
            checks: [{ text: 'tests pass', status: 'pass' }],
            evidence: [{ kind: 'test', label: 'bun test', summary: 'ok', passed: true }],
            createdAt: baseNow - DAY_MS
        })
        store.taskHandoffs.decide(h2.id, 'merged', null, baseNow - DAY_MS + 1000)

        store.taskAutoReviews.record({
            taskId: t1.id,
            headSha: 'sha1',
            prNumber: 11,
            model: 'gemini-4-neon-medium',
            outcome: 'ok',
            summary: 'One rule violation.',
            findings: [
                { severity: 'major', file: 'web/a.tsx', line: 10, title: 'Raw color', detail: 'Use token. [ast-grep: web-no-hardcoded-color-class]' },
                { severity: 'minor', file: 'web/a.tsx', line: 20, title: 'Naming', detail: 'Clarify prop name.' }
            ],
            error: null,
            createdAt: baseNow - 2 * DAY_MS
        })
        store.taskAutoReviews.record({
            taskId: t1.id,
            headSha: 'sha2',
            prNumber: 11,
            model: 'gemini-4-neon-medium',
            outcome: 'ok',
            summary: 'Clean.',
            findings: [],
            error: null,
            createdAt: baseNow - DAY_MS
        })

        // Session 1 messages: opening prompt + 2 short human followups + 1 >300-char compressed human followup
        // + 2 automation messages (excluded from human followups, counted in automation rework even after task_feedback cleared!)
        // + 1 queued (uninvoked) user message (excluded) + agent messages (excluded)
        store.messages.addMessage(s1.id, userMsg('Initial task prompt'), undefined, null, baseNow - 2 * DAY_MS)
        store.messages.addMessage(s1.id, agentMsg('Working on it'), undefined, null, baseNow - 2 * DAY_MS + 10)
        store.messages.addMessage(s1.id, userMsg('CI failed on PR #11', { sentFrom: 'automation', automation: 'ci' }), undefined, null, baseNow - 2 * DAY_MS + 20)
        store.messages.addMessage(s1.id, userMsg('Auto-review major', { sentFrom: 'automation', automation: 'autoreview' }), undefined, null, baseNow - 2 * DAY_MS + 30)
        store.messages.addMessage(s1.id, userMsg('Please also check mobile layout'), undefined, null, baseNow - DAY_MS)
        store.messages.addMessage(s1.id, userMsg('Looks good'), undefined, null, baseNow - DAY_MS + 10)
        store.messages.addMessage(s1.id, userMsg('Detailed compressed followup: ' + 'x'.repeat(320)), undefined, null, baseNow - DAY_MS + 20)
        // Queued message (localId present → invokedAt is null until invoked)
        store.messages.addMessage(s1.id, userMsg('Still queued, not sent yet'), 'queued-local-1', null, baseNow - DAY_MS + 30)

        // Task 2 (repo B with same basename "app" to test basename disambiguation):
        // open PR, accepted handoff w/ evidence, failed auto-review, ci-limit escalation, 1 human message (= 0 followups)
        const s2 = store.sessions.getOrCreateSession('s2', { path: '/home/kzz/beta/app' }, {}, 'default')
        const t2 = store.tasks.create({
            namespace: 'default',
            title: 'Task 2',
            prompt: 'Build beta',
            workdir: '/home/kzz/beta/app',
            spawn: { flavor: 'codex' },
            column: 'blocked'
        })
        store.tasks.startRun({ taskId: t2.id, namespace: 'default', origin: 'user', sessionId: s2.id, column: 'blocked' })
        const pr2: TaskPullRequest = {
            number: 5,
            url: 'https://github.com/org/beta/pull/5',
            title: 'Beta PR',
            state: 'open',
            isDraft: false,
            mergeable: false,
            headBranch: 'feat/2',
            baseBranch: 'main',
            headSha: 'sha3',
            checks: 'failing',
            reviewDecision: 'none',
            checkedAt: baseNow
        }
        store.tasks.setPullRequest(t2.id, 'default', pr2)
        const h3 = store.taskHandoffs.create({
            taskId: t2.id,
            changes: ['beta change'],
            checks: [],
            evidence: [{ kind: 'screenshot', label: 'home', assetId: 'img-1' }],
            createdAt: baseNow - DAY_MS
        })
        store.taskHandoffs.decide(h3.id, 'accepted', null, baseNow - DAY_MS + 500)
        store.taskAutoReviews.record({
            taskId: t2.id,
            headSha: 'sha3',
            prNumber: 5,
            model: 'gemini-4-carbon-low',
            outcome: 'failed',
            summary: null,
            findings: [],
            error: 'unusable answer',
            createdAt: baseNow - DAY_MS
        })
        store.taskFeedback.record(t2.id, 'conflict:sha3', baseNow - DAY_MS)
        store.taskFeedback.record(t2.id, 'ci-limit', baseNow - DAY_MS)
        store.messages.addMessage(s2.id, userMsg('One-shot prompt'), undefined, null, baseNow - DAY_MS)

        // Task 3 (scheduled task): its session must NOT pollute human intervention stats
        const sSched = store.sessions.getOrCreateSession('s-sched', { path: '/home/kzz/alpha/app' }, {}, 'default')
        const t3 = store.tasks.create({
            namespace: 'default',
            title: 'Nightly cron',
            prompt: 'Run nightly',
            workdir: '/home/kzz/alpha/app',
            spawn: { flavor: 'claude' },
            column: 'done'
        })
        store.tasks.startRun({ taskId: t3.id, namespace: 'default', origin: 'scheduled', sessionId: sSched.id, column: 'done' })
        for (let i = 0; i < 10; i += 1) {
            store.messages.addMessage(sSched.id, userMsg(`Scheduled tick ${i}`), undefined, null, baseNow - DAY_MS + i)
        }

        // Task 4 (belongs to another workspace user): must be excluded completely
        const tOther = store.tasks.create({
            namespace: 'default',
            title: 'Other user task',
            prompt: 'Hidden',
            workdir: '/home/other/repo',
            spawn: { flavor: 'claude' },
            column: 'done'
        })
        store.taskHandoffs.create({
            taskId: tOther.id,
            changes: ['other'],
            checks: [],
            evidence: [],
            createdAt: baseNow - DAY_MS
        })

        const summary = await computeTrustSummary(store, user, '7d', { now: baseNow, yieldToEventLoop: false })
        expect(TrustSummaryResponseSchema.safeParse(summary).success).toBe(true)

        expect(summary.overview).toEqual({
            tasksTotal: 3,
            tasksDone: 2,
            tasksWithPr: 2,
            prsMerged: 1
        })
        expect(summary.handoffs).toEqual({
            total: 3,
            withEvidence: 2,
            accepted: 1,
            merged: 1,
            rejected: 1,
            pending: 0,
            acceptanceRate: 0.6667,
            evidenceRate: 0.6667
        })
        expect(summary.autoReviews).toEqual({
            total: 3,
            ok: 2,
            failed: 1,
            clean: 1,
            withMajor: 1,
            cleanRate: 0.5,
            majorFindings: 1,
            minorFindings: 1,
            ruleFindings: 1
        })
        expect(summary.automation).toEqual({
            reworkTotal: 3,
            ci: 1,
            conflict: 1,
            review: 0,
            autoreview: 1,
            escalatedTasks: 1
        })
        // Task 1: 4 human messages -> 3 followups. Task 2: 1 human message -> 0 followups. Task 3: scheduled -> excluded.
        expect(summary.interventions).toEqual({
            tasksMeasured: 2,
            totalHumanFollowups: 3,
            avgPerTask: 1.5,
            medianPerTask: 1.5
        })

        // Per-repo breakdown: alpha/app (2 tasks) then beta/app (1 task), basenames disambiguated!
        expect(summary.byRepo).toEqual([
            {
                workdir: '/home/kzz/alpha/app',
                name: 'alpha/app',
                tasksTotal: 2,
                prsMerged: 1,
                handoffsTotal: 2,
                acceptanceRate: 0.5,
                evidenceRate: 0.5,
                autoReviewCleanRate: 0.5,
                reworkTotal: 2,
                medianInterventions: 3
            },
            {
                workdir: '/home/kzz/beta/app',
                name: 'beta/app',
                tasksTotal: 1,
                prsMerged: 0,
                handoffsTotal: 1,
                acceptanceRate: 1,
                evidenceRate: 1,
                autoReviewCleanRate: null,
                reworkTotal: 1,
                medianInterventions: 0
            }
        ])
    })

    it('filters by 7d, 30d, and all windows accurately', async () => {
        const store = new Store(':memory:')
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const t0 = Date.now()

        const tOld = store.tasks.create({
            namespace: 'default',
            title: 'Old card',
            prompt: 'Old',
            workdir: '/home/kzz/dugong',
            spawn: { flavor: 'claude' },
            column: 'done',
            createdAt: t0
        })
        store.taskHandoffs.create({
            taskId: tOld.id,
            changes: ['old change'],
            checks: [],
            evidence: [{ kind: 'test', label: 'test', summary: 'ok', passed: true }],
            createdAt: t0
        })

        // Advance virtual clock by 15 days: task falls outside 7d, stays inside 30d and all
        const at15d = t0 + 15 * DAY_MS
        const w7 = await computeTrustSummary(store, user, '7d', { now: at15d, yieldToEventLoop: false })
        const w30 = await computeTrustSummary(store, user, '30d', { now: at15d, yieldToEventLoop: false })
        const wAll = await computeTrustSummary(store, user, 'all', { now: at15d, yieldToEventLoop: false })

        expect(w7.overview.tasksTotal).toBe(0)
        expect(w7.handoffs.total).toBe(0)
        expect(w30.overview.tasksTotal).toBe(1)
        expect(w30.handoffs.total).toBe(1)
        expect(wAll.overview.tasksTotal).toBe(1)
        expect(wAll.since).toBeNull()

        // Advance by 45 days: falls outside 30d, stays inside all
        const at45d = t0 + 45 * DAY_MS
        const w30Late = await computeTrustSummary(store, user, '30d', { now: at45d, yieldToEventLoop: false })
        const wAllLate = await computeTrustSummary(store, user, 'all', { now: at45d, yieldToEventLoop: false })
        expect(w30Late.overview.tasksTotal).toBe(0)
        expect(wAllLate.overview.tasksTotal).toBe(1)
    })

    it('aggregates correction ledger counts, repo-level share, and live task landing status', async () => {
        const store = new Store(':memory:')
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const now = Date.now()
        const session = store.sessions.getOrCreateSession('tag-rule', { path: '/home/kzz/dugong' }, {}, 'default')
        const mergedTask = store.tasks.create({
            namespace: 'default',
            title: 'Add ast-grep rule',
            prompt: 'Add rule',
            workdir: '/home/kzz/dugong',
            spawn: { flavor: 'agy' },
            column: 'done',
            createdAt: now - 10_000
        })
        store.tasks.startRun({ taskId: mergedTask.id, namespace: 'default', origin: 'user', sessionId: session.id, column: 'done' })
        store.tasks.setPullRequest(mergedTask.id, 'default', {
            url: 'https://github.com/ykz9527/dugong/pull/90',
            number: 90,
            state: 'merged',
            title: 'Add rule',
            headBranch: 'rule/x',
            baseBranch: 'main',
            headSha: 'abc123',
            isDraft: false,
            mergeable: true,
            checks: 'passing',
            reviewDecision: 'approved',
            checkedAt: now
        })

        store.taskCorrections.record({
            namespace: 'default',
            workspaceUserId: user.id,
            sessionId: session.id,
            workdir: '/home/kzz/dugong',
            target: 'lint',
            title: 'Ban hardcoded hex',
            description: 'Enforce design tokens',
            targetLabel: 'rules/ast-grep',
            createdTaskId: mergedTask.id,
            createdAt: now - 2_000
        })
        store.taskCorrections.record({
            namespace: 'default',
            workspaceUserId: user.id,
            sessionId: session.id,
            workdir: '/home/kzz/dugong',
            target: 'memory',
            title: 'Concise reply',
            description: 'Keep short',
            targetLabel: 'repo',
            createdMemoryId: 'm-1',
            createdAt: now - 1_000
        })

        const summary = await computeTrustSummary(store, user, '7d', { now, yieldToEventLoop: false })
        expect(TrustSummaryResponseSchema.safeParse(summary).success).toBe(true)
        expect(summary.corrections.total).toBe(2)
        expect(summary.corrections.byTarget).toEqual({ lint: 1, rule: 0, skill: 0, memory: 1 })
        expect(summary.corrections.repoLevelRate).toBe(0.5)
        expect(summary.corrections.landedTasks).toBe(1)
        expect(summary.corrections.recent).toHaveLength(2)
        expect(summary.corrections.recent[0]).toMatchObject({ target: 'memory', status: 'saved', createdTaskSessionId: null })
        expect(summary.corrections.recent[1]).toMatchObject({ target: 'lint', status: 'merged', createdTaskSessionId: session.id, repoName: 'dugong' })
    })

    it('updates cached session turns incrementally and rescans when an earlier queued row is invoked', async () => {
        const store = new Store(':memory:')
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const cache = new TrustSessionTurnCache()
        const session = store.sessions.getOrCreateSession('s-cache', { path: '/home/kzz/dugong' }, {}, 'default')
        const task = store.tasks.create({
            namespace: 'default',
            title: 'Cache card',
            prompt: 'Test cache',
            workdir: '/home/kzz/dugong',
            spawn: { flavor: 'claude' },
            column: 'running'
        })
        store.tasks.startRun({ taskId: task.id, namespace: 'default', origin: 'user', sessionId: session.id, column: 'running' })

        const now = Date.now()
        store.messages.addMessage(session.id, userMsg('Prompt 1'), undefined, null, now)
        store.messages.addMessage(session.id, userMsg('Queued earlier'), 'local-q1', null, now + 1)
        store.messages.addMessage(session.id, userMsg('Followup 1'), undefined, null, now + 2)

        // First call populates cache (2 invoked human turns -> 1 followup)
        const s1 = await computeTrustSummary(store, user, 'all', { now: now + 10, cache, yieldToEventLoop: false })
        expect(s1.interventions.totalHumanFollowups).toBe(1)
        expect(cache.size).toBe(1)

        // Append a new invoked turn -> incremental scan updates count to 2 followups
        store.messages.addMessage(session.id, userMsg('Followup 2'), undefined, null, now + 20)
        const s2 = await computeTrustSummary(store, user, 'all', { now: now + 30, cache, yieldToEventLoop: false })
        expect(s2.interventions.totalHumanFollowups).toBe(2)

        // Mark the earlier queued message (seq < maxInvokedSeq) as invoked -> forces full rescan -> 3 followups
        store.messages.markMessagesInvoked(session.id, ['local-q1'], now + 40)
        const s3 = await computeTrustSummary(store, user, 'all', { now: now + 50, cache, yieldToEventLoop: false })
        expect(s3.interventions.totalHumanFollowups).toBe(3)
    })

    it('does not count superseded handoffs as pending or rejected in trust metrics', async () => {
        const store = new Store(':memory:')
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const now = Date.now()
        const task = store.tasks.create({
            namespace: 'default',
            title: 'Iterative deck',
            prompt: 'Make slides',
            workdir: '/home/kzz/dugong',
            spawn: { flavor: 'claude', kind: 'conversation' },
            column: 'review',
            createdAt: now - 10_000
        })
        const v1 = store.taskHandoffs.create({
            taskId: task.id,
            changes: ['v1'],
            checks: [],
            evidence: [],
            createdAt: now - 5_000
        })
        store.taskHandoffs.supersedePending(task.id, { decidedAt: now - 4_000 })
        const v2 = store.taskHandoffs.create({
            taskId: task.id,
            changes: ['v2'],
            checks: [],
            evidence: [{ kind: 'test', label: 'ok', passed: true }],
            createdAt: now - 3_000
        })
        store.taskHandoffs.decide(v2.id, 'accepted', null, now - 2_000)

        const summary = await computeTrustSummary(store, user, '7d', { now, yieldToEventLoop: false })
        expect(store.taskHandoffs.get(v1.id)?.decision).toBe('superseded')
        expect(summary.handoffs).toEqual({
            total: 2,
            withEvidence: 1,
            accepted: 1,
            merged: 0,
            rejected: 0,
            pending: 0,
            acceptanceRate: 1,
            evidenceRate: 0.5
        })
    })
})
