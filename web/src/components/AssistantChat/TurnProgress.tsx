import type { SessionProgress } from '@hapi/protocol/schemas'
import { useSecondTick } from '@/hooks/useSecondTick'
import { hubNow } from '@/lib/hubClock'
import { useSessionProgress } from '@/lib/sessionProgressStore'
import { useTranslation } from '@/lib/use-translation'

/** A model request only gets a label once it has taken this long. */
const WAITING_LABEL_AFTER_MS = 3_000
/** Progress older than the turn belongs to an earlier turn. */
const STALE_PROGRESS_SLACK_MS = 2_000

/** Whole seconds: `7s`, `1m 05s`, `1h 02m`. */
export function formatElapsed(ms: number): string {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000))
    if (totalSeconds < 60) return `${totalSeconds}s`
    const minutes = Math.floor(totalSeconds / 60)
    if (minutes < 60) return `${minutes}m ${String(totalSeconds % 60).padStart(2, '0')}s`
    return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
}

export function formatChars(count: number): string {
    if (count < 1000) return String(count)
    if (count < 100_000) return `${(count / 1000).toFixed(1)}k`
    return `${Math.round(count / 1000)}k`
}

type Translate = (key: string, params?: Record<string, string | number>) => string

export type TurnProgressParts = {
    /** Time since the turn started. */
    elapsed: string | null
    /** What the agent is doing now, with how long it has been at it. */
    activity: string | null
    /** Characters produced this turn, while the model is writing. */
    chars: string | null
}

/** `now` is on the hub clock, like every timestamp it is compared with. */
export function describeTurnProgress(
    now: number,
    turnStartedAt: number | null,
    progress: SessionProgress | null,
    t: Translate
): TurnProgressParts {
    const parts: TurnProgressParts = {
        elapsed: turnStartedAt !== null ? formatElapsed(now - turnStartedAt) : null,
        activity: null,
        chars: null
    }
    if (!progress || (turnStartedAt !== null && progress.phaseStartedAt < turnStartedAt - STALE_PROGRESS_SLACK_MS)) {
        return parts
    }
    const time = formatElapsed(now - progress.phaseStartedAt)
    const tool = progress.toolName ?? '…'
    switch (progress.phase) {
        case 'thinking':
            parts.activity = t('turnProgress.thinking', { time })
            break
        case 'text':
            parts.activity = t('turnProgress.text', { time })
            break
        case 'tool':
            parts.activity = t('turnProgress.tool', { tool, time })
            break
        case 'running':
            parts.activity = t('turnProgress.running', { tool, time })
            break
        case 'waiting':
            if (now - progress.phaseStartedAt >= WAITING_LABEL_AFTER_MS) {
                parts.activity = t('turnProgress.waiting', { time })
            }
            break
    }
    if (progress.outputChars > 0 && (progress.phase === 'thinking' || progress.phase === 'text' || progress.phase === 'tool')) {
        parts.chars = t('turnProgress.chars', { count: formatChars(progress.outputChars) })
    }
    return parts
}

/**
 * Live "still working" line for a running turn: time since the turn started
 * and what the agent is doing now. Ticks locally every second from hub
 * timestamps, so it never waits for the next event to move.
 */
export function TurnProgress(props: { sessionId: string; turnStartedAt: number | null }) {
    const { t } = useTranslation()
    const progress = useSessionProgress(props.sessionId)
    // The tick only schedules renders; a render caused by new progress
    // reads the clock afresh instead of the last tick's value.
    useSecondTick(true)
    const now = hubNow()
    const parts = describeTurnProgress(now, props.turnStartedAt, progress, t)
    if (!parts.elapsed && !parts.activity && !parts.chars) {
        return null
    }
    const lastOutputAt = progress?.lastOutputAt ?? null
    // Narrow screens keep the time and the activity; the count goes first.
    return (
        <span
            className="min-w-0 truncate whitespace-nowrap text-[13px] font-semibold tabular-nums text-[var(--app-fg)]"
            title={lastOutputAt !== null ? t('turnProgress.lastOutput', { time: formatElapsed(now - lastOutputAt) }) : undefined}
            data-testid="turn-progress"
        >
            {parts.elapsed ? <span>{parts.elapsed}</span> : null}
            {parts.activity ? <span>{parts.elapsed ? ' · ' : ''}{parts.activity}</span> : null}
            {parts.chars ? <span className="hidden font-normal text-[var(--app-hint)] sm:inline"> · {parts.chars}</span> : null}
        </span>
    )
}
