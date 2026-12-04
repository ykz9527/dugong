import { useSyncExternalStore } from 'react'
import type { SessionProgress } from '@hapi/protocol/schemas'

// Live turn progress, kept outside the session query on purpose: it changes
// about once a second, and putting it on the Session object would re-render
// the whole chat for every report.

const progressBySession = new Map<string, SessionProgress>()
const listeners = new Map<string, Set<() => void>>()

export function setSessionProgress(sessionId: string, progress: SessionProgress | null): void {
    if (progress) {
        progressBySession.set(sessionId, progress)
    } else if (!progressBySession.delete(sessionId)) {
        return
    }
    for (const listener of listeners.get(sessionId) ?? []) {
        listener()
    }
}

export function getSessionProgress(sessionId: string): SessionProgress | null {
    return progressBySession.get(sessionId) ?? null
}

function subscribe(sessionId: string, listener: () => void): () => void {
    let set = listeners.get(sessionId)
    if (!set) {
        set = new Set()
        listeners.set(sessionId, set)
    }
    set.add(listener)
    return () => {
        set.delete(listener)
        if (set.size === 0) listeners.delete(sessionId)
    }
}

export function useSessionProgress(sessionId: string | null | undefined): SessionProgress | null {
    return useSyncExternalStore(
        (listener) => (sessionId ? subscribe(sessionId, listener) : () => {}),
        () => (sessionId ? getSessionProgress(sessionId) : null)
    )
}
