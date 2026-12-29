import {
    AssistantRuntimeProvider,
    type ChatModelAdapter,
    useLocalRuntime,
} from '@assistant-ui/react'
import type { ComponentProps, ReactElement, ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import {
    ComposerButtons,
    ComposerExpandButton,
    DictationButton,
    getComposerToolbarJustifyContent,
    UnifiedButton,
} from './ComposerButtons'

const adapter: ChatModelAdapter = {
    async *run() {},
}

function RuntimeProviders(props: { children: ReactNode }) {
    const runtime = useLocalRuntime(adapter)
    return (
        <AssistantRuntimeProvider runtime={runtime}>
            <I18nProvider>{props.children}</I18nProvider>
        </AssistantRuntimeProvider>
    )
}

function renderInProviders(ui: ReactElement) {
    return render(<I18nProvider>{ui}</I18nProvider>)
}

/**
 * Regression tests for upstream review on PR #798
 * (github-actions[bot] [Major]: "Send button advertises scratchlist
 * routing even when the submit will go to chat").
 *
 * UnifiedButton's visible state (amber + "Send to scratchlist" label
 * vs. black + "Send message" label) MUST reflect the actual routing
 * decision rather than the raw scratchlist toggle. Callers are
 * responsible for computing routesToScratchlist from
 * (mode, attachments, schedule); these tests pin the contract that
 * routesToScratchlist=false drives the chat-style render.
 */

function getButton(label: RegExp | string): HTMLButtonElement {
    return screen.getByRole('button', { name: label }) as HTMLButtonElement
}

describe('UnifiedButton — routesToScratchlist visual state', () => {
    const noop = () => {}

    afterEach(() => {
        cleanup()
    })

    it('paints amber + announces "Send to scratchlist" when routesToScratchlist=true', () => {
        renderInProviders(
            <UnifiedButton
                canSend
                voiceStatus="disconnected"
                voiceEnabled={false}
                controlsDisabled={false}
                onSend={noop}
                onVoiceToggle={noop}
                routesToScratchlist
            />,
        )
        const btn = getButton(/scratchlist/i)
        expect(btn.className).toContain('bg-[var(--app-accent)]')
    })

    it('paints chat in the button colour + announces "Send" when routesToScratchlist=false (e.g. pending schedule)', () => {
        // Caller computed routesToScratchlist=false because a pending schedule
        // forces chat fallback. The button must look like a normal chat send.
        renderInProviders(
            <UnifiedButton
                canSend
                voiceStatus="disconnected"
                voiceEnabled={false}
                controlsDisabled={false}
                onSend={noop}
                onVoiceToggle={noop}
                routesToScratchlist={false}
            />,
        )
        const btn = getButton('Send')
        expect(btn.className).not.toContain('bg-[var(--app-accent)]')
        expect(btn.className).toContain('bg-[var(--app-button)]')
    })

    it('defaults routesToScratchlist to false when omitted', () => {
        renderInProviders(
            <UnifiedButton
                canSend
                voiceStatus="disconnected"
                voiceEnabled={false}
                controlsDisabled={false}
                onSend={noop}
                onVoiceToggle={noop}
            />,
        )
        const btn = getButton('Send')
        expect(btn.className).not.toContain('bg-[var(--app-accent)]')
    })
})

describe('UnifiedButton — default send intent', () => {
    function renderSendButton(overrides: Partial<ComponentProps<typeof UnifiedButton>> = {}) {
        const onSend = vi.fn()
        renderInProviders(
            <UnifiedButton
                canSend
                voiceStatus="disconnected"
                voiceEnabled={false}
                controlsDisabled={false}
                onSend={onSend}
                onVoiceToggle={() => {}}
                {...overrides}
            />,
        )
        const label = overrides.voiceStatus === 'connected'
            ? 'Stop'
            : overrides.routesToScratchlist
                ? /scratchlist/i
                : 'Send'
        return { onSend, button: getButton(label) }
    }

    it('keeps normal native click and keyboard activation as the default send intent', () => {
        const { onSend, button } = renderSendButton()

        fireEvent.keyDown(button, { key: 'Enter' })
        expect(onSend).not.toHaveBeenCalled()
        fireEvent.click(button, { detail: 1 })

        expect(onSend).toHaveBeenCalledOnce()
        expect(onSend).toHaveBeenCalledWith('default')
    })

    it('keeps touch tap, desktop mouse hold, and desktop right-click on normal behavior', () => {
        vi.useFakeTimers()
        const { onSend, button } = renderSendButton()

        fireEvent.touchStart(button, { touches: [{ clientX: 10, clientY: 10 }] })
        fireEvent.touchEnd(button, { changedTouches: [{ clientX: 10, clientY: 10 }] })
        fireEvent.click(button)

        fireEvent.mouseDown(button, { button: 0, clientX: 10, clientY: 10 })
        act(() => vi.advanceTimersByTime(500))
        fireEvent.mouseUp(button, { button: 0, clientX: 10, clientY: 10 })
        fireEvent.click(button)
        const contextMenuWasNotPrevented = fireEvent.contextMenu(button, { clientX: 10, clientY: 10 })

        expect(onSend).toHaveBeenCalledTimes(2)
        expect(onSend).toHaveBeenNthCalledWith(1, 'default')
        expect(onSend).toHaveBeenNthCalledWith(2, 'default')
        expect(contextMenuWasNotPrevented).toBe(true)
    })
})

describe('DictationButton', () => {
    afterEach(cleanup)

    it('keeps dictation available when an existing draft makes the main button a send button', () => {
        const onVoiceToggle = vi.fn()
        renderInProviders(
            <DictationButton
                enabled
                canSend
                voiceEnabled
                voiceStatus="disconnected"
                controlsDisabled={false}
                onVoiceToggle={onVoiceToggle}
            />,
        )

        fireEvent.click(getButton('Dictate'))
        expect(onVoiceToggle).toHaveBeenCalledOnce()
    })
})

describe('ComposerExpandButton', () => {
    afterEach(() => {
        cleanup()
    })

    it('announces and triggers expansion', () => {
        const onToggle = vi.fn()
        renderInProviders(<ComposerExpandButton expanded={false} onToggle={onToggle} />)

        const button = getButton('Expand message editor')
        expect(button.getAttribute('aria-pressed')).toBe('false')
        fireEvent.click(button)
        expect(onToggle).toHaveBeenCalledOnce()
    })

    it('announces the collapse action while expanded', () => {
        renderInProviders(<ComposerExpandButton expanded onToggle={() => {}} />)

        const button = getButton('Collapse message editor')
        expect(button.getAttribute('aria-pressed')).toBe('true')
        expect(button.className).toContain('text-[var(--app-link)]')
    })
})

describe('ComposerButtons adaptive & responsive toolbar', () => {
    afterEach(() => {
        cleanup()
        localStorage.clear()
    })

    function renderToolbar(overrides: Partial<ComponentProps<typeof ComposerButtons>> = {}) {
        const noop = () => {}
        return render(
            <RuntimeProviders>
                <div style={{ width: 320 }}>
                    <ComposerButtons
                        canSend={false}
                        controlsDisabled={false}
                        showSettingsButton
                        onSettingsToggle={noop}
                        expanded={false}
                        onExpandedToggle={noop}
                        showTerminalButton
                        terminalDisabled={false}
                        terminalLabel="Terminal"
                        terminalActive={false}
                        onTerminal={noop}
                        showAbortButton
                        abortDisabled
                        isAborting={false}
                        onAbort={noop}
                        showSwitchButton={false}
                        switchDisabled
                        isSwitching={false}
                        onSwitch={noop}
                        voiceEnabled
                        dictationEnabled={false}
                        voiceStatus="disconnected"
                        onVoiceToggle={noop}
                        onVoiceMicToggle={noop}
                        onSend={noop}
                        onSchedule={noop}
                        onClearSchedule={noop}
                        onScratchlistToggle={noop}
                        scratchlistMode={false}
                        scratchlistCount={0}
                        {...overrides}
                    />
                </div>
            </RuntimeProviders>,
        )
    }

    it('shows only attachment and More tools in the toolbar when idle, with all advanced tools reachable from More tools', () => {
        const onSettingsToggle = vi.fn()
        const onExpandedToggle = vi.fn()
        const onTerminal = vi.fn()
        const onScratchlistToggle = vi.fn()
        const settingsButtonRef = { current: null as HTMLButtonElement | null }
        renderToolbar({
            settingsButtonRef,
            onSettingsToggle,
            onExpandedToggle,
            onTerminal,
            onScratchlistToggle,
        })

        const toolbar = screen.getByTestId('composer-toolbar-items')
        const toolbarButtons = within(toolbar).getAllByRole('button')
        expect(toolbarButtons.map((button) => button.getAttribute('aria-label'))).toEqual([
            'Attach file',
            'More tools',
        ])
        expect(settingsButtonRef.current).toBe(screen.getByTestId('composer-more-tools-button'))
        expect(screen.queryByRole('button', { name: 'Abort' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Terminal' })).toBeNull()
        expect(screen.queryByLabelText('New feature')).toBeNull()

        fireEvent.click(screen.getByTestId('composer-more-tools-button'))
        const menu = screen.getByTestId('composer-more-tools-menu')
        expect(within(menu).getByRole('menuitem', { name: 'Model & permissions' })).toBeInTheDocument()
        expect(within(menu).getByRole('menuitem', { name: 'Expand message editor' })).toBeInTheDocument()
        expect(within(menu).getByRole('menuitem', { name: 'Terminal' })).toBeInTheDocument()
        expect(within(menu).getByRole('menuitem', { name: 'Scratchlist' })).toBeInTheDocument()
        expect(within(menu).getByRole('menuitem', { name: 'Schedule send' })).toBeInTheDocument()

        fireEvent.click(within(menu).getByRole('menuitem', { name: 'Model & permissions' }))
        expect(onSettingsToggle).toHaveBeenCalledOnce()
        expect(screen.queryByTestId('composer-more-tools-menu')).toBeNull()

        fireEvent.click(screen.getByTestId('composer-more-tools-button'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Expand message editor' }))
        expect(onExpandedToggle).toHaveBeenCalledOnce()

        fireEvent.click(screen.getByTestId('composer-more-tools-button'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Terminal' }))
        expect(onTerminal).toHaveBeenCalledOnce()

        fireEvent.click(screen.getByTestId('composer-more-tools-button'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Scratchlist' }))
        expect(onScratchlistToggle).toHaveBeenCalledOnce()
    })

    it('auto-emerges contextual tools when needed and hides them once idle', () => {
        const onAbort = vi.fn()
        const onSwitch = vi.fn()
        const onVoiceMicToggle = vi.fn()

        const { rerender } = renderToolbar({
            abortDisabled: false,
            onAbort,
            showSwitchButton: true,
            switchDisabled: false,
            onSwitch,
            voiceStatus: 'connected',
            onVoiceMicToggle,
            scratchlistCount: 3,
            pendingSchedule: { type: 'preset', preset: '+5m' },
            terminalActive: true,
        })

        const toolbar = screen.getByTestId('composer-toolbar-items')
        const labels = within(toolbar).getAllByRole('button').map((button) => button.getAttribute('aria-label'))
        expect(labels).toContain('Attach file')
        expect(labels).toContain('Abort')
        expect(labels).toContain('Switch to remote mode')
        expect(labels).toContain('Mute')
        expect(labels).toContain('Scratchlist drawer')
        expect(labels).toContain('Schedule send')
        expect(labels).toContain('Terminal')
        expect(labels).toContain('More tools')

        // Scratchlist displays clean entry counter with no FUE dot or callout
        expect(within(toolbar).getByText('3')).toBeInTheDocument()
        expect(screen.queryByLabelText('New feature')).toBeNull()
        expect(screen.queryByText('Got it')).toBeNull()

        fireEvent.click(within(toolbar).getByRole('button', { name: 'Abort' }))
        expect(onAbort).toHaveBeenCalledOnce()
        fireEvent.click(within(toolbar).getByRole('button', { name: 'Switch to remote mode' }))
        expect(onSwitch).toHaveBeenCalledOnce()
        fireEvent.click(within(toolbar).getByRole('button', { name: 'Mute' }))
        expect(onVoiceMicToggle).toHaveBeenCalledOnce()

        // Returns to minimal idle bar when contextual conditions clear
        rerender(
            <RuntimeProviders>
                <div style={{ width: 320 }}>
                    <ComposerButtons
                        canSend={false}
                        controlsDisabled={false}
                        showSettingsButton
                        onSettingsToggle={() => {}}
                        expanded={false}
                        onExpandedToggle={() => {}}
                        showTerminalButton
                        terminalDisabled={false}
                        terminalLabel="Terminal"
                        terminalActive={false}
                        onTerminal={() => {}}
                        showAbortButton
                        abortDisabled
                        isAborting={false}
                        onAbort={() => {}}
                        showSwitchButton={false}
                        switchDisabled
                        isSwitching={false}
                        onSwitch={() => {}}
                        voiceEnabled
                        voiceStatus="disconnected"
                        onVoiceToggle={() => {}}
                        onVoiceMicToggle={() => {}}
                        onSend={() => {}}
                        onSchedule={() => {}}
                        pendingSchedule={null}
                        onScratchlistToggle={() => {}}
                        scratchlistMode={false}
                        scratchlistCount={0}
                    />
                </div>
            </RuntimeProviders>,
        )

        expect(within(screen.getByTestId('composer-toolbar-items')).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
            'Attach file',
            'More tools',
        ])
    })

    it('opens the schedule picker from More tools when schedule is hidden in the toolbar', () => {
        const onSchedule = vi.fn()
        renderToolbar({ onSchedule })

        fireEvent.click(screen.getByTestId('composer-more-tools-button'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Schedule send' }))

        const dialog = screen.getByRole('dialog', { name: 'Schedule send' })
        fireEvent.click(within(dialog).getByRole('button', { name: '+5m' }))
        expect(onSchedule).toHaveBeenCalledWith({ type: 'preset', preset: '+5m' })
    })

    it('keeps toolbar actions non-shrinking inside a horizontal scroll area when customized', () => {
        localStorage.setItem('hapi-composer-toolbar-layout', JSON.stringify({
            mode: 'left',
            left: ['attachment', 'settings', 'expand', 'terminal', 'switch', 'voiceMic', 'scratchlist', 'schedule', 'abort'],
            right: [],
            hidden: [],
        }))
        renderToolbar({
            canSend: true,
            abortDisabled: false,
            showSwitchButton: true,
            switchDisabled: false,
            dictationEnabled: true,
        })

        const toolbar = screen.getByTestId('composer-toolbar-items')
        expect(toolbar.className).toContain('overflow-x-auto')
        const toolbarButtons = within(toolbar).getAllByRole('button')
        expect(toolbarButtons.length).toBeGreaterThanOrEqual(8)
        for (const button of toolbarButtons) {
            expect(button.closest('.shrink-0')).not.toBeNull()
        }
    })

    it('uses overflow-safe alignment for centered and right-aligned layouts', () => {
        expect(getComposerToolbarJustifyContent('center')).toBe('safe center')
        expect(getComposerToolbarJustifyContent('right')).toBe('safe end')
        expect(getComposerToolbarJustifyContent('left')).toBe('flex-start')
        expect(getComposerToolbarJustifyContent('split')).toBe('flex-start')
    })
})
