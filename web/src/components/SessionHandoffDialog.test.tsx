import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { Machine, Session } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionHandoffDialog } from './SessionHandoffDialog'

afterEach(() => cleanup())

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'session-1',
        namespace: 'default',
        seq: 1,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        active: true,
        activeAt: 1_700_000_000_000,
        metadata: {
            path: '/workspace/demo-repo',
            host: 'dev-host',
            machineId: 'machine-1',
            flavor: 'codex',
            name: 'Demo session'
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        todos: [],
        permissionMode: 'auto',
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        ...overrides
    }
}

function makeMachine(overrides: Partial<Machine> = {}): Machine {
    return {
        id: 'machine-1',
        namespace: 'default',
        seq: 1,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        active: true,
        activeAt: 1_700_000_000_000,
        metadata: { host: 'dev-host', platform: 'linux', happyCliVersion: '0.30.0' },
        metadataVersion: 1,
        runnerState: null,
        runnerStateVersion: 1,
        ...overrides
    }
}

function createMockApi(opts?: {
    machines?: Machine[]
    handoffSession?: ApiClient['handoffSession']
}): ApiClient {
    return {
        getMachines: vi.fn(async () => ({ machines: opts?.machines ?? [makeMachine()] })),
        getMachineClaudeModels: vi.fn(async () => ({ success: true, models: [] })),
        getMachineCodexModels: vi.fn(async () => ({ success: true, models: [] })),
        getMachineAgyModels: vi.fn(async () => ({ success: true, availableModels: [], currentModelId: null })),
        handoffSession: opts?.handoffSession ?? vi.fn(async () => ({
            sessionId: 'session-2',
            includedMessages: 8,
            totalMessages: 8,
            truncated: false
        }))
    } as unknown as ApiClient
}

function renderDialog(props: {
    session?: Session
    api: ApiClient | null
    onClose?: () => void
    onSuccess?: (newSessionId: string) => void
}) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } }
    })
    return render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <ToastProvider>
                    <SessionHandoffDialog
                        isOpen={true}
                        onClose={props.onClose ?? vi.fn()}
                        session={props.session ?? makeSession()}
                        api={props.api}
                        onSuccess={props.onSuccess}
                    />
                </ToastProvider>
            </I18nProvider>
        </QueryClientProvider>
    )
}

describe('SessionHandoffDialog', () => {
    it('switches target agent, resets incompatible permission mode, and submits handoff payload', async () => {
        const handoffSession = vi.fn(async () => ({
            sessionId: 'session-next',
            includedMessages: 5,
            totalMessages: 5,
            truncated: false
        }))
        const onClose = vi.fn()
        const onSuccess = vi.fn()
        const api = createMockApi({ handoffSession })

        renderDialog({ api, onClose, onSuccess })

        const dialog = screen.getByRole('dialog')
        const title = within(dialog).getByRole('heading', { name: 'Hand off to agent' })
        expect(title).toHaveClass('min-h-6', 'px-10', 'text-center', 'leading-6')

        // Wait for machines query to populate machineId and enable submit
        const submitButton = within(dialog).getByRole('button', { name: 'Start takeover' })
        await waitFor(() => expect(submitButton).not.toBeDisabled())

        // Switch from Codex to Antigravity (resets permission mode to always-proceed)
        fireEvent.click(within(dialog).getByRole('radio', { name: /Antigravity/ }))
        fireEvent.change(within(dialog).getByLabelText('Instruction'), {
            target: { value: 'Finish unit tests' }
        })
        fireEvent.click(within(dialog).getByLabelText('Include scratchlist notes'))
        fireEvent.click(submitButton)

        await waitFor(() => expect(handoffSession).toHaveBeenCalledWith('session-1', {
            agent: 'agy',
            permissionMode: 'always-proceed',
            machineId: 'machine-1',
            instruction: 'Finish unit tests',
            includeToolSummary: true,
            includeScratchlist: false
        }))
        expect(onClose).toHaveBeenCalledTimes(1)
        expect(onSuccess).toHaveBeenCalledWith('session-next')
    })

    it('disables submit and alerts when no online machine is available', async () => {
        const api = createMockApi({ machines: [makeMachine({ active: false })] })
        renderDialog({ api })

        await waitFor(() => {
            expect(screen.getByRole('alert')).toHaveTextContent('No online machine available.')
        })
        expect(screen.getByRole('button', { name: 'Start takeover' })).toBeDisabled()
    })

    it('shows error text when handoff fails without closing the dialog', async () => {
        const onClose = vi.fn()
        const api = createMockApi({
            handoffSession: vi.fn(async () => {
                throw new Error('Runner rejected spawn')
            })
        })

        renderDialog({ api, onClose })

        const submitButton = screen.getByRole('button', { name: 'Start takeover' })
        await waitFor(() => expect(submitButton).not.toBeDisabled())

        fireEvent.click(submitButton)

        await waitFor(() => {
            expect(screen.getByRole('alert')).toHaveTextContent('Runner rejected spawn')
        })
        expect(onClose).not.toHaveBeenCalled()
    })
})
