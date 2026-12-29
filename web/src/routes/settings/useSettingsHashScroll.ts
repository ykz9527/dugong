import { useEffect } from 'react'
import { useLocation } from '@tanstack/react-router'

/**
 * Scroll a grouped settings subsection into view when navigated to via a hash
 * anchor (e.g. `/settings/connections#users` or `/settings/general#account`).
 */
export function useSettingsHashScroll(ready = true): void {
    const hash = useLocation({ select: (location) => location.hash ?? '' })

    useEffect(() => {
        if (!ready) return
        const targetId = hash.replace(/^#/, '')
        if (!targetId || typeof document === 'undefined') return
        const frame = requestAnimationFrame(() => {
            const element = document.getElementById(targetId)
            if (element && typeof element.scrollIntoView === 'function') {
                element.scrollIntoView({ behavior: 'smooth', block: 'start' })
            }
        })
        return () => cancelAnimationFrame(frame)
    }, [hash, ready])
}
