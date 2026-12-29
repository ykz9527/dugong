import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactNode, TextareaHTMLAttributes } from 'react'
import { useRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import type { ComposerSendIntent } from '@/lib/messageDelivery'
import type { ComposerToolbarLayout } from '@/hooks/useComposerToolbarLayout'
import { HappyComposer } from './HappyComposer'

/**
 * Focused harness for the session settings sheet (the gear is its only entry).
 * Reuses the assistant-ui mock strategy from HappyComposer.sendError.test.tsx
 * but keeps ComposerButtons unmocked so the toolbar is exercised for real.
 */
type FakeAttachment = { id: string; status: { type: 'complete' } }
type MockComposerInputProps = TextareaHTMLAttributes<HTMLTextAreaElement> & {
    asChild?: boolean
    maxRows?: number
    submitOnEnter?: boolean
    cancelOnEscape?: boolean
}
type FakeRuntimeState = {
    composer: { text: string; attachments: FakeAttachment[] }
    thread: { isRunning: boolean; isDisabled: boolean }
}

const runtime = vi.hoisted(() => ({
    snapshot: {
        composer: { text: '', attachments: [] as FakeAttachment[] },
        thread: { isRunning: false, isDisabled: false },
    } as FakeRuntimeState,
    setSnapshot: null as null | ((updater: (current: FakeRuntimeState) => FakeRuntimeState) => void),
    pendingSendIntentRef: { current: 'default' },
    sentIntents: [] as ComposerSendIntent[],
    narrowViewport: false,
    toolbarLayout: null as ComposerToolbarLayout | null,
    cancelRuns: 0,
}))

vi.mock('@assistant-ui/react', async () => {
    const React = await import('react')
    return {
        useAui: () => ({
            composer: () => ({
                setText: (text: string) => {
                    runtime.setSnapshot!((current) => ({
                        ...current,
                        composer: { ...current.composer, text },
                    }))
                },
                send: () => {
                    const intent = runtime.pendingSendIntentRef?.current ?? 'default'
                    runtime.sentIntents.push(intent as ComposerSendIntent)
                    if (runtime.pendingSendIntentRef) runtime.pendingSendIntentRef.current = 'default'
                    runtime.setSnapshot!((current) => ({
                        ...current,
                        composer: { text: '', attachments: [] },
                    }))
                },
                addAttachment: async () => {},
            }),
            thread: () => ({ cancelRun: () => { runtime.cancelRuns += 1 } }),
        }),
        useAuiState: (selector: (state: typeof runtime.snapshot) => unknown) => selector(runtime.snapshot),
        ComposerPrimitive: {
            Root: ({ children, onSubmit }: { children: ReactNode; onSubmit?: () => void }) => (
                <form onSubmit={onSubmit}>{children}</form>
            ),
            AddAttachment: ({ children }: { children: ReactNode }) => <>{children}</>,
            Input: React.forwardRef<HTMLTextAreaElement, MockComposerInputProps>(
                ({
                    asChild: _asChild,
                    onChange,
                    maxRows: _maxRows,
                    submitOnEnter: _submitOnEnter,
                    cancelOnEscape: _cancelOnEscape,
                    ...props
                }, ref) => (
                    <textarea
                        {...props}
                        ref={ref}
                        value={runtime.snapshot.composer.text}
                        onChange={(event) => {
                            runtime.setSnapshot!((current) => ({
                                ...current,
                                composer: { ...current.composer, text: event.target.value },
                            }))
                        }}
                    />
                ),
            ),
        },
    }
})
vi.mock('@/hooks/useComposerToolbarLayout', async () => {
    const actual = await import('@/hooks/useComposerToolbarLayout')
    return {
        ...actual,
        useComposerToolbarLayout: () => ({ layout: runtime.toolbarLayout ?? actual.DEFAULT_COMPOSER_TOOLBAR_LAYOUT }),
    }
})
vi.mock('@/hooks/useNarrowViewport', () => ({
    useNarrowViewport: () => runtime.narrowViewport,
}))
vi.mock('@/hooks/useComposerDraft', () => ({
    useComposerDraft: () => ({ sessionId: undefined, complete: true, restoredAny: false, hasStoredAttachments: false }),
}))
vi.mock('@/hooks/useComposerEnterBehavior', () => ({ useComposerEnterBehavior: () => ({ composerEnterBehavior: 'send' }) }))
vi.mock('@/hooks/usePlatform', () => ({ usePlatform: () => ({ haptic: { impact: () => {}, notification: () => {} }, isTouch: false }) }))
vi.mock('@/hooks/usePWAInstall', () => ({ usePWAInstall: () => ({ isStandalone: false, isIOS: false }) }))
vi.mock('@/hooks/useActiveWord', () => ({ useActiveWord: () => null }))
vi.mock('@/hooks/useActiveSuggestions', () => ({ useActiveSuggestions: () => [[], -1, () => {}, () => {}, () => {}] }))
vi.mock('@/components/ChatInput/FloatingOverlay', () => ({ FloatingOverlay: ({ children }: { children: ReactNode }) => <>{children}</> }))
vi.mock('@/components/ChatInput/Autocomplete', () => ({ Autocomplete: () => null }))
vi.mock('@/components/AssistantChat/StatusBar', () => ({ StatusBar: () => null }))

function renderComposer(agentFlavor: string, overrides: Partial<Parameters<typeof HappyComposer>[0]> = {}) {
    render(
        <I18nProvider>
            <HappyComposer
                sessionId="composer-test"
                disabled={false}
                agentFlavor={agentFlavor}
                model="claude-sonnet-4"
                effort="high"
                permissionMode="default"
                onModelChange={vi.fn()}
                onEffortChange={vi.fn()}
                onPermissionModeChange={vi.fn()}
                availableModelOptions={[{ value: 'claude-sonnet-4', label: 'Sonnet 4' }]}
                pendingSendIntentRef={runtime.pendingSendIntentRef as { current: ComposerSendIntent }}
                {...overrides}
            />
        </I18nProvider>
    )
}

const moreToolsButton = () => screen.getByTestId('composer-more-tools-button')
const openSettingsFromMenu = () => {
    fireEvent.click(moreToolsButton())
    const item = screen.getByRole('menuitem', { name: 'Model & permissions' })
    fireEvent.pointerDown(item)
    fireEvent.click(item)
}
const choice = (name: string) => screen.getByRole('button', { name })
const isSelected = (name: string) => choice(name).getAttribute('aria-pressed') === 'true'

describe('HappyComposer session settings sheet', () => {
    afterEach(() => {
        cleanup()
        runtime.setSnapshot = null
        runtime.narrowViewport = false
        runtime.toolbarLayout = null
        runtime.snapshot.thread.isDisabled = false
        runtime.sentIntents = []
    })

    it.each([false, true])('folds settings into More tools by default without standalone gear or FUE callout (narrow=%s)', (narrow) => {
        runtime.narrowViewport = narrow
        renderComposer('claude')
        expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull()
        expect(moreToolsButton()).toBeTruthy()
        // No separate model / effort / permission buttons next to the composer.
        expect(screen.queryByRole('button', { name: 'Sonnet 4' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'High' })).toBeNull()
        expect(screen.queryByRole('button', { name: /Permissions/ })).toBeNull()
        // No disruptive rich-composer FUE dot or callout on mount.
        expect(screen.queryByLabelText('New feature')).toBeNull()
        expect(screen.queryByText('Got it')).toBeNull()
    })

    it('shows model, effort and permission together, in that order', () => {
        renderComposer('claude')
        openSettingsFromMenu()
        const model = screen.getByText('Model')
        const effort = screen.getByText('Effort')
        const permission = screen.getByText('Permission Mode')
        expect(model.compareDocumentPosition(effort) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(effort.compareDocumentPosition(permission) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(isSelected('Sonnet 4')).toBe(true)
        expect(isSelected('High')).toBe(true)
    })

    it.each([
        ['claude-opus-5-5', 'Now: claude-opus-5-5'],
        [null, null]
    ])('notes the resolved model beside the model title only when reported (%s)', (resolvedModel, note) => {
        renderComposer('claude', { resolvedModel })
        openSettingsFromMenu()
        const group = screen.getByRole('group', { name: 'Model' })
        if (note) expect(within(group).getByText(note)).toBeTruthy()
        else expect(within(group).queryByText(/^Now:/)).toBeNull()
    })

    describe('with Claude Code\'s model list', () => {
        const claudeModels = [
            { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)' },
            { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5' },
            { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' },
            { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5' }
        ]

        it('offers what Claude Code on the machine lists, under its names', () => {
            renderComposer('claude', { model: null, availableModelOptions: undefined, claudeModels })
            openSettingsFromMenu()
            const group = screen.getByRole('group', { name: 'Model' })
            expect(within(group).getAllByRole('button').map((button) => button.textContent)).toEqual([
                'Default · Opus 5.5', 'Opus 5.5', 'Opus 5.5 1M', 'Sonnet 5.5', 'Sonnet 5.5 1M', 'Haiku 5.5'
            ])
        })

        it('greys out a current model the machine lacks and says what runs instead', () => {
            const onModelChange = vi.fn()
            renderComposer('claude', { model: 'fable', availableModelOptions: undefined, claudeModels, onModelChange })
            openSettingsFromMenu()
            const group = screen.getByRole('group', { name: 'Model' })
            const fable = within(group).getByRole('button', { name: 'Fable' }) as HTMLButtonElement
            expect(fable.disabled).toBe(true)
            fireEvent.click(fable)
            expect(onModelChange).not.toHaveBeenCalled()
            expect(within(group).getByText(
                'Fable: not offered by Claude Code on this machine; picking it runs Default · Opus 5.5.'
            )).toBeTruthy()
        })

        it('notes the reported model only when it is not what the choice names', () => {
            renderComposer('claude', { model: 'fable', availableModelOptions: undefined, claudeModels, resolvedModel: 'claude-opus-5-5' })
            openSettingsFromMenu()
            expect(within(screen.getByRole('group', { name: 'Model' })).getByText('Now: claude-opus-5-5')).toBeTruthy()
            cleanup()
            renderComposer('claude', { model: 'opus', availableModelOptions: undefined, claudeModels, resolvedModel: 'claude-opus-5-5' })
            openSettingsFromMenu()
            expect(within(screen.getByRole('group', { name: 'Model' })).queryByText(/^Now:/)).toBeNull()
        })
    })

    it('marks the agy entry the session runs, though it keeps model and effort apart', () => {
        const onModelChange = vi.fn()
        renderComposer('agy', {
            model: 'gemini-4-carbon',
            effort: 'high',
            onModelChange,
            availableModelOptions: [
                { value: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
                { value: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
                { value: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
            ],
        })
        openSettingsFromMenu()
        const group = screen.getByRole('group', { name: 'Model' })
        expect(within(group).getAllByRole('button').map((button) => button.textContent)).toEqual([
            'Gemini 4 Carbon (Medium)', 'Gemini 4 Carbon (High)', 'Gemini 4 Hydrogen (High)',
        ])
        expect(isSelected('Gemini 4 Carbon (High)')).toBe(true)
        fireEvent.click(choice('Gemini 4 Hydrogen (High)'))
        expect(onModelChange).toHaveBeenCalledWith('gemini-4-hydrogen-high')
    })

    it('says a stopped session must resume before its model can change', () => {
        const onModelChange = vi.fn()
        renderComposer('agy', {
            active: false,
            allowSendWhenInactive: true,
            model: 'gemini-4-carbon',
            effort: 'high',
            onModelChange,
            availableModelOptions: [{ value: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' }, { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }],
        })
        openSettingsFromMenu()
        expect(screen.getByText('Session stopped. Send a message to resume it, then switch.')).toBeTruthy()
        expect((choice('Gemini 4 Neon (High)') as HTMLButtonElement).disabled).toBe(true)
        fireEvent.click(choice('Gemini 4 Neon (High)'))
        expect(onModelChange).not.toHaveBeenCalled()
    })

    it('stays open after a pick so several settings change in one visit', () => {
        const onModelChange = vi.fn()
        const onEffortChange = vi.fn()
        const onPermissionModeChange = vi.fn()
        renderComposer('claude', { onModelChange, onEffortChange, onPermissionModeChange })
        openSettingsFromMenu()
        fireEvent.click(within(screen.getByRole('group', { name: 'Model' })).getByRole('button', { name: 'Default' }))
        fireEvent.click(choice('Low'))
        fireEvent.click(within(screen.getByRole('group', { name: 'Permission Mode' })).getByRole('button', { name: 'Accept Edits' }))
        expect(onModelChange).toHaveBeenCalledWith(null)
        expect(onEffortChange).toHaveBeenCalledWith('low')
        expect(onPermissionModeChange).toHaveBeenCalledWith('acceptEdits')
        expect(screen.getByText('Model')).toBeTruthy()
    })

    it('closes on Escape without aborting the running turn', () => {
        runtime.snapshot.thread.isRunning = true
        renderComposer('claude')
        openSettingsFromMenu()
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' })
        expect(screen.queryByText('Model')).toBeNull()
        expect(runtime.cancelRuns).toBe(0)
        runtime.snapshot.thread.isRunning = false
    })

    it('opens cleanly from More tools without immediately closing, toggles closed from the anchor button, and closes on outside click', () => {
        renderComposer('claude')
        openSettingsFromMenu()
        expect(screen.getByTestId('session-settings-sheet')).toBeTruthy()

        // Pointer-down on the anchor button (More tools) must not prematurely dismiss before click toggles it closed.
        fireEvent.pointerDown(moreToolsButton())
        expect(screen.getByTestId('session-settings-sheet')).toBeTruthy()
        fireEvent.click(moreToolsButton())
        expect(screen.queryByTestId('session-settings-sheet')).toBeNull()
        expect(screen.queryByTestId('composer-more-tools-menu')).toBeNull()

        // Reopen from More tools and dismiss via outside click.
        openSettingsFromMenu()
        expect(screen.getByTestId('session-settings-sheet')).toBeTruthy()
        fireEvent.pointerDown(document.body)
        expect(screen.queryByTestId('session-settings-sheet')).toBeNull()
    })

    it('respects a customized toolbar layout that pins settings directly in the bar', () => {
        runtime.toolbarLayout = {
            mode: 'left',
            left: ['attachment', 'settings'],
            right: [],
            hidden: ['expand', 'terminal', 'scratchlist', 'schedule', 'switch', 'voiceMic', 'abort'],
        }
        renderComposer('claude')
        const gear = screen.getByRole('button', { name: 'Settings' })
        fireEvent.click(gear)
        expect(screen.getByTestId('session-settings-sheet')).toBeTruthy()
        fireEvent.click(gear)
        expect(screen.queryByTestId('session-settings-sheet')).toBeNull()
    })

    it('keeps settings reachable through More tools when a saved toolbar layout hides it', () => {
        runtime.toolbarLayout = {
            mode: 'left',
            left: ['attachment', 'expand', 'terminal'],
            right: [],
            hidden: ['settings', 'abort'],
        }
        renderComposer('claude')
        expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull()
        openSettingsFromMenu()
        expect(screen.getByTestId('session-settings-sheet')).toBeTruthy()
    })

    it('groups Pi models by provider and marks only the selected provider', () => {
        renderComposer('pi', {
            piModels: [
                { provider: 'gemini', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true },
                { provider: 'vertex', modelId: 'gemini-2.5-pro', name: 'Vertex Gemini 2.5 Pro', reasoning: true },
            ],
            piSelectedModel: { provider: 'vertex', modelId: 'gemini-2.5-pro' },
        })
        openSettingsFromMenu()
        expect(screen.getByText('Model')).toBeTruthy()
        expect(isSelected('Gemini 2.5 Pro')).toBe(false)
        expect(isSelected('Vertex Gemini 2.5 Pro')).toBe(true)
    })

    it('keeps the Pi settings live mid-turn', () => {
        runtime.narrowViewport = true
        runtime.snapshot.thread.isDisabled = true
        renderComposer('pi', {
            piModels: [
                { provider: 'gemini', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true },
            ],
            piSelectedModel: { provider: 'gemini', modelId: 'gemini-2.5-pro' },
        })
        // Settings entry stays enabled while a Pi turn is running (#1442).
        fireEvent.click(moreToolsButton())
        const settingsItem = screen.getByRole('menuitem', { name: 'Model & permissions' })
        expect(settingsItem).not.toBeDisabled()
        fireEvent.click(settingsItem)
        expect(choice('Gemini 2.5 Pro')).not.toBeDisabled()
    })

    it('has no settings entry while the Pi catalog is unresolved', () => {
        // Without a resolved catalog there are no model or effort settings at
        // all, so no provider-less model id can be posted.
        runtime.snapshot.thread.isDisabled = true
        renderComposer('pi', {
            model: 'gemini-2.5-pro',
            piModels: [],
            piSelectedModel: null,
            onPermissionModeChange: undefined,
        })
        fireEvent.click(moreToolsButton())
        expect(screen.queryByRole('menuitem', { name: 'Model & permissions' })).toBeNull()
        expect(screen.queryByText('Model')).toBeNull()
    })

    it('clears the Pi thinking level when the selected effort is picked again', () => {
        const effortChanges: Array<string | null> = []
        renderComposer('pi', {
            effort: 'high',
            piModels: [
                { provider: 'gemini', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true },
            ],
            piSelectedModel: { provider: 'gemini', modelId: 'gemini-2.5-pro' },
            onEffortChange: (level) => effortChanges.push(level),
        })
        openSettingsFromMenu()
        fireEvent.click(choice('High'))
        expect(effortChanges).toEqual([null])
    })

    it('disables the Pi choices when configuration controls turn off', () => {
        const common = {
            sessionId: 'composer-test',
            disabled: false,
            agentFlavor: 'pi' as const,
            model: 'gemini-2.5-pro',
            effort: 'high' as const,
            permissionMode: 'default' as const,
            onModelChange: vi.fn(),
            onEffortChange: vi.fn(),
            onPermissionModeChange: vi.fn(),
            piModels: [{ provider: 'gemini', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true }],
            piSelectedModel: { provider: 'gemini', modelId: 'gemini-2.5-pro' },
            pendingSendIntentRef: runtime.pendingSendIntentRef as { current: ComposerSendIntent },
        }
        const { rerender } = render(
            <I18nProvider>
                <HappyComposer {...common} active={true} />
            </I18nProvider>
        )
        openSettingsFromMenu()
        expect(choice('Gemini 2.5 Pro')).not.toBeDisabled()
        rerender(
            <I18nProvider>
                <HappyComposer {...common} active={false} />
            </I18nProvider>
        )
        expect(choice('Gemini 2.5 Pro')).toBeDisabled()
    })

    it('drills into Cursor variants and returns to the model list after a pick', () => {
        const onModelEffortChange = vi.fn()
        renderComposer('cursor', {
            model: 'composer-2.5-fast',
            selectedModelBase: 'composer-2.5',
            onModelEffortChange,
            availableModelOptions: [
                { value: 'composer-2.5', label: 'Composer 2.5' },
                { value: 'composer-2.5-fast', label: 'Composer 2.5 Fast' },
                { value: 'composer-2.5-mini', label: 'Composer 2.5 Mini' },
            ],
            resolveModelVariantsForBase: (base) => base === 'composer-2.5'
                ? [
                    { value: 'composer-2.5-fast', label: 'Composer 2.5 Fast' },
                    { value: 'composer-2.5-mini', label: 'Composer 2.5 Mini' },
                ]
                : [],
        })
        openSettingsFromMenu()
        fireEvent.click(choice('Composer 2.5'))
        expect(screen.queryByText('Model')).toBeNull()
        expect(screen.getByText('← Models')).toBeTruthy()
        fireEvent.click(choice('Composer 2.5 Mini'))
        expect(onModelEffortChange).toHaveBeenCalledWith('composer-2.5-mini')
        expect(screen.queryByText('← Models')).toBeNull()
        expect(screen.getByText('Model')).toBeTruthy()
    })

    it('resets a Cursor drill-down when the sheet is closed and reopened', () => {
        renderComposer('cursor', {
            model: 'composer-2.5-fast',
            selectedModelBase: 'composer-2.5',
            availableModelOptions: [
                { value: 'composer-2.5', label: 'Composer 2.5' },
                { value: 'composer-2.5-fast', label: 'Composer 2.5 Fast' },
            ],
            resolveModelVariantsForBase: (base) => base === 'composer-2.5'
                ? [
                    { value: 'composer-2.5-fast', label: 'Composer 2.5 Fast' },
                    { value: 'composer-2.5-mini', label: 'Composer 2.5 Mini' },
                ]
                : [],
        })
        openSettingsFromMenu()
        fireEvent.click(choice('Composer 2.5'))
        expect(screen.getByText('← Models')).toBeTruthy()
        fireEvent.pointerDown(document.body)
        expect(screen.queryByTestId('session-settings-sheet')).toBeNull()
        openSettingsFromMenu()
        expect(screen.queryByText('← Models')).toBeNull()
        expect(screen.getByText('Model')).toBeTruthy()
    })
})
