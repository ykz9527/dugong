import { afterEach, describe, expect, it } from 'bun:test'
import {
    createPull,
    findPullByHead,
    getPull,
    listFailedWorkflowRuns,
    listLabeledIssues,
    listWorkflowRunFailedJobs,
    mergePull,
    rateLimitRetryAt,
    resetGitHubRateLimitForTests,
    rollUpChecks,
    rollUpReviews
} from './github'
import type { GitHostTarget } from './types'

const TARGET: GitHostTarget = {
    kind: 'github',
    apiBase: 'https://api.github.com',
    host: 'github.com',
    owner: 'acme',
    repo: 'widget',
    token: 'tok'
}

const originalFetch = globalThis.fetch

afterEach(() => {
    globalThis.fetch = originalFetch
    resetGitHubRateLimitForTests()
})

type Route = { status: number; body: unknown; headers?: Record<string, string> }

/** Route table keyed by a substring of the request URL, in insertion order. */
function stubFetch(routes: Array<[string, Route]>): { calls: Array<{ url: string; method: string; body: unknown }> } {
    const calls: Array<{ url: string; method: string; body: unknown }> = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString()
        calls.push({
            url,
            method: init?.method ?? 'GET',
            body: typeof init?.body === 'string' ? JSON.parse(init.body) : null
        })
        const route = routes.find(([needle]) => url.includes(needle))
        if (!route) throw new Error(`No stub for ${url}`)
        return new Response(JSON.stringify(route[1].body), {
            status: route[1].status,
            headers: { 'content-type': 'application/json', ...route[1].headers }
        })
    }) as typeof fetch
    return { calls }
}

const OPEN_PULL = {
    number: 42,
    html_url: 'https://github.com/acme/widget/pull/42',
    title: 'Fix the parser',
    state: 'open',
    draft: false,
    mergeable: true,
    head: { ref: 'hapi/fix', sha: 'abc123' },
    base: { ref: 'main' }
}

describe('rollUpChecks', () => {
    it('reports none when there are no runs', () => {
        expect(rollUpChecks([])).toBe('none')
    })

    it('lets a failure outrank anything still running', () => {
        expect(rollUpChecks([
            { status: 'in_progress' },
            { status: 'completed', conclusion: 'failure' }
        ])).toBe('failing')
    })

    it('reports pending while any run is unfinished', () => {
        expect(rollUpChecks([
            { status: 'completed', conclusion: 'success' },
            { status: 'queued' }
        ])).toBe('pending')
    })

    it('counts timed out and cancelled as failures', () => {
        expect(rollUpChecks([{ status: 'completed', conclusion: 'timed_out' }])).toBe('failing')
        expect(rollUpChecks([{ status: 'completed', conclusion: 'cancelled' }])).toBe('failing')
    })

    it('treats skipped and neutral as non-blocking', () => {
        expect(rollUpChecks([
            { status: 'completed', conclusion: 'skipped' },
            { status: 'completed', conclusion: 'neutral' },
            { status: 'completed', conclusion: 'success' }
        ])).toBe('passing')
    })
})

describe('createPull', () => {
    it('opens a pull request and rolls its checks up', async () => {
        const { calls } = stubFetch([
            ['/pulls', { status: 201, body: OPEN_PULL }],
            ['/check-runs', { status: 200, body: { check_runs: [{ status: 'completed', conclusion: 'success' }] } }]
        ])

        const result = await createPull(TARGET, {
            title: 'Fix the parser',
            body: 'body',
            headBranch: 'hapi/fix',
            baseBranch: 'main',
            draft: false
        })

        expect(result.outcome).toBe('ok')
        if (result.outcome !== 'ok') return
        expect(result.value).toMatchObject({
            url: 'https://github.com/acme/widget/pull/42',
            number: 42,
            state: 'open',
            headBranch: 'hapi/fix',
            baseBranch: 'main',
            mergeable: true,
            checks: 'passing'
        })
        expect(calls[0].body).toMatchObject({ head: 'hapi/fix', base: 'main', draft: false })
    })

    it('surfaces an existing pull request instead of failing on the 422', async () => {
        stubFetch([
            // Order matters: the list query also contains "/pulls".
            ['/pulls?state=open', { status: 200, body: [OPEN_PULL] }],
            ['/pulls', { status: 422, body: { message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'custom', message: 'A pull request already exists for acme:hapi/fix.' }] } }],
            ['/check-runs', { status: 200, body: { check_runs: [] } }]
        ])

        const result = await createPull(TARGET, {
            title: 't', body: 'b', headBranch: 'hapi/fix', baseBranch: 'main', draft: false
        })

        expect(result.outcome).toBe('already-exists')
        if (result.outcome !== 'already-exists') return
        expect(result.url).toBe('https://github.com/acme/widget/pull/42')
    })

    it('says why GitHub refused, not just "Validation Failed"', async () => {
        stubFetch([['/pulls', { status: 422, body: { message: 'Validation Failed', errors: [{ resource: 'Issue', code: 'custom', message: 'must be a collaborator' }] } }]])
        const result = await createPull(TARGET, {
            title: 't', body: 'b', headBranch: 'b', baseBranch: 'main', draft: false
        })
        expect(result).toMatchObject({
            outcome: 'rejected',
            message: 'Validation Failed: must be a collaborator',
            errorKind: 'unknown'
        })
        if (result.outcome !== 'ok') expect(result.remediation).toBeTruthy()
    })

    it('classifies an expired token', async () => {
        stubFetch([['/pulls', { status: 401, body: { message: 'Bad credentials' } }]])
        const result = await createPull(TARGET, {
            title: 't', body: 'b', headBranch: 'b', baseBranch: 'main', draft: false
        })
        expect(result).toMatchObject({
            outcome: 'unauthorized',
            message: 'Bad credentials',
            errorKind: 'auth_unavailable'
        })
        if (result.outcome !== 'ok') expect(result.remediation).toContain('gh auth status')
    })

    it('reports a network failure without throwing', async () => {
        globalThis.fetch = (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch
        const result = await createPull(TARGET, {
            title: 't', body: 'b', headBranch: 'b', baseBranch: 'main', draft: false
        })
        expect(result).toMatchObject({
            outcome: 'network-error',
            message: 'ECONNREFUSED',
            errorKind: 'network_timeout'
        })
        if (result.outcome !== 'ok') expect(result.remediation).toContain('githubstatus.com')
    })
})

describe('getPull', () => {
    it('reads merged state off merged_at, not the state field', async () => {
        stubFetch([
            ['/pulls/42', { status: 200, body: { ...OPEN_PULL, state: 'closed', merged_at: '2026-01-01T00:00:00Z' } }],
            ['/check-runs', { status: 200, body: { check_runs: [] } }]
        ])

        const result = await getPull(TARGET, 42)
        expect(result.outcome).toBe('ok')
        if (result.outcome !== 'ok') return
        expect(result.value.state).toBe('merged')
        expect(result.value.checks).toBe('none')
    })

    it('keeps a null mergeable rather than inventing false', async () => {
        stubFetch([
            ['/pulls/42', { status: 200, body: { ...OPEN_PULL, mergeable: null } }],
            ['/check-runs', { status: 200, body: { check_runs: [] } }]
        ])

        const result = await getPull(TARGET, 42)
        if (result.outcome !== 'ok') throw new Error('expected ok')
        expect(result.value.mergeable).toBeNull()
    })

    it('does not fail the pull request when the checks call is refused', async () => {
        stubFetch([
            ['/pulls/42', { status: 200, body: OPEN_PULL }],
            ['/check-runs', { status: 403, body: { message: 'Resource not accessible' } }]
        ])

        const result = await getPull(TARGET, 42)
        expect(result.outcome).toBe('ok')
        if (result.outcome !== 'ok') return
        expect(result.value.checks).toBeNull()
    })
})

describe('findPullByHead', () => {
    it('asks for open pull requests only, so a reused branch name cannot pick up an old closed one', async () => {
        const { calls } = stubFetch([
            ['/pulls?state=open', { status: 200, body: [] }]
        ])

        await findPullByHead(TARGET, 'hapi/fix')
        expect(calls[0].url).toContain('state=open')
    })

    it('qualifies the head with the owner', async () => {
        const { calls } = stubFetch([
            ['/pulls?state=open', { status: 200, body: [OPEN_PULL] }],
            ['/check-runs', { status: 200, body: { check_runs: [] } }]
        ])

        await findPullByHead(TARGET, 'hapi/fix')
        expect(calls[0].url).toContain(encodeURIComponent('acme:hapi/fix'))
    })

    it('reports not-found for a branch with no pull request', async () => {
        stubFetch([['/pulls?state=open', { status: 200, body: [] }]])
        const result = await findPullByHead(TARGET, 'hapi/none')
        expect(result.outcome).toBe('not-found')
    })
})

describe('PR snapshot details', () => {
    it('names failing checks and commit statuses on the head commit, and rolls up reviews', async () => {
        stubFetch([
            ['/pulls/42/reviews', { status: 200, body: [
                { user: { login: 'kai' }, state: 'CHANGES_REQUESTED' },
                { user: { login: 'ming' }, state: 'APPROVED' }
            ] }],
            ['/pulls/42', { status: 200, body: { ...OPEN_PULL, mergeable_state: 'dirty', created_at: '2026-12-16T00:00:00Z' } }],
            ['/check-runs', { status: 200, body: { check_runs: [
                { name: 'test', status: 'completed', conclusion: 'failure', html_url: 'https://ci/test' },
                { name: 'lint', status: 'completed', conclusion: 'success' }
            ] } }],
            ['/status', { status: 200, body: { statuses: [
                { context: 'deploy-preview', state: 'error', target_url: 'https://ci/preview' }
            ] } }]
        ])

        const result = await getPull(TARGET, 42)
        if (result.outcome !== 'ok') throw new Error('expected ok')
        expect(result.value).toMatchObject({
            headSha: 'abc123',
            mergeState: 'dirty',
            checks: 'failing',
            reviewDecision: 'changes_requested',
            failingChecks: [
                { name: 'test', url: 'https://ci/test' },
                { name: 'deploy-preview', url: 'https://ci/preview' }
            ],
            openedAt: Date.parse('2026-12-16T00:00:00Z')
        })
    })

    it('lets a later approval replace a reviewer\'s change request, and ignores comments', () => {
        expect(rollUpReviews([
            { user: { login: 'kai' }, state: 'CHANGES_REQUESTED' },
            { user: { login: 'kai' }, state: 'COMMENTED' },
            { user: { login: 'kai' }, state: 'APPROVED' }
        ])).toBe('approved')
        expect(rollUpReviews([{ user: { login: 'kai' }, state: 'COMMENTED' }])).toBe('none')
    })

    it('populates diffBreakdown from PR files and reuses cached breakdown when headSha is unchanged', async () => {
        const { calls } = stubFetch([
            ['/pulls/42/files?per_page=100', {
                status: 200,
                body: [
                    { filename: 'hub/src/gitHost/github.ts', additions: 30, deletions: 5 },
                    { filename: 'hub/src/gitHost/github.test.ts', additions: 80, deletions: 10 },
                    { filename: 'bun.lock', additions: 500, deletions: 0 }
                ]
            }],
            ['/pulls/42/reviews', { status: 200, body: [] }],
            ['/pulls/42', { status: 200, body: { ...OPEN_PULL, changed_files: 3 } }],
            ['/check-runs', { status: 200, body: { check_runs: [] } }],
            ['/status', { status: 200, body: { statuses: [] } }]
        ])

        const first = await getPull(TARGET, 42)
        if (first.outcome !== 'ok') throw new Error('expected ok')
        expect(first.value.diffBreakdown).toEqual({
            total: { added: 610, removed: 15, files: 3 },
            source: { added: 30, removed: 5, files: 1 },
            tests: { added: 80, removed: 10, files: 1 },
            generated: { added: 500, removed: 0, files: 1 }
        })
        expect(calls.some((c) => c.url.includes('/pulls/42/files'))).toBe(true)

        calls.length = 0
        const cached = await getPull(TARGET, 42, { cached: first.value })
        if (cached.outcome !== 'ok') throw new Error('expected ok')
        expect(cached.value.diffBreakdown).toEqual(first.value.diffBreakdown)
        expect(calls.some((c) => c.url.includes('/pulls/42/files'))).toBe(false)
    })

    it('refetches PR files when headSha changes and does not carry stale breakdown on failure', async () => {
        const priorBreakdown = {
            total: { added: 10, removed: 0, files: 1 },
            source: { added: 10, removed: 0, files: 1 },
            tests: { added: 0, removed: 0, files: 0 },
            generated: { added: 0, removed: 0, files: 0 }
        }
        const { calls } = stubFetch([
            ['/pulls/42/files?per_page=100', { status: 500, body: { message: 'Internal Server Error' } }],
            ['/pulls/42/reviews', { status: 200, body: [] }],
            ['/pulls/42', { status: 200, body: { ...OPEN_PULL, head: { ref: 'feat/fix', sha: 'def456' }, changed_files: 1 } }],
            ['/check-runs', { status: 200, body: { check_runs: [] } }],
            ['/status', { status: 200, body: { statuses: [] } }]
        ])

        const refreshed = await getPull(TARGET, 42, {
            cached: { headSha: 'abc123', diffBreakdown: priorBreakdown }
        })
        expect(refreshed.outcome).toBe('ok')
        if (refreshed.outcome !== 'ok') return
        expect(calls.some((c) => c.url.includes('/pulls/42/files'))).toBe(true)
        expect(refreshed.value.headSha).toBe('def456')
        expect(refreshed.value.diffBreakdown).toBeUndefined()
    })

    it('omits diffBreakdown when file list is paginated or truncated and skips /files when changed_files exceeds 100', async () => {
        const { calls: overBudgetCalls } = stubFetch([
            ['/pulls/42/reviews', { status: 200, body: [] }],
            ['/pulls/42', { status: 200, body: { ...OPEN_PULL, changed_files: 120 } }],
            ['/check-runs', { status: 200, body: { check_runs: [] } }],
            ['/status', { status: 200, body: { statuses: [] } }]
        ])
        const overBudget = await getPull(TARGET, 42)
        if (overBudget.outcome !== 'ok') throw new Error('expected ok')
        expect(overBudget.value.diffBreakdown).toBeUndefined()
        expect(overBudgetCalls.some((c) => c.url.includes('/pulls/42/files'))).toBe(false)

        stubFetch([
            ['/pulls/42/files?per_page=100', {
                status: 200,
                body: [{ filename: 'src/a.ts', additions: 5, deletions: 1 }],
                headers: { link: '<https://api.github.com/repos/acme/widget/pulls/42/files?page=2>; rel="next"' }
            }],
            ['/pulls/42/reviews', { status: 200, body: [] }],
            ['/pulls/42', { status: 200, body: OPEN_PULL }],
            ['/check-runs', { status: 200, body: { check_runs: [] } }],
            ['/status', { status: 200, body: { statuses: [] } }]
        ])
        const paginated = await getPull(TARGET, 42)
        if (paginated.outcome !== 'ok') throw new Error('expected ok')
        expect(paginated.value.diffBreakdown).toBeUndefined()

        const hundredFiles = Array.from({ length: 100 }, (_, i) => ({
            filename: `src/file-${i}.ts`,
            additions: 1,
            deletions: 0
        }))
        stubFetch([
            ['/pulls/42/files?per_page=100', { status: 200, body: hundredFiles }],
            ['/pulls/42/reviews', { status: 200, body: [] }],
            ['/pulls/42', { status: 200, body: OPEN_PULL }],
            ['/check-runs', { status: 200, body: { check_runs: [] } }],
            ['/status', { status: 200, body: { statuses: [] } }]
        ])
        const ambiguousHundred = await getPull(TARGET, 42)
        if (ambiguousHundred.outcome !== 'ok') throw new Error('expected ok')
        expect(ambiguousHundred.value.diffBreakdown).toBeUndefined()
    })
})

describe('rate limits', () => {
    const response = (status: number, headers: Record<string, string>) => ({ status, headers: new Headers(headers) })

    it('tells the rate limit apart from a bad token', () => {
        expect(rateLimitRetryAt(response(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '2000' }), {}, 0)).toBe(2_000_000)
        expect(rateLimitRetryAt(response(429, { 'retry-after': '30' }), {}, 1000)).toBe(31_000)
        expect(rateLimitRetryAt(response(403, {}), { message: 'You have exceeded a secondary rate limit' }, 0)).toBe(60_000)
        expect(rateLimitRetryAt(response(403, { 'x-ratelimit-remaining': '4000' }), { message: 'Resource not accessible' }, 0)).toBeNull()
        expect(rateLimitRetryAt(response(401, {}), {}, 0)).toBeNull()
    })

    it('reports rate-limited instead of unauthorized and clamps reset time', async () => {
        const fakeNow = 1_700_000_000_000
        resetGitHubRateLimitForTests(() => fakeNow)
        globalThis.fetch = (async () => new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
            status: 403,
            headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '2000000000' }
        })) as unknown as typeof fetch
        const result = await getPull(TARGET, 42)
        expect(result).toMatchObject({
            outcome: 'rate-limited',
            message: 'API rate limit exceeded',
            retryAt: fakeNow + 3_600_000,
            resetAtMs: fakeNow + 3_600_000,
            errorKind: 'rate_limit_rest'
        })
        if (result.outcome === 'rate-limited') {
            expect(result.remediation).toContain(new Date(fakeNow + 3_600_000).toISOString())
        }
    })

    it('short-circuits subsequent REST calls with 0 fetches while blocked and recovers after reset', async () => {
        let fakeNow = 1_700_000_000_000
        resetGitHubRateLimitForTests(() => fakeNow)

        let fetchCount = 0
        let shouldLimit = true
        globalThis.fetch = (async (input: string | URL | Request) => {
            fetchCount += 1
            const url = typeof input === 'string' ? input : input.toString()
            if (shouldLimit) {
                return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
                    status: 403,
                    headers: {
                        'x-ratelimit-remaining': '0',
                        'x-ratelimit-reset': String(Math.floor(fakeNow / 1000) + 120)
                    }
                })
            }
            if (url.includes('/reviews')) return new Response(JSON.stringify([]), { status: 200 })
            if (url.includes('/check-runs')) return new Response(JSON.stringify({ check_runs: [] }), { status: 200 })
            if (url.includes('/status')) return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
            if (url.includes('/files')) return new Response(JSON.stringify([]), { status: 200 })
            return new Response(JSON.stringify(OPEN_PULL), { status: 200 })
        }) as typeof fetch

        const first = await getPull(TARGET, 42)
        expect(first.outcome).toBe('rate-limited')
        expect(fetchCount).toBe(1)

        // Within block window: 0 additional fetches across different endpoints on the same bucket.
        fakeNow += 30_000
        const second = await getPull(TARGET, 42)
        const third = await listLabeledIssues(TARGET, 'dugong')
        expect(second).toMatchObject({
            outcome: 'rate-limited',
            errorKind: 'rate_limit_rest',
            resetAtMs: 1_700_000_120_000
        })
        expect(third).toMatchObject({
            outcome: 'rate-limited',
            errorKind: 'rate_limit_rest',
            resetAtMs: 1_700_000_120_000
        })
        expect(fetchCount).toBe(1)

        // Advance to resetAtMs -> half-open probe fires, succeeds, and clears breaker state.
        fakeNow = 1_700_000_120_000
        shouldLimit = false
        const recovered = await getPull(TARGET, 42)
        expect(recovered.outcome).toBe('ok')
        expect(fetchCount).toBeGreaterThan(1)
    })

    it('surfaces rate limit and preserves cached checks/reviews on transient detail timeouts in getPull', async () => {
        const fakeNow = 1_700_000_000_000
        resetGitHubRateLimitForTests(() => fakeNow)
        const cachedSnapshot = {
            headSha: 'abc123',
            checks: 'passing' as const,
            failingChecks: [],
            reviewDecision: 'approved' as const,
            diffBreakdown: {
                total: { added: 5, removed: 1, files: 1 },
                source: { added: 5, removed: 1, files: 1 },
                tests: { added: 0, removed: 0, files: 0 },
                generated: { added: 0, removed: 0, files: 0 }
            }
        }

        // Secondary check-runs 503 on unchanged headSha preserves cached checks & reviews.
        stubFetch([
            ['/pulls/42/reviews', { status: 503, body: { message: 'Service Unavailable' } }],
            ['/pulls/42', { status: 200, body: OPEN_PULL }],
            ['/check-runs', { status: 503, body: { message: 'Service Unavailable' } }],
            ['/status', { status: 200, body: { statuses: [] } }]
        ])
        const preserved = await getPull(TARGET, 42, { cached: cachedSnapshot })
        expect(preserved.outcome).toBe('ok')
        if (preserved.outcome === 'ok') {
            expect(preserved.value.checks).toBe('passing')
            expect(preserved.value.reviewDecision).toBe('approved')
            expect(preserved.value.diffBreakdown).toEqual(cachedSnapshot.diffBreakdown)
        }

        // Secondary check-runs rate-limit propagates rate-limited instead of degrading cached checks.
        stubFetch([
            ['/pulls/42/reviews', { status: 200, body: [] }],
            ['/pulls/42', { status: 200, body: OPEN_PULL }],
            ['/check-runs', {
                status: 403,
                body: { message: 'API rate limit exceeded' },
                headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(fakeNow / 1000) + 90) }
            }],
            ['/status', { status: 200, body: { statuses: [] } }]
        ])
        const limited = await getPull(TARGET, 42, { cached: cachedSnapshot })
        expect(limited).toMatchObject({
            outcome: 'rate-limited',
            errorKind: 'rate_limit_rest',
            resetAtMs: fakeNow + 90_000
        })
    })

    it('explains possible token permission mismatch when mergePull receives 404', async () => {
        stubFetch([['/pulls/66/merge', { status: 404, body: { message: 'Not Found' } }]])
        const result = await mergePull(TARGET, 66, { method: 'squash', sha: 'abc123' })
        expect(result).toMatchObject({
            outcome: 'not-found',
            message: 'GitHub returned 404 for acme/widget#66 — check that the Hub GitHub token has write/merge permission on this repository',
            errorKind: 'repo_unavailable'
        })
        if (result.outcome !== 'ok') expect(result.remediation).toContain('git remote -v')
    })
})

describe('F10 polling helpers', () => {
    it('lists open labeled issues and filters out pull requests', async () => {
        const { calls } = stubFetch([
            ['/issues?', {
                status: 200,
                body: [
                    {
                        number: 12,
                        title: 'Crash on empty list',
                        body: 'Steps to reproduce',
                        html_url: 'https://github.com/acme/widget/issues/12',
                        user: { login: 'alice' },
                        labels: [{ name: 'dugong' }, { name: 'bug' }],
                        created_at: '2026-12-20T01:00:00Z',
                        updated_at: '2026-12-20T02:00:00Z'
                    },
                    {
                        number: 13,
                        title: 'PR with same label',
                        html_url: 'https://github.com/acme/widget/pull/13',
                        pull_request: { url: 'https://api.github.com/repos/acme/widget/pulls/13' }
                    }
                ]
            }]
        ])

        const res = await listLabeledIssues(TARGET, 'dugong')
        expect(calls[0].url).toContain('state=open')
        expect(calls[0].url).toContain('labels=dugong')
        expect(res.outcome).toBe('ok')
        if (res.outcome !== 'ok') return
        expect(res.value).toHaveLength(1)
        expect(res.value[0]).toMatchObject({
            number: 12,
            title: 'Crash on empty list',
            author: 'alice',
            labels: ['dugong', 'bug']
        })
    })

    it('lists failed workflow runs and extracts failing jobs', async () => {
        stubFetch([
            ['/actions/runs/500/jobs', {
                status: 200,
                body: {
                    jobs: [
                        { name: 'test', conclusion: 'failure', html_url: 'https://ci/job/1' },
                        { name: 'lint', conclusion: 'success', html_url: 'https://ci/job/2' }
                    ]
                }
            }],
            ['/actions/runs?', {
                status: 200,
                body: {
                    workflow_runs: [
                        {
                            id: 500,
                            workflow_id: 99,
                            name: 'Test',
                            head_branch: 'main',
                            head_sha: 'deadbeef1234',
                            head_commit: { message: 'feat: something\n\nbody' },
                            html_url: 'https://github.com/acme/widget/actions/runs/500',
                            created_at: '2026-12-20T03:00:00Z',
                            updated_at: '2026-12-20T03:05:00Z'
                        }
                    ]
                }
            }]
        ])

        const runs = await listFailedWorkflowRuns(TARGET, 'main')
        expect(runs.outcome).toBe('ok')
        if (runs.outcome !== 'ok') return
        expect(runs.value).toHaveLength(1)
        expect(runs.value[0]).toMatchObject({
            id: 500,
            workflowId: 99,
            workflowName: 'Test',
            headBranch: 'main',
            headSha: 'deadbeef1234',
            commitMessage: 'feat: something'
        })

        const jobs = await listWorkflowRunFailedJobs(TARGET, 500)
        expect(jobs).toEqual({
            outcome: 'ok',
            value: [{ name: 'test', url: 'https://ci/job/1' }]
        })
    })
})
