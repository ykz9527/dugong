import { createContext, useContext, type ReactNode } from 'react'
import { useLocation } from '@tanstack/react-router'

/**
 * What the app shell hands the console's own top bar. The task sidebar is
 * hidden there, so its actions move into that bar.
 */
export type ConsoleChrome = {
    onBack: () => void
    actions: ReactNode
}

const ConsoleChromeContext = createContext<ConsoleChrome | null>(null)

export const ConsoleChromeProvider = ConsoleChromeContext.Provider

export function useConsoleChrome(): ConsoleChrome | null {
    return useContext(ConsoleChromeContext)
}

export function parseConsoleSearch(search: Record<string, unknown>): { open?: string } {
    return typeof search.open === 'string' && search.open ? { open: search.open } : {}
}

/**
 * The session opened in place on the dispatch page (`/console?open=<id>`).
 * Kept in the URL so the phone's back button folds the window, and so the app
 * shell can follow it: live messages, last-seen, the assistant's context.
 */
export function useConsoleOpenSessionId(): string | null {
    return useLocation({
        select: (location) => /^\/console\/?$/.test(location.pathname)
            ? parseConsoleSearch(location.search as Record<string, unknown>).open ?? null
            : null
    })
}
