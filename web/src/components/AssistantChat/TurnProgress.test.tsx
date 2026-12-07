import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionProgress } from '@hapi/protocol/schemas'
import { I18nProvider } from '@/lib/i18n-context'
import { noteHubTime, resetHubClockForTests } from '@/lib/hubClock'
import { setSessionProgress } from '@/lib/sessionProgressStore'
import type { AgentState } from '@/types/api'
import { StatusBar } from './StatusBar'
import { describeTurnProgress, formatElapsed, TurnProgress } from './TurnProgress'

const t = (key: string, params?: Record<string, string | number>) =>
    `${key}${params ? JSON.stringify(params) : ''}`

const T0 = 1_800_000_000_000

function progress(overrides: Partial<SessionProgress> = {}): SessionProgress {
    return {
        phase: 'text',
        toolName: null,
        outputChars: 0,
        phaseStartedAt: T0,
        lastOutputAt: T0,
        ...overrides
    }
}

describe('formatElapsed', () => {
    it('counts whole seconds, then minutes and hours', () => {
        expect(formatElapsed(-5)).toBe('0s')
        expect(formatElapsed(59_999)).toBe('59s')
        expect(formatElapsed(65_000)).toBe('1m 05s')
        expect(formatElapsed(3_725_000)).toBe('1h 02m')
    })
})

describe('describeTurnProgress', () => {
    it('shows the turn time alone before the agent reports anything', () => {
        expect(describeTurnProgress(T0 + 12_000, T0, null, t)).toEqual({ elapsed: '12s', activity: null, chars: null })
    })

    it('names the tool being prepared or run, with its own time', () => {
        expect(describeTurnProgress(T0 + 20_000, T0, progress({ phase: 'tool', toolName: 'Write', phaseStartedAt: T0 + 8_000, outputChars: 3_400 }), t))
            .toEqual({ elapsed: '20s', activity: 'turnProgress.tool{"tool":"Write","time":"12s"}', chars: 'turnProgress.chars{"count":"3.4k"}' })
        expect(describeTurnProgress(T0 + 20_000, T0, progress({ phase: 'running', toolName: 'Bash', phaseStartedAt: T0 + 15_000, outputChars: 3_400 }), t))
            .toEqual({ elapsed: '20s', activity: 'turnProgress.running{"tool":"Bash","time":"5s"}', chars: null })
    })

    it('labels a model request only once it is taking a while', () => {
        const waiting = progress({ phase: 'waiting', phaseStartedAt: T0 + 30_000, lastOutputAt: T0 + 1_000, outputChars: 500 })
        expect(describeTurnProgress(T0 + 31_000, T0, waiting, t).activity).toBeNull()
        expect(describeTurnProgress(T0 + 36_000, T0, waiting, t).activity).toBe('turnProgress.waiting{"time":"6s"}')
    })

    it('ignores progress left over from an earlier turn', () => {
        expect(describeTurnProgress(T0 + 5_000, T0, progress({ phaseStartedAt: T0 - 60_000 }), t)).toEqual({ elapsed: '5s', activity: null, chars: null })
    })
})

describe('TurnProgress', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        vi.setSystemTime(T0)
        resetHubClockForTests()
    })

    afterEach(() => {
        setSessionProgress('s1', null)
        vi.useRealTimers()
        resetHubClockForTests()
    })

    function renderProgress(turnStartedAt: number | null) {
        return render(
            <I18nProvider>
                <TurnProgress sessionId="s1" turnStartedAt={turnStartedAt} />
            </I18nProvider>
        )
    }

    it('counts every second on its own, with no new events', () => {
        renderProgress(T0)
        const seen: string[] = []
        for (let i = 0; i < 5; i += 1) {
            seen.push(screen.getByTestId('turn-progress').textContent ?? '')
            act(() => { vi.advanceTimersByTime(1_000) })
        }
        expect(seen).toEqual(['0s', '1s', '2s', '3s', '4s'])
    })

    it('is right again the moment a throttled tab comes back', () => {
        renderProgress(T0)
        // A background tab's timers barely run; the clock moves on anyway.
        vi.setSystemTime(T0 + 95_000)
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })
        expect(screen.getByTestId('turn-progress').textContent).toBe('1m 35s')
    })

    it('reads hub timestamps on the hub clock even when the device clock is off', () => {
        // Device clock 30s behind the hub.
        noteHubTime(T0 + 30_000, T0)
        renderProgress(T0 + 20_000)
        expect(screen.getByTestId('turn-progress').textContent).toBe('10s')
    })

    it('updates when progress arrives for its session', () => {
        renderProgress(T0)
        act(() => {
            setSessionProgress('s1', progress({ phase: 'tool', toolName: 'Write', phaseStartedAt: T0, outputChars: 1_200 }))
            vi.advanceTimersByTime(3_000)
        })
        expect(screen.getByTestId('turn-progress').textContent).toBe('3s · preparing Write 3s · 1.2k chars')
        expect(screen.getByTestId('turn-progress').getAttribute('title')).toBe('Last output 3s ago')
    })
})

describe('StatusBar running rule', () => {
    function renderBar(agentState: AgentState | null) {
        return render(
            <I18nProvider>
                <StatusBar active thinking sessionId="s1" activeTurnStartedAt={Date.now()} agentState={agentState} />
            </I18nProvider>
        )
    }

    it('moves while the agent works, in place of the filler word', () => {
        renderBar(null)
        expect(screen.getByTestId('running-rule')).toBeTruthy()
        expect(screen.getByText(/…$/).className.split(' ')).toContain('hidden')
    })

    it('says a stopped session is resuming instead of offline', () => {
        render(
            <I18nProvider>
                <StatusBar active={false} thinking={false} resuming agentState={null} />
            </I18nProvider>
        )
        expect(screen.getByText('resuming session…')).toBeTruthy()
        expect(screen.queryByText('offline')).toBeNull()
    })

    it('stops while the turn waits on a permission answer', () => {
        renderBar({ requests: { r1: { tool: 'Bash', arguments: {} } } } as unknown as AgentState)
        expect(screen.queryByTestId('running-rule')).toBeNull()
        expect(screen.getByText('permission required')).toBeTruthy()
    })
})
