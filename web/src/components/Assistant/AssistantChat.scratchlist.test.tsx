import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { AppContextProvider } from '@/lib/app-context'
import { I18nProvider } from '@/lib/i18n-context'
import { setActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import { AssistantPanel } from './AssistantPanel'

vi.mock('@tanstack/react-router', () => ({
    useNavigate: () => vi.fn()
}))

const capturedThreadProps: Array<{
    forceScrollToken: number
    unseenCount: number
    onViewModeChange: (mode: 'tail' | 'history') => void
}> = []

vi.mock('@/components/AssistantChat/HappyThread', () => ({
    HappyThread: (props: {
        forceScrollToken: number
        unseenCount: number
        onViewModeChange: (mode: 'tail' | 'history') => void
    }) => {
        capturedThreadProps.push(props)
        return <div data-testid="mock-happy-thread" />
    }
}))

function makeAssistantSession(id = 's-assistant') {
    return {
        id,
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: true,
        activeAt: 1,
        thinking: false,
        thinkingAt: 0,
        metadata: {
            path: '/tmp/assistant',
            host: '37-1',
            flavor: 'agy',
            machineId: 'm-71',
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        permissionMode: 'default',
        model: null,
        effort: null,
        modelReasoningEffort: null,
        backgroundTaskCount: 0,
        backgroundAgentCount: 0,
    }
}

function makeApi(overrides: Partial<Record<keyof ApiClient, unknown>> = {}): ApiClient {
    return {
        getWorkspaceUsers: vi.fn(async () => ({
            workspaceUsers: [{ id: 'user-kai', namespace: 'default', name: 'Kai', paths: ['/srv'], pilot: false, createdAt: 1, updatedAt: 1 }]
        })),
        getAssistantSession: vi.fn(async () => ({
            sessionId: 's-assistant',
            agent: 'agy',
            machineId: 'm-71',
            sessionMachineId: 'm-71',
        })),
        getSession: vi.fn(async () => ({ session: makeAssistantSession('s-assistant') })),
        getMessages: vi.fn(async () => ({ messages: [], page: { hasMore: false, nextBeforeSeq: null } })),
        getScratchlist: vi.fn(async () => ({
            entries: [
                {
                    entryId: 'e-1',
                    text: 'Remember to check PR #128',
                    createdAt: 1000,
                    updatedAt: 1000,
                    attachments: [],
                },
            ],
        })),
        createScratchlistEntry: vi.fn(async (_sessionId: string, input: { text: string; entryId?: string; createdAt?: number }) => ({
            entry: {
                entryId: input.entryId ?? 'e-new',
                text: input.text,
                createdAt: input.createdAt ?? 2000,
                updatedAt: 2000,
                attachments: [],
            },
        })),
        deleteScratchlistEntry: vi.fn(async () => {}),
        sendAssistantMessage: vi.fn(async () => ({ sessionId: 's-assistant' })),
        getMachines: vi.fn(async () => ({ machines: [] })),
        checkMachinePathsExists: vi.fn(async () => ({ exists: {} })),
        getAssistantMemories: vi.fn(async () => ({ memories: [] })),
        getAssistantGrants: vi.fn(async () => ({ grants: [] })),
        getAssistantQuestions: vi.fn(async () => ({ questions: [] })),
        getAssistantProposals: vi.fn(async () => ({ proposals: [] })),
        getWeixinBinding: vi.fn(async () => ({ binding: null })),
        getTasks: vi.fn(async () => ({ tasks: [], counts: {} })),
        ...overrides,
    } as unknown as ApiClient
}

function renderAssistantPanel(api: ApiClient, options: { fullScreen?: boolean } = {}) {
    return render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AppContextProvider value={{ api, token: 't', baseUrl: 'http://localhost' }}>
                <I18nProvider>
                    <AssistantPanel api={api} task={null} fullScreen={options.fullScreen} onClose={() => {}} />
                </I18nProvider>
            </AppContextProvider>
        </QueryClientProvider>
    )
}

beforeEach(() => {
    capturedThreadProps.length = 0
    setActiveWorkspaceUserId('user-kai')
    vi.stubGlobal('EventSource', class { close() {} addEventListener() {} })
    window.localStorage.setItem('hapi.fue.v1.scratchlist', 'acknowledged')
})

afterEach(() => {
    cleanup()
    act(() => setActiveWorkspaceUserId(null))
    window.localStorage.clear()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

describe('AssistantChat scratchlist', () => {
    it('shows the scratchlist toggle, opens hub entries, and parks new notes without sending to chat', async () => {
        const createScratchlistEntry = vi.fn(async (_sessionId: string, input: { text: string; entryId?: string; createdAt?: number }) => ({
            entry: {
                entryId: input.entryId ?? 'e-2',
                text: input.text,
                createdAt: input.createdAt ?? 2000,
                updatedAt: 2000,
                attachments: [],
            },
        }))
        const sendAssistantMessage = vi.fn(async () => ({ sessionId: 's-assistant' }))
        const api = makeApi({ createScratchlistEntry, sendAssistantMessage })
        renderAssistantPanel(api)

        const toggle = await screen.findByRole('button', { name: /Scratchlist/ })
        fireEvent.click(toggle)

        expect(await screen.findByText('Remember to check PR #128')).toBeTruthy()

        const composer = screen.getByRole('textbox')
        composer.textContent = 'Draft note for assistant'
        fireEvent.input(composer)
        fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })

        await waitFor(() => {
            expect(createScratchlistEntry).toHaveBeenCalledWith(
                's-assistant',
                expect.objectContaining({ text: 'Draft note for assistant' })
            )
        })
        expect(sendAssistantMessage).not.toHaveBeenCalled()
        expect(capturedThreadProps.at(-1)?.forceScrollToken).toBe(0)
    })

    it('increments forceScrollToken when a regular assistant chat message is accepted', async () => {
        const sendAssistantMessage = vi.fn(async () => ({ sessionId: 's-assistant' }))
        const api = makeApi({ sendAssistantMessage })
        renderAssistantPanel(api)

        const composer = await screen.findByRole('textbox')
        expect(capturedThreadProps.at(-1)?.forceScrollToken).toBe(0)

        composer.textContent = 'Check the latest PR status'
        fireEvent.input(composer)
        fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })

        await waitFor(() => {
            expect(sendAssistantMessage).toHaveBeenCalledWith(
                expect.objectContaining({ text: 'Check the latest PR status' })
            )
        })
        await waitFor(() => {
            expect(capturedThreadProps.at(-1)?.forceScrollToken).toBe(1)
        })
    })

    it('scopes Ctrl+Shift+S inside the assistant panel (including fullScreen dialog) without leaking to window', async () => {
        const api = makeApi()
        const windowListener = vi.fn()
        window.addEventListener('keydown', windowListener)
        try {
            renderAssistantPanel(api, { fullScreen: true })

            const composer = await screen.findByRole('textbox')
            fireEvent.keyDown(composer, { key: 'S', ctrlKey: true, shiftKey: true })

            expect(await screen.findByText('Remember to check PR #128')).toBeTruthy()
            expect(windowListener).not.toHaveBeenCalled()
        } finally {
            window.removeEventListener('keydown', windowListener)
        }
    })
})
