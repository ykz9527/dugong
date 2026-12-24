import { useMemo, useSyncExternalStore } from 'react'

/**
 * Agents the dispatch page no longer warns about on a machine, for ones that
 * are left signed out on purpose. Kept per browser, undone on the usage page.
 */
const STORAGE_KEY = 'dugong.console.mutedSignIns'
const listeners = new Set<() => void>()

export function signInKey(machineId: string, agent: string): string {
    return `${machineId}:${agent}`
}

function getSnapshot(): string {
    return localStorage.getItem(STORAGE_KEY) ?? ''
}

function parse(raw: string): Set<string> {
    return new Set(raw.split('\n').filter(Boolean))
}

function subscribe(onChange: () => void): () => void {
    listeners.add(onChange)
    // Another tab.
    window.addEventListener('storage', onChange)
    return () => {
        listeners.delete(onChange)
        window.removeEventListener('storage', onChange)
    }
}

export function setSignInsMuted(keys: readonly string[], muted: boolean): void {
    const next = parse(getSnapshot())
    for (const key of keys) {
        if (muted) next.add(key)
        else next.delete(key)
    }
    if (next.size > 0) localStorage.setItem(STORAGE_KEY, [...next].join('\n'))
    else localStorage.removeItem(STORAGE_KEY)
    for (const listener of listeners) listener()
}

export function useMutedSignIns(): ReadonlySet<string> {
    const raw = useSyncExternalStore(subscribe, getSnapshot)
    return useMemo(() => parse(raw), [raw])
}
