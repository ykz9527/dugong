import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { TaskPullRequest } from '@hapi/protocol'
import { Store } from '../store'
import type { StoredTask } from '../store'
import {
    TaskReviewService,
    buildPullBody,
    parsePullRequestUrl,
    shellQuote,
    type RunCommand
} from './taskReview'

let store: Store
let service: TaskReviewService
let commands: Array<{ sessionId: string; command: string; cwd?: string }>
let commandImpl: RunCommand
let tokens: Record<string, string> | undefined
let published: StoredTask[]
let mergedEvents: Array<{ namespace: string; pull: TaskPullRequest }>

const originalFetch = globalThis.fetch

const OPEN_PULL = {
    number: 7,
    html_url: 'https://github.com/acme/widget/pull/7',
    title: 'Fix the parser',
    state: 'open',
    draft: false,
    mergeable: true,
    head: { ref: 'hapi/fix', sha: 'abc' },
    base: { ref: 'main' }
}

function stubFetch(routes: Array<[string, { status: number; body: unknown }]>): void {
    globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString()
        const route = routes.find(([needle]) => url.includes(needle))
        if (!route) throw new Error(`No stub for ${url}`)
        return new Response(JSON.stringify(route[1].body), {
            status: route[1].status,
            headers: { 'content-type': 'application/json' }
        })
    }) as typeof fetch
}

function seedSession(id: string): void {
    store.sessions.getOrCreateSession(
        id, { path: '/repo', host: 'box' }, null, 'default',
        undefined, undefined, undefined, id
    )
}

/** A task in the shape the review flow expects: a branch, and a live session. */
function reviewableTask(overrides: Partial<Parameters<Store['tasks']['create']>[0]> = {}): StoredTask {
    const task = store.tasks.create({
        namespace: 'default',
        title: 'Fix the parser',
        prompt: 'Fix the parser.',
        workdir: '/repo',
        machineId: 'box-1',
        spawn: { flavor: 'claude' },
        baseRef: 'main',
        ...overrides
    })
    seedSession('sess-1')
    store.tasks.startRun({
        taskId: task.id, namespace: 'default', origin: 'user',
        sessionId: 'sess-1', branch: 'hapi/fix', worktreePath: '/repo-worktrees/fix'
    })
    return store.tasks.get(task.id) as StoredTask
}

beforeEach(() => {
    store = new Store(':memory:')
    commands = []
    published = []
    mergedEvents = []
    tokens = { 'github.com': 'tok' }
    commandImpl = async () => ({ success: true, stdout: 'git@github.com:acme/widget.git', exitCode: 0 })
    service = new TaskReviewService({
        store,
        runCommand: async (sessionId, options) => {
            commands.push({ sessionId, command: options.command, cwd: options.cwd })
            return await commandImpl(sessionId, options)
        },
        readTokens: async () => tokens,
        onTaskChanged: (task) => published.push(task),
        onPullMerged: (namespace, pull) => mergedEvents.push({ namespace, pull })
    })
})

afterEach(() => {
    globalThis.fetch = originalFetch
    store.close()
})

describe('helpers', () => {
    it('parses a pull request URL back into its repo', () => {
        expect(parsePullRequestUrl('https://github.com/acme/widget/pull/7')).toEqual({
            host: 'github.com', owner: 'acme', repo: 'widget', number: 7
        })
        expect(parsePullRequestUrl('https://ghe.corp.example/team/sub/widget/pull/12')).toEqual({
            host: 'ghe.corp.example', owner: 'team/sub', repo: 'widget', number: 12
        })
        expect(parsePullRequestUrl('https://github.com/acme/widget')).toBeNull()
        expect(parsePullRequestUrl('nonsense')).toBeNull()
    })

    it('quotes a branch name safely', () => {
        expect(shellQuote('hapi/fix')).toBe(`'hapi/fix'`)
        expect(shellQuote("weird'name")).toBe(`'weird'\\''name'`)
    })

    it('puts the prompt in the pull request body', () => {
        const body = buildPullBody({ id: 'task-1', prompt: 'Fix it\nproperly' })
        expect(body).toContain('> Fix it')
        expect(body).toContain('> properly')
        expect(body).toContain('task-1')
    })
})

describe('openPullRequest', () => {
    it('reads the remote, pushes the branch, and opens the pull request', async () => {
        stubFetch([
            ['/pulls', { status: 201, body: OPEN_PULL }],
            ['/check-runs', { status: 200, body: { check_runs: [] } }]
        ])
        const task = reviewableTask()

        const result = await service.openPullRequest(task.id, 'default')
        expect(result.outcome).toBe('ok')
        if (result.outcome !== 'ok') return
        expect(result.value.url).toBe('https://github.com/acme/widget/pull/7')

        expect(commands[0].command).toBe('git remote get-url origin')
        expect(commands[1].command).toBe(`git push --set-upstream origin 'hapi/fix'`)
        // Both run in the worktree, not the source checkout.
        expect(commands[1].cwd).toBe('/repo-worktrees/fix')

        // Cached on the task and broadcast.
        const stored = store.tasks.get(task.id)?.pullRequest as TaskPullRequest
        expect(stored.number).toBe(7)
        expect(published.at(-1)?.id).toBe(task.id)
    })

    it('refuses a task with no branch', async () => {
        const task = store.tasks.create({
            namespace: 'default', title: 't', prompt: 'p', workdir: '/repo', spawn: { flavor: 'claude' }
        })
        const result = await service.openPullRequest(task.id, 'default')
        expect(result.outcome).toBe('no-branch')
        expect(commands).toHaveLength(0)
    })

    it('refuses when the session is gone, because the push needs the machine', async () => {
        const task = reviewableTask()
        store.tasks.finishRun(store.tasks.getActiveRun(task.id)!.id, {
            status: 'succeeded', clearSession: true
        })

        const result = await service.openPullRequest(task.id, 'default')
        expect(result.outcome).toBe('no-session')
        if (result.outcome !== 'no-session') return
        expect(result.message).toContain('Resume the task')
    })

    it('reports a repo with no origin remote', async () => {
        commandImpl = async () => ({ success: true, stdout: '', exitCode: 0 })
        const task = reviewableTask()

        const result = await service.openPullRequest(task.id, 'default')
        expect(result.outcome).toBe('rejected')
    })

    it('stops at a rejected push instead of opening a doomed pull request', async () => {
        commandImpl = async (_sessionId, options) => options.command.startsWith('git push')
            ? { success: false, stderr: 'protected branch hook declined', exitCode: 1 }
            : { success: true, stdout: 'git@github.com:acme/widget.git', exitCode: 0 }
        const task = reviewableTask()

        const result = await service.openPullRequest(task.id, 'default')
        expect(result.outcome).toBe('push-failed')
        if (result.outcome !== 'push-failed') return
        expect(result.message).toContain('protected branch')
    })

    it('reports a missing token before touching the machine any further', async () => {
        tokens = {}
        const task = reviewableTask()

        const result = await service.openPullRequest(task.id, 'default')
        expect(result).toEqual({ outcome: 'no-token', host: 'github.com' })
        // The remote was read, but nothing was pushed.
        expect(commands).toHaveLength(1)
    })

    it('names an unsupported forge', async () => {
        commandImpl = async () => ({ success: true, stdout: 'git@gitlab.com:acme/widget.git', exitCode: 0 })
        tokens = { 'gitlab.com': 'tok' }
        const task = reviewableTask()

        expect(await service.openPullRequest(task.id, 'default'))
            .toEqual({ outcome: 'unsupported-host', host: 'gitlab.com' })
    })

    it('adopts the pull request that already exists for the branch', async () => {
        stubFetch([
            ['/pulls?state=open', { status: 200, body: [OPEN_PULL] }],
            ['/pulls', { status: 422, body: { message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'custom', message: 'A pull request already exists for acme:hapi/fix.' }] } }],
            ['/check-runs', { status: 200, body: { check_runs: [] } }]
        ])
        const task = reviewableTask()

        const result = await service.openPullRequest(task.id, 'default')
        expect(result.outcome).toBe('ok')
        if (result.outcome !== 'ok') return
        expect(result.value.number).toBe(7)
        expect((store.tasks.get(task.id)?.pullRequest as TaskPullRequest).number).toBe(7)
    })

    it('falls back to the default branch when the pinned base is a commit sha', async () => {
        let pullBody: Record<string, unknown> = {}
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input.toString()
            if (url.endsWith('/repos/acme/widget')) {
                return new Response(JSON.stringify({ default_branch: 'trunk' }), { status: 200 })
            }
            if (url.includes('/check-runs')) {
                return new Response(JSON.stringify({ check_runs: [] }), { status: 200 })
            }
            // Only the create call; the snapshot's follow-up reads have no body.
            if (init?.method === 'POST') pullBody = JSON.parse(init.body as string)
            return new Response(JSON.stringify(OPEN_PULL), { status: 201 })
        }) as typeof fetch

        const task = reviewableTask({ baseRef: 'a1b2c3d4e5f6' })
        const result = await service.openPullRequest(task.id, 'default')

        expect(result.outcome).toBe('ok')
        expect(pullBody.base).toBe('trunk')
    })

    it('turns a remote-tracking base ref into the branch it tracks', async () => {
        let pullBody: Record<string, unknown> = {}
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input.toString()
            if (url.includes('/check-runs')) {
                return new Response(JSON.stringify({ check_runs: [] }), { status: 200 })
            }
            if (init?.method === 'POST') pullBody = JSON.parse(init.body as string)
            return new Response(JSON.stringify(OPEN_PULL), { status: 201 })
        }) as typeof fetch

        const task = reviewableTask({ baseRef: 'origin/main' })
        await service.openPullRequest(task.id, 'default')

        expect(pullBody.base).toBe('main')
    })

    it('keeps a bug fix card\'s report out of the PR and pushes without hooks', async () => {
        let pullBody: Record<string, unknown> = {}
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input.toString()
            if (url.includes('/check-runs')) {
                return new Response(JSON.stringify({ check_runs: [] }), { status: 200 })
            }
            if (init?.method === 'POST') pullBody = JSON.parse(init.body as string)
            return new Response(JSON.stringify(OPEN_PULL), { status: 201 })
        }) as typeof fetch

        const task = reviewableTask({ prompt: 'Report: 我是 lr，路径 /home/lr/secret' })
        const report = store.bugReports.create({
            namespace: 'default', sourceHub: 'h', reporterId: 'lr', reporterName: 'lr', text: '路径 /home/lr/secret',
            sessionId: null, taskId: null, screenshots: [], context: null
        }, 1)
        store.bugReports.setFix(report.id, { taskId: task.id, startedAt: 1, cannotReproduce: 0, pullRequestUrl: null })

        await service.openPullRequest(task.id, 'default')

        expect(String(pullBody.body)).toContain(report.id.slice(0, 8))
        expect(String(pullBody.body)).not.toContain('/home/lr')
        expect(commands.find((c) => c.command.includes('push'))?.command).toContain('--no-verify')
    })

    it('honours an explicit base branch and draft flag', async () => {
        let pullBody: Record<string, unknown> = {}
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input.toString()
            if (url.includes('/check-runs')) {
                return new Response(JSON.stringify({ check_runs: [] }), { status: 200 })
            }
            // Only the create call; the snapshot's follow-up reads have no body.
            if (init?.method === 'POST') pullBody = JSON.parse(init.body as string)
            return new Response(JSON.stringify(OPEN_PULL), { status: 201 })
        }) as typeof fetch

        const task = reviewableTask()
        await service.openPullRequest(task.id, 'default', { baseBranch: 'develop', draft: true, title: 'WIP' })

        expect(pullBody).toMatchObject({ base: 'develop', draft: true, title: 'WIP' })
    })
})

describe('refreshPullRequest', () => {
    it('works without a session, from the stored URL alone', async () => {
        stubFetch([
            ['/pulls', { status: 201, body: OPEN_PULL }],
            ['/check-runs', { status: 200, body: { check_runs: [] } }]
        ])
        const task = reviewableTask()
        await service.openPullRequest(task.id, 'default')

        // The agent is long gone by review time.
        store.tasks.finishRun(store.tasks.getActiveRun(task.id)!.id, {
            status: 'succeeded', column: 'review', clearSession: true
        })
        commands.length = 0

        stubFetch([
            ['/pulls/7', { status: 200, body: { ...OPEN_PULL, state: 'closed', merged_at: '2026-01-01T00:00:00Z' } }],
            ['/check-runs', { status: 200, body: { check_runs: [{ status: 'completed', conclusion: 'success' }] } }]
        ])

        const result = await service.refreshPullRequest(task.id, 'default')
        expect(result.outcome).toBe('ok')
        if (result.outcome !== 'ok') return
        expect(result.value.state).toBe('merged')
        expect(result.value.checks).toBe('passing')
        // No machine was involved.
        expect(commands).toHaveLength(0)
    })

    it('reports a task with no pull request', async () => {
        const task = reviewableTask()
        const result = await service.refreshPullRequest(task.id, 'default')
        expect(result.outcome).toBe('no-pull-request')
    })

    it('404s an unknown task', async () => {
        expect((await service.refreshPullRequest('nope', 'default')).outcome).toBe('task-not-found')
    })

    it('auto-settles pending/accepted handoffs and moves ordinary cards to done on external merge while keeping conversation, running, and archived cards in place', async () => {
        const seedOpenPrCard = (opts: {
            number: number
            column: string
            kind?: 'task' | 'conversation'
            archived?: boolean
            handoffDecision?: 'accepted' | 'rejected' | 'superseded' | null
        }) => {
            const task = store.tasks.create({
                namespace: 'default',
                title: `PR #${opts.number}`,
                prompt: 'p',
                workdir: '/repo',
                machineId: 'box-1',
                column: opts.column,
                spawn: { flavor: 'codex', ...(opts.kind ? { kind: opts.kind } : {}) }
            })
            store.tasks.setPullRequest(task.id, 'default', {
                url: `https://github.com/acme/widget/pull/${opts.number}`,
                number: opts.number,
                state: 'open',
                title: `PR #${opts.number}`,
                headBranch: `feat/pr-${opts.number}`,
                baseBranch: 'main',
                isDraft: false,
                mergeable: true,
                checks: 'passing',
                checkedAt: 1,
                headSha: `sha-${opts.number}`
            })
            const handoff = store.taskHandoffs.create({
                taskId: task.id,
                changes: ['change'],
                checks: [],
                evidence: []
            })
            if (opts.handoffDecision === 'accepted' || opts.handoffDecision === 'rejected') {
                store.taskHandoffs.decide(handoff.id, opts.handoffDecision, opts.handoffDecision === 'rejected' ? 'fix first' : null)
            } else if (opts.handoffDecision === 'superseded') {
                store.taskHandoffs.supersedePending(task.id)
            }
            if (opts.archived) {
                store.tasks.archive(task.id, 'default')
            }
            return { task: store.tasks.get(task.id)!, handoff }
        }

        const pendingCard = seedOpenPrCard({ number: 11, column: 'review', handoffDecision: null })
        const acceptedCard = seedOpenPrCard({ number: 12, column: 'review', handoffDecision: 'accepted' })
        const rejectedCard = seedOpenPrCard({ number: 13, column: 'review', handoffDecision: 'rejected' })
        const convCard = seedOpenPrCard({ number: 14, column: 'review', kind: 'conversation', handoffDecision: null })
        const runningCard = seedOpenPrCard({ number: 15, column: 'running', handoffDecision: null })
        const archivedCard = seedOpenPrCard({ number: 16, column: 'review', archived: true, handoffDecision: null })

        globalThis.fetch = (async (input: string | URL | Request) => {
            const url = typeof input === 'string' ? input : input.toString()
            if (url.includes('/reviews')) return new Response(JSON.stringify([]), { status: 200 })
            if (url.includes('/check-runs')) return new Response(JSON.stringify({ check_runs: [] }), { status: 200 })
            if (url.includes('/status')) return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
            const match = url.match(/\/pulls\/(\d+)$/)
            if (!match) throw new Error(`Unexpected URL ${url}`)
            const num = Number(match[1])
            return new Response(JSON.stringify({
                ...OPEN_PULL,
                number: num,
                html_url: `https://github.com/acme/widget/pull/${num}`,
                state: 'closed',
                merged_at: '2026-01-02T00:00:00Z',
                merge_commit_sha: `merge-${num}`,
                head: { ref: `feat/pr-${num}`, sha: `sha-${num}` }
            }), { status: 200 })
        }) as typeof fetch

        for (const item of [pendingCard, acceptedCard, rejectedCard, convCard, runningCard, archivedCard]) {
            const res = await service.refreshPullRequest(item.task.id, 'default')
            expect(res.outcome).toBe('ok')
        }

        // Ordinary review cards move to done; pending/accepted handoffs settle to merged; rejected stays rejected.
        expect(store.tasks.get(pendingCard.task.id)?.column).toBe('done')
        expect(store.taskHandoffs.get(pendingCard.handoff.id)?.decision).toBe('merged')

        expect(store.tasks.get(acceptedCard.task.id)?.column).toBe('done')
        expect(store.taskHandoffs.get(acceptedCard.handoff.id)?.decision).toBe('merged')

        expect(store.tasks.get(rejectedCard.task.id)?.column).toBe('done')
        expect(store.taskHandoffs.get(rejectedCard.handoff.id)?.decision).toBe('rejected')

        // Conversation card settles its handoff to merged but remains in review.
        expect(store.tasks.get(convCard.task.id)?.column).toBe('review')
        expect(store.taskHandoffs.get(convCard.handoff.id)?.decision).toBe('merged')

        // Running and archived cards settle handoffs without forcing column transitions.
        expect(store.tasks.get(runningCard.task.id)?.column).toBe('running')
        expect(store.taskHandoffs.get(runningCard.handoff.id)?.decision).toBe('merged')

        expect(store.tasks.get(archivedCard.task.id)?.column).toBe('review')
        expect(store.tasks.get(archivedCard.task.id)?.archivedAt).not.toBeNull()
        expect(store.taskHandoffs.get(archivedCard.handoff.id)?.decision).toBe('merged')

        // Exactly one broadcast and one onPullMerged per transitioned card, with final column already reflected.
        expect(published).toHaveLength(6)
        expect(published.find((t) => t.id === pendingCard.task.id)?.column).toBe('done')
        expect(published.find((t) => t.id === convCard.task.id)?.column).toBe('review')
        expect(mergedEvents).toHaveLength(6)

        // Re-refreshing an already-merged PR stays quiet and does not re-move or re-fire callbacks.
        store.tasks.move(pendingCard.task.id, 'default', 'review')
        published.length = 0
        mergedEvents.length = 0
        await service.refreshPullRequest(pendingCard.task.id, 'default')
        expect(store.tasks.get(pendingCard.task.id)?.column).toBe('review')
        expect(published).toHaveLength(0)
        expect(mergedEvents).toHaveLength(0)
    })

    it('settles active task runs to succeeded when PR merge auto-closes a card into done', async () => {
        const task = reviewableTask()
        store.tasks.move(task.id, 'default', 'review')
        store.tasks.setPullRequest(task.id, 'default', {
            url: OPEN_PULL.html_url,
            number: OPEN_PULL.number,
            state: 'open',
            title: OPEN_PULL.title,
            headBranch: OPEN_PULL.head.ref,
            baseBranch: OPEN_PULL.base.ref,
            isDraft: false,
            mergeable: true,
            checks: 'passing',
            checkedAt: 1,
            headSha: OPEN_PULL.head.sha
        })
        const activeRunBefore = store.tasks.getActiveRun(task.id)
        expect(activeRunBefore).not.toBeNull()

        stubFetch([
            ['/pulls/7/merge', { status: 200, body: { merged: true, sha: 'merge-sha-7' } }],
            ['/pulls/7/reviews', { status: 200, body: [] }],
            ['/pulls/7', { status: 200, body: { ...OPEN_PULL, state: 'closed', merged_at: '2026-01-02T00:00:00Z', merge_commit_sha: 'merge-sha-7' } }],
            ['/check-runs', { status: 200, body: { check_runs: [] } }],
            ['/status', { status: 200, body: { statuses: [] } }]
        ])

        const merged = await service.mergePullRequest(task.id, 'default', { method: 'squash' })
        expect(merged.outcome).toBe('ok')

        const updated = store.tasks.get(task.id)
        expect(updated?.column).toBe('done')
        expect(updated?.lastRunStatus).toBe('succeeded')
        expect(updated?.lastError).toBeNull()
        expect(updated?.currentSessionId).toBe('sess-1')
        expect(store.tasks.getActiveRun(task.id)).toBeNull()
        const settledRun = store.tasks.getRun(activeRunBefore!.id)
        expect(settledRun?.status).toBe('succeeded')
        expect(settledRun?.endedAt).not.toBeNull()
        expect(settledRun?.error).toBeNull()
        expect(published.at(-1)?.lastRunStatus).toBe('succeeded')
    })
})

describe('adoptPullRequest', () => {
    // A PR the agent opened with `gh pr create`, possibly from a branch of its own.
    const AGENT_PULL = { ...OPEN_PULL, head: { ref: 'agent/own-branch', sha: 'def' }, created_at: '2999-01-01T00:00:00Z' }

    function stubAgentPull(body: Record<string, unknown> = AGENT_PULL): void {
        stubFetch([
            ['/pulls/7/reviews', { status: 200, body: [] }],
            ['/pulls/7', { status: 200, body }],
            ['/check-runs', { status: 200, body: { check_runs: [] } }],
            ['/status', { status: 200, body: { statuses: [] } }]
        ])
    }

    it('attaches a PR opened from another branch and tells the board', async () => {
        stubAgentPull()
        const task = reviewableTask()
        const result = await service.adoptPullRequest(task.id, 'default', AGENT_PULL.html_url)
        expect(result.outcome).toBe('ok')
        expect(store.tasks.get(task.id)?.pullRequest).toMatchObject({ number: 7, headBranch: 'agent/own-branch' })
        expect(published).toHaveLength(1)
    })

    it('does not take a PR opened before the card', async () => {
        stubAgentPull({ ...AGENT_PULL, created_at: '2000-01-01T00:00:00Z' })
        const task = reviewableTask()
        const result = await service.adoptPullRequest(task.id, 'default', AGENT_PULL.html_url)
        expect(result.outcome).toBe('rejected')
        expect(store.tasks.get(task.id)?.pullRequest).toBeNull()
    })

    it('does not take a PR another card already has, or replace an open one', async () => {
        stubAgentPull()
        const first = reviewableTask()
        await service.adoptPullRequest(first.id, 'default', AGENT_PULL.html_url)
        const second = store.tasks.create({ namespace: 'default', title: 't', prompt: 'p', workdir: '/repo', machineId: 'box-1', spawn: { flavor: 'claude' } })
        expect((await service.adoptPullRequest(second.id, 'default', AGENT_PULL.html_url)).outcome).toBe('rejected')

        const other = 'https://github.com/acme/widget/pull/8'
        expect((await service.adoptPullRequest(first.id, 'default', other)).outcome).toBe('rejected')
        expect(store.tasks.get(first.id)?.pullRequest).toMatchObject({ number: 7 })
    })

    it('stays quiet when a refresh changes nothing but the check time', async () => {
        stubAgentPull()
        const task = reviewableTask()
        await service.adoptPullRequest(task.id, 'default', AGENT_PULL.html_url)
        published.length = 0

        await service.refreshPullRequest(task.id, 'default')
        expect(published).toHaveLength(0)

        stubAgentPull({ ...AGENT_PULL, state: 'closed', merged_at: '2999-01-02T00:00:00Z' })
        await service.refreshPullRequest(task.id, 'default')
        expect(published).toHaveLength(1)
    })

    it('reuses cached diffBreakdown across refreshes until headSha changes', async () => {
        let filesCalls = 0
        let currentSha = 'sha-v1'
        globalThis.fetch = (async (input: string | URL | Request) => {
            const url = typeof input === 'string' ? input : input.toString()
            if (url.includes('/pulls/7/files')) {
                filesCalls += 1
                const files = currentSha === 'sha-v1'
                    ? [{ filename: 'src/a.ts', additions: 10, deletions: 2 }]
                    : [
                        { filename: 'src/a.ts', additions: 10, deletions: 2 },
                        { filename: 'src/a.test.ts', additions: 25, deletions: 0 }
                    ]
                return new Response(JSON.stringify(files), { status: 200, headers: { 'content-type': 'application/json' } })
            }
            if (url.includes('/pulls/7/reviews')) return new Response(JSON.stringify([]), { status: 200 })
            if (url.includes('/check-runs')) return new Response(JSON.stringify({ check_runs: [] }), { status: 200 })
            if (url.includes('/status')) return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
            return new Response(JSON.stringify({
                ...AGENT_PULL,
                head: { ref: 'agent/own-branch', sha: currentSha },
                changed_files: currentSha === 'sha-v1' ? 1 : 2
            }), { status: 200 })
        }) as typeof fetch

        const task = reviewableTask()
        const adopted = await service.adoptPullRequest(task.id, 'default', AGENT_PULL.html_url)
        expect(adopted.outcome).toBe('ok')
        expect(filesCalls).toBe(1)
        if (adopted.outcome !== 'ok') return
        expect(adopted.value.diffBreakdown?.source).toEqual({ added: 10, removed: 2, files: 1 })

        // Same headSha: skips /files completely and stays quiet.
        published.length = 0
        const sameHead = await service.refreshPullRequest(task.id, 'default')
        expect(sameHead.outcome).toBe('ok')
        expect(filesCalls).toBe(1)
        expect(published).toHaveLength(0)

        // New headSha: fetches /files again and updates cached breakdown.
        currentSha = 'sha-v2'
        const movedHead = await service.refreshPullRequest(task.id, 'default')
        expect(movedHead.outcome).toBe('ok')
        expect(filesCalls).toBe(2)
        if (movedHead.outcome !== 'ok') return
        expect(movedHead.value.diffBreakdown?.tests).toEqual({ added: 25, removed: 0, files: 1 })
        expect(published).toHaveLength(1)
    })
})

describe('forgetPullRequest', () => {
    it('clears the cached pull request', async () => {
        stubFetch([
            ['/pulls', { status: 201, body: OPEN_PULL }],
            ['/check-runs', { status: 200, body: { check_runs: [] } }]
        ])
        const task = reviewableTask()
        await service.openPullRequest(task.id, 'default')

        const result = service.forgetPullRequest(task.id, 'default')
        expect(result.outcome === 'ok' ? result.value.pullRequest : 'not ok').toBeNull()
        expect(store.tasks.get(task.id)?.pullRequest).toBeNull()
    })
})

describe('owner-only', () => {
    // The git host tokens are the owner's and reach every repo the owner can,
    // so another namespace must not be able to drive a forge call with them --
    // e.g. by pointing its task's `origin` at the owner's private repo.
    function foreignTask(): StoredTask {
        const task = store.tasks.create({
            namespace: 'tenant',
            title: 'Steal',
            prompt: 'x',
            workdir: '/repo',
            machineId: 'box-1',
            spawn: { flavor: 'claude' }
        })
        return store.tasks.update(task.id, 'tenant', { branch: 'hapi/x' }) as StoredTask
    }

    it('refuses every review action outside the owner namespace without running anything', async () => {
        globalThis.fetch = (async () => { throw new Error('no forge call expected') }) as unknown as typeof fetch
        const task = foreignTask()

        expect(await service.openPullRequest(task.id, 'tenant')).toEqual({ outcome: 'owner-only' })
        expect(await service.refreshPullRequest(task.id, 'tenant')).toEqual({ outcome: 'owner-only' })
        expect(service.forgetPullRequest(task.id, 'tenant')).toEqual({ outcome: 'owner-only' })
        expect(await service.adoptPullRequest(task.id, 'tenant', OPEN_PULL.html_url)).toEqual({ outcome: 'owner-only' })
        expect(commands).toHaveLength(0)
    })
})

describe('checkWorktreeCommits', () => {
    it('detects commits ahead of baseRef and dirty status via read-only --no-optional-locks git commands', async () => {
        const task = reviewableTask({ baseRef: 'main', isolation: 'worktree' })
        commandImpl = async (_sessionId, options) => {
            if (options.command.includes('status --porcelain')) {
                return { success: true, stdout: ' M src/index.ts\n', exitCode: 0 }
            }
            if (options.command.includes('rev-list --count')) {
                return { success: true, stdout: '3\n', exitCode: 0 }
            }
            return { success: false, stderr: 'unexpected command', exitCode: 1 }
        }

        const result = await service.checkWorktreeCommits(task.id, 'default')
        expect(result).toEqual({
            outcome: 'ok',
            value: {
                hasCommitsAhead: true,
                aheadCount: 3,
                branch: 'hapi/fix',
                baseRef: 'main',
                dirty: true
            }
        })
        expect(commands.every((entry) => entry.command.startsWith('git --no-optional-locks '))).toBe(true)
        expect(commands.every((entry) => entry.cwd === '/repo-worktrees/fix')).toBe(true)
    })

    it('resolves origin/HEAD when baseRef is null and skips tasks that are simple or already have a PR', async () => {
        const unpinned = reviewableTask({ baseRef: null, isolation: 'worktree' })
        commandImpl = async (_sessionId, options) => {
            if (options.command.includes('status --porcelain')) {
                return { success: true, stdout: '', exitCode: 0 }
            }
            if (options.command.includes('symbolic-ref')) {
                return { success: true, stdout: 'origin/main\n', exitCode: 0 }
            }
            if (options.command.includes(`'origin/main..HEAD'`)) {
                return { success: true, stdout: '2\n', exitCode: 0 }
            }
            return { success: false, exitCode: 1 }
        }

        const result = await service.checkWorktreeCommits(unpinned.id, 'default')
        expect(result).toEqual({
            outcome: 'ok',
            value: {
                hasCommitsAhead: true,
                aheadCount: 2,
                branch: 'hapi/fix',
                baseRef: 'origin/main',
                dirty: false
            }
        })

        // Task with existing PR short-circuits without running git.
        commands.length = 0
        store.tasks.setPullRequest(unpinned.id, 'default', {
            url: 'https://github.com/acme/widget/pull/7',
            number: 7,
            state: 'open',
            title: 'PR',
            headBranch: 'hapi/fix',
            baseBranch: 'main',
            isDraft: false,
            mergeable: true,
            checks: 'passing',
            checkedAt: Date.now()
        })
        const withPr = await service.checkWorktreeCommits(unpinned.id, 'default')
        expect(withPr).toEqual({
            outcome: 'ok',
            value: {
                hasCommitsAhead: false,
                aheadCount: 0,
                branch: 'hapi/fix',
                baseRef: null,
                dirty: false,
                reason: 'has_pull_request'
            }
        })
        expect(commands).toHaveLength(0)

        // Simple-mode task short-circuits without running git.
        const simple = store.tasks.create({
            namespace: 'default',
            title: 'Simple',
            prompt: 'p',
            workdir: '/workspace/repo',
            isolation: 'simple',
            spawn: { flavor: 'claude' }
        })
        const simpleRes = await service.checkWorktreeCommits(simple.id, 'default')
        expect(simpleRes.outcome === 'ok' && simpleRes.value.reason).toBe('not_worktree')
    })

    it('falls back gracefully to probeWorktree when session is offline and tolerates command timeouts', async () => {
        const task = reviewableTask({ baseRef: 'main', isolation: 'worktree' })
        const offlineService = new TaskReviewService({
            store,
            runCommand: async () => { throw new Error('should not call runCommand when session is inactive') },
            isSessionActive: () => false,
            probeWorktree: async () => ({ outcome: 'unmerged', branch: 'hapi/fix' }),
            readTokens: async () => tokens
        })

        const probed = await offlineService.checkWorktreeCommits(task.id, 'default')
        expect(probed).toEqual({
            outcome: 'ok',
            value: {
                hasCommitsAhead: true,
                aheadCount: 1,
                branch: 'hapi/fix',
                baseRef: 'main',
                dirty: false
            }
        })

        // Timeout fault tolerance: returns safe zero result instead of throwing.
        commandImpl = async () => ({ success: false, error: 'Command timed out', exitCode: -1 })
        const timedOut = await service.checkWorktreeCommits(task.id, 'default')
        expect(timedOut).toEqual({
            outcome: 'ok',
            value: {
                hasCommitsAhead: false,
                aheadCount: 0,
                branch: 'hapi/fix',
                baseRef: 'main',
                dirty: false,
                reason: 'timeout'
            }
        })
    })
})
