import {
    computeDiffBreakdown,
    type DiffBreakdown,
    type DiffFileEntry,
    type TaskPullRequest,
    type TaskPullRequestChecks,
    type TaskPullRequestFailingCheck,
    type TaskPullRequestReviewDecision,
    type TaskPullRequestState
} from '@hapi/protocol'
import {
    classifyGitHubException,
    classifyGitHubHttpError,
    hasGraphqlRateLimitError,
    remediationForGitHubError,
    type GitHubClassifiedError,
    type GitHubRateLimitBucket
} from './githubErrors'
import { GitHubRateLimitBreaker, type RateLimitBlockState } from './githubRateLimit'
import type {
    CreatePullInput,
    GitHostFailure,
    GitHostResult,
    GitHostTarget,
    PullSnapshot
} from './types'

/**
 * GitHub REST client, scoped to the review loop.
 *
 * Only what a task in review needs: open a PR, and read back enough state to
 * render it (open/merged/closed, mergeable, rolled-up checks). Issues,
 * discussions, projects and releases are deliberately left out; every endpoint
 * added is one more thing to keep working against an API that changes.
 */

const REQUEST_TIMEOUT_MS = 15_000
const PULL_FILES_PER_PAGE = 100
const USER_AGENT = 'dugong-hub'

const rateLimitBreaker = new GitHubRateLimitBreaker()

/** Reset in-memory GitHub rate-limit circuit breaker and optionally inject a clock for tests. */
export function resetGitHubRateLimitForTests(now?: () => number): void {
    rateLimitBreaker.reset()
    rateLimitBreaker.setClockForTests(now ?? Date.now)
}

export type GetPullOptions = {
    /**
     * Previously cached PR snapshot for budget control and transient-error preservation:
     * skips `/pulls/{n}/files` whenever `headSha` is unchanged and `diffBreakdown` is already cached,
     * and preserves checks/reviews on transient timeouts when `headSha` is unchanged.
     */
    cached?: Partial<Pick<TaskPullRequest, 'headSha' | 'diffBreakdown' | 'checks' | 'failingChecks' | 'reviewDecision'>> | null
}

type GitHubPullResponse = {
    number: number
    html_url: string
    title: string
    state: string
    draft?: boolean
    merged?: boolean
    merged_at?: string | null
    merge_commit_sha?: string | null
    mergeable?: boolean | null
    mergeable_state?: string
    changed_files?: number
    created_at?: string
    head?: { ref?: string; sha?: string }
    base?: { ref?: string }
}

type GitHubCheckRun = {
    name?: string
    status?: string
    conclusion?: string | null
    html_url?: string | null
    details_url?: string | null
}

/** One context's latest state from the combined status endpoint (older CI, bots). */
type GitHubCommitStatus = {
    context?: string
    state?: string
    target_url?: string | null
}

type GitHubReview = {
    user?: { login?: string } | null
    state?: string
}

function authHeaders(target: GitHostTarget): Record<string, string> {
    return {
        authorization: `Bearer ${target.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': USER_AGENT
    }
}

function repoUrl(target: GitHostTarget, path: string): string {
    return `${target.apiBase}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}${path}`
}

function blockToFailure(block: RateLimitBlockState): Extract<GitHostFailure, { outcome: 'rate-limited' }> {
    return {
        outcome: 'rate-limited',
        message: block.message,
        retryAt: block.blockedUntilMs,
        errorKind: block.errorKind,
        resetAtMs: block.blockedUntilMs,
        remediation: block.remediation
    }
}

async function readErrorBody(response: Response): Promise<unknown> {
    const raw = await response.text().catch(() => '')
    if (!raw) return null
    try {
        return JSON.parse(raw) as unknown
    } catch {
        return raw
    }
}

function classifiedToFailure(classified: GitHubClassifiedError): GitHostFailure {
    const diagnostics = {
        errorKind: classified.kind,
        remediation: classified.remediation
    }
    switch (classified.kind) {
        case 'rate_limit_rest':
        case 'rate_limit_graphql': {
            const resetAtMs = classified.resetAtMs ?? rateLimitBreaker.now() + 60_000
            return {
                outcome: 'rate-limited',
                message: classified.message,
                retryAt: resetAtMs,
                resetAtMs,
                ...diagnostics
            }
        }
        case 'auth_unavailable':
        case 'access_denied':
            return { outcome: 'unauthorized', message: classified.message, ...diagnostics }
        case 'repo_unavailable':
            return { outcome: 'not-found', message: classified.message, ...diagnostics }
        case 'network_timeout':
        case 'cli_unavailable':
            return { outcome: 'network-error', message: classified.message, ...diagnostics }
        case 'unknown':
            return { outcome: 'rejected', message: classified.message, ...diagnostics }
    }
}

async function call<T>(
    url: string,
    init: RequestInit,
    target: GitHostTarget,
    read: (response: Response) => Promise<T> = async (response) => await response.json() as T,
    bucket: GitHubRateLimitBucket = 'rest'
): Promise<GitHostResult<T>> {
    const rateKey = { host: target.host, token: target.token, bucket }
    const blocked = rateLimitBreaker.checkBlocked(rateKey)
    if (blocked) {
        return blockToFailure(blocked)
    }

    let response: Response
    try {
        response = await fetch(url, {
            ...init,
            headers: { ...authHeaders(target), ...init.headers },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        })
    } catch (error) {
        rateLimitBreaker.releaseProbe(rateKey)
        const classified = classifyGitHubException(error, {
            isGraphql: bucket === 'graphql',
            now: rateLimitBreaker.now()
        })
        if (classified.kind === 'rate_limit_rest' || classified.kind === 'rate_limit_graphql') {
            const recorded = rateLimitBreaker.recordRateLimit(
                { host: target.host, token: target.token, bucket: classified.bucket ?? bucket },
                { resetAtMs: classified.resetAtMs, message: classified.message, remediation: classified.remediation }
            )
            return blockToFailure(recorded)
        }
        return classifiedToFailure(classified)
    }

    if (response.ok) {
        const value = await read(response)
        if (bucket === 'graphql' && hasGraphqlRateLimitError(value)) {
            const classified = classifyGitHubHttpError({
                status: response.status,
                headers: response.headers,
                body: value,
                isGraphql: true,
                now: rateLimitBreaker.now()
            })
            const recorded = rateLimitBreaker.recordRateLimit(
                { host: target.host, token: target.token, bucket: 'graphql' },
                { resetAtMs: classified.resetAtMs, message: classified.message, remediation: classified.remediation }
            )
            return blockToFailure(recorded)
        }
        rateLimitBreaker.recordSuccess(rateKey)
        return { outcome: 'ok', value }
    }

    const body = await readErrorBody(response)
    const classified = classifyGitHubHttpError({
        status: response.status,
        headers: response.headers,
        body,
        isGraphql: bucket === 'graphql',
        now: rateLimitBreaker.now()
    })
    if (classified.kind === 'rate_limit_rest' || classified.kind === 'rate_limit_graphql') {
        const recorded = rateLimitBreaker.recordRateLimit(
            { host: target.host, token: target.token, bucket: classified.bucket ?? bucket },
            { resetAtMs: classified.resetAtMs, message: classified.message, remediation: classified.remediation }
        )
        return blockToFailure(recorded)
    }

    rateLimitBreaker.releaseProbe(rateKey, { clearExpired: classified.kind !== 'network_timeout' })
    return classifiedToFailure(classified)
}

/**
 * When a 403/429 is GitHub's rate limit, the time it lifts; null otherwise.
 *
 * GitHub sends the primary limit as 403 with `x-ratelimit-remaining: 0` and a
 * reset time, and the secondary limit as 403/429 with `retry-after`. Telling
 * them apart from a bad token matters: a poller that took this for
 * "unauthorized" would give up on a token that works again in a minute.
 */
export function rateLimitRetryAt(response: Pick<Response, 'status' | 'headers'>, body: unknown, now = Date.now()): number | null {
    const classified = classifyGitHubHttpError({
        status: response.status,
        headers: response.headers,
        body,
        now
    })
    if (classified.kind === 'rate_limit_rest' || classified.kind === 'rate_limit_graphql') {
        return classified.resetAtMs ?? null
    }
    return null
}

/**
 * Roll many check runs into one verdict.
 *
 * Failing wins over pending, and pending over passing: the summary exists to
 * answer "can I merge this yet", and both of the first two are a no.
 */
export function rollUpChecks(runs: GitHubCheckRun[]): TaskPullRequestChecks {
    if (runs.length === 0) return 'none'

    let sawPending = false
    for (const run of runs) {
        if (run.status !== 'completed') {
            sawPending = true
            continue
        }
        const conclusion = run.conclusion ?? ''
        if (conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'cancelled') {
            return 'failing'
        }
        // `neutral`, `success`, `skipped` and `action_required` are all
        // non-blocking for this summary; only hard failures are.
    }
    return sawPending ? 'pending' : 'passing'
}

/** Commit statuses in check-run terms, so one roll-up covers both. */
function statusAsRun(status: GitHubCommitStatus): GitHubCheckRun {
    const state = status.state ?? ''
    return {
        name: status.context,
        status: state === 'pending' ? 'in_progress' : 'completed',
        conclusion: state === 'failure' || state === 'error' ? 'failure' : 'success',
        html_url: status.target_url ?? null
    }
}

function isFailedRun(run: GitHubCheckRun): boolean {
    return run.status === 'completed'
        && (run.conclusion === 'failure' || run.conclusion === 'timed_out' || run.conclusion === 'cancelled')
}

/** Latest verdict per reviewer; a pending change request beats any approval. */
export function rollUpReviews(reviews: GitHubReview[]): TaskPullRequestReviewDecision {
    const latest = new Map<string, string>()
    for (const review of reviews) {
        const login = review.user?.login
        const state = review.state ?? ''
        // A comment does not change where a reviewer stands.
        if (!login || state === 'COMMENTED' || state === 'PENDING') continue
        latest.set(login, state)
    }
    const states = [...latest.values()]
    if (states.includes('CHANGES_REQUESTED')) return 'changes_requested'
    return states.includes('APPROVED') ? 'approved' : 'none'
}

function toState(pull: GitHubPullResponse): TaskPullRequestState {
    if (pull.merged || pull.merged_at) return 'merged'
    return pull.state === 'closed' ? 'closed' : 'open'
}

type PullDetails = {
    checks: TaskPullRequestChecks | null
    failingChecks: TaskPullRequestFailingCheck[] | undefined
    reviewDecision: TaskPullRequestReviewDecision | undefined
    diffBreakdown: DiffBreakdown | undefined
}

function hasNextLink(linkHeader: string | null): boolean {
    return Boolean(linkHeader && /<[^>]+>\s*;\s*rel\s*=\s*"?next"?/i.test(linkHeader))
}

type RateLimitedFailure = Extract<GitHostFailure, { outcome: 'rate-limited' }>

type DiffBreakdownFetchResult = {
    breakdown: DiffBreakdown | undefined
    rateLimited?: RateLimitedFailure
}

/**
 * Advisory path-only diff breakdown from `/pulls/{n}/files?per_page=100`.
 *
 * Returns `undefined` when the file list is paginated/truncated or the call
 * fails, so polling never blocks and never publishes partial/inaccurate totals.
 */
async function fetchPullDiffBreakdown(
    target: GitHostTarget,
    pull: GitHubPullResponse
): Promise<DiffBreakdownFetchResult> {
    const expectedCount = typeof pull.changed_files === 'number' && Number.isFinite(pull.changed_files) && pull.changed_files >= 0
        ? pull.changed_files
        : null
    if (expectedCount === 0) {
        return { breakdown: computeDiffBreakdown([]) }
    }
    if (expectedCount !== null && expectedCount > PULL_FILES_PER_PAGE) {
        return { breakdown: undefined }
    }

    const result = await call<{ files: unknown; hasNextPage: boolean }>(
        repoUrl(target, `/pulls/${pull.number}/files?per_page=${PULL_FILES_PER_PAGE}`),
        { method: 'GET' },
        target,
        async (response) => ({
            files: await response.json().catch(() => null),
            hasNextPage: hasNextLink(response.headers.get('link'))
        })
    )
    if (result.outcome === 'rate-limited') {
        return { breakdown: undefined, rateLimited: result }
    }
    if (result.outcome !== 'ok' || result.value.hasNextPage) {
        return { breakdown: undefined }
    }

    const raw = result.value.files
    if (!Array.isArray(raw)) return { breakdown: undefined }
    if (expectedCount !== null) {
        if (raw.length < expectedCount) return { breakdown: undefined }
    } else if (raw.length >= PULL_FILES_PER_PAGE) {
        return { breakdown: undefined }
    }

    const entries: DiffFileEntry[] = []
    for (const item of raw) {
        if (!item || typeof item !== 'object') return { breakdown: undefined }
        const row = item as { filename?: unknown; additions?: unknown; deletions?: unknown }
        if (typeof row.filename !== 'string' || row.filename.length === 0) return { breakdown: undefined }
        const added = typeof row.additions === 'number' && Number.isFinite(row.additions) ? row.additions : 0
        const removed = typeof row.deletions === 'number' && Number.isFinite(row.deletions) ? row.deletions : 0
        entries.push({ path: row.filename, added, removed })
    }

    return { breakdown: computeDiffBreakdown(entries) }
}

type PullDetailsFetchResult = {
    details: PullDetails
    rateLimited?: RateLimitedFailure
}

/**
 * Checks, commit statuses, reviews, and optional diff breakdown for one PR.
 *
 * Each is advisory for permission mismatches (e.g. a repo with Checks disabled),
 * while rate-limit failures are surfaced so refresh callers can pause and keep the
 * last known snapshot intact. Transient network timeouts on an unchanged head SHA
 * preserve previously cached checks and review verdicts instead of degrading them.
 */
async function fetchDetails(
    target: GitHostTarget,
    pull: GitHubPullResponse,
    cached?: GetPullOptions['cached']
): Promise<PullDetailsFetchResult> {
    const sha = pull.head?.sha
    const sameHead = Boolean(cached?.headSha && sha && cached.headSha === sha)
    const cachedDiffBreakdown = sameHead && cached?.diffBreakdown ? cached.diffBreakdown : undefined
    const [runs, statuses, reviews, diffResult] = await Promise.all([
        sha
            ? call<{ check_runs?: GitHubCheckRun[] }>(repoUrl(target, `/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`), { method: 'GET' }, target)
            : null,
        sha
            ? call<{ statuses?: GitHubCommitStatus[] }>(repoUrl(target, `/commits/${encodeURIComponent(sha)}/status?per_page=100`), { method: 'GET' }, target)
            : null,
        call<GitHubReview[]>(repoUrl(target, `/pulls/${pull.number}/reviews?per_page=100`), { method: 'GET' }, target),
        cachedDiffBreakdown !== undefined
            ? Promise.resolve<DiffBreakdownFetchResult>({ breakdown: cachedDiffBreakdown })
            : fetchPullDiffBreakdown(target, pull)
    ])

    const rateLimited: RateLimitedFailure | undefined =
        (runs?.outcome === 'rate-limited' ? runs : undefined)
        ?? (statuses?.outcome === 'rate-limited' ? statuses : undefined)
        ?? (reviews.outcome === 'rate-limited' ? reviews : undefined)
        ?? diffResult.rateLimited

    const all: GitHubCheckRun[] | null = runs?.outcome === 'ok'
        ? [
            ...(runs.value.check_runs ?? []),
            ...(statuses?.outcome === 'ok' ? (statuses.value.statuses ?? []).map(statusAsRun) : [])
        ]
        : null

    const preserveChecks = all === null && runs?.outcome === 'network-error' && sameHead && cached?.checks !== undefined
    const checks = all ? rollUpChecks(all) : (preserveChecks ? cached.checks ?? null : null)
    const failingChecks = all
        ? all.filter(isFailedRun).map((run) => ({ name: run.name ?? 'check', url: run.html_url ?? run.details_url ?? null }))
        : (preserveChecks ? cached.failingChecks : undefined)

    const reviewDecision = reviews.outcome === 'ok' && Array.isArray(reviews.value)
        ? rollUpReviews(reviews.value)
        : (reviews.outcome === 'network-error' && sameHead ? cached?.reviewDecision : undefined)

    return {
        details: {
            checks,
            failingChecks,
            reviewDecision,
            diffBreakdown: diffResult.breakdown
        },
        ...(rateLimited ? { rateLimited } : {})
    }
}

function toSnapshot(
    pull: GitHubPullResponse,
    details: PullDetails,
    input?: { headBranch: string; baseBranch: string }
): PullSnapshot {
    const openedAt = pull.created_at ? Date.parse(pull.created_at) : NaN
    return {
        url: pull.html_url,
        number: pull.number,
        state: toState(pull),
        title: pull.title,
        headBranch: pull.head?.ref ?? input?.headBranch ?? '',
        baseBranch: pull.base?.ref ?? input?.baseBranch ?? '',
        isDraft: pull.draft === true,
        mergeable: typeof pull.mergeable === 'boolean' ? pull.mergeable : null,
        checks: details.checks,
        mergeCommitSha: toState(pull) === 'merged' ? pull.merge_commit_sha ?? null : null,
        checkedAt: Date.now(),
        ...(pull.head?.sha ? { headSha: pull.head.sha } : {}),
        ...(pull.mergeable_state ? { mergeState: pull.mergeable_state } : {}),
        ...(details.reviewDecision ? { reviewDecision: details.reviewDecision } : {}),
        ...(details.failingChecks ? { failingChecks: details.failingChecks } : {}),
        ...(Number.isFinite(openedAt) ? { openedAt } : {}),
        ...(details.diffBreakdown ? { diffBreakdown: details.diffBreakdown } : {})
    }
}

/** The repo's default branch, used as the PR base when none is given. */
export async function getDefaultBranch(target: GitHostTarget): Promise<GitHostResult<string>> {
    const result = await call<{ default_branch?: string }>(repoUrl(target, ''), { method: 'GET' }, target)
    if (result.outcome !== 'ok') return result
    const branch = result.value.default_branch
    return branch
        ? { outcome: 'ok', value: branch }
        : { outcome: 'rejected', message: 'Repository has no default branch' }
}

export async function createPull(
    target: GitHostTarget,
    input: CreatePullInput
): Promise<GitHostResult<PullSnapshot>> {
    const result = await call<GitHubPullResponse>(
        repoUrl(target, '/pulls'),
        {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                title: input.title,
                body: input.body,
                head: input.headBranch,
                base: input.baseBranch,
                draft: input.draft
            })
        },
        target
    )

    if (result.outcome === 'rejected' && /already exists/i.test(result.message)) {
        // 422 with this message means the branch already has an open PR. That
        // is a recoverable state, not a failure: surface the existing one so
        // the caller can adopt it instead of asking the operator to go looking.
        const existing = await findPullByHead(target, input.headBranch)
        return {
            outcome: 'already-exists',
            message: result.message,
            url: existing.outcome === 'ok' ? existing.value.url : null
        }
    }
    if (result.outcome !== 'ok') return result

    const fetched = await fetchDetails(target, result.value)
    return { outcome: 'ok', value: toSnapshot(result.value, fetched.details, input) }
}

/**
 * Look up the open PR whose head is `branch`, if there is one.
 *
 * Open only: branch names get reused (every run of a card can land on the
 * same `dugong/...` name), and with `state=all` GitHub may hand back a PR that
 * was closed months ago for an earlier piece of work.
 */
export async function findPullByHead(
    target: GitHostTarget,
    branch: string
): Promise<GitHostResult<PullSnapshot>> {
    // `head` must be qualified with the owner; GitHub ignores a bare branch name.
    const head = `${target.owner}:${branch}`
    const result = await call<GitHubPullResponse[]>(
        repoUrl(target, `/pulls?state=open&head=${encodeURIComponent(head)}&per_page=1`),
        { method: 'GET' },
        target
    )
    if (result.outcome !== 'ok') return result

    const pull = result.value[0]
    if (!pull) {
        return { outcome: 'not-found', message: `No pull request found for ${branch}` }
    }

    const fetched = await fetchDetails(target, pull)
    return { outcome: 'ok', value: toSnapshot(pull, fetched.details) }
}

export async function getPull(
    target: GitHostTarget,
    number: number,
    options?: GetPullOptions
): Promise<GitHostResult<PullSnapshot>> {
    const result = await call<GitHubPullResponse>(
        repoUrl(target, `/pulls/${number}`),
        { method: 'GET' },
        target
    )
    if (result.outcome !== 'ok') return result

    const fetched = await fetchDetails(target, result.value, options?.cached)
    if (options?.cached && fetched.rateLimited) {
        return fetched.rateLimited
    }
    return { outcome: 'ok', value: toSnapshot(result.value, fetched.details) }
}

/** The PR's unified diff, as `git diff base...head` would print it. */
export async function getPullDiff(
    target: GitHostTarget,
    number: number
): Promise<GitHostResult<string>> {
    return await call<string>(
        repoUrl(target, `/pulls/${number}`),
        { method: 'GET', headers: { accept: 'application/vnd.github.diff' } },
        target,
        async (response) => await response.text()
    )
}

export type MergePullMethod = 'squash' | 'merge' | 'rebase'

export type MergePullResult = {
    merged: boolean
    sha: string | null
    message: string
}

/**
 * Merge a pull request on GitHub (`PUT /repos/{owner}/{repo}/pulls/{number}/merge`).
 * Passing `sha` prevents racing a fresh push that arrived after the person reviewed.
 */
export async function mergePull(
    target: GitHostTarget,
    number: number,
    options?: { method?: MergePullMethod; sha?: string }
): Promise<GitHostResult<MergePullResult>> {
    const body: Record<string, string> = {
        merge_method: options?.method ?? 'squash'
    }
    if (options?.sha) body.sha = options.sha
    const result = await call<{ merged?: boolean; sha?: string | null; message?: string }>(
        repoUrl(target, `/pulls/${number}/merge`),
        {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body)
        },
        target
    )
    if (result.outcome === 'not-found') {
        return {
            outcome: 'not-found',
            message: `GitHub returned 404 for ${target.owner}/${target.repo}#${number} — check that the Hub GitHub token has write/merge permission on this repository`,
            errorKind: result.errorKind ?? 'repo_unavailable',
            remediation: result.remediation ?? remediationForGitHubError('repo_unavailable')
        }
    }
    if (result.outcome !== 'ok') return result
    if (result.value.merged === false) {
        return { outcome: 'rejected', message: result.value.message || 'Pull request was not merged' }
    }
    return {
        outcome: 'ok',
        value: {
            merged: true,
            sha: result.value.sha ?? null,
            message: result.value.message ?? 'Pull request merged'
        }
    }
}

export type GitHubIssueItem = {
    number: number
    title: string
    body: string
    url: string
    author: string | null
    labels: string[]
    createdAt: number
    updatedAt: number
}

type GitHubIssueResponse = {
    number?: number
    title?: string
    body?: string | null
    html_url?: string
    user?: { login?: string } | null
    labels?: Array<string | { name?: string }>
    created_at?: string
    updated_at?: string
    pull_request?: unknown
}

/**
 * List open issues carrying `label` for F10 event polling.
 * GitHub's `/issues` endpoint includes pull requests, so entries with
 * `pull_request` are stripped out.
 */
export async function listLabeledIssues(
    target: GitHostTarget,
    label: string,
    options?: { perPage?: number }
): Promise<GitHostResult<GitHubIssueItem[]>> {
    const perPage = Math.max(1, Math.min(50, options?.perPage ?? 30))
    const query = new URLSearchParams({
        state: 'open',
        labels: label,
        sort: 'updated',
        direction: 'desc',
        per_page: String(perPage)
    })
    const result = await call<GitHubIssueResponse[]>(
        repoUrl(target, `/issues?${query.toString()}`),
        { method: 'GET' },
        target
    )
    if (result.outcome !== 'ok') return result
    const rows = Array.isArray(result.value) ? result.value : []
    const issues: GitHubIssueItem[] = []
    for (const item of rows) {
        if (item.pull_request !== undefined) continue
        if (typeof item.number !== 'number' || typeof item.html_url !== 'string') continue
        const createdAt = item.created_at ? Date.parse(item.created_at) : NaN
        const updatedAt = item.updated_at ? Date.parse(item.updated_at) : NaN
        const labels = Array.isArray(item.labels)
            ? item.labels
                .map((entry) => (typeof entry === 'string' ? entry : entry?.name ?? ''))
                .filter((name) => name.length > 0)
            : []
        issues.push({
            number: item.number,
            title: typeof item.title === 'string' ? item.title : `Issue #${item.number}`,
            body: typeof item.body === 'string' ? item.body : '',
            url: item.html_url,
            author: typeof item.user?.login === 'string' ? item.user.login : null,
            labels,
            createdAt: Number.isFinite(createdAt) ? createdAt : 0,
            updatedAt: Number.isFinite(updatedAt) ? updatedAt : (Number.isFinite(createdAt) ? createdAt : 0)
        })
    }
    return { outcome: 'ok', value: issues }
}

export type GitHubWorkflowRunItem = {
    id: number
    workflowId: number | null
    workflowName: string
    headBranch: string
    headSha: string
    commitMessage: string | null
    url: string
    createdAt: number
    updatedAt: number
}

type GitHubWorkflowRunResponse = {
    id?: number
    workflow_id?: number
    name?: string
    display_title?: string
    head_branch?: string
    head_sha?: string
    head_commit?: { message?: string } | null
    html_url?: string
    created_at?: string
    updated_at?: string
}

/**
 * List failed GitHub Actions workflow runs on `branch` for F10 CI-failure polling.
 */
export async function listFailedWorkflowRuns(
    target: GitHostTarget,
    branch: string,
    options?: { perPage?: number }
): Promise<GitHostResult<GitHubWorkflowRunItem[]>> {
    const perPage = Math.max(1, Math.min(30, options?.perPage ?? 15))
    const query = new URLSearchParams({
        branch,
        status: 'failure',
        per_page: String(perPage)
    })
    const result = await call<{ workflow_runs?: GitHubWorkflowRunResponse[] }>(
        repoUrl(target, `/actions/runs?${query.toString()}`),
        { method: 'GET' },
        target
    )
    if (result.outcome !== 'ok') return result
    const rows = Array.isArray(result.value?.workflow_runs) ? result.value.workflow_runs : []
    const runs: GitHubWorkflowRunItem[] = []
    for (const run of rows) {
        if (typeof run.id !== 'number' || typeof run.html_url !== 'string' || typeof run.head_sha !== 'string') continue
        const createdAt = run.created_at ? Date.parse(run.created_at) : NaN
        const updatedAt = run.updated_at ? Date.parse(run.updated_at) : NaN
        runs.push({
            id: run.id,
            workflowId: typeof run.workflow_id === 'number' ? run.workflow_id : null,
            workflowName: (run.name || run.display_title || 'CI workflow').trim(),
            headBranch: run.head_branch || branch,
            headSha: run.head_sha,
            commitMessage: typeof run.head_commit?.message === 'string'
                ? run.head_commit.message.split('\n')[0]?.trim() || null
                : null,
            url: run.html_url,
            createdAt: Number.isFinite(createdAt) ? createdAt : 0,
            updatedAt: Number.isFinite(updatedAt) ? updatedAt : (Number.isFinite(createdAt) ? createdAt : 0)
        })
    }
    return { outcome: 'ok', value: runs }
}

export type GitHubWorkflowFailedJob = {
    name: string
    url: string | null
}

/**
 * Advisory lookup of failing jobs inside a workflow run so the triggered card
 * prompt names which job broke.
 */
export async function listWorkflowRunFailedJobs(
    target: GitHostTarget,
    runId: number
): Promise<GitHostResult<GitHubWorkflowFailedJob[]>> {
    const result = await call<{ jobs?: Array<{ name?: string; conclusion?: string | null; html_url?: string | null }> }>(
        repoUrl(target, `/actions/runs/${runId}/jobs?per_page=30`),
        { method: 'GET' },
        target
    )
    if (result.outcome !== 'ok') return result
    const jobs = Array.isArray(result.value?.jobs) ? result.value.jobs : []
    const failing = jobs
        .filter((job) => job.conclusion === 'failure' || job.conclusion === 'timed_out' || job.conclusion === 'cancelled')
        .map((job) => ({
            name: job.name || 'job',
            url: typeof job.html_url === 'string' ? job.html_url : null
        }))
    return { outcome: 'ok', value: failing }
}
