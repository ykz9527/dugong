import { formatWithOptions } from 'node:util'

/**
 * The last half hour of the hub's own console output, kept in memory so a bug
 * report can carry the lines around it.
 *
 * The hub only logs to stdout (journald on 37.1), and nothing that files a
 * report can read journald. Lines are redacted on the way *in*, so a secret
 * never sits in this buffer at all, whoever reads it later.
 */

export type LogLevel = 'debug' | 'log' | 'info' | 'warn' | 'error'

export type LogLine = {
    at: number
    level: LogLevel
    text: string
}

const MAX_LINES = 20_000
const MAX_AGE_MS = 30 * 60_000
const MAX_LINE_CHARS = 1_000

const REDACTED = '‹redacted›'

const REDACTIONS: Array<[RegExp, string]> = [
    [/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED}`],
    // JWTs anywhere (cookies, query strings, bodies).
    [/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, REDACTED],
    [/([?&](?:token|access_token|key|secret|auth|sig|signature|code)=)[^&\s"']+/gi, `$1${REDACTED}`],
    // key: value / key=value / "key":"value" for secret-looking keys.
    [/((?:token|secret|password|passwd|api[_-]?key|private[_-]?key|p256dh|authorization|cli[_-]?api[_-]?token)["']?\s*[:=]\s*["']?)[^"'\s,}&]+/gi, `$1${REDACTED}`],
    // Push endpoints carry a per-device secret in the path.
    [/(https:\/\/(?:fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9.-]*\.notify\.windows\.com))\/[^\s"']+/gi, `$1/${REDACTED}`],
    [/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED],
    // Long opaque strings (keys, hashes). UUIDs (36 chars) stay readable.
    [/\b[A-Za-z0-9_-]{40,}\b/g, REDACTED]
]

export function redactLogText(text: string): string {
    let result = text
    for (const [pattern, replacement] of REDACTIONS) {
        result = result.replace(pattern, replacement)
    }
    return result
}

export class LogRing {
    private readonly lines: LogLine[] = []
    private readonly maxLines: number
    private readonly maxAgeMs: number

    constructor(options: { maxLines?: number; maxAgeMs?: number } = {}) {
        this.maxLines = options.maxLines ?? MAX_LINES
        this.maxAgeMs = options.maxAgeMs ?? MAX_AGE_MS
    }

    push(level: LogLevel, text: string, at: number = Date.now()): void {
        const clipped = text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}…` : text
        this.lines.push({ at, level, text: redactLogText(clipped) })
        if (this.lines.length > this.maxLines) {
            this.lines.splice(0, this.lines.length - this.maxLines)
        }
        const oldest = at - this.maxAgeMs
        let drop = 0
        while (drop < this.lines.length && this.lines[drop]!.at < oldest) drop++
        if (drop > 0) this.lines.splice(0, drop)
    }

    /**
     * Lines from `since` on that mention one of `ids`, plus every warning and
     * error in that window. The rest is request noise. Newest kept when over
     * `limit`.
     */
    excerpt(options: { since: number; ids: readonly string[]; limit: number }): LogLine[] {
        const ids = options.ids.filter((id) => id.length > 0)
        const picked = this.lines.filter((line) => line.at >= options.since && (
            line.level === 'warn'
            || line.level === 'error'
            || ids.some((id) => line.text.includes(id))
        ))
        return picked.length > options.limit ? picked.slice(picked.length - options.limit) : picked
    }
}

export const hubLogRing = new LogRing()

let installed = false

/**
 * Tee `console.*` into `ring`. Output still goes to stdout unchanged; a
 * failure to record never breaks the original call.
 */
export function installConsoleCapture(ring: LogRing = hubLogRing): void {
    if (installed) return
    installed = true
    const levels: LogLevel[] = ['debug', 'log', 'info', 'warn', 'error']
    for (const level of levels) {
        const original = console[level].bind(console)
        console[level] = (...args: unknown[]) => {
            original(...args)
            try {
                ring.push(level, formatWithOptions({ colors: false, depth: 4, breakLength: Infinity }, ...args))
            } catch {
                // Recording is best effort.
            }
        }
    }
}
