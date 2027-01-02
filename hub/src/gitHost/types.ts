import type { TaskPullRequest } from '@hapi/protocol'
import type { GitHubErrorKind } from './githubErrors'

export type GitHostKind = 'github'

export type GitHostTarget = {
    kind: GitHostKind
    /** REST API root, no trailing slash. */
    apiBase: string
    host: string
    owner: string
    repo: string
    token: string
}

type GitHostFailureDiagnostics = {
    /** Structured GitHub error classification for triage and backoff policies. */
    errorKind?: GitHubErrorKind
    /** Clamped epoch ms when a rate-limited bucket is expected to recover. */
    resetAtMs?: number
    /** Single-line actionable remediation hint for operators and logs. */
    remediation?: string
}

/**
 * Every forge call returns a result rather than throwing.
 *
 * The failure modes here are all things an operator can act on — a missing
 * token, an expired one, a PR that already exists — and each maps to a
 * different HTTP status and a different piece of UI copy. Collapsing them into
 * thrown `Error`s would mean re-deriving that from message text.
 */
export type GitHostFailure =
    | ({ outcome: 'unsupported-host'; host: string } & GitHostFailureDiagnostics)
    | ({ outcome: 'no-token'; host: string } & GitHostFailureDiagnostics)
    | ({ outcome: 'unauthorized'; message: string } & GitHostFailureDiagnostics)
    | ({ outcome: 'not-found'; message: string } & GitHostFailureDiagnostics)
    | ({ outcome: 'already-exists'; message: string; url: string | null } & GitHostFailureDiagnostics)
    | ({ outcome: 'rejected'; message: string } & GitHostFailureDiagnostics)
    | ({ outcome: 'network-error'; message: string } & GitHostFailureDiagnostics)
    /** GitHub's rate limit. Back off until `retryAt` (epoch ms); keep what you had. */
    | ({ outcome: 'rate-limited'; message: string; retryAt: number } & GitHostFailureDiagnostics)

export type GitHostResult<T> = { outcome: 'ok'; value: T } | GitHostFailure

export type CreatePullInput = {
    title: string
    body: string
    headBranch: string
    baseBranch: string
    draft: boolean
}

export type PullSnapshot = TaskPullRequest
