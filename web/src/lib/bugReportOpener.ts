import { useSyncExternalStore } from 'react'
import { useActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'

/**
 * One report dialog for the whole app, opened from wherever the problem shows:
 * the header button, a session's ⋯ menu, a send error, the reconnecting
 * banner, Settings. Module state rather than context so a banner outside the
 * router can open it too.
 */

export type BugReportRequest = {
    /** Session to attach; the reporter can take it off. */
    sessionId?: string
    /** Starting text, e.g. the error the reporter just saw. */
    prefill?: string
    /** Changes on every open, so the dialog can tell a new request apart. */
    nonce: number
}

let current: BugReportRequest | null = null
let nonce = 0
const listeners = new Set<() => void>()

function emit(): void {
    for (const listener of listeners) listener()
}

export function openBugReport(options: { sessionId?: string | null; prefill?: string } = {}): void {
    nonce += 1
    current = {
        sessionId: options.sessionId ?? undefined,
        prefill: options.prefill,
        nonce
    }
    emit()
}

export function closeBugReport(): void {
    current = null
    emit()
}

export function useBugReportRequest(): BugReportRequest | null {
    return useSyncExternalStore(
        (listener) => {
            listeners.add(listener)
            return () => listeners.delete(listener)
        },
        () => current,
        () => null
    )
}

export type BugReportDetailRequest = {
    reportId: string
    nonce: number
}

let currentDetail: BugReportDetailRequest | null = null
let detailNonce = 0
const detailListeners = new Set<() => void>()

function emitDetail(): void {
    for (const listener of detailListeners) listener()
}

export function openBugReportDetail(reportId: string): void {
    detailNonce += 1
    currentDetail = { reportId, nonce: detailNonce }
    emitDetail()
}

export function closeBugReportDetail(): void {
    currentDetail = null
    emitDetail()
}

export function useBugReportDetailRequest(): BugReportDetailRequest | null {
    return useSyncExternalStore(
        (listener) => {
            detailListeners.add(listener)
            return () => detailListeners.delete(listener)
        },
        () => currentDetail,
        () => null
    )
}

/**
 * Who files reports from this device when no workspace user is selected.
 * Kept apart from the selected user on purpose: picking a lens filters the
 * whole task list, which nobody asked for by filing a report.
 */
const REPORTER_KEY = 'hapi.bugReport.v1.reporterId'

export function readStoredReporterId(): string | null {
    try {
        const value = localStorage.getItem(REPORTER_KEY)
        return value && value.length > 0 ? value : null
    } catch {
        return null
    }
}

export function storeReporterId(id: string | null): void {
    try {
        if (id) localStorage.setItem(REPORTER_KEY, id)
        else localStorage.removeItem(REPORTER_KEY)
    } catch {
        // Private mode: the choice only lasts this page.
    }
}

let storedReporter: string | null = readStoredReporterId()
const reporterListeners = new Set<() => void>()

export function setStoredReporterId(id: string | null): void {
    storeReporterId(id)
    storedReporter = id
    for (const listener of reporterListeners) listener()
}

/** The reporter chosen in the report form when no workspace user is selected. */
export function useStoredReporterId(): string | null {
    return useSyncExternalStore(
        (listener) => {
            reporterListeners.add(listener)
            return () => reporterListeners.delete(listener)
        },
        () => storedReporter,
        () => null
    )
}

/** Who reports from this device: the selected workspace user, else the one picked in the form. */
export function useBugReporterId(): string | null {
    const active = useActiveWorkspaceUserId()
    const stored = useStoredReporterId()
    return active ?? stored
}
