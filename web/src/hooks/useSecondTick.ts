import { useEffect, useState } from 'react'

/**
 * `Date.now()`, refreshed every second while `enabled`. Live timers compute
 * from a start time and this, never by counting ticks, so a throttled or
 * suspended background tab is right again the moment it is shown: the
 * reading is also refreshed on visibilitychange/focus/pageshow.
 */
export function useSecondTick(enabled: boolean): number {
    const [now, setNow] = useState(() => Date.now())

    useEffect(() => {
        if (!enabled) return
        const update = () => setNow(Date.now())
        const onVisibility = () => {
            if (document.visibilityState === 'visible') update()
        }
        update()
        const timer = window.setInterval(update, 1000)
        document.addEventListener('visibilitychange', onVisibility)
        window.addEventListener('focus', update)
        window.addEventListener('pageshow', update)
        return () => {
            window.clearInterval(timer)
            document.removeEventListener('visibilitychange', onVisibility)
            window.removeEventListener('focus', update)
            window.removeEventListener('pageshow', update)
        }
    }, [enabled])

    return now
}
