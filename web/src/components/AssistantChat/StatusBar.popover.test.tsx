import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import type { AgentState } from '@/types/api'
import { StatusBar } from './StatusBar'

describe('StatusBar adaptive presentation and context details popover', () => {
    beforeEach(() => {
        localStorage.clear()
    })

    afterEach(() => {
        cleanup()
    })

    it('stays silent when online idle without warnings, background work, or danger permissions', () => {
        const { container } = render(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    agentFlavor="codex"
                    modelReasoningEffort="xhigh"
                    effort="max"
                    serviceTier="fast"
                    collaborationMode="plan"
                    permissionMode="auto"
                    contextSize={90_000}
                    contextWindow={258_000}
                />
            </I18nProvider>
        )

        expect(container.firstChild).toBeNull()
    })

    it('renders offline, thinking, pending permission, and background status clearly', () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        const { rerender } = render(
            <I18nProvider>
                <StatusBar active={false} thinking={false} agentState={null} />
            </I18nProvider>
        )

        const offlineLabel = screen.getByText('offline')
        expect(offlineLabel.className.split(' ')).toContain('text-[var(--app-hint)]')
        expect(offlineLabel.previousElementSibling?.className.split(' ')).toContain('bg-[var(--p-grey-3)]')
        expect(offlineLabel.parentElement?.className.split(' ')).toContain('top-px')
        expect(offlineLabel.parentElement?.className.split(' ')).toContain('sm:top-0.5')

        rerender(
            <I18nProvider>
                <StatusBar active thinking agentState={null} />
            </I18nProvider>
        )

        const thinkingLabel = screen.getByText(/…$/)
        expect(thinkingLabel.parentElement?.className.split(' ')).toContain('top-px')
        expect(thinkingLabel.parentElement?.className.split(' ')).toContain('sm:top-0.5')

        rerender(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={{ requests: { req1: { tool: 'Bash', arguments: {} } } } as unknown as AgentState}
                />
            </I18nProvider>
        )
        expect(screen.getByText('需要权限')).toBeInTheDocument()

        rerender(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    backgroundTaskCount={2}
                    backgroundAgentCount={1}
                />
            </I18nProvider>
        )
        expect(screen.getByText('1 background agent running')).toBeInTheDocument()
    })

    it('hides engineering mode badges while keeping high-risk danger permission warnings visible', () => {
        const { rerender } = render(
            <I18nProvider>
                <StatusBar
                    active
                    thinking
                    agentState={null}
                    agentFlavor="codex"
                    modelReasoningEffort="xhigh"
                    serviceTier="fast"
                    collaborationMode="plan"
                    permissionMode="auto"
                />
            </I18nProvider>
        )

        expect(screen.queryByText(/reasoning/i)).toBeNull()
        expect(screen.queryByText('fast')).toBeNull()
        expect(screen.queryByText(/Plan/)).toBeNull()
        expect(screen.queryByText('Auto')).toBeNull()

        rerender(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    agentFlavor="codex"
                    permissionMode="yolo"
                />
            </I18nProvider>
        )

        const dangerLabel = screen.getByText('Yolo')
        expect(dangerLabel.className).toContain('text-[var(--app-accent)]')
    })

    it('hides context usage below 70% and auto-emerges with details popover at 70% and above', async () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        const { rerender } = render(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    contextSize={180_000}
                    contextCacheRead={86_000}
                    contextWindow={258_000}
                />
            </I18nProvider>
        )

        // 180k / 258k = 69.77% < 70% -> stays hidden
        expect(screen.queryByRole('button', { name: '上下文详情' })).toBeNull()

        rerender(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    contextSize={186_000}
                    contextCacheRead={86_000}
                    contextWindow={258_000}
                />
            </I18nProvider>
        )

        // 186k / 258k = 72% >= 70% -> auto-emerges in amber
        const trigger = screen.getByRole('button', { name: '上下文详情' })
        expect(trigger.className.split(' ')).toContain('text-amber-500')
        expect(trigger.textContent).toBe('ctx 258k (28% left)72% · 186k / 258k')
        const progressTrack = trigger.querySelector('[aria-hidden="true"]')
        expect((progressTrack?.firstElementChild as HTMLElement | null)?.style.width).toBe('72%')

        fireEvent.click(trigger)

        const cacheLine = await screen.findByText('缓存：86k')
        const details = cacheLine.parentElement
        expect(details?.textContent).toBe('缓存：86k使用：186k（72%）剩余：72k（28%）')
    })

    it('uses the 1M fallback window so low-percentage usage stays hidden and >=70% surfaces', () => {
        localStorage.setItem('hapi-lang', 'en')
        const { rerender } = render(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    agentFlavor="claude"
                    contextSize={214_000}
                    contextWindow={null}
                    contextModel="claude-opus-5-5"
                />
            </I18nProvider>
        )

        // 214k / 990k = 22% < 70% -> silently hidden
        expect(screen.queryByRole('button', { name: 'Context details' })).toBeNull()

        rerender(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    agentFlavor="claude"
                    contextSize={720_000}
                    contextWindow={null}
                    contextModel="claude-opus-5-5"
                />
            </I18nProvider>
        )

        // 720k / 990k = 73% >= 70% -> surfaces in amber
        const trigger = screen.getByRole('button', { name: 'Context details' })
        expect(trigger.textContent).toBe('ctx 990k (27% left)73% · 720k / 990k')
        expect(trigger.className.split(' ')).toContain('text-amber-500')
    })

    it('localizes the popover content without localizing the external left label at warning threshold', async () => {
        localStorage.setItem('hapi-lang', 'en')
        render(
            <I18nProvider>
                <StatusBar
                    active
                    thinking={false}
                    agentState={null}
                    contextSize={235_000}
                    contextCacheRead={86_000}
                    contextWindow={258_000}
                />
            </I18nProvider>
        )

        const trigger = screen.getByRole('button', { name: 'Context details' })
        expect(trigger.className.split(' ')).toContain('text-red-500')
        expect(trigger.textContent).toContain('ctx 258k (9% left)')

        fireEvent.click(trigger)

        const cacheLine = await screen.findByText('Cache: 86k')
        expect(cacheLine.parentElement?.textContent).toBe('Cache: 86kUsed: 235k (91%)Remaining: 23k (9%)')
    })
})
