import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { AppContextProvider } from '@/lib/app-context'
import { I18nProvider } from '@/lib/i18n-context'
import SettingsBugReportsPage from './bug-reports'

const { navigate, searchState } = vi.hoisted(() => ({
    navigate: vi.fn(),
    searchState: {} as { report?: string }
}))

vi.mock('@tanstack/react-router', () => ({
    useNavigate: () => navigate,
    useSearch: () => searchState
}))

afterEach(() => {
    cleanup()
})

function renderCompat(isAdmin: boolean) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const api = {
        getBugReports: vi.fn(async () => ({ isAdmin, reports: [] }))
    } as unknown as ApiClient
    return render(
        <QueryClientProvider client={queryClient}>
            <AppContextProvider value={{ api, token: 't', baseUrl: 'http://localhost' }}>
                <I18nProvider>
                    <SettingsBugReportsPage />
                </I18nProvider>
            </AppContextProvider>
        </QueryClientProvider>
    )
}

describe('legacy /settings/bug-reports compatibility redirect', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        delete searchState.report
    })

    it('redirects admins to /console/reports preserving ?report=', async () => {
        searchState.report = 'rep-42'
        renderCompat(true)

        await waitFor(() => {
            expect(navigate).toHaveBeenCalledWith({
                to: '/console/reports',
                search: { report: 'rep-42' },
                replace: true
            })
        })
        expect(navigate).toHaveBeenCalledTimes(1)
    })

    it('redirects regular reporters to /sessions preserving ?report= for the sidebar drawer', async () => {
        searchState.report = 'rep-99'
        renderCompat(false)

        await waitFor(() => {
            expect(navigate).toHaveBeenCalledWith({
                to: '/sessions',
                search: { report: 'rep-99' },
                replace: true
            })
        })
        expect(navigate).toHaveBeenCalledTimes(1)
    })

    it('handles bare /settings/bug-reports without a report id cleanly', async () => {
        renderCompat(false)

        await waitFor(() => {
            expect(navigate).toHaveBeenCalledWith({
                to: '/sessions',
                search: {},
                replace: true
            })
        })
        expect(navigate).toHaveBeenCalledTimes(1)
    })
})
