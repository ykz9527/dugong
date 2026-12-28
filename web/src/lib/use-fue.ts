import { useCallback, useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { AuthUser, WorkspaceUserPreferencesResponse } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { useActiveWorkspaceUser, useWorkspaceUserPreferences } from '@/hooks/queries/useWorkspaceUsers'
import { queryKeys } from '@/lib/query-keys'

/**
 * useFue — generic First-User-Experience badge / callout state machine.
 *
 * Goal: any new feature can advertise itself with a small dot on its
 * affordance; the dot disappears for good once the user has engaged
 * with it AND explicitly acknowledged the explainer. Hover surfaces a
 * tooltip (caller's responsibility); click triggers `engage()`, which
 * flips status to 'engaging' and renders the callout. Auto-timeout is
 * deliberately not provided — reading speed varies, and a popover that
 * disappears on its own undercuts the affirmative-action model.
 *
 * Storage:  hapi.fue.v1.<featureId>  ('1' once acknowledged, absent otherwise)
 * Server:   `WorkspaceUserPreferences.acknowledgedFues` (bridged by
 *           `useFuePreferencesSync` mounted at app root)
 *
 * Status machine:
 *   unseen        — initial. Badge visible, callout primed.
 *   engaging      — operator has clicked the affordance for the first time.
 *                   Callout is showing; awaiting explicit dismiss.
 *   acknowledged  — terminal. Persisted to localStorage (and server preferences
 *                   when logged in). Badge + callout suppressed across devices.
 */

const STORAGE_PREFIX = 'hapi.fue.v1.'
export const MAX_ACKNOWLEDGED_FUES = 200
const MAX_FUE_ID_LENGTH = 120

export type FueStatus = 'unseen' | 'engaging' | 'acknowledged'

type FueListener = () => void
type FuePersistHandler = (featureId: string) => void

const remoteAcknowledged = new Set<string>()
const listeners = new Set<FueListener>()
let persistHandler: FuePersistHandler | null = null

function emitFueChange(): void {
    for (const listener of listeners) {
        listener()
    }
}

function normalizeFueId(raw: string): string | null {
    const trimmed = raw.trim()
    if (trimmed.length === 0 || trimmed.length > MAX_FUE_ID_LENGTH) return null
    return trimmed
}

/**
 * Deduplicate, validate, and cap acknowledged FUE ids to `MAX_ACKNOWLEDGED_FUES`.
 * Keeps the newest entries when exceeding the cap so recent dismissals are preserved.
 */
export function mergeAcknowledgedFues(...groups: ReadonlyArray<Iterable<string>>): string[] {
    const seen = new Set<string>()
    const ordered: string[] = []
    for (const group of groups) {
        for (const raw of group) {
            const normalized = normalizeFueId(raw)
            if (!normalized || seen.has(normalized)) continue
            seen.add(normalized)
            ordered.push(normalized)
        }
    }
    return ordered.length > MAX_ACKNOWLEDGED_FUES
        ? ordered.slice(ordered.length - MAX_ACKNOWLEDGED_FUES)
        : ordered
}

function readAcknowledged(featureId: string): boolean {
    if (typeof window === 'undefined') return false
    try {
        return window.localStorage.getItem(STORAGE_PREFIX + featureId) === '1'
    } catch {
        return false
    }
}

function writeAcknowledged(featureId: string): void {
    if (typeof window === 'undefined') return
    try {
        window.localStorage.setItem(STORAGE_PREFIX + featureId, '1')
    } catch {
        // localStorage may be unavailable (private mode, quota). Non-fatal:
        // worst case the user sees the badge again next session.
    }
}

/** Read all locally acknowledged FUE ids from `localStorage`. */
export function readAllLocalAcknowledgedFues(): string[] {
    if (typeof window === 'undefined') return []
    try {
        const storage = window.localStorage
        const ids: string[] = []
        for (let index = 0; index < storage.length; index += 1) {
            const key = storage.key(index)
            if (!key || !key.startsWith(STORAGE_PREFIX)) continue
            if (storage.getItem(key) !== '1') continue
            const id = normalizeFueId(key.slice(STORAGE_PREFIX.length))
            if (id) ids.push(id)
        }
        return mergeAcknowledgedFues(ids)
    } catch {
        return []
    }
}

function isAcknowledged(featureId: string): boolean {
    const normalized = normalizeFueId(featureId)
    return (normalized !== null && remoteAcknowledged.has(normalized)) || readAcknowledged(featureId)
}

export function useFue(featureId: string): {
    status: FueStatus
    /** Call this on the first user-initiated engagement (typically the
     *  affordance's onClick). No-op if already engaging or acknowledged. */
    engage: () => void
    /** Acknowledge permanently (call from the callout's "Got it" button or
     *  any other explicit affirmative action). */
    dismiss: () => void
} {
    const [status, setStatus] = useState<FueStatus>(() =>
        isAcknowledged(featureId) ? 'acknowledged' : 'unseen'
    )

    // Re-read on featureId change and react to cross-device / sibling dismissals.
    useEffect(() => {
        const sync = () => {
            setStatus((prev) => {
                if (isAcknowledged(featureId)) return 'acknowledged'
                return prev === 'acknowledged' ? 'unseen' : prev
            })
        }
        setStatus(isAcknowledged(featureId) ? 'acknowledged' : 'unseen')
        listeners.add(sync)
        return () => {
            listeners.delete(sync)
        }
    }, [featureId])

    const engage = useCallback(() => {
        setStatus((prev) => (prev === 'unseen' ? 'engaging' : prev))
    }, [])

    const dismiss = useCallback(() => {
        const normalized = normalizeFueId(featureId)
        writeAcknowledged(featureId)
        if (normalized) {
            remoteAcknowledged.add(normalized)
        }
        setStatus('acknowledged')
        emitFueChange()
        if (normalized) {
            persistHandler?.(normalized)
        }
    }, [featureId])

    return { status, engage, dismiss }
}

/**
 * Mount once at app root to bidirectionally sync acknowledged FUE ids between
 * `localStorage` and `WorkspaceUserPreferences.acknowledgedFues`:
 * - Server-acknowledged ids immediately suppress FUE dots/callouts on new devices.
 * - Initial sync silently backfills local-only acknowledgements to the server.
 * - Subsequent `dismiss()` calls merge and persist to the server silently.
 */
export function useFuePreferencesSync(
    api: ApiClient | null,
    authUser?: AuthUser | null
): void {
    const queryClient = useQueryClient()
    const { activeUser } = useActiveWorkspaceUser(api)
    const preferenceUserId = authUser && authUser.role !== 'admin'
        ? authUser.workspaceUserId
        : (activeUser?.id ?? authUser?.workspaceUserId ?? null)
    const { preferences } = useWorkspaceUserPreferences(api, preferenceUserId)
    const syncSeqRef = useRef(0)
    const preferencesLoadedRef = useRef(false)
    const lastBackfillKeyRef = useRef<string | null>(null)

    preferencesLoadedRef.current = Boolean(preferenceUserId && preferences !== null)

    // Reset user-scoped remote cache when switching workspace user or unmounting.
    useEffect(() => {
        remoteAcknowledged.clear()
        lastBackfillKeyRef.current = null
        emitFueChange()
        return () => {
            remoteAcknowledged.clear()
        }
    }, [preferenceUserId])

    // Bidirectional merge whenever server preferences load or update via SSE.
    useEffect(() => {
        if (!preferenceUserId || preferences === null) return

        const serverIds = mergeAcknowledgedFues(preferences.acknowledgedFues ?? [])
        let changed = false
        for (const id of serverIds) {
            if (!remoteAcknowledged.has(id)) {
                remoteAcknowledged.add(id)
                changed = true
            }
            if (!readAcknowledged(id)) {
                writeAcknowledged(id)
            }
        }
        if (changed) {
            emitFueChange()
        }

        if (!api || typeof api.updateWorkspaceUserPreferences !== 'function') return

        const localIds = readAllLocalAcknowledgedFues()
        const merged = mergeAcknowledgedFues(serverIds, localIds)
        const sameAsServer = merged.length === serverIds.length
            && merged.every((id, index) => id === serverIds[index])
        if (sameAsServer) return

        const backfillKey = `${preferenceUserId}:${merged.join('\n')}`
        if (lastBackfillKeyRef.current === backfillKey) return
        lastBackfillKeyRef.current = backfillKey

        const seq = ++syncSeqRef.current
        const queryKey = queryKeys.workspaceUserPreferences(preferenceUserId)
        void api.updateWorkspaceUserPreferences(preferenceUserId, { acknowledgedFues: merged })
            .then((updated) => {
                if (syncSeqRef.current === seq) {
                    queryClient.setQueryData(queryKey, updated)
                }
            })
            .catch(() => {
                // Silent fallback: local acknowledgements remain intact offline.
            })
    }, [api, preferenceUserId, preferences, queryClient])

    // Persist new local `dismiss()` calls to server preferences.
    useEffect(() => {
        if (!api || !preferenceUserId || typeof api.updateWorkspaceUserPreferences !== 'function') {
            return
        }

        const handler: FuePersistHandler = (featureId) => {
            // Defer patching until initial server preferences arrive so we never overwrite
            // remote acknowledgements we haven't loaded yet; the backfill effect above
            // merges localStorage once loaded.
            if (!preferencesLoadedRef.current) return

            const queryKey = queryKeys.workspaceUserPreferences(preferenceUserId)
            const cached = queryClient.getQueryData<WorkspaceUserPreferencesResponse>(queryKey)
            const serverIds = mergeAcknowledgedFues(cached?.preferences?.acknowledgedFues ?? [])
            const merged = mergeAcknowledgedFues(serverIds, readAllLocalAcknowledgedFues(), [featureId])
            const sameAsServer = merged.length === serverIds.length
                && merged.every((id, index) => id === serverIds[index])
            if (sameAsServer) return

            const seq = ++syncSeqRef.current
            lastBackfillKeyRef.current = `${preferenceUserId}:${merged.join('\n')}`
            void queryClient.cancelQueries({ queryKey })
            queryClient.setQueryData<WorkspaceUserPreferencesResponse | undefined>(queryKey, (previous) => (
                previous
                    ? {
                        ...previous,
                        preferences: {
                            ...previous.preferences,
                            acknowledgedFues: merged
                        },
                        updatedAt: Date.now()
                    }
                    : previous
            ))
            void api.updateWorkspaceUserPreferences(preferenceUserId, { acknowledgedFues: merged })
                .then((updated) => {
                    if (syncSeqRef.current === seq) {
                        queryClient.setQueryData(queryKey, updated)
                    }
                })
                .catch(() => {
                    // Best-effort sync; localStorage already persisted the dismissal.
                })
        }

        persistHandler = handler
        return () => {
            if (persistHandler === handler) {
                persistHandler = null
            }
        }
    }, [api, preferenceUserId, queryClient])
}

/**
 * Test / dev-tool helper: clear acknowledgement for a feature so the FUE
 * badge re-appears. Not used at runtime; expose via window for manual QA:
 *
 *   localStorage.removeItem('hapi.fue.v1.scratchlist-toggle')
 *
 * Or call from a dev console: resetFue('scratchlist-toggle').
 */
export function resetFue(featureId: string): void {
    const normalized = normalizeFueId(featureId)
    if (normalized) {
        remoteAcknowledged.delete(normalized)
    }
    if (typeof window !== 'undefined') {
        try {
            window.localStorage.removeItem(STORAGE_PREFIX + featureId)
        } catch {
            // ignore
        }
    }
    emitFueChange()
}

/** Test helper: reset in-memory synced FUE state between isolated tests. */
export function resetFueSyncStateForTests(): void {
    remoteAcknowledged.clear()
    persistHandler = null
    emitFueChange()
}
