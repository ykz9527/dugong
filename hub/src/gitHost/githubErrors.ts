/**
 * Structured GitHub API error classification and single-line remediation guidance.
 *
 * Unifies REST/GraphQL HTTP responses, rate-limit headers (`retry-after`,
 * `x-ratelimit-remaining`, `x-ratelimit-reset`, `x-ratelimit-resource`), response
 * error payloads, and thrown network/timeout exceptions into actionable error kinds.
 */

export type GitHubErrorKind =
    | 'rate_limit_rest'
    | 'rate_limit_graphql'
    | 'auth_unavailable'
    | 'access_denied'
    | 'repo_unavailable'
    | 'network_timeout'
    | 'cli_unavailable'
    | 'unknown'

export type GitHubRateLimitBucket = 'rest' | 'graphql'

export type GitHubClassifiedError = {
    kind: GitHubErrorKind
    message: string
    remediation: string
    resetAtMs?: number
    bucket?: GitHubRateLimitBucket
    status?: number
}

export const MIN_RATE_LIMIT_BACKOFF_MS = 15_000
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60_000
const MAX_RATE_LIMIT_BACKOFF_MS = 3_600_000

const GRAPHQL_RATE_LIMIT_RE = /api rate limit already exceeded/i
const GENERAL_RATE_LIMIT_RE = /api rate limit exceeded|secondary rate limit|rate limit/i
const AUTH_ERROR_RE = /bad credentials|requires authentication|not logged into any github|token.*(?:expired|invalid|missing|revoked)/i
const REPO_NOT_FOUND_RE = /could not resolve to a repository/i
const CLI_UNAVAILABLE_RE = /\bgh\b.*(?:not found|enoent|missing|unavailable)|github cli.*unavailable|command not found.*\bgh\b|spawn\s+gh\s+enoent/i
const NETWORK_TIMEOUT_RE = /timeout|timed out|aborted|econnrefused|econnreset|enotfound|eai_again|ehostunreach|enetunreach|fetch failed|network|socket hang up|could not resolve host|unable to connect|tls|certificate/i

const NETWORK_ERROR_CODES = new Set([
    'ETIMEDOUT',
    'ECONNREFUSED',
    'ECONNRESET',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_SOCKET'
])

type HeaderLookup = Pick<Headers, 'get'>

type GraphqlErrorEntry = {
    type?: unknown
    message?: unknown
}

function readGraphqlErrors(body: unknown): GraphqlErrorEntry[] {
    if (!body || typeof body !== 'object' || !('errors' in body)) return []
    const errors = (body as { errors?: unknown }).errors
    if (!Array.isArray(errors)) return []
    return errors.filter((entry): entry is GraphqlErrorEntry => Boolean(entry && typeof entry === 'object'))
}

function extractGitHubErrorMessage(body: unknown, fallback: string): string {
    if (typeof body === 'string') {
        const trimmed = body.trim()
        return trimmed.length > 0 ? trimmed : fallback
    }
    if (!body || typeof body !== 'object') return fallback
    const { message } = body as { message?: unknown }
    const details = readGraphqlErrors(body)
        .map((entry) => entry.message)
        .filter((detail): detail is string => typeof detail === 'string' && detail.trim().length > 0)
    const head = typeof message === 'string' && message.trim().length > 0 ? message.trim() : null
    if (details.length === 0) return head ?? fallback
    return head ? `${head}: ${details.join('; ')}` : details.join('; ')
}

/**
 * Clamp a rate-limit recovery timestamp to `[now + 15s, now + 1h]`.
 *
 * Prevents tight retry storms on clock skew / past reset values and prevents
 * indefinite lockout on malformed or abnormally far-future headers.
 */
export function clampRateLimitResetAtMs(resetAtMs: number | undefined, now = Date.now()): number {
    const minReset = now + MIN_RATE_LIMIT_BACKOFF_MS
    const maxReset = now + MAX_RATE_LIMIT_BACKOFF_MS
    if (resetAtMs === undefined || !Number.isFinite(resetAtMs)) {
        return now + DEFAULT_RATE_LIMIT_BACKOFF_MS
    }
    return Math.min(maxReset, Math.max(minReset, Math.round(resetAtMs)))
}

function parseRetryAfterMs(raw: string | null | undefined, now: number): number | null {
    if (!raw) return null
    const trimmed = raw.trim()
    if (!trimmed) return null
    const seconds = Number(trimmed)
    if (Number.isFinite(seconds) && seconds >= 0) {
        return now + seconds * 1000
    }
    const parsedDate = Date.parse(trimmed)
    return Number.isFinite(parsedDate) ? parsedDate : null
}

function parseResetEpochMs(raw: string | null | undefined): number | null {
    if (!raw) return null
    const trimmed = raw.trim()
    if (!trimmed) return null
    const epochSeconds = Number(trimmed)
    if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) return null
    return epochSeconds * 1000
}

function parseRateLimitResetAtMs(headers: HeaderLookup | undefined, now: number): number {
    const retryAfter = parseRetryAfterMs(headers?.get('retry-after'), now)
    const resetEpoch = parseResetEpochMs(headers?.get('x-ratelimit-reset'))
    if (retryAfter !== null) {
        if (retryAfter > now) return clampRateLimitResetAtMs(retryAfter, now)
        if (resetEpoch !== null && resetEpoch > now) return clampRateLimitResetAtMs(resetEpoch, now)
        return clampRateLimitResetAtMs(retryAfter, now)
    }
    if (resetEpoch !== null) {
        return clampRateLimitResetAtMs(resetEpoch, now)
    }
    return clampRateLimitResetAtMs(undefined, now)
}

/** Detect GraphQL payload-level rate-limit errors (may arrive even on HTTP 200). */
export function hasGraphqlRateLimitError(body: unknown): boolean {
    for (const entry of readGraphqlErrors(body)) {
        if (typeof entry.type === 'string' && entry.type.toUpperCase() === 'RATE_LIMITED') {
            return true
        }
        if (typeof entry.message === 'string' && GENERAL_RATE_LIMIT_RE.test(entry.message)) {
            return true
        }
    }
    return false
}

function hasGraphqlNotFoundError(body: unknown): boolean {
    for (const entry of readGraphqlErrors(body)) {
        if (typeof entry.type === 'string' && entry.type.toUpperCase() === 'NOT_FOUND') {
            return true
        }
        if (typeof entry.message === 'string' && REPO_NOT_FOUND_RE.test(entry.message)) {
            return true
        }
    }
    return false
}

function detectRateLimitBucket(
    status: number,
    headers: HeaderLookup | undefined,
    body: unknown,
    message: string,
    isGraphql: boolean
): GitHubRateLimitBucket | null {
    const resource = headers?.get('x-ratelimit-resource')?.trim().toLowerCase() ?? ''
    const remainingZero = headers?.get('x-ratelimit-remaining')?.trim() === '0'
    const hasRetryAfter = parseRetryAfterMs(headers?.get('retry-after'), 0) !== null
    const graphqlPayloadLimited = hasGraphqlRateLimitError(body)
    const bodyGraphqlLimited = GRAPHQL_RATE_LIMIT_RE.test(message)
    const bodyRateLimited = GENERAL_RATE_LIMIT_RE.test(message)

    if (graphqlPayloadLimited || bodyGraphqlLimited) {
        return 'graphql'
    }
    if (resource === 'graphql' && (remainingZero || status === 429 || (status === 403 && (hasRetryAfter || bodyRateLimited)))) {
        return 'graphql'
    }
    const isRateStatus = status === 403 || status === 429
    if (!isRateStatus) {
        return null
    }
    if (remainingZero || hasRetryAfter || status === 429 || bodyRateLimited) {
        return isGraphql || resource === 'graphql' ? 'graphql' : 'rest'
    }
    return null
}

/** Single-line actionable troubleshooting guidance per classified GitHub error kind. */
export function remediationForGitHubError(kind: GitHubErrorKind, resetAtMs?: number): string {
    const resetText = resetAtMs !== undefined && Number.isFinite(resetAtMs)
        ? new Date(resetAtMs).toISOString()
        : null
    switch (kind) {
        case 'rate_limit_rest':
            return resetText
                ? `等待 REST 配额于 ${resetText} 重置后重试，可运行 gh api rate_limit --jq '.resources.core' 查看剩余额度`
                : `等待 GitHub REST 配额重置后重试，可运行 gh api rate_limit --jq '.resources.core' 查看剩余额度`
        case 'rate_limit_graphql':
            return resetText
                ? `等待 GraphQL 配额于 ${resetText} 重置后重试，可运行 gh api rate_limit --jq '.resources.graphql' 查看剩余额度`
                : `等待 GitHub GraphQL 配额重置后重试，可运行 gh api rate_limit --jq '.resources.graphql' 查看剩余额度`
        case 'auth_unavailable':
            return '检查并更新 GitHub Token（Settings -> Git hosts，或运行 gh auth status && gh auth login）'
        case 'access_denied':
            return '检查 Token 是否具备 repo scope 且已完成组织 SSO 授权（可运行 gh auth status 核验）'
        case 'repo_unavailable':
            return '检查仓库地址与私有仓访问权限（运行 git remote -v 并在浏览器确认仓库可访问）'
        case 'network_timeout':
            return '检查网络连通性、代理/VPN 与 https://www.githubstatus.com/ 后重试'
        case 'cli_unavailable':
            return '安装 GitHub CLI（gh）并确认 PATH 可执行（运行 which gh && gh auth status）'
        case 'unknown':
            return '运行 gh auth status 与 git remote -v 检查远端配置及 GitHub API 返回详情'
    }
}

export function classifyGitHubHttpError(input: {
    status: number
    headers?: HeaderLookup
    body?: unknown
    isGraphql?: boolean
    now?: number
}): GitHubClassifiedError {
    const now = input.now ?? Date.now()
    const isGraphql = input.isGraphql === true
    const fallbackMessage = input.status === 401
        ? 'GitHub authentication is unavailable'
        : input.status === 403
            ? 'GitHub rejected the token'
            : input.status === 404
                ? 'Repository or pull request not found'
                : `GitHub returned HTTP ${input.status}`
    const message = extractGitHubErrorMessage(input.body, fallbackMessage)

    const bucket = detectRateLimitBucket(input.status, input.headers, input.body, message, isGraphql)
    if (bucket !== null) {
        const kind: GitHubErrorKind = bucket === 'graphql' ? 'rate_limit_graphql' : 'rate_limit_rest'
        const resetAtMs = parseRateLimitResetAtMs(input.headers, now)
        return {
            kind,
            bucket,
            status: input.status,
            resetAtMs,
            message: message || (bucket === 'graphql' ? 'GitHub GraphQL rate limit exceeded' : 'GitHub rate limit exceeded'),
            remediation: remediationForGitHubError(kind, resetAtMs)
        }
    }

    if (input.status === 401 || AUTH_ERROR_RE.test(message)) {
        return {
            kind: 'auth_unavailable',
            status: input.status,
            message,
            remediation: remediationForGitHubError('auth_unavailable')
        }
    }

    if (input.status === 403) {
        return {
            kind: 'access_denied',
            status: input.status,
            message,
            remediation: remediationForGitHubError('access_denied')
        }
    }

    if (input.status === 404 || hasGraphqlNotFoundError(input.body) || REPO_NOT_FOUND_RE.test(message)) {
        return {
            kind: 'repo_unavailable',
            status: input.status,
            message,
            remediation: remediationForGitHubError('repo_unavailable')
        }
    }

    if (input.status >= 500 && input.status <= 599) {
        return {
            kind: 'network_timeout',
            status: input.status,
            message,
            remediation: remediationForGitHubError('network_timeout')
        }
    }

    if (CLI_UNAVAILABLE_RE.test(message)) {
        return {
            kind: 'cli_unavailable',
            status: input.status,
            message,
            remediation: remediationForGitHubError('cli_unavailable')
        }
    }

    return {
        kind: 'unknown',
        status: input.status,
        message,
        remediation: remediationForGitHubError('unknown')
    }
}

function readErrorCode(error: unknown): string | null {
    if (!error || typeof error !== 'object') return null
    const direct = (error as { code?: unknown }).code
    if (typeof direct === 'string' && direct.length > 0) return direct.toUpperCase()
    const cause = (error as { cause?: unknown }).cause
    if (cause && typeof cause === 'object') {
        const nested = (cause as { code?: unknown }).code
        if (typeof nested === 'string' && nested.length > 0) return nested.toUpperCase()
    }
    return null
}

function readErrorName(error: unknown): string {
    if (error instanceof Error) return error.name
    if (error && typeof error === 'object' && typeof (error as { name?: unknown }).name === 'string') {
        return (error as { name: string }).name
    }
    return ''
}

export function classifyGitHubException(
    error: unknown,
    options?: { isGraphql?: boolean; now?: number }
): GitHubClassifiedError {
    const now = options?.now ?? Date.now()
    const message = error instanceof Error ? error.message : String(error)
    const name = readErrorName(error)
    const code = readErrorCode(error)

    if (GRAPHQL_RATE_LIMIT_RE.test(message)) {
        const resetAtMs = clampRateLimitResetAtMs(undefined, now)
        return {
            kind: 'rate_limit_graphql',
            bucket: 'graphql',
            resetAtMs,
            message,
            remediation: remediationForGitHubError('rate_limit_graphql', resetAtMs)
        }
    }
    if (GENERAL_RATE_LIMIT_RE.test(message)) {
        const bucket: GitHubRateLimitBucket = options?.isGraphql ? 'graphql' : 'rest'
        const kind: GitHubErrorKind = bucket === 'graphql' ? 'rate_limit_graphql' : 'rate_limit_rest'
        const resetAtMs = clampRateLimitResetAtMs(undefined, now)
        return {
            kind,
            bucket,
            resetAtMs,
            message,
            remediation: remediationForGitHubError(kind, resetAtMs)
        }
    }
    if ((code === 'ENOENT' && /\bgh\b/i.test(message)) || CLI_UNAVAILABLE_RE.test(message)) {
        return {
            kind: 'cli_unavailable',
            message,
            remediation: remediationForGitHubError('cli_unavailable')
        }
    }
    if (AUTH_ERROR_RE.test(message)) {
        return {
            kind: 'auth_unavailable',
            message,
            remediation: remediationForGitHubError('auth_unavailable')
        }
    }
    if (
        name === 'AbortError'
        || name === 'TimeoutError'
        || (code !== null && NETWORK_ERROR_CODES.has(code))
        || NETWORK_TIMEOUT_RE.test(message)
    ) {
        return {
            kind: 'network_timeout',
            message,
            remediation: remediationForGitHubError('network_timeout')
        }
    }
    return {
        kind: 'unknown',
        message,
        remediation: remediationForGitHubError('unknown')
    }
}
