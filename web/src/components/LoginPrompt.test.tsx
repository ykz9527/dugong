import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { LoginPrompt } from './LoginPrompt'

function renderWithProviders(ui: React.ReactElement) {
    return render(
        <I18nProvider>
            {ui}
        </I18nProvider>
    )
}

describe('LoginPrompt', () => {
    const originalFetch = globalThis.fetch

    beforeEach(() => {
        vi.clearAllMocks()
        const localStorageMock = {
            getItem: vi.fn(() => 'en'),
            setItem: vi.fn(),
            removeItem: vi.fn(),
            clear: vi.fn(),
            key: vi.fn(() => null),
            length: 0,
        }
        Object.defineProperty(window, 'localStorage', { value: localStorageMock, configurable: true })
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
    })

    it('does not clear first hub URL edit when hub URL required', async () => {
        renderWithProviders(
            <LoginPrompt
                baseUrl="https://app.example.com"
                serverUrl={null}
                setServerUrl={vi.fn((value: string) => ({ ok: true as const, value }))}
                clearServerUrl={vi.fn()}
                requireServerUrl={true}
                onSessionLogin={vi.fn()}
            />
        )

        fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'kzz' } })
        fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'Secret1234' } })
        fireEvent.click(screen.getByRole('button', { name: 'Sign In' }))

        const hubInput = await screen.findByPlaceholderText('https://dugong.example.com')
        expect(screen.getByText('Set a hub URL before signing in.')).toBeInTheDocument()

        fireEvent.change(hubInput, { target: { value: 'https://hub.example.com' } })

        expect(hubInput).toHaveValue('https://hub.example.com')
        expect(screen.queryByText('Set a hub URL before signing in.')).not.toBeInTheDocument()
    })

    it('submits username and password login and passes session token to onSessionLogin', async () => {
        const onSessionLogin = vi.fn()
        globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input)
            if (url.endsWith('/api/auth/status')) {
                return new Response(JSON.stringify({
                    mode: 'password',
                    hasExistingWorkspaceUsers: true,
                    telegramEnabled: false
                }), { status: 200, headers: { 'content-type': 'application/json' } })
            }
            if (url.endsWith('/api/auth/login')) {
                return new Response(JSON.stringify({
                    token: 'ba-session-token-123',
                    user: {
                        id: 'user-1',
                        username: 'kzz',
                        name: 'kzz',
                        role: 'admin',
                        pilot: true,
                        namespace: 'default',
                        workspaceUserId: 'user-1',
                        mustChangePassword: false
                    }
                }), { status: 200, headers: { 'content-type': 'application/json' } })
            }
            return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })
        }) as unknown as typeof fetch

        renderWithProviders(
            <LoginPrompt
                baseUrl="https://hub.example.com"
                serverUrl="https://hub.example.com"
                setServerUrl={vi.fn((value: string) => ({ ok: true as const, value }))}
                clearServerUrl={vi.fn()}
                onSessionLogin={onSessionLogin}
            />
        )

        fireEvent.change(await screen.findByLabelText('Username'), { target: { value: 'kzz' } })
        fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'Secret1234' } })
        fireEvent.click(screen.getByRole('button', { name: 'Sign In' }))

        await waitFor(() => {
            expect(onSessionLogin).toHaveBeenCalledWith(
                'ba-session-token-123',
                expect.objectContaining({ id: 'user-1', username: 'kzz', role: 'admin' })
            )
        })
    })

    it('switches to one-time bootstrap setup when hub has no activated users yet', async () => {
        globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input)
            if (url.endsWith('/api/auth/status')) {
                return new Response(JSON.stringify({
                    mode: 'setup',
                    hasExistingWorkspaceUsers: true,
                    telegramEnabled: false
                }), { status: 200, headers: { 'content-type': 'application/json' } })
            }
            return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })
        }) as unknown as typeof fetch

        renderWithProviders(
            <LoginPrompt
                baseUrl="https://hub.example.com"
                serverUrl="https://hub.example.com"
                setServerUrl={vi.fn((value: string) => ({ ok: true as const, value }))}
                clearServerUrl={vi.fn()}
                onSessionLogin={vi.fn()}
            />
        )

        expect(await screen.findByLabelText('Access token')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Continue' })).toBeInTheDocument()
    })

    it('shows default password 123 notice when existing workspace users are present and hides it otherwise', async () => {
        const onSessionLogin = vi.fn()
        globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input)
            if (url.endsWith('/api/auth/status')) {
                return new Response(JSON.stringify({
                    mode: 'password',
                    hasExistingWorkspaceUsers: true,
                    telegramEnabled: false
                }), { status: 200, headers: { 'content-type': 'application/json' } })
            }
            if (url.endsWith('/api/auth/login')) {
                return new Response(JSON.stringify({
                    token: 'ba-member-token',
                    user: {
                        id: 'user-2',
                        username: 'lee-model',
                        name: "lee'model",
                        role: 'member',
                        pilot: false,
                        namespace: 'default',
                        workspaceUserId: 'user-2',
                        mustChangePassword: false
                    }
                }), { status: 200, headers: { 'content-type': 'application/json' } })
            }
            return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })
        }) as unknown as typeof fetch

        const { unmount } = renderWithProviders(
            <LoginPrompt
                baseUrl="https://hub.example.com"
                serverUrl="https://hub.example.com"
                setServerUrl={vi.fn((value: string) => ({ ok: true as const, value }))}
                clearServerUrl={vi.fn()}
                onSessionLogin={onSessionLogin}
            />
        )

        const notice = await screen.findByTestId('default-password-notice')
        expect(notice).toHaveTextContent('123')

        fireEvent.change(screen.getByLabelText('Username'), { target: { value: "lee'model" } })
        fireEvent.change(screen.getByLabelText('Password'), { target: { value: '123' } })
        fireEvent.click(screen.getByRole('button', { name: 'Sign In' }))

        await waitFor(() => {
            expect(onSessionLogin).toHaveBeenCalledWith(
                'ba-member-token',
                expect.objectContaining({ id: 'user-2', username: 'lee-model', mustChangePassword: false })
            )
        })

        unmount()

        globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input)
            if (url.endsWith('/api/auth/status')) {
                return new Response(JSON.stringify({
                    mode: 'password',
                    hasExistingWorkspaceUsers: false,
                    telegramEnabled: false
                }), { status: 200, headers: { 'content-type': 'application/json' } })
            }
            return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })
        }) as unknown as typeof fetch

        renderWithProviders(
            <LoginPrompt
                baseUrl="https://hub.example.com"
                serverUrl="https://hub.example.com"
                setServerUrl={vi.fn((value: string) => ({ ok: true as const, value }))}
                clearServerUrl={vi.fn()}
                onSessionLogin={vi.fn()}
            />
        )

        await screen.findByLabelText('Username')
        await waitFor(() => {
            expect(screen.queryByTestId('default-password-notice')).not.toBeInTheDocument()
        })
    })
})
