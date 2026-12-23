import type { AgentQuotaBucket } from '@hapi/protocol'
import type { Locale } from '@/lib/use-translation'

type Translate = (key: string, params?: Record<string, string | number>) => string

export function formatResetTime(timestampMs: number, locale: Locale): string {
    try {
        return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(timestampMs))
    } catch {
        return new Date(timestampMs).toISOString()
    }
}

/** "weekly", "5h", "24h", "7d", "90m" from the runner; null for anything else. */
function windowName(window: string | null | undefined, t: Translate): string | null {
    if (window === 'weekly') return t('settings.usage.quotas.window.weekly')
    const match = window ? /^(\d+)([mhd])$/.exec(window) : null
    return match ? t(`settings.usage.quotas.window.${match[2]}`, { count: match[1] }) : null
}

export function bucketName(bucket: AgentQuotaBucket, t: Translate): string {
    const window = windowName(bucket.window, t)
    if (window) return bucket.group ? `${bucket.group} · ${window}` : window
    if (!bucket.window && !bucket.group) return t('settings.usage.quotas.window.limit')
    return bucket.label
}
