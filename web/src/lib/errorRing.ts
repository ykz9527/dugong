import {
    BUG_REPORT_MAX_CLIENT_ERRORS,
    type BugReportClientContext,
    type BugReportClientEvent
} from '@hapi/protocol'

/**
 * The last few things that went wrong in this tab: uncaught errors, rejected
 * promises, failed API calls and SSE drops. A bug report carries them, so
 * "it keeps saying sending" arrives with the request that timed out.
 *
 * Request bodies are never recorded, only method, path, status and time.
 */

const events: BugReportClientEvent[] = []

function clip(text: string, max: number): string {
    return text.length > max ? `${text.slice(0, max)}…` : text
}

/** Query strings can carry tokens; keep the path only. */
function pathOnly(url: string): string {
    try {
        return new URL(url, window.location.origin).pathname
    } catch {
        return url.split('?')[0] ?? url
    }
}

export function recordClientEvent(kind: BugReportClientEvent['kind'], message: string, detail?: string): void {
    // A retry loop repeats the same failure; one entry per half minute keeps
    // it from pushing everything else out of the buffer.
    const last = events[events.length - 1]
    if (last && last.kind === kind && last.message === message && Date.now() - last.at < 30_000) return
    events.push({
        at: Date.now(),
        kind,
        message: clip(message, 2000),
        ...(detail ? { detail: clip(detail, 4000) } : {})
    })
    if (events.length > BUG_REPORT_MAX_CLIENT_ERRORS) {
        events.splice(0, events.length - BUG_REPORT_MAX_CLIENT_ERRORS)
    }
}

export function recordFetchFailure(method: string, url: string, status: number | null, elapsedMs: number, error?: string): void {
    const outcome = status === null ? (error ?? 'network error') : `HTTP ${status}`
    recordClientEvent('fetch', `${method} ${pathOnly(url)} → ${outcome} (${Math.round(elapsedMs)} ms)`)
}

export function clientEvents(): BugReportClientEvent[] {
    return events.slice()
}

let installed = false

export function installErrorRing(): void {
    if (installed || typeof window === 'undefined') return
    installed = true
    window.addEventListener('error', (event) => {
        const where = event.filename ? `${pathOnly(event.filename)}:${event.lineno}:${event.colno}` : undefined
        recordClientEvent('error', event.message || 'Script error', event.error instanceof Error ? event.error.stack ?? where : where)
    })
    window.addEventListener('unhandledrejection', (event) => {
        const reason: unknown = event.reason
        const message = reason instanceof Error ? reason.message : String(reason)
        recordClientEvent('rejection', message, reason instanceof Error ? reason.stack : undefined)
    })
}

function isStandalone(): boolean {
    try {
        return window.matchMedia('(display-mode: standalone)').matches
            || (navigator as Navigator & { standalone?: boolean }).standalone === true
    } catch {
        return false
    }
}

export function buildClientContext(): BugReportClientContext {
    return {
        route: clip(`${window.location.pathname}${window.location.hash}`, 2000),
        webVersion: __APP_VERSION__,
        userAgent: clip(navigator.userAgent, 1000),
        language: clip(navigator.language, 50),
        viewport: { width: window.innerWidth, height: window.innerHeight },
        standalone: isStandalone(),
        online: navigator.onLine,
        events: clientEvents()
    }
}
