import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { TrustSummaryResponse, WorkspaceUser } from '@hapi/protocol'
import { I18nProvider } from '@/lib/i18n-context'
import SettingsTrustPage from './trust'

const { mockState, getTrustSummary, navigate } = vi.hoisted(() => ({
    mockState: {
        activeUser: null as WorkspaceUser | null,
        usersLoading: false
    },
    getTrustSummary: vi.fn(),
    navigate: vi.fn()
}))

vi.mock('@tanstack/react-router', () => ({
    useNavigate: () => navigate
}))

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({ api: { getTrustSummary } })
}))

vi.mock('@/hooks/queries/useWorkspaceUsers', () => ({
    useActiveWorkspaceUser: () => ({
        activeId: mockState.activeUser?.id ?? null,
        activeUser: mockState.activeUser,
        workspaceUsers: mockState.activeUser ? [mockState.activeUser] : [],
        isLoading: mockState.usersLoading
    })
}))

const PILOT_USER: WorkspaceUser = {
    id: 'u-pilot',
    namespace: 'default',
    name: 'kzz',
    paths: ['/home/kzz'],
    pilot: true,
    createdAt: 1,
    updatedAt: 1
}

const REGULAR_USER: WorkspaceUser = {
    id: 'u-regular',
    namespace: 'default',
    name: 'other',
    paths: ['/home/other'],
    pilot: false,
    createdAt: 1,
    updatedAt: 1
}

function makeSummary(overrides?: Partial<TrustSummaryResponse>): TrustSummaryResponse {
    return {
        window: '30d',
        since: 1_700_000_000_000,
        generatedAt: 1_702_592_000_000,
        overview: {
            tasksTotal: 8,
            tasksDone: 5,
            tasksWithPr: 6,
            prsMerged: 4
        },
        handoffs: {
            total: 4,
            withEvidence: 3,
            accepted: 1,
            merged: 2,
            rejected: 1,
            pending: 0,
            acceptanceRate: 0.75,
            evidenceRate: 0.75
        },
        autoReviews: {
            total: 5,
            ok: 4,
            failed: 1,
            clean: 3,
            withMajor: 1,
            cleanRate: 0.75,
            majorFindings: 1,
            minorFindings: 4,
            ruleFindings: 2
        },
        automation: {
            reworkTotal: 3,
            ci: 2,
            conflict: 0,
            review: 0,
            autoreview: 1,
            escalatedTasks: 0
        },
        interventions: {
            tasksMeasured: 6,
            totalHumanFollowups: 9,
            avgPerTask: 1.5,
            medianPerTask: 1
        },
        byRepo: [
            {
                workdir: '/home/kzz/dugong',
                name: 'dugong',
                tasksTotal: 8,
                prsMerged: 4,
                handoffsTotal: 4,
                acceptanceRate: 0.75,
                evidenceRate: 0.75,
                autoReviewCleanRate: 0.75,
                reworkTotal: 3,
                medianInterventions: 1
            }
        ],
        corrections: {
            total: 2,
            byTarget: { lint: 1, rule: 0, skill: 0, memory: 1 },
            repoLevelRate: 0.5,
            landedTasks: 1,
            recent: [
                {
                    id: 'c-1',
                    target: 'lint',
                    title: 'Ban hex colors',
                    description: 'Use tokens',
                    targetLabel: 'rules/ast-grep',
                    workdir: '/home/kzz/dugong',
                    repoName: 'dugong',
                    createdTaskId: 't-rule-1',
                    createdTaskSessionId: 's-rule-1',
                    status: 'merged',
                    createdAt: 1_702_500_000_000
                }
            ]
        },
        ...overrides
    }
}

function renderPage(node: ReactNode) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>{node}</I18nProvider>
        </QueryClientProvider>
    )
}

describe('SettingsTrustPage', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        localStorage.clear()
        mockState.activeUser = PILOT_USER
        mockState.usersLoading = false
        getTrustSummary.mockResolvedValue(makeSummary())
    })

    it('blocks non-pilot users without calling the trust endpoint', () => {
        mockState.activeUser = REGULAR_USER
        renderPage(<SettingsTrustPage />)

        expect(screen.getByText('Pilot only')).toBeInTheDocument()
        expect(screen.getByText('Switch to a pilot workspace user to view trust metrics.')).toBeInTheDocument()
        expect(getTrustSummary).not.toHaveBeenCalled()
    })

    it('renders KPIs, breakdown, and repo rows for pilot users and switches time windows', async () => {
        renderPage(<SettingsTrustPage />)

        expect(await screen.findByTestId('trust-kpi-grid')).toBeInTheDocument()
        expect(getTrustSummary).toHaveBeenCalledWith('u-pilot', '30d')
        expect(screen.getAllByText('75%')).toHaveLength(2)
        expect(screen.getByText('3/4 · 75% evidence')).toBeInTheDocument()
        expect(screen.getByText('3/4 clean · 2 rules')).toBeInTheDocument()
        expect(screen.getByText('avg 1.5 · 6 tasks')).toBeInTheDocument()
        expect(screen.getByText('4/6 PRs merged')).toBeInTheDocument()
        expect(screen.getByText('dugong')).toBeInTheDocument()
        expect(screen.getByText('2 lessons · 50% repo-level · 1 landed')).toBeInTheDocument()
        expect(screen.getByText('Ban hex colors')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: /Ban hex colors/ }))
        expect(navigate).toHaveBeenCalledWith(expect.objectContaining({
            to: '/sessions/$sessionId',
            params: { sessionId: 's-rule-1' }
        }))

        // Trust dashboard no longer emits a redundant FUE dot or storage entry.
        expect(localStorage.getItem('hapi.fue.v1.trust-dashboard')).toBeNull()

        getTrustSummary.mockResolvedValueOnce(makeSummary({
            window: '7d',
            automation: { reworkTotal: 5, ci: 4, conflict: 0, review: 0, autoreview: 1, escalatedTasks: 1 }
        }))
        fireEvent.click(screen.getByRole('radio', { name: '7 days' }))

        await waitFor(() => expect(getTrustSummary).toHaveBeenCalledWith('u-pilot', '7d'))
        expect(await screen.findByText('1 hit limit')).toHaveClass('text-[var(--app-accent)]')
    })

    it('renders zero-data dashes cleanly without NaN and surfaces API errors', async () => {
        getTrustSummary.mockResolvedValueOnce(makeSummary({
            overview: { tasksTotal: 0, tasksDone: 0, tasksWithPr: 0, prsMerged: 0 },
            handoffs: { total: 0, withEvidence: 0, accepted: 0, merged: 0, rejected: 0, pending: 0, acceptanceRate: null, evidenceRate: null },
            autoReviews: { total: 0, ok: 0, failed: 0, clean: 0, withMajor: 0, cleanRate: null, majorFindings: 0, minorFindings: 0, ruleFindings: 0 },
            automation: { reworkTotal: 0, ci: 0, conflict: 0, review: 0, autoreview: 0, escalatedTasks: 0 },
            interventions: { tasksMeasured: 0, totalHumanFollowups: 0, avgPerTask: null, medianPerTask: null },
            byRepo: [],
            corrections: {
                total: 0,
                byTarget: { lint: 0, rule: 0, skill: 0, memory: 0 },
                repoLevelRate: null,
                landedTasks: 0,
                recent: []
            }
        }))
        renderPage(<SettingsTrustPage />)

        expect(await screen.findByText('No tasks in this window.')).toBeInTheDocument()
        expect(screen.getByText('No lessons recorded in this window yet. Save one from chat or when sending back a handoff.')).toBeInTheDocument()
        expect(screen.getAllByText('—')).toHaveLength(3)
        expect(screen.queryByText(/NaN|Infinity/)).not.toBeInTheDocument()

        getTrustSummary.mockRejectedValueOnce(new Error('Trust service timeout'))
        fireEvent.click(screen.getByRole('radio', { name: 'All time' }))
        expect(await screen.findByText('Trust service timeout')).toBeInTheDocument()
    })
})
