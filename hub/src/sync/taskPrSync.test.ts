import { afterEach, describe, expect, it } from 'bun:test'
import type { TaskPullRequest } from '@hapi/protocol'
import { resetGitHubRateLimitForTests } from '../gitHost/github'
import { createPilot } from '../pilot'
import { Store } from '../store'
import type { SyncEvent } from './syncEngine'
import { shouldRecordSessionActivity } from './sessionActivity'
import { isQueuedAutomationFeedbackStale } from './taskFeedback'
import { TaskPrSync, extractPullRequestUrls } from './taskPrSync'
import { TaskReviewService, type TaskReviewResult } from './taskReview'

afterEach(() => {
    resetGitHubRateLimitForTests()
})

const PR_URL = 'https://github.com/acme/widget/pull/7'

const agent = (content: unknown) => ({ role: 'agent', content })
const human = (text: string) => ({ role: 'user', content: { type: 'text', text } })

/** What a `gh pr create` Bash call looks like coming back from the agent. */
const claudeToolResult = agent({
    type: 'output',
    data: { type: 'user', message: { content: [{ type: 'tool_result', content: `Creating pull request for agent/own-branch\n\n${PR_URL}\n` }] } }
})
const codexToolResult = agent({ type: 'codex', data: { type: 'tool-call-result', output: `${PR_URL}\n` } })

describe('extractPullRequestUrls', () => {
    it('finds the PR URL that gh prints, in any agent\'s output', () => {
        expect(extractPullRequestUrls(claudeToolResult)).toEqual([PR_URL])
        expect(extractPullRequestUrls(codexToolResult)).toEqual([PR_URL])
    })

    it('ignores links mentioned in prose and anything a person typed', () => {
        expect(extractPullRequestUrls(agent({ type: 'text', text: `Like ${PR_URL} did, I fixed it.` }))).toEqual([])
        expect(extractPullRequestUrls(human(PR_URL))).toEqual([])
        expect(extractPullRequestUrls(agent({ type: 'text', text: 'https://github.com/acme/widget/pull/new/branch' }))).toEqual([])
    })
})

type Review = Pick<TaskReviewService, 'adoptPullRequest' | 'refreshPullRequest'>

const OPEN: TaskPullRequest = {
    url: PR_URL, number: 7, state: 'open', title: 't', headBranch: 'b', baseBranch: 'main',
    isDraft: false, mergeable: null, checks: null, checkedAt: 1
}

function setup(options: { refresh?: Review['refreshPullRequest']; store?: Store; considered?: Array<{ taskId: string; column: string }> } = {}) {
    const store = options.store ?? new Store(':memory:')
    if (!options.store) store.workspaceUsers.create({ namespace: 'default', name: 'Kai', paths: ['/home/kai'] })
    const pilot = createPilot(store.workspaceUsers, ['Kai'])
    const adopted: Array<[string, string]> = []
    const refreshed: string[] = []
    const delivered: Array<{ taskId: string; text: string; kind: string; meta?: { prNumber?: number; headSha?: string } }> = []
    const cancelled: Array<{ sessionId: string; messageId: string }> = []
    const escalated: string[] = []
    const state = { pull: OPEN, deliverable: true }
    const review: Review = {
        adoptPullRequest: async (taskId, _namespace, url) => { adopted.push([taskId, url]); return { outcome: 'ok', value: state.pull } },
        refreshPullRequest: options.refresh ?? (async (taskId) => { refreshed.push(taskId); return { outcome: 'ok', value: state.pull } })
    }
    const sync = new TaskPrSync({
        store,
        pilot,
        review,
        deliver: async (task, text, kind, meta) => {
            if (!state.deliverable) return false
            delivered.push({ taskId: task.id, text, kind, meta })
            return true
        },
        cancelQueuedMessage: async (sessionId, messageId) => {
            cancelled.push({ sessionId, messageId })
            store.messages.deleteQueuedMessageById(sessionId, messageId)
        },
        escalate: (task) => { escalated.push(task.id) },
        autoReview: options.considered
            ? { consider: async (task) => { options.considered?.push({ taskId: task.id, column: task.column }) } }
            : undefined,
        log: () => {}
    })

    const card = (workdir: string, pull: Partial<TaskPullRequest> | null, sessionId?: string) => {
        const task = store.tasks.create({ namespace: 'default', title: 't', prompt: 'p', workdir, machineId: 'm', spawn: { flavor: 'claude' } })
        if (sessionId) {
            store.sessions.getOrCreateSession(sessionId, { path: workdir, host: 'box' }, null, 'default', undefined, undefined, undefined, sessionId)
            store.tasks.startRun({ taskId: task.id, namespace: 'default', origin: 'user', sessionId, branch: 'b', worktreePath: null })
        }
        if (pull) {
            store.tasks.setPullRequest(task.id, 'default', {
                url: PR_URL, number: 7, state: 'open', title: 't', headBranch: 'b', baseBranch: 'main',
                isDraft: false, mergeable: null, checks: null, checkedAt: 1, ...pull
            })
        }
        return task
    }
    return { store, sync, adopted, refreshed, delivered, cancelled, escalated, state, card }
}

const message = (sessionId: string, content: unknown) =>
    ({ type: 'message-received', sessionId, message: { id: 'm1', seq: 1, localId: null, content, createdAt: 1 } }) as unknown as SyncEvent

describe('TaskPrSync', () => {
    it('claims a PR the agent opened for any active default-namespace card, skipping non-owner namespaces', async () => {
        const { sync, store, adopted, card } = setup()
        const mine = card('/home/kai/repo', null, 'sess-kai')
        const other = card('/home/ming/repo', null, 'sess-ming')
        const foreignTask = store.tasks.create({
            namespace: 'team',
            title: 'foreign',
            prompt: 'p',
            workdir: '/home/kai/repo',
            machineId: 'm',
            spawn: { flavor: 'claude' }
        })
        store.sessions.getOrCreateSession('sess-team', { path: '/home/kai/repo', host: 'box' }, null, 'team', undefined, undefined, undefined, 'sess-team')
        store.tasks.startRun({ taskId: foreignTask.id, namespace: 'team', origin: 'user', sessionId: 'sess-team', branch: 'b', worktreePath: null })

        sync.handleEvent(message('sess-kai', claudeToolResult))
        sync.handleEvent(message('sess-ming', claudeToolResult))
        sync.handleEvent(message('sess-team', claudeToolResult))
        await Bun.sleep(0)

        expect(adopted).toEqual([[mine.id, PR_URL], [other.id, PR_URL]])
    })

    it('hands each polled card to the automatic review as it is after feedback', async () => {
        const considered: Array<{ taskId: string; column: string }> = []
        const { sync, card, store } = setup({ considered })
        const task = card('/home/kai/a', { state: 'open' })
        store.tasks.move(task.id, 'default', 'review')

        await sync.poll()
        expect(considered).toEqual([{ taskId: task.id, column: 'review' }])
    })

    it('polls open PRs on active default-namespace cards only, skipping non-owner namespaces', async () => {
        const { sync, store, refreshed, card } = setup()
        const openA = card('/home/kai/a', { state: 'open' })
        card('/home/kai/b', { state: 'merged' })
        card('/home/kai/c', null)
        const openD = card('/home/ming/d', { state: 'open' })
        const foreign = store.tasks.create({ namespace: 'team', title: 't', prompt: 'p', workdir: '/home/kai/e', machineId: 'm', spawn: { flavor: 'claude' } })
        store.tasks.setPullRequest(foreign.id, 'team', { ...OPEN, state: 'open' })

        await sync.poll()
        expect(refreshed.sort()).toEqual([openA.id, openD.id].sort())
    })

    it('pauses on a rate limit and resumes once it lifts', async () => {
        const calls: string[] = []
        const limited: TaskReviewResult<TaskPullRequest> = { outcome: 'rate-limited', message: 'slow down', retryAt: Date.now() + 60_000 }
        const { sync, card, store } = setup({ refresh: async (taskId) => { calls.push(taskId); return limited } })
        card('/home/kai/a', { state: 'open' })
        card('/home/kai/b', { state: 'open' })

        await sync.poll()
        await sync.poll()
        // One call, then nothing until the limit lifts; the snapshots are untouched.
        expect(calls).toHaveLength(1)
        expect(store.tasks.list('default').every((task) => (task.pullRequest as TaskPullRequest).checkedAt === 1)).toBe(true)
    })

    it('silently skips polling and claiming without spamming logs when no Git Host token is configured', async () => {
        const store = new Store(':memory:')
        const logs: string[] = []
        const task = store.tasks.create({ namespace: 'default', title: 't', prompt: 'p', workdir: '/workspace/demo-app', machineId: 'm', spawn: { flavor: 'claude' } })
        store.sessions.getOrCreateSession('sess-no-tok', { path: '/workspace/demo-app', host: 'box' }, null, 'default', undefined, undefined, undefined, 'sess-no-tok')
        store.tasks.startRun({ taskId: task.id, namespace: 'default', origin: 'user', sessionId: 'sess-no-tok', branch: 'b', worktreePath: null })
        store.tasks.setPullRequest(task.id, 'default', { ...OPEN, state: 'open' })

        const sync = new TaskPrSync({
            store,
            pilot: createPilot(store.workspaceUsers, []),
            review: {
                adoptPullRequest: async () => ({ outcome: 'no-token', host: 'github.com' }),
                refreshPullRequest: async () => ({ outcome: 'no-token', host: 'github.com' })
            },
            deliver: async () => { throw new Error('no feedback expected') },
            escalate: () => { throw new Error('no escalation expected') },
            log: (msg) => logs.push(msg)
        })
        sync.handleEvent(message('sess-no-tok', claudeToolResult))
        await Bun.sleep(0)
        await sync.poll()
        expect(logs).toEqual([])
    })

    it('auto-closes handoff and moves ordinary cards to done (keeping conversation cards in review) when polling sees an external PR merge', async () => {
        const originalFetch = globalThis.fetch
        const store = new Store(':memory:')
        store.workspaceUsers.create({ namespace: 'default', name: 'Kai', paths: ['/home/kai'] })
        const pilot = createPilot(store.workspaceUsers, ['Kai'])
        const published: Array<{ id: string; column: string }> = []
        const mergedUrls: string[] = []

        const review = new TaskReviewService({
            store,
            runCommand: async () => ({ success: true, stdout: '', exitCode: 0 }),
            readTokens: async () => ({ 'github.com': 'tok' }),
            onTaskChanged: (task) => published.push({ id: task.id, column: task.column }),
            onPullMerged: (_ns, pull) => mergedUrls.push(pull.url)
        })
        const sync = new TaskPrSync({
            store,
            pilot,
            review,
            deliver: async () => false,
            escalate: () => {},
            log: () => {}
        })

        const ordinary = store.tasks.create({
            namespace: 'default',
            title: 'Ordinary feature',
            prompt: 'p',
            workdir: '/home/kai/repo',
            machineId: 'm1',
            column: 'review',
            spawn: { flavor: 'codex' }
        })
        store.tasks.setPullRequest(ordinary.id, 'default', {
            ...OPEN,
            url: 'https://github.com/acme/widget/pull/21',
            number: 21,
            headSha: 'aaa111'
        })
        const ordinaryHandoff = store.taskHandoffs.create({
            taskId: ordinary.id,
            changes: ['shipped'],
            checks: [],
            evidence: []
        })

        const conversation = store.tasks.create({
            namespace: 'default',
            title: 'Ongoing conversation',
            prompt: 'p',
            workdir: '/home/kai/repo',
            machineId: 'm1',
            column: 'review',
            spawn: { flavor: 'claude', kind: 'conversation' }
        })
        store.tasks.setPullRequest(conversation.id, 'default', {
            ...OPEN,
            url: 'https://github.com/acme/widget/pull/22',
            number: 22,
            headSha: 'bbb222'
        })
        const convHandoff = store.taskHandoffs.create({
            taskId: conversation.id,
            changes: ['round 1'],
            checks: [],
            evidence: []
        })

        globalThis.fetch = (async (input: string | URL | Request) => {
            const url = typeof input === 'string' ? input : input.toString()
            if (url.includes('/reviews')) return new Response(JSON.stringify([]), { status: 200 })
            if (url.includes('/check-runs')) return new Response(JSON.stringify({ check_runs: [] }), { status: 200 })
            if (url.includes('/status')) return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
            const match = url.match(/\/pulls\/(\d+)$/)
            if (!match) throw new Error(`Unexpected URL ${url}`)
            const num = Number(match[1])
            return new Response(JSON.stringify({
                number: num,
                html_url: `https://github.com/acme/widget/pull/${num}`,
                title: `PR #${num}`,
                state: 'closed',
                draft: false,
                mergeable: true,
                merged_at: '2026-01-02T00:00:00Z',
                merge_commit_sha: `merge-${num}`,
                head: { ref: `feat/${num}`, sha: num === 21 ? 'aaa111' : 'bbb222' },
                base: { ref: 'main' }
            }), { status: 200 })
        }) as typeof fetch

        try {
            await sync.poll()
            expect(store.taskHandoffs.get(ordinaryHandoff.id)?.decision).toBe('merged')
            expect(store.tasks.get(ordinary.id)?.column).toBe('done')

            expect(store.taskHandoffs.get(convHandoff.id)?.decision).toBe('merged')
            expect(store.tasks.get(conversation.id)?.column).toBe('review')

            expect(published).toHaveLength(2)
            expect(published).toContainEqual({ id: ordinary.id, column: 'done' })
            expect(published).toContainEqual({ id: conversation.id, column: 'review' })
            expect([...mergedUrls].sort()).toEqual([
                'https://github.com/acme/widget/pull/21',
                'https://github.com/acme/widget/pull/22'
            ])

            // Next poll sees neither PR open anymore and stays quiet.
            published.length = 0
            mergedUrls.length = 0
            await sync.poll()
            expect(published).toEqual([])
            expect(mergedUrls).toEqual([])
        } finally {
            globalThis.fetch = originalFetch
            store.close()
        }
    })
})

const red = (sha: string): TaskPullRequest => ({
    ...OPEN, headSha: sha, checks: 'failing', failingChecks: [{ name: 'test', url: 'https://ci/run/1' }]
})

describe('feedback to the agent (B2)', () => {
    it('tells the agent about a red build once, and not again after a hub restart', async () => {
        const { store, sync, delivered, state, card } = setup()
        const task = card('/home/kai/a', { state: 'open' })
        state.pull = red('aaaaaaa1')

        await sync.poll()
        await sync.poll()
        expect(delivered).toHaveLength(1)
        expect(delivered[0]).toMatchObject({ taskId: task.id, kind: 'ci' })
        expect(delivered[0].text).toContain('https://ci/run/1')

        const restarted = setup({ store })
        restarted.state.pull = red('aaaaaaa1')
        await restarted.sync.poll()
        expect(restarted.delivered).toHaveLength(0)
    })

    it('sends conflict and change requests in the same message as the red build', async () => {
        const { sync, delivered, state, card } = setup()
        card('/home/kai/a', { state: 'open' })
        state.pull = { ...red('aaaaaaa1'), mergeState: 'dirty', reviewDecision: 'changes_requested' }

        await sync.poll()
        expect(delivered).toHaveLength(1)
        expect(delivered[0].text).toContain('conflicts with main')
        expect(delivered[0].text).toContain('gh pr view 7 --comments')
    })

    it('stops after five red rounds, asks a person once, and starts over after green', async () => {
        const { sync, delivered, escalated, state, card } = setup()
        const task = card('/home/kai/a', { state: 'open' })

        for (const sha of ['s1', 's2', 's3', 's4', 's5', 's6', 's7']) {
            state.pull = red(sha)
            await sync.poll()
        }
        expect(delivered).toHaveLength(5)
        expect(escalated).toEqual([task.id])

        state.pull = { ...OPEN, headSha: 's8', checks: 'passing' }
        await sync.poll()
        state.pull = red('s9')
        await sync.poll()
        expect(delivered).toHaveLength(6)
    })

    it('retries a message it could not deliver, and leaves cards marked done alone', async () => {
        const { store, sync, delivered, state, card } = setup()
        const task = card('/home/kai/a', { state: 'open' })
        state.pull = red('aaaaaaa1')
        state.deliverable = false
        await sync.poll()
        expect(delivered).toHaveLength(0)

        state.deliverable = true
        await sync.poll()
        expect(delivered).toHaveLength(1)

        store.tasks.move(task.id, 'default', 'done')
        state.pull = red('bbbbbbb2')
        await sync.poll()
        expect(delivered).toHaveLength(1)
    })

    it('does not count the hub\'s own message as a person\'s', () => {
        const automated = { role: 'user', content: { type: 'text', text: 'CI failed' }, meta: { sentFrom: 'automation', automation: 'ci' } }
        expect(shouldRecordSessionActivity(automated)).toBe(false)
        expect(shouldRecordSessionActivity({ ...automated, meta: { sentFrom: 'webapp' } })).toBe(true)
    })

    it('cancels stale queued PR automation feedback when the PR merges, advances, turns green, or card finishes without touching human messages', async () => {
        const { store, sync, cancelled, state, card } = setup()
        const task = card('/home/kai/a', { state: 'open', headSha: '5a441db0' }, 'sess-stale')

        const staleCi = store.messages.addMessage('sess-stale', {
            role: 'user',
            content: { type: 'text', text: 'CI failed on PR #7 at 5a441db.' },
            meta: { sentFrom: 'automation', automation: 'ci', automationPrNumber: 7, automationHeadSha: '5a441db0' }
        }, 'loc-stale-ci')
        const humanQueued = store.messages.addMessage('sess-stale', {
            role: 'user',
            content: { type: 'text', text: 'Also tidy the README.' },
            meta: { sentFrom: 'webapp' }
        }, 'loc-human')

        // Still failing on same commit -> keep both
        state.pull = red('5a441db0')
        expect(isQueuedAutomationFeedbackStale(staleCi.content, { column: 'running', pull: state.pull })).toBe(false)
        expect(isQueuedAutomationFeedbackStale(humanQueued.content, { column: 'done', pull: { ...OPEN, state: 'merged' } })).toBe(false)

        // Commit advances and turns green -> stale CI queued row is cancelled; human message stays queued
        state.pull = { ...OPEN, headSha: 'fe936fd3', checks: 'passing' }
        await sync.poll()
        expect(cancelled).toEqual([{ sessionId: 'sess-stale', messageId: staleCi.id }])
        expect(store.messages.getImmediateQueuedLocalMessages('sess-stale').map((m) => m.id)).toEqual([humanQueued.id])

        // Moving card to done via task-updated event cancels any queued automation feedback immediately
        const mergedCi = store.messages.addMessage('sess-stale', {
            role: 'user',
            content: { type: 'text', text: 'CI failed on PR #7 at fe936fd3.' },
            meta: { sentFrom: 'automation', automation: 'ci', automationPrNumber: 7, automationHeadSha: 'fe936fd3' }
        }, 'loc-done-ci')
        store.tasks.move(task.id, 'default', 'done')
        sync.handleEvent({ type: 'task-updated', taskId: task.id, namespace: 'default', data: {} } as SyncEvent)
        await Promise.resolve()
        expect(cancelled.map((item) => item.messageId)).toContain(mergedCi.id)
        expect(store.messages.getImmediateQueuedLocalMessages('sess-stale').map((m) => m.id)).toEqual([humanQueued.id])
    })
})

describe('TaskPrSync rate-limit and transient timeout resilience (W5)', () => {
    const RICH_SNAPSHOT: TaskPullRequest = {
        url: 'https://github.com/acme/widget/pull/31',
        number: 31,
        state: 'open',
        title: 'Keep last known PR status intact',
        headBranch: 'feat/resilience',
        baseBranch: 'main',
        isDraft: false,
        mergeable: true,
        mergeState: 'clean',
        checks: 'passing',
        reviewDecision: 'approved',
        failingChecks: [],
        headSha: 'abc123def',
        diffBreakdown: {
            total: { added: 42, removed: 7, files: 2 },
            source: { added: 20, removed: 3, files: 1 },
            tests: { added: 22, removed: 4, files: 1 },
            generated: { added: 0, removed: 0, files: 0 }
        },
        checkedAt: 1_700_000_000_000
    }

    it('preserves full PR snapshots, short-circuits remote fetches within rate-limit window, logs throttled diagnostics, and recovers after reset', async () => {
        const originalFetch = globalThis.fetch
        const store = new Store(':memory:')
        let fakeNow = 1_700_000_000_000
        resetGitHubRateLimitForTests(() => fakeNow)

        const logs: string[] = []
        const review = new TaskReviewService({
            store,
            runCommand: async () => ({ success: true, stdout: '', exitCode: 0 }),
            readTokens: async () => ({ 'github.com': 'tok-w5' })
        })
        const sync = new TaskPrSync({
            store,
            pilot: createPilot(store.workspaceUsers, []),
            review,
            deliver: async () => false,
            escalate: () => {},
            now: () => fakeNow,
            log: (msg) => logs.push(msg)
        })

        const taskA = store.tasks.create({
            namespace: 'default',
            title: 'Card A',
            prompt: 'p',
            workdir: '/workspace/repo-a',
            machineId: 'm1',
            column: 'review',
            spawn: { flavor: 'codex' }
        })
        const taskB = store.tasks.create({
            namespace: 'default',
            title: 'Card B',
            prompt: 'p',
            workdir: '/workspace/repo-b',
            machineId: 'm1',
            column: 'review',
            spawn: { flavor: 'codex' }
        })
        const snapB: TaskPullRequest = {
            ...RICH_SNAPSHOT,
            url: 'https://github.com/acme/widget/pull/32',
            number: 32,
            title: 'Second card snapshot'
        }
        store.tasks.setPullRequest(taskA.id, 'default', RICH_SNAPSHOT)
        store.tasks.setPullRequest(taskB.id, 'default', snapB)

        const resetAtMs = fakeNow + 120_000
        let fetchCalls = 0
        let rateLimited = true
        globalThis.fetch = (async (input: string | URL | Request) => {
            fetchCalls += 1
            const url = typeof input === 'string' ? input : input.toString()
            if (rateLimited) {
                return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
                    status: 403,
                    headers: {
                        'x-ratelimit-remaining': '0',
                        'x-ratelimit-reset': String(Math.floor(resetAtMs / 1000))
                    }
                })
            }
            if (url.includes('/reviews')) return new Response(JSON.stringify([]), { status: 200 })
            if (url.includes('/check-runs')) return new Response(JSON.stringify({ check_runs: [{ status: 'completed', conclusion: 'success' }] }), { status: 200 })
            if (url.includes('/status')) return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
            const match = url.match(/\/pulls\/(\d+)$/)
            const num = match ? Number(match[1]) : 31
            return new Response(JSON.stringify({
                number: num,
                html_url: `https://github.com/acme/widget/pull/${num}`,
                title: num === 31 ? 'Updated after recovery' : 'Second card snapshot',
                state: 'open',
                draft: false,
                mergeable: true,
                mergeable_state: 'clean',
                head: { ref: 'feat/resilience', sha: 'abc123def' },
                base: { ref: 'main' }
            }), { status: 200 })
        }) as typeof fetch

        try {
            // Multiple polls during the rate-limit window trigger only 1 fetch total.
            await sync.poll()
            fakeNow += 30_000
            await sync.poll()
            fakeNow += 30_000
            await sync.poll()

            expect(fetchCalls).toBe(1)
            expect(store.tasks.get(taskA.id)?.pullRequest).toEqual(RICH_SNAPSHOT)
            expect(store.tasks.get(taskB.id)?.pullRequest).toEqual(snapB)

            expect(logs).toHaveLength(1)
            expect(logs[0]).toContain('rate_limit_rest')
            expect(logs[0]).toContain(`resetAtMs=${resetAtMs}`)
            expect(logs[0]).toContain('gh api rate_limit')

            expect(sync.getLastDiagnostic()).toMatchObject({
                errorKind: 'rate_limit_rest',
                resetAtMs
            })

            // Advance past resetAtMs -> circuit recovers, updates snapshots, and clears diagnostic.
            fakeNow = resetAtMs
            rateLimited = false
            await sync.poll()

            expect((store.tasks.get(taskA.id)?.pullRequest as TaskPullRequest).title).toBe('Updated after recovery')
            expect((store.tasks.get(taskA.id)?.pullRequest as TaskPullRequest).diffBreakdown).toEqual(RICH_SNAPSHOT.diffBreakdown)
            expect(sync.getLastDiagnostic()).toBeNull()
        } finally {
            globalThis.fetch = originalFetch
            store.close()
        }
    })

    it('preserves PR snapshots and backs off without storming on rate_limit_graphql and transient network_timeout', async () => {
        const store = new Store(':memory:')
        let fakeNow = 1_700_000_000_000
        const logs: string[] = []
        const refreshCalls: string[] = []
        let failureResult: TaskReviewResult<TaskPullRequest> = {
            outcome: 'rate-limited',
            message: 'API rate limit already exceeded for user ID 9',
            retryAt: fakeNow + 90_000,
            resetAtMs: fakeNow + 90_000,
            errorKind: 'rate_limit_graphql',
            remediation: `等待 GraphQL 配额重置后重试，可运行 gh api rate_limit --jq '.resources.graphql'`
        }

        const sync = new TaskPrSync({
            store,
            pilot: createPilot(store.workspaceUsers, []),
            review: {
                adoptPullRequest: async () => failureResult,
                refreshPullRequest: async (taskId) => {
                    refreshCalls.push(taskId)
                    return failureResult
                }
            },
            deliver: async () => false,
            escalate: () => {},
            now: () => fakeNow,
            log: (msg) => logs.push(msg)
        })

        const task1 = store.tasks.create({
            namespace: 'default', title: 'T1', prompt: 'p', workdir: '/workspace/t1', machineId: 'm1', spawn: { flavor: 'codex' }
        })
        const task2 = store.tasks.create({
            namespace: 'default', title: 'T2', prompt: 'p', workdir: '/workspace/t2', machineId: 'm1', spawn: { flavor: 'codex' }
        })
        store.tasks.setPullRequest(task1.id, 'default', RICH_SNAPSHOT)
        store.tasks.setPullRequest(task2.id, 'default', { ...RICH_SNAPSHOT, url: 'https://github.com/acme/widget/pull/33', number: 33 })

        // GraphQL rate limit pauses polling immediately and preserves snapshots.
        await sync.poll()
        await sync.poll()
        expect(refreshCalls).toHaveLength(1)
        expect(store.tasks.get(task1.id)?.pullRequest).toEqual(RICH_SNAPSHOT)
        expect(logs).toHaveLength(1)
        expect(logs[0]).toContain('rate_limit_graphql')
        expect(logs[0]).toContain(`resetAtMs=${fakeNow + 90_000}`)

        // Advance past GraphQL pause; now simulate transient network_timeout.
        fakeNow += 90_000
        failureResult = {
            outcome: 'network-error',
            message: 'connect ETIMEDOUT',
            errorKind: 'network_timeout',
            remediation: '检查网络连通性、代理/VPN 与 https://www.githubstatus.com/ 后重试'
        }
        await sync.poll()
        // Immediate second poll within timeout backoff window does not storm GitHub.
        await sync.poll()
        expect(refreshCalls).toHaveLength(2)
        expect(store.tasks.get(task1.id)?.pullRequest).toEqual(RICH_SNAPSHOT)
        expect(store.tasks.get(task2.id)?.pullRequest).toMatchObject({
            checks: 'passing',
            mergeState: 'clean',
            diffBreakdown: RICH_SNAPSHOT.diffBreakdown
        })
        expect(logs).toHaveLength(2)
        expect(logs[1]).toContain('network_timeout')
        expect(logs[1]).toContain('githubstatus.com')
        expect(sync.getLastDiagnostic()).toMatchObject({
            errorKind: 'network_timeout',
            resetAtMs: fakeNow + 30_000
        })

        store.close()
    })

    it('stops claiming remaining PR URLs on rate limit and pauses subsequent polls', async () => {
        const store = new Store(':memory:')
        let fakeNow = 1_700_000_000_000
        const adoptedUrls: string[] = []
        const refreshedTasks: string[] = []
        const logs: string[] = []
        const resetAtMs = fakeNow + 120_000

        const task = store.tasks.create({
            namespace: 'default',
            title: 'Claim card',
            prompt: 'p',
            workdir: '/workspace/claim-repo',
            machineId: 'm1',
            spawn: { flavor: 'codex' }
        })
        store.sessions.getOrCreateSession('sess-claim', { path: '/workspace/claim-repo', host: 'box' }, null, 'default', undefined, undefined, undefined, 'sess-claim')
        store.tasks.startRun({ taskId: task.id, namespace: 'default', origin: 'user', sessionId: 'sess-claim', branch: 'feat/claim', worktreePath: null })
        store.tasks.setPullRequest(task.id, 'default', RICH_SNAPSHOT)

        const sync = new TaskPrSync({
            store,
            pilot: createPilot(store.workspaceUsers, []),
            review: {
                adoptPullRequest: async (_taskId, _ns, url) => {
                    adoptedUrls.push(url)
                    return {
                        outcome: 'rate-limited',
                        message: 'API rate limit exceeded',
                        retryAt: resetAtMs,
                        resetAtMs,
                        errorKind: 'rate_limit_rest'
                    }
                },
                refreshPullRequest: async (taskId) => {
                    refreshedTasks.push(taskId)
                    return { outcome: 'ok', value: RICH_SNAPSHOT }
                }
            },
            deliver: async () => false,
            escalate: () => {},
            now: () => fakeNow,
            log: (msg) => logs.push(msg)
        })

        const twoPrUrls = agent({
            type: 'codex',
            data: {
                type: 'tool-call-result',
                output: 'https://github.com/acme/widget/pull/41\nhttps://github.com/acme/widget/pull/42\n'
            }
        })
        sync.handleEvent(message('sess-claim', twoPrUrls))
        await Bun.sleep(0)

        // Stopped after the first rate-limited URL without hammering the second URL or subsequent polls.
        expect(adoptedUrls).toEqual(['https://github.com/acme/widget/pull/42'])
        await sync.poll()
        expect(refreshedTasks).toEqual([])
        expect(store.tasks.get(task.id)?.pullRequest).toEqual(RICH_SNAPSHOT)
        expect(logs).toHaveLength(1)
        expect(logs[0]).toContain(`resetAtMs=${resetAtMs}`)

        // Once the rate limit lifts, polling resumes normally.
        fakeNow = resetAtMs
        await sync.poll()
        expect(refreshedTasks).toEqual([task.id])

        store.close()
    })
})
