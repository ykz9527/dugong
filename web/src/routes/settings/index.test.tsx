import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory } from '@tanstack/react-router'
import type { AuthUser } from '@hapi/protocol'
import { I18nProvider } from '@/lib/i18n-context'
import { SettingsNav } from '@/components/settings/SettingsNav'
import { getSettingsCategory, settingsCategories } from './categories'
import SettingsHubPage from './index'
import SettingsGeneralPage from './general'
import SettingsChatPage from './chat'
import SettingsConnectionsPage from './connections'
import SettingsAboutPage from './about'
import SettingsVoiceVoicesPage from './voice-voices'
import SettingsVoiceAdvancedPage from './voice-advanced'

const {
    context,
    navigate,
    openBugReport,
    setAppearance,
    setColorTheme,
    setFontScale,
    setTerminalFontSize,
    setComposerEnterBehavior,
    setCodexExplorationCollapsed,
    setVoice,
} = vi.hoisted(() => ({
    context: {
        token: '',
        authUser: null as AuthUser | null,
        isAdmin: undefined as boolean | undefined,
    },
    navigate: vi.fn(),
    openBugReport: vi.fn(),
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
const listAdminUsers = vi.fn().mockResolvedValue({ users: [] })
const getGitHostTokens = vi.fn().mockResolvedValue({ tokens: [] })
const getSqliteStorageUsage = vi.fn().mockResolvedValue({
    path: '/var/lib/dugong/dugong.db',
    databaseBytes: 10,
    walBytes: 2,
    shmBytes: 1,
    totalBytes: 13
})

vi.mock('@/lib/bugReportOpener', () => ({
    openBugReport,
}))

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

vi.mock('@tanstack/react-router', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@tanstack/react-router')>()
    return {
        ...actual,
        useNavigate: () => navigate,
        useLocation: ({ select }: { select?: (loc: { pathname: string; hash: string }) => unknown } = {}) => {
            const loc = { pathname: '/settings/general', hash: '' }
            return select ? select(loc) : loc
        },
    }
})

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

vi.mock('@/hooks/useSessionPreviewLimit', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/hooks/useSessionPreviewLimit')>()
    return {
        ...actual,
        useSessionPreviewLimit: () => ({ sessionPreviewLimit: 8, setSessionPreviewLimit: vi.fn() }),
    }
})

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
        api: {
            getHubSettings,
            updateHubSettings,
            getWorkspaceUsers,
            updateWorkspaceUser,
            getMachines,
            listAdminUsers,
            getGitHostTokens,
            getSqliteStorageUsage,
        },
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
        refreshProviders: vi.fn(),
        refreshBackends: vi.fn(),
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

afterEach(() => {
    cleanup()
})

describe('consolidated 4-category settings', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        localStorage.clear()
        getHubSettings.mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false })
        updateHubSettings.mockResolvedValue({ sessionSummaryContract: true, sessionSummaryInChat: false })
        getWorkspaceUsers.mockResolvedValue({ workspaceUsers: [] })
        getMachines.mockResolvedValue({ machines: [], offline: [] })
        listAdminUsers.mockResolvedValue({ users: [] })
        getGitHostTokens.mockResolvedValue({ tokens: [] })
        getSqliteStorageUsage.mockResolvedValue({
            path: '/var/lib/dugong/dugong.db',
            databaseBytes: 10,
            walBytes: 2,
            shmBytes: 1,
            totalBytes: 13
        })
        context.token = `x.${btoa(JSON.stringify({ ns: 'default' }))}.x`
        context.authUser = null
        context.isAdmin = undefined
    })

    it('exposes exactly 4 categories and maps voice subpages to chat', () => {
        expect(settingsCategories.map((c) => c.id)).toEqual(['general', 'chat', 'connections', 'about'])
        expect(getSettingsCategory('/settings/voice/voices')?.id).toBe('chat')
        expect(getSettingsCategory('/settings/voice/advanced')?.id).toBe('chat')
        expect(getSettingsCategory('/settings/connections')?.id).toBe('connections')
    })

    it('renders the 4 mobile hub categories with current summaries and Console entry', () => {
        renderPage(<SettingsHubPage />)
        expect(screen.getByText('Preferences')).toBeInTheDocument()
        expect(screen.getByText('System & connections')).toBeInTheDocument()
        expect(screen.getByText('General & Appearance')).toBeInTheDocument()
        expect(screen.getByText('Chat & Voice')).toBeInTheDocument()
        expect(screen.getByText('Connections & System')).toBeInTheDocument()
        expect(screen.getByText('About')).toBeInTheDocument()
        expect(screen.getByText('IM channels, users, Git hosts & storage')).toBeInTheDocument()
        expect(screen.getByText(`v${__APP_VERSION__}`)).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: /General & Appearance/ }))
        expect(navigate).toHaveBeenCalledWith({ to: '/settings/general' })
        fireEvent.click(screen.getByRole('button', { name: /Connections & System/ }))
        expect(navigate).toHaveBeenCalledWith({ to: '/settings/connections' })
        fireEvent.click(screen.getByRole('button', { name: /Open Console/ }))
        expect(navigate).toHaveBeenCalledWith({ to: '/console' })
    })

    it('adapts Connections title and summary for non-admin members in SettingsNav', () => {
        context.token = `x.${btoa(JSON.stringify({ ns: 'tenant' }))}.x`
        context.isAdmin = false
        renderPage(<SettingsNav mobile />)
        expect(screen.getByText('Connections')).toBeInTheDocument()
        expect(screen.queryByText('Connections & System')).not.toBeInTheDocument()
        expect(screen.getByText('WeChat, Feishu, QQ & DingTalk assistant')).toBeInTheDocument()
        expect(screen.queryByText('IM channels, users, Git hosts & storage')).not.toBeInTheDocument()
    })

    it('merges General and Appearance with everyday controls top-level and engineering fine-tuning collapsed under Advanced options', async () => {
        renderPage(<SettingsGeneralPage />)

        // Top-level appearance + font scale + language
        expect(screen.getByRole('radio', { name: 'OLED Black' })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('radio', { name: 'Nord' }))
        expect(setColorTheme).toHaveBeenCalledWith('nord')
        expect(screen.getByRole('radio', { name: '120%' })).toBeInTheDocument()

        fireEvent.click(screen.getByRole('radio', { name: '简体中文' }))
        expect(localStorage.getItem('hapi-lang')).toBe('zh-CN')

        // Advanced options collapsed by default
        const advanced = screen.getByTestId('general-advanced-options') as HTMLDetailsElement
        expect(advanced.open).toBe(false)

        // Low-frequency controls stay intact inside Advanced options
        expect(screen.getByRole('spinbutton', { name: /Sessions before folding|会话折叠阈值/ })).toHaveValue(8)
        const headerDetails = screen.getByTestId('display-session-header-advanced') as HTMLDetailsElement
        expect(headerDetails.open).toBe(false)

        const agentDetails = await screen.findByTestId('general-agent-contract-advanced') as HTMLDetailsElement
        expect(agentDetails.open).toBe(false)
        const contractToggle = screen.getByRole('checkbox', { name: /Ask agents to emit session status summary|要求智能体输出会话状态摘要/ })
        fireEvent.click(contractToggle)
        await waitFor(() => expect(updateHubSettings).toHaveBeenCalledWith({ sessionSummaryContract: true }))
    })

    it('lets non-admin members manage their own workspace directories without seeing admin agent contract', async () => {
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

    it('merges Chat and Voice with voice subpages reachable and toolbar/colors folded under Advanced options', () => {
        renderPage(<SettingsChatPage />)

        fireEvent.click(screen.getByRole('radio', { name: 'Insert newline' }))
        expect(setComposerEnterBehavior).toHaveBeenCalledWith('newline')

        const toggle = screen.getByRole('checkbox', { name: 'Collapse tool activity by default' })
        expect(toggle).toBeChecked()
        fireEvent.click(toggle)
        expect(setCodexExplorationCollapsed).toHaveBeenCalledWith(false)

        // Voice subpages remain directly reachable from Chat & Voice
        fireEvent.click(screen.getByRole('button', { name: /Voice\s+Auto-detect/ }))
        expect(navigate).toHaveBeenCalledWith({ to: '/settings/voice/voices' })
        fireEvent.click(screen.getByRole('button', { name: /Advanced voice settings/ }))
        expect(navigate).toHaveBeenCalledWith({ to: '/settings/voice/advanced' })

        // Toolbar layout and chat surface colors folded into Advanced options
        const advanced = screen.getByTestId('chat-advanced-options') as HTMLDetailsElement
        expect(advanced.open).toBe(false)
        expect(screen.getByText('Tool group background')).toBeInTheDocument()
    })

    it('strictly isolates admin sections in Connections & System for non-admin members', async () => {
        context.isAdmin = false
        context.token = `x.${btoa(JSON.stringify({ ns: 'tenant' }))}.x`

        renderPage(<SettingsConnectionsPage />)

        expect(screen.getByText('Assistant IM channels')).toBeInTheDocument()
        expect(screen.queryByText('System administration')).not.toBeInTheDocument()
        expect(screen.queryByText('Configured hosts')).not.toBeInTheDocument()
        expect(screen.queryByText('Storage')).not.toBeInTheDocument()
        expect(listAdminUsers).not.toHaveBeenCalled()
        expect(getGitHostTokens).not.toHaveBeenCalled()
        expect(getSqliteStorageUsage).not.toHaveBeenCalled()
    })

    it('shows WeChat plus grouped Users, Git hosts, and Storage for admins in Connections & System', async () => {
        context.isAdmin = true
        renderPage(<SettingsConnectionsPage />)

        expect(screen.getByText('Assistant IM channels')).toBeInTheDocument()
        expect(screen.getByText('System administration')).toBeInTheDocument()
        expect(screen.getByText('Configured hosts')).toBeInTheDocument()
        expect(screen.getByText('Storage')).toBeInTheDocument()

        await waitFor(() => {
            expect(listAdminUsers).toHaveBeenCalledTimes(1)
            expect(getGitHostTokens).toHaveBeenCalledTimes(1)
            expect(getSqliteStorageUsage).toHaveBeenCalledTimes(1)
        })
    })

    it('renders About metadata with problem feedback shortcut', () => {
        renderPage(<SettingsAboutPage />)
        expect(screen.getByText('App Version')).toBeInTheDocument()
        expect(screen.getByText(String(__APP_VERSION__))).toBeInTheDocument()
        expect(screen.getByText('Protocol Version')).toBeInTheDocument()
        const repoLink = screen.getByRole('link', { name: 'github.com/ykz9527/dugong' })
        expect(repoLink).toHaveAttribute('href', 'https://github.com/ykz9527/dugong')
        expect(repoLink).toHaveAttribute('rel', 'noopener noreferrer')

        fireEvent.click(screen.getByRole('button', { name: /Report a problem/ }))
        expect(openBugReport).toHaveBeenCalledTimes(1)
    })

    it('keeps /settings/voice/voices and /settings/voice/advanced directly usable', () => {
        renderPage(<SettingsVoiceVoicesPage />)
        fireEvent.click(screen.getByRole('radio', { name: /Jessica/ }))
        expect(setVoice).toHaveBeenCalledWith('voice-1')

        cleanup()
        renderPage(<SettingsVoiceAdvancedPage />)
        expect(screen.getByText('Persona controls')).toBeInTheDocument()
        expect(screen.getByText('Sound controls')).toBeInTheDocument()
        expect(screen.getByText('Diagnostics controls')).toBeInTheDocument()
    })

    it('redirects all legacy settings routes to the 4 consolidated categories while preserving voice subpages', async () => {
        const { createAppRouter } = await import('@/router')
        const cases: ReadonlyArray<readonly [string, string, string]> = [
            ['/settings/display', '/settings/general', 'appearance'],
            ['/settings/voice', '/settings/chat', 'voice'],
            ['/settings/weixin', '/settings/connections', 'weixin'],
            ['/settings/users', '/settings/connections', 'users'],
            ['/settings/git-host', '/settings/connections', 'git-host'],
            ['/settings/storage', '/settings/connections', 'storage'],
        ]

        const router = createAppRouter(createMemoryHistory({ initialEntries: ['/settings/general'] }))
        for (const [from, expectedPath, expectedHash] of cases) {
            await router.navigate({ to: from as never })
            expect(router.state.location.pathname).toBe(expectedPath)
            expect(router.state.location.hash).toBe(expectedHash)
        }

        for (const subpage of ['/settings/voice/voices', '/settings/voice/advanced']) {
            await router.navigate({ to: subpage as never })
            expect(router.state.location.pathname).toBe(subpage)
        }
    }, 15_000)
})
