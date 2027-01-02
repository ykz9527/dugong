import { createHash } from 'node:crypto'
import {
    clampRateLimitResetAtMs,
    MIN_RATE_LIMIT_BACKOFF_MS,
    remediationForGitHubError,
    type GitHubRateLimitBucket
} from './githubErrors'

/**
 * Lightweight in-memory circuit breaker for GitHub REST and GraphQL rate limits.
 *
 * Buckets are isolated by `(host, bucket, sha256(token) prefix)` so:
 *  - REST and GraphQL quotas never falsely block each other;
 *  - rotating a token or targeting another host starts clean immediately;
 *  - raw tokens are never stored in memory keys, diagnostics, or logs.
 */

const MAX_TRACKED_BUCKETS = 64

type RateLimitKeyInput = {
    host: string
    token: string
    bucket: GitHubRateLimitBucket
}

export type RateLimitBlockState = {
    bucket: GitHubRateLimitBucket
    errorKind: 'rate_limit_rest' | 'rate_limit_graphql'
    blockedUntilMs: number
    message: string
    remediation: string
}

type InternalBlockEntry = RateLimitBlockState & {
    probeInFlight: boolean
}

function fingerprintToken(token: string): string {
    return createHash('sha256').update(token).digest('hex').slice(0, 16)
}

function makeBucketKey(input: RateLimitKeyInput): string {
    const host = input.host.trim().toLowerCase()
    return `${host}:${input.bucket}:${fingerprintToken(input.token)}`
}

function toPublicState(entry: InternalBlockEntry, blockedUntilMs = entry.blockedUntilMs): RateLimitBlockState {
    return {
        bucket: entry.bucket,
        errorKind: entry.errorKind,
        blockedUntilMs,
        message: entry.message,
        remediation: entry.remediation
    }
}

export class GitHubRateLimitBreaker {
    private readonly entries = new Map<string, InternalBlockEntry>()
    private clock: () => number

    constructor(options?: { now?: () => number }) {
        this.clock = options?.now ?? Date.now
    }

    now(): number {
        return this.clock()
    }

    setClockForTests(now: () => number): void {
        this.clock = now
    }

    reset(): void {
        this.entries.clear()
    }

    /**
     * Check whether requests for `(host, token, bucket)` must short-circuit.
     *
     * Returns the active block state while inside the block window (or while a
     * single half-open recovery probe is already in flight). Once `blockedUntilMs`
     * passes, allows one half-open probe through by returning `null`.
     */
    checkBlocked(key: RateLimitKeyInput): RateLimitBlockState | null {
        const mapKey = makeBucketKey(key)
        const entry = this.entries.get(mapKey)
        if (!entry) return null

        const current = this.clock()
        if (current < entry.blockedUntilMs) {
            return toPublicState(entry)
        }
        if (entry.probeInFlight) {
            const retryAt = Math.max(entry.blockedUntilMs, current + MIN_RATE_LIMIT_BACKOFF_MS)
            return toPublicState(entry, retryAt)
        }
        // Half-open: permit one probe request to verify whether quota has recovered.
        entry.probeInFlight = true
        return null
    }

    /** Record a real rate-limit response and open the circuit until the bounded reset time. */
    recordRateLimit(
        key: RateLimitKeyInput,
        input: { resetAtMs?: number; message: string; remediation?: string }
    ): RateLimitBlockState {
        const current = this.clock()
        this.pruneExpired(current)

        const mapKey = makeBucketKey(key)
        const existing = this.entries.get(mapKey)
        const clamped = clampRateLimitResetAtMs(input.resetAtMs, current)
        const blockedUntilMs = existing ? Math.max(existing.blockedUntilMs, clamped) : clamped
        const errorKind = key.bucket === 'graphql' ? 'rate_limit_graphql' : 'rate_limit_rest'
        const remediation = input.remediation && blockedUntilMs === input.resetAtMs
            ? input.remediation
            : remediationForGitHubError(errorKind, blockedUntilMs)

        const next: InternalBlockEntry = {
            bucket: key.bucket,
            errorKind,
            blockedUntilMs,
            message: input.message,
            remediation,
            probeInFlight: false
        }
        this.entries.set(mapKey, next)
        return toPublicState(next)
    }

    /** Clear any open/half-open block state once a real request succeeds. */
    recordSuccess(key: RateLimitKeyInput): void {
        this.entries.delete(makeBucketKey(key))
    }

    /**
     * Release half-open probe state when a probe ends with a non-rate-limit error.
     * If GitHub answered with an application error (e.g. 404/422), the quota itself
     * has lifted so the expired block can be cleared immediately.
     */
    releaseProbe(key: RateLimitKeyInput, options?: { clearExpired?: boolean }): void {
        const mapKey = makeBucketKey(key)
        const entry = this.entries.get(mapKey)
        if (!entry) return
        if (this.clock() >= entry.blockedUntilMs) {
            if (options?.clearExpired) {
                this.entries.delete(mapKey)
            } else {
                entry.probeInFlight = false
            }
        }
    }

    /** Read-only snapshot of an active block for inspection or diagnostics. */
    getActiveBlock(key: RateLimitKeyInput): RateLimitBlockState | null {
        const entry = this.entries.get(makeBucketKey(key))
        if (!entry) return null
        if (this.clock() >= entry.blockedUntilMs) return null
        return toPublicState(entry)
    }

    private pruneExpired(nowMs: number): void {
        if (this.entries.size < MAX_TRACKED_BUCKETS) return
        for (const [key, entry] of this.entries.entries()) {
            if (!entry.probeInFlight && nowMs >= entry.blockedUntilMs) {
                this.entries.delete(key)
            }
        }
    }
}
