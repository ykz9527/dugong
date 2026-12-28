import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AuthUser } from '@hapi/protocol'
import { I18nProvider } from '@/lib/i18n-context'
import SettingsHubPage from './index'
import SettingsGeneralPage from './general'
import SettingsDisplayPage from './display'
import SettingsChatPage from './chat'
import SettingsAboutPage from './about'
import SettingsVoicePage from './voice'
import SettingsVoiceVoicesPage from './voice-voices'
import SettingsVoiceAdvancedPage from './voice-advanced'

const { context, navigate, setAppearance, setColorTheme, setFontScale, setTerminalFontSize, setComposerEnterBehavior, setCodexExplorationCollapsed, setVoice } = vi.hoisted(() => ({
    context: {
        token: '',
        authUser: null as AuthUser | null,
        isAdmin: undefined as boolean | undefined,
    },
    navigate: vi.fn(),
    setAppearance: vi.fn(),
    setColorTheme: vi.fn(),
    setFontScale: vi.fn(),
    setTerminalFontSize: vi.fn(),
    setComposerEnterBehavior: vi.fn(),
    setCodexExplorationCollapsed: vi.fn(),
    setVoice: vi.fn(),
}))

const getHubSettings = vi.fn().mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false })
const updateHubSettings = vi.fn().mockResolvedValue({ sessionSummaryContract: true, sessionSummaryInChat: false })
const getWorkspaceUsers = vi.fn().mockResolvedValue({ workspaceUsers: [] })
const updateWorkspaceUser = vi.fn().mockResolvedValue({
    workspaceUser: { id: 'u-lee', namespace: 'default', name: 'lee', paths: ['/home/lee', '/data/exp'], createdAt: 1, updatedAt: 2 }
})
const getMachines = vi.fn().mockResolvedValue({ machines: [], offline: [] })

vi.mock('@/hooks/useColorTheme', () => ({
    useColorTheme: () => ({ colorTheme: 'default', setColorTheme }),
    getColorThemeOptions: () => [
        { value: 'default', labelKey: 'settings.display.colorTheme.default' },
        { value: 'nord', labelKey: 'settings.display.colorTheme.nord' },
    ],
    getColorThemePreview: (theme: string) => theme === 'nord'
        ? { light: '#eceff4', dark: '#2e3440', accent: '#88c0d0' }
        : { light: '#ffffff', dark: '#1c1c1e', accent: '#111827' },
}))

vi.mock('@tanstack/react-router', () => ({
    useNavigate: () => navigate,
}))

vi.mock('@hapi/protocol', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@hapi/protocol')>()
    return {
        ...actual,
        PROTOCOL_VERSION: 1,
    }
})

vi.mock('@/hooks/useTheme', () => ({
    useAppearance: () => ({ appearance: 'system', setAppearance }),
    getAppearanceOptions: () => [
        { value: 'system', labelKey: 'settings.display.appearance.system' },
        { value: 'dark', labelKey: 'settings.display.appearance.dark' },
        { value: 'oled', labelKey: 'settings.display.appearance.oled' },
        { value: 'light', labelKey: 'settings.display.appearance.light' },
    ],
}))

vi.mock('@/hooks/useFontScale', () => ({
    useFontScale: () => ({ fontScale: 1, setFontScale }),
    getFontScaleOptions: () => [
        { value: 0.8, label: '80%' }, { value: 0.9, label: '90%' }, { value: 1, label: '100%' },
        { value: 1.1, label: '110%' }, { value: 1.2, label: '120%' },
    ],
}))

vi.mock('@/hooks/useTerminalFontSize', () => ({
    useTerminalFontSize: () => ({ terminalFontSize: 13, setTerminalFontSize }),
    getTerminalFontSizeOptions: () => [
        { value: 9, label: '9px' }, { value: 11, label: '11px' }, { value: 13, label: '13px' },
        { value: 15, label: '15px' }, { value: 17, label: '17px' },
    ],
}))

vi.mock('@/hooks/useSessionListStatusMode', () => ({
    useSessionListStatusMode: () => ({ sessionListStatusMode: 'standard', setSessionListStatusMode: vi.fn() }),
    getSessionListStatusModeOptions: () => [
        { value: 'standard', labelKey: 'settings.display.sessionListStatus.standard' },
        { value: 'detailed', labelKey: 'settings.display.sessionListStatus.detailed' },
    ],
}))

vi.mock('@/hooks/useShowActiveSessionsOnly', () => ({
    useShowActiveSessionsOnly: () => ({ showActiveSessionsOnly: false, setShowActiveSessionsOnly: vi.fn() }),
}))

vi.mock('@/hooks/usePinInProgressSessions', () => ({
    usePinInProgressSessions: () => ({ pinInProgressSessions: false, setPinInProgressSessions: vi.fn() }),
}))

vi.mock('@/hooks/useSessionHeaderMetadata', () => ({
    useSessionHeaderMetadata: () => ({
        preferences: {
            showLabels: true,
            agent: true,
            model: true,
            reasoning: true,
            fastMode: true,
            machine: true,
            lastActive: true,
            createdAt: false,
            updatedAt: false,
            worktree: true,
        },
        setPreference: vi.fn(),
    }),
}))

vi.mock('@/hooks/useSessionPreviewLimit', () => ({
    MIN_SESSION_PREVIEW_LIMIT: 1,
    MAX_SESSION_PREVIEW_LIMIT: 99,
    normalizeSessionPreviewLimit: (value: number) => Math.max(1, Math.min(99, Math.round(value))),
    useSessionPreviewLimit: () => ({ sessionPreviewLimit: 8, setSessionPreviewLimit: vi.fn() }),
}))

vi.mock('@/hooks/useThemeColors', () => ({
    useThemeColors: () => ({
        keys: [],
        getPickerValue: vi.fn(),
        isCustomized: vi.fn(() => false),
        hasAnyCustom: false,
        setColor: vi.fn(),
        resetColor: vi.fn(),
        resetAll: vi.fn(),
    }),
}))

vi.mock('@/hooks/useComposerEnterBehavior', () => ({
    useComposerEnterBehavior: () => ({ composerEnterBehavior: 'send', setComposerEnterBehavior }),
    getComposerEnterBehaviorOptions: () => [
        { value: 'send', labelKey: 'settings.chat.enterBehavior.send' },
        { value: 'newline', labelKey: 'settings.chat.enterBehavior.newline' },
    ],
}))

vi.mock('@/hooks/useTerminalToolDisplayMode', () => ({
    useTerminalToolDisplayMode: () => ({ terminalToolDisplayMode: 'compact', setTerminalToolDisplayMode: vi.fn() }),
    getTerminalToolDisplayModeOptions: () => [
        { value: 'compact', labelKey: 'settings.chat.terminalToolDisplay.compact' },
        { value: 'detailed', labelKey: 'settings.chat.terminalToolDisplay.detailed' },
    ],
}))

vi.mock('@/hooks/useCodexExplorationCollapse', () => ({
    useCodexExplorationCollapse: () => ({ codexExplorationCollapsed: true, setCodexExplorationCollapsed }),
}))

vi.mock('@/hooks/useChatSurfaceColors', () => ({
    useChatSurfaceColors: () => ({
        toolGroupBackground: 'default',
        userMessageBackground: 'preset:soft-blue',
        setToolGroupBackground: vi.fn(),
        setUserMessageBackground: vi.fn(),
    }),
    getChatSurfaceColorPresetOptions: () => [
        { value: 'default', labelKey: 'settings.chat.surfaceColor.default' },
        { value: 'soft-blue', labelKey: 'settings.chat.surfaceColor.softBlue' },
    ],
    getChatSurfaceColorPickerValue: () => '#7db7ff',
    toPresetChatSurfaceColorPreference: (value: string) => value === 'default' ? 'default' : `preset:${value}`,
    toCustomChatSurfaceColorPreference: (value: string) => `custom:${value}`,
}))

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: { getHubSettings, updateHubSettings, getWorkspaceUsers, updateWorkspaceUser, getMachines },
        baseUrl: 'http://127.0.0.1:3006',
        token: context.token,
        authUser: context.authUser,
        isAdmin: context.isAdmin,
        logout: vi.fn(),
        updateAuthUser: vi.fn(),
    }),
}))

vi.mock('@/components/settings/VoiceAdvancedControls', () => ({
    VoiceRespondsControls: () => <div>Response length controls</div>,
    VoiceSoundsControls: () => <div>Sound controls</div>,
    VoicePersonaControls: () => <div>Persona controls</div>,
    VoiceDiagnosticsControls: () => <div>Diagnostics controls</div>,
}))

vi.mock('./useVoiceSettings', () => ({
    useVoiceSettings: () => ({
        voiceMode: 'assistant',
        setVoiceMode: vi.fn(),
        providers: [],
        provider: null,
        setProvider: vi.fn(),
        transcriptionMode: 'standard',
        setTranscriptionMode: vi.fn(),
        modes: ['standard'],
        configuredBackends: ['elevenlabs'],
        backend: 'elevenlabs',
        setBackend: vi.fn(),
        voiceId: null,
        setVoice,
        voices: [
            { id: 'voice-1', name: 'Jessica', description: 'Warm', previewUrl: 'https://example.test/voice.mp3', category: 'premade' },
        ],
        voiceLanguage: null,
        setVoiceLanguage: vi.fn(),
        voiceLanguages: [{ code: null, name: 'Auto-detect' }, { code: 'en', name: 'English' }],
        playingVoiceId: null,
        previewVoice: vi.fn(),
    }),
}))

function renderPage(page: React.ReactElement) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>{page}</I18nProvider>
        </QueryClientProvider>,
    )
}

describe('responsive settings pages', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        localStorage.clear()
        getHubSettings.mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false })
        updateHubSettings.mockResolvedValue({ sessionSummaryContract: true, sessionSummaryInChat: false })
        getWorkspaceUsers.mockResolvedValue({ workspaceUsers: [] })
        getMachines.mockResolvedValue({ machines: [], offline: [] })
        context.token = `x.${btoa(JSON.stringify({ ns: 'default' }))}.x`
        context.authUser = null
        context.isAdmin = undefined
    })

    it('renders the mobile hub categories with current summaries', () => {
        renderPage(<SettingsHubPage />)
        expect(screen.getByText('General')).toBeInTheDocument()
        expect(screen.getAllByText('Display').length).toBeGreaterThan(0)
        expect(screen.getByText('Dictation and voice assistant')).toBeInTheDocument()
        expect(screen.getByText(`v${__APP_VERSION__}`)).toBeInTheDocument()
    })

    it('navigates from the hub to a category route and to Console', () => {
        renderPage(<SettingsHubPage />)
        expect(screen.getByText('Preferences')).toBeInTheDocument()
        expect(screen.getByText('System & connections')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: /General/ }))
        expect(navigate).toHaveBeenCalledWith({ to: '/settings/general' })
        fireEvent.click(screen.getByRole('button', { name: /Open Console/ }))
        expect(navigate).toHaveBeenCalledWith({ to: '/console' })
    })

    it('hides Hub storage from tenant namespaces', () => {
        context.token = `x.${btoa(JSON.stringify({ ns: 'tenant' }))}.x`
        renderPage(<SettingsHubPage />)
        expect(screen.queryByText('Hub database usage')).not.toBeInTheDocument()
    })

    it('changes the application language inline and collapses admin agent output contract by default', async () => {
        renderPage(<SettingsGeneralPage />)
        const details = await screen.findByTestId('general-agent-contract-advanced') as HTMLDetailsElement
        expect(details.open).toBe(false)
        expect(screen.getByText('Advanced: agent output contract')).toBeInTheDocument()
        expect(screen.getByText('Off')).toBeInTheDocument()

        const contractToggle = screen.getByRole('checkbox', { name: 'Ask agents to emit session status summary' })
        expect(contractToggle).toBeInTheDocument()
        expect(screen.getByRole('checkbox', { name: 'Show session status summary in chat' })).toBeInTheDocument()
        fireEvent.click(contractToggle)
        await waitFor(() => expect(updateHubSettings).toHaveBeenCalledWith({ sessionSummaryContract: true }))

        fireEvent.click(screen.getByRole('radio', { name: '简体中文' }))
        expect(localStorage.getItem('hapi-lang')).toBe('zh-CN')
    })

    it('lets non-admin members view, add, and remove their own workspace directories in General settings', async () => {
        context.authUser = {
            id: 'u-lee',
            username: 'lee',
            name: 'lee',
            role: 'member',
            pilot: false,
            namespace: 'default',
            workspaceUserId: 'u-lee',
            mustChangePassword: false,
        }
        context.isAdmin = false
        getWorkspaceUsers.mockResolvedValue({
            workspaceUsers: [
                { id: 'u-lee', namespace: 'default', name: 'lee', paths: ['/home/lee'], createdAt: 1, updatedAt: 1 },
            ],
        })

        renderPage(<SettingsGeneralPage />)

        expect(await screen.findByText('/home/lee')).toBeInTheDocument()
        expect(screen.queryByTestId('general-agent-contract-advanced')).not.toBeInTheDocument()
        expect(screen.queryByRole('checkbox', { name: 'Ask agents to emit session status summary' })).not.toBeInTheDocument()
        expect(getHubSettings).not.toHaveBeenCalled()

        const pathInput = screen.getByLabelText('My workspace directories')
        fireEvent.change(pathInput, { target: { value: '/data/exp/' } })
        fireEvent.click(screen.getByRole('button', { name: 'Add path' }))

        await waitFor(() => {
            expect(updateWorkspaceUser).toHaveBeenCalledWith('u-lee', { paths: ['/home/lee', '/data/exp'] })
        })

        fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
        await waitFor(() => {
            expect(updateWorkspaceUser).toHaveBeenCalledWith('u-lee', { paths: [] })
        })
    })

    it('renders compact display controls and folds session header metadata switches with count summary', () => {
        renderPage(<SettingsDisplayPage />)
        expect(screen.getByRole('radio', { name: 'OLED Black' })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('radio', { name: 'Nord' }))
        expect(setColorTheme).toHaveBeenCalledWith('nord')
        expect(screen.getByRole('radio', { name: '120%' })).toBeInTheDocument()
        expect(screen.getByRole('spinbutton', { name: 'Sessions before folding' })).toHaveValue(8)

        const headerDetails = screen.getByTestId('display-session-header-advanced') as HTMLDetailsElement
        expect(headerDetails.open).toBe(false)
        expect(screen.getByText('Advanced: header metadata')).toBeInTheDocument()
        expect(screen.getByText('8/10 enabled')).toBeInTheDocument()
        expect(screen.getByRole('checkbox', { name: 'Show field labels' })).toBeChecked()
        expect(screen.getByRole('checkbox', { name: 'Reasoning effort' })).toBeChecked()
        expect(screen.getByRole('checkbox', { name: 'Machine' })).toBeChecked()
        expect(screen.getByRole('checkbox', { name: 'Active time' })).toBeChecked()
        expect(screen.getByRole('checkbox', { name: 'Created time' })).not.toBeChecked()
        expect(screen.getByRole('checkbox', { name: 'Updated time' })).not.toBeChecked()
        expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    })

    it('keeps the session status description visible with its choice group', () => {
        renderPage(<SettingsDisplayPage />)

        const description = screen.getByText('Basic: run state. Extended: also permission, input, background-task, new-activity and scheduled-message (clock icon) hints.')
        const choices = screen.getByRole('radiogroup', { name: 'Session list status hints' })
        expect(screen.getByRole('radio', { name: 'Basic' })).toBeInTheDocument()
        expect(screen.getByRole('radio', { name: 'Extended' })).toBeInTheDocument()
        expect(description.parentElement?.parentElement).toBe(choices.parentElement)
        expect(description.compareDocumentPosition(choices) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it('keeps chat enum choices inline', () => {
        renderPage(<SettingsChatPage />)
        fireEvent.click(screen.getByRole('radio', { name: 'Insert newline' }))
        expect(setComposerEnterBehavior).toHaveBeenCalledWith('newline')
        expect(screen.getByText('Tool group background')).toBeInTheDocument()
    })

    it('renders the default-collapse switch for tool activity groups', () => {
        renderPage(<SettingsChatPage />)
        const toggle = screen.getByRole('checkbox', { name: 'Collapse tool activity by default' })
        expect(toggle).toBeChecked()
        fireEvent.click(toggle)
        expect(setCodexExplorationCollapsed).toHaveBeenCalledWith(false)
    })

    it('renders About metadata on its own route page', () => {
        renderPage(<SettingsAboutPage />)
        expect(screen.queryByText('Companion')).not.toBeInTheDocument()
        expect(screen.getByText('App Version')).toBeInTheDocument()
        expect(screen.getByText(String(__APP_VERSION__))).toBeInTheDocument()
        expect(screen.getByText('Protocol Version')).toBeInTheDocument()
        const repoLink = screen.getByRole('link', { name: 'github.com/ykz9527/dugong' })
        expect(repoLink).toHaveAttribute('href', 'https://github.com/ykz9527/dugong')
        expect(repoLink).toHaveAttribute('rel', 'noopener noreferrer')
    })

    it('links common voice settings to full-page voices and advanced pages', () => {
        renderPage(<SettingsVoicePage />)
        fireEvent.click(screen.getByRole('button', { name: /Voice/ }))
        expect(navigate).toHaveBeenCalledWith({ to: '/settings/voice/voices' })
        fireEvent.click(screen.getByRole('button', { name: /Advanced voice settings/ }))
        expect(navigate).toHaveBeenCalledWith({ to: '/settings/voice/advanced' })
    })

    it('selects a voice from the full-page picker', () => {
        renderPage(<SettingsVoiceVoicesPage />)
        fireEvent.click(screen.getByRole('radio', { name: /Jessica/ }))
        expect(setVoice).toHaveBeenCalledWith('voice-1')
    })

    it('keeps persona, tuning, and diagnostics on the advanced route page', () => {
        renderPage(<SettingsVoiceAdvancedPage />)
        expect(screen.getByText('Persona controls')).toBeInTheDocument()
        expect(screen.getByText('Sound controls')).toBeInTheDocument()
        expect(screen.getByText('Diagnostics controls')).toBeInTheDocument()
    })
})
