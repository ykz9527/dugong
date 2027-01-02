import { describe, expect, it } from 'bun:test'
import {
    clampRateLimitResetAtMs,
    classifyGitHubException,
    classifyGitHubHttpError,
    hasGraphqlRateLimitError,
    remediationForGitHubError,
    type GitHubErrorKind
} from './githubErrors'
import { GitHubRateLimitBreaker } from './githubRateLimit'

const BASE_NOW = 1_700_000_000_000

function headersOf(entries: Record<string, string>): Headers {
    return new Headers(entries)
}

describe('classifyGitHubHttpError', () => {
    it('classifies primary and secondary REST rate limits as rate_limit_rest', () => {
        const primary = classifyGitHubHttpError({
            status: 403,
            headers: headersOf({
                'x-ratelimit-remaining': '0',
                'x-ratelimit-reset': String(Math.floor(BASE_NOW / 1000) + 120),
                'x-ratelimit-resource': 'core'
            }),
            body: { message: 'API rate limit exceeded for user ID 42.' },
            now: BASE_NOW
        })
        expect(primary.kind).toBe('rate_limit_rest')
        expect(primary.bucket).toBe('rest')
        expect(primary.resetAtMs).toBe(BASE_NOW + 120_000)
        expect(primary.remediation).toContain(new Date(BASE_NOW + 120_000).toISOString())

        const secondary = classifyGitHubHttpError({
            status: 429,
            headers: headersOf({ 'retry-after': '45' }),
            body: { message: 'You have exceeded a secondary rate limit.' },
            now: BASE_NOW
        })
        expect(secondary.kind).toBe('rate_limit_rest')
        expect(secondary.bucket).toBe('rest')
        expect(secondary.resetAtMs).toBe(BASE_NOW + 45_000)

        const bodyOnly = classifyGitHubHttpError({
            status: 403,
            headers: headersOf({}),
            body: { message: 'You have exceeded a secondary rate limit' },
            now: BASE_NOW
        })
        expect(bodyOnly.kind).toBe('rate_limit_rest')
        expect(bodyOnly.resetAtMs).toBe(BASE_NOW + 60_000)
    })

    it('classifies GraphQL quota exhaustion as rate_limit_graphql', () => {
        const byHeader = classifyGitHubHttpError({
            status: 403,
            headers: headersOf({
                'x-ratelimit-resource': 'graphql',
                'x-ratelimit-remaining': '0',
                'x-ratelimit-reset': String(Math.floor(BASE_NOW / 1000) + 300)
            }),
            body: { message: 'API rate limit exceeded' },
            now: BASE_NOW
        })
        expect(byHeader.kind).toBe('rate_limit_graphql')
        expect(byHeader.bucket).toBe('graphql')
        expect(byHeader.resetAtMs).toBe(BASE_NOW + 300_000)

        const graphqlPayload = {
            errors: [{ type: 'RATE_LIMITED', message: 'API rate limit already exceeded for user ID 7.' }]
        }
        expect(hasGraphqlRateLimitError(graphqlPayload)).toBe(true)
        const byPayload = classifyGitHubHttpError({
            status: 200,
            headers: headersOf({ 'x-ratelimit-reset': String(Math.floor(BASE_NOW / 1000) + 90) }),
            body: graphqlPayload,
            isGraphql: true,
            now: BASE_NOW
        })
        expect(byPayload.kind).toBe('rate_limit_graphql')
        expect(byPayload.bucket).toBe('graphql')
        expect(byPayload.resetAtMs).toBe(BASE_NOW + 90_000)
        expect(byPayload.message).toContain('API rate limit already exceeded')

        const byBodyPhrase = classifyGitHubHttpError({
            status: 403,
            body: { message: 'API rate limit already exceeded for user ID 7.' },
            now: BASE_NOW
        })
        expect(byBodyPhrase.kind).toBe('rate_limit_graphql')
        expect(byBodyPhrase.bucket).toBe('graphql')
    })

    it('prioritizes retry-after over x-ratelimit-reset and clamps abnormal reset timestamps', () => {
        const retryAfterWins = classifyGitHubHttpError({
            status: 429,
            headers: headersOf({
                'retry-after': '40',
                'x-ratelimit-reset': String(Math.floor(BASE_NOW / 1000) + 1800)
            }),
            body: { message: 'secondary rate limit' },
            now: BASE_NOW
        })
        expect(retryAfterWins.resetAtMs).toBe(BASE_NOW + 40_000)

        const httpDate = new Date(BASE_NOW + 180_000).toUTCString()
        const fromHttpDate = classifyGitHubHttpError({
            status: 429,
            headers: headersOf({ 'retry-after': httpDate }),
            body: { message: 'secondary rate limit' },
            now: BASE_NOW
        })
        expect(fromHttpDate.resetAtMs).toBe(BASE_NOW + 180_000)

        // Past/too-short reset is clamped up to 15s floor to prevent retry storms.
        const pastReset = classifyGitHubHttpError({
            status: 403,
            headers: headersOf({
                'x-ratelimit-remaining': '0',
                'x-ratelimit-reset': String(Math.floor(BASE_NOW / 1000) - 30)
            }),
            body: { message: 'API rate limit exceeded' },
            now: BASE_NOW
        })
        expect(pastReset.resetAtMs).toBe(BASE_NOW + 15_000)

        // Far-future abnormal clock reset is clamped down to 1h cap.
        const farFuture = classifyGitHubHttpError({
            status: 403,
            headers: headersOf({
                'x-ratelimit-remaining': '0',
                'x-ratelimit-reset': '9999999999'
            }),
            body: { message: 'API rate limit exceeded' },
            now: BASE_NOW
        })
        expect(farFuture.resetAtMs).toBe(BASE_NOW + 3_600_000)

        expect(clampRateLimitResetAtMs(undefined, BASE_NOW)).toBe(BASE_NOW + 60_000)
        expect(clampRateLimitResetAtMs(Number.NaN, BASE_NOW)).toBe(BASE_NOW + 60_000)
    })

    it('classifies auth_unavailable, access_denied, repo_unavailable, network_timeout, and unknown accurately', () => {
        const auth401 = classifyGitHubHttpError({
            status: 401,
            body: { message: 'Bad credentials' },
            now: BASE_NOW
        })
        expect(auth401.kind).toBe('auth_unavailable')
        expect(auth401.remediation).toContain('gh auth status')

        const denied403 = classifyGitHubHttpError({
            status: 403,
            headers: headersOf({ 'x-ratelimit-remaining': '4990', 'x-ratelimit-resource': 'graphql' }),
            body: { message: 'Resource protected by organization SAML enforcement.' },
            now: BASE_NOW
        })
        expect(denied403.kind).toBe('access_denied')
        expect(denied403.remediation).toContain('repo')

        const repo404 = classifyGitHubHttpError({
            status: 404,
            body: { message: 'Not Found' },
            now: BASE_NOW
        })
        expect(repo404.kind).toBe('repo_unavailable')
        expect(repo404.remediation).toContain('git remote -v')

        const server503 = classifyGitHubHttpError({
            status: 503,
            body: 'Service Unavailable',
            now: BASE_NOW
        })
        expect(server503.kind).toBe('network_timeout')
        expect(server503.remediation).toContain('githubstatus.com')

        const validation422 = classifyGitHubHttpError({
            status: 422,
            body: { message: 'Validation Failed', errors: [{ message: 'must be a collaborator' }] },
            now: BASE_NOW
        })
        expect(validation422.kind).toBe('unknown')
        expect(validation422.message).toBe('Validation Failed: must be a collaborator')
    })
})

describe('classifyGitHubException', () => {
    it('classifies timeout, network, CLI missing, auth, and unknown exceptions', () => {
        const abortErr = new DOMException('The operation was aborted', 'AbortError')
        expect(classifyGitHubException(abortErr).kind).toBe('network_timeout')

        const timeoutErr = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })
        expect(classifyGitHubException(timeoutErr).kind).toBe('network_timeout')

        const nestedDns = new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } })
        expect(classifyGitHubException(nestedDns).kind).toBe('network_timeout')

        const missingCli = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })
        expect(classifyGitHubException(missingCli).kind).toBe('cli_unavailable')

        const badAuth = new Error('Bad credentials')
        expect(classifyGitHubException(badAuth).kind).toBe('auth_unavailable')

        const unexpected = new Error('unexpected response schema')
        expect(classifyGitHubException(unexpected).kind).toBe('unknown')
    })

    it('provides a non-empty single-line remediation for every GitHubErrorKind', () => {
        const allKinds: GitHubErrorKind[] = [
            'rate_limit_rest',
            'rate_limit_graphql',
            'auth_unavailable',
            'access_denied',
            'repo_unavailable',
            'network_timeout',
            'cli_unavailable',
            'unknown'
        ]
        for (const kind of allKinds) {
            const line = remediationForGitHubError(kind, BASE_NOW + 60_000)
            expect(line.trim().length).toBeGreaterThan(0)
            expect(line).not.toContain('\n')
            expect(line).not.toContain('\r')
        }
    })
})

describe('GitHubRateLimitBreaker', () => {
    it('isolates rest and graphql buckets, hosts, and token fingerprints without exposing raw tokens', () => {
        let now = BASE_NOW
        const breaker = new GitHubRateLimitBreaker({ now: () => now })
        const secretToken = 'ghp_secret_unit_test_token_value'

        const recorded = breaker.recordRateLimit(
            { host: 'github.com', token: secretToken, bucket: 'rest' },
            { resetAtMs: now + 120_000, message: 'API rate limit exceeded' }
        )

        expect(recorded.errorKind).toBe('rate_limit_rest')
        expect(recorded.blockedUntilMs).toBe(now + 120_000)
        expect(JSON.stringify(recorded)).not.toContain(secretToken)

        // Same host + token + rest is blocked.
        expect(breaker.checkBlocked({ host: 'github.com', token: secretToken, bucket: 'rest' })).not.toBeNull()
        // GraphQL bucket on same host + token is NOT blocked.
        expect(breaker.checkBlocked({ host: 'github.com', token: secretToken, bucket: 'graphql' })).toBeNull()
        // Different host is NOT blocked.
        expect(breaker.checkBlocked({ host: 'ghe.corp.example', token: secretToken, bucket: 'rest' })).toBeNull()
        // Rotated token on same host is NOT blocked.
        expect(breaker.checkBlocked({ host: 'github.com', token: 'ghp_rotated_token', bucket: 'rest' })).toBeNull()

        // Blocking graphql does not touch an already cleared or separate rest bucket.
        breaker.recordRateLimit(
            { host: 'github.com', token: 'ghp_rotated_token', bucket: 'graphql' },
            { resetAtMs: now + 90_000, message: 'API rate limit already exceeded' }
        )
        const gqlBlock = breaker.checkBlocked({ host: 'github.com', token: 'ghp_rotated_token', bucket: 'graphql' })
        expect(gqlBlock?.errorKind).toBe('rate_limit_graphql')
        expect(breaker.checkBlocked({ host: 'github.com', token: 'ghp_rotated_token', bucket: 'rest' })).toBeNull()
    })

    it('recovers via half-open probe at blockedUntilMs and clears state on success', () => {
        let now = BASE_NOW
        const breaker = new GitHubRateLimitBreaker({ now: () => now })
        const key = { host: 'github.com', token: 'tok', bucket: 'rest' as const }

        breaker.recordRateLimit(key, { resetAtMs: now + 60_000, message: 'API rate limit exceeded' })
        now += 30_000
        expect(breaker.checkBlocked(key)?.blockedUntilMs).toBe(BASE_NOW + 60_000)

        // Reach reset time -> first caller gets half-open probe slot (null), concurrent caller is shielded.
        now = BASE_NOW + 60_000
        expect(breaker.checkBlocked(key)).toBeNull()
        expect(breaker.checkBlocked(key)).not.toBeNull()

        // If probe fails with transient network error, releaseProbe unlocks next probe attempt.
        breaker.releaseProbe(key)
        expect(breaker.checkBlocked(key)).toBeNull()

        // Once probe succeeds, bucket block state is completely cleared.
        breaker.recordSuccess(key)
        expect(breaker.getActiveBlock(key)).toBeNull()
        expect(breaker.checkBlocked(key)).toBeNull()
        expect(breaker.checkBlocked(key)).toBeNull()
    })
})
