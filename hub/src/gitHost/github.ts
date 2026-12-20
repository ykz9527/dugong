import type {
    TaskPullRequestChecks,
    TaskPullRequestFailingCheck,
    TaskPullRequestReviewDecision,
    TaskPullRequestState
} from '@hapi/protocol'
import type {
    CreatePullInput,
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
const USER_AGENT = 'dugong-hub'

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

/**
 * GitHub's top-level message is often just "Validation Failed"; the reason
 * ("must be a collaborator", "A pull request already exists for …") is in
 * `errors[].message`.
 */
function messageFrom(body: unknown, fallback: string): string {
    if (!body || typeof body !== 'object') return fallback
    const { message, errors } = body as { message?: unknown; errors?: unknown }
    const details = Array.isArray(errors)
        ? errors
            .map((error) => (error && typeof error === 'object' ? (error as { message?: unknown }).message : null))
            .filter((detail): detail is string => typeof detail === 'string' && detail.length > 0)
        : []
    const head = typeof message === 'string' && message ? message : null
    if (details.length === 0) return head ?? fallback
    return head ? `${head}: ${details.join('; ')}` : details.join('; ')
}

async function call<T>(
    url: string,
    init: RequestInit,
    target: GitHostTarget,
    read: (response: Response) => Promise<T> = async (response) => await response.json() as T
): Promise<GitHostResult<T>> {
    let response: Response
    try {
        response = await fetch(url, {
            ...init,
            headers: { ...authHeaders(target), ...init.headers },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        })
    } catch (error) {
        return {
            outcome: 'network-error',
            message: error instanceof Error ? error.message : String(error)
        }
    }

    if (response.ok) {
        return { outcome: 'ok', value: await read(response) }
    }

    const body = await response.json().catch(() => null)
    const rateLimited = rateLimitRetryAt(response, body)
    if (rateLimited !== null) {
        return { outcome: 'rate-limited', message: messageFrom(body, 'GitHub rate limit exceeded'), retryAt: rateLimited }
    }
    if (response.status === 401 || response.status === 403) {
        return { outcome: 'unauthorized', message: messageFrom(body, 'GitHub rejected the token') }
    }
    if (response.status === 404) {
        // GitHub answers 404 for a repo the token cannot see, not 403 — so
        // "not found" here often really means "token lacks access".
        return { outcome: 'not-found', message: messageFrom(body, 'Repository or pull request not found') }
    }
    return { outcome: 'rejected', message: messageFrom(body, `GitHub returned HTTP ${response.status}`) }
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
    if (response.status !== 403 && response.status !== 429) return null
    const retryAfter = Number(response.headers.get('retry-after'))
    if (Number.isFinite(retryAfter) && retryAfter > 0) return now + retryAfter * 1000
    if (response.headers.get('x-ratelimit-remaining') === '0') {
        const reset = Number(response.headers.get('x-ratelimit-reset'))
        return Number.isFinite(reset) && reset > 0 ? reset * 1000 : now + 60_000
    }
    if (response.status === 429 || /rate limit/i.test(messageFrom(body, ''))) return now + 60_000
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
}

/**
 * Checks, commit statuses and reviews for one PR.
 *
 * Each is advisory: a repo with the Checks API disabled, or a token without
 * that scope, must not turn a healthy PR into an error, so a failed call
 * leaves its part unknown rather than failing the snapshot. The check-runs
 * endpoint already returns only the latest run per check, so a re-run that
 * went green does not leave the old failure behind.
 */
async function fetchDetails(target: GitHostTarget, pull: GitHubPullResponse): Promise<PullDetails> {
    const sha = pull.head?.sha
    const [runs, statuses, reviews] = await Promise.all([
        sha
            ? call<{ check_runs?: GitHubCheckRun[] }>(repoUrl(target, `/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`), { method: 'GET' }, target)
            : null,
        sha
            ? call<{ statuses?: GitHubCommitStatus[] }>(repoUrl(target, `/commits/${encodeURIComponent(sha)}/status?per_page=100`), { method: 'GET' }, target)
            : null,
        call<GitHubReview[]>(repoUrl(target, `/pulls/${pull.number}/reviews?per_page=100`), { method: 'GET' }, target)
    ])

    const all: GitHubCheckRun[] | null = runs?.outcome === 'ok'
        ? [
            ...(runs.value.check_runs ?? []),
            ...(statuses?.outcome === 'ok' ? (statuses.value.statuses ?? []).map(statusAsRun) : [])
        ]
        : null

    return {
        checks: all ? rollUpChecks(all) : null,
        failingChecks: all
            ? all.filter(isFailedRun).map((run) => ({ name: run.name ?? 'check', url: run.html_url ?? run.details_url ?? null }))
            : undefined,
        reviewDecision: reviews.outcome === 'ok' && Array.isArray(reviews.value) ? rollUpReviews(reviews.value) : undefined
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
        ...(Number.isFinite(openedAt) ? { openedAt } : {})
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

    return { outcome: 'ok', value: toSnapshot(result.value, await fetchDetails(target, result.value), input) }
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

    return { outcome: 'ok', value: toSnapshot(pull, await fetchDetails(target, pull)) }
}

export async function getPull(
    target: GitHostTarget,
    number: number
): Promise<GitHostResult<PullSnapshot>> {
    const result = await call<GitHubPullResponse>(
        repoUrl(target, `/pulls/${number}`),
        { method: 'GET' },
        target
    )
    if (result.outcome !== 'ok') return result

    return { outcome: 'ok', value: toSnapshot(result.value, await fetchDetails(target, result.value)) }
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
            message: `GitHub returned 404 for ${target.owner}/${target.repo}#${number} — check that the Hub GitHub token has write/merge permission on this repository`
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
