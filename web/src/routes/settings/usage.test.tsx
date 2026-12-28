import type { ReactNode } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import SettingsUsagePage from './usage'

const getUsageSummary = vi.fn().mockResolvedValue({
    range: { from: null, to: null },
    totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, uncachedTokens: 0, requests: 0, sessions: 0 },
    daily: [],
    byAgent: [],
    byModel: [],
    updatedAt: 1700000000000
})
const getUsageQuotas = vi.fn().mockResolvedValue({
    machines: [
        {
            machineId: 'machine-1',
            machineName: 'Dev Box',
            supported: true,
            fetchedAt: 1700000000000,
            accounts: [{
                agent: 'codex',
                available: true,
                status: 'ok',
                accountLabel: 'dev@example.com',
                planLabel: 'Pro',
                credits: { balance: 1250.5, freeResets: 2 },
                buckets: [
                    { id: 'weekly', label: 'Weekly (7d)', window: 'weekly', usedPercent: 18, remainingPercent: 82, resetsAt: null },
                    { id: 'five-hour', label: '5h window', window: '5h', usedPercent: 97, remainingPercent: 3, resetsAt: null }
                ],
                updatedAt: 1700000000000
            }]
        },
        { machineId: 'machine-2', machineName: 'Old Box', supported: false, accounts: [], fetchedAt: null }
    ],
    mutedSignIns: [],
    updatedAt: 1700000000000
})
const setUsageSignInsMuted = vi.fn(async (keys: readonly string[], muted: boolean) => ({
    mutedSignIns: muted ? [...keys] : []
}))

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({ api: { getUsageSummary, getUsageQuotas, setUsageSignInsMuted } }),
}))

function renderPage(node: ReactNode) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>{node}</I18nProvider>
        </QueryClientProvider>
    )
}

describe('SettingsUsagePage account quotas', () => {
    it('lists each account with its windows, marks a nearly spent window red, and flags old runners', async () => {
        renderPage(<SettingsUsagePage />)

        expect(await screen.findByText('dev@example.com')).toBeInTheDocument()
        expect(screen.getByText('Weekly')).toBeInTheDocument()
        expect(screen.getByText(/1,250\.5 credits · Free resets: 2/)).toBeInTheDocument()
        expect(screen.getByText('82% left')).toHaveClass('text-[var(--app-fg)]')
        expect(screen.getByText('3% left')).toHaveClass('text-[var(--app-accent)]')
        expect(screen.getByText('Old Box')).toBeInTheDocument()
        expect(screen.getByText('Runner too old for quotas; update it.')).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
        await waitFor(() => expect(getUsageQuotas).toHaveBeenCalledWith(true))
    })

    it('keeps the last quotas on screen when a refresh fails', async () => {
        renderPage(<SettingsUsagePage />)
        expect(await screen.findByText('dev@example.com')).toBeInTheDocument()

        getUsageQuotas.mockRejectedValueOnce(new Error('Refresh quota timeout'))
        fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))

        expect(await screen.findByText('Refresh quota timeout')).toBeInTheDocument()
        expect(screen.getByText('dev@example.com')).toBeInTheDocument()
    })

    it('words windows, credits and states in the interface language, not the runner\'s English', async () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        try {
            renderPage(<SettingsUsagePage />)
            expect(await screen.findByText('每周')).toBeInTheDocument()
            expect(screen.getByText('5 小时')).toBeInTheDocument()
            expect(screen.getByText(/1,250\.5 积分 · 免费重置 2 次/)).toBeInTheDocument()
            expect(screen.getByText('剩余 82%')).toBeInTheDocument()
        } finally {
            localStorage.removeItem('hapi-lang')
        }
    })

    it('shows the last reading when one fails, and turns sign-in warnings off and on', async () => {
        const base = { available: true, buckets: [], updatedAt: 1700000000000 }
        getUsageQuotas.mockResolvedValueOnce({
            machines: [{
                machineId: 'machine-1', machineName: 'Dev Box', supported: true, fetchedAt: 1700000000000,
                accounts: [
                    { ...base, agent: 'agy', status: 'error', note: 'timed out', lastKnown: {
                        buckets: [{ id: 'weekly', label: 'Weekly', window: 'weekly', usedPercent: 82, remainingPercent: 18, resetsAt: null }], updatedAt: Date.now() - 3 * 3_600_000
                    } },
                    { ...base, agent: 'claude', status: 'unauthenticated' }
                ]
            }],
            mutedSignIns: [],
            updatedAt: 1700000000000
        })
        renderPage(<SettingsUsagePage />)
        expect(await screen.findByText('Last reading (3h ago)')).toBeInTheDocument()
        expect(screen.getByText('18% left')).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Stop warning on the dispatch page' }))
        await waitFor(() => expect(setUsageSignInsMuted).toHaveBeenCalledWith(['machine-1:claude'], true))
        const unmuteBtn = await screen.findByRole('button', { name: 'Warn again' })
        fireEvent.click(unmuteBtn)
        await waitFor(() => expect(setUsageSignInsMuted).toHaveBeenCalledWith(['machine-1:claude'], false))
        expect(await screen.findByRole('button', { name: 'Stop warning on the dispatch page' })).toBeInTheDocument()
    })
})
