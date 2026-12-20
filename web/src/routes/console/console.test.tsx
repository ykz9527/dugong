import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { AppContextProvider } from '@/lib/app-context'
import { I18nProvider } from '@/lib/i18n-context'
import { setActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import ConsoleLayout from './layout'
import ConsoleOverviewPage from './index'
import ConsoleInboxPage from './inbox'
import ConsoleTriggersPage from './triggers'
import ConsoleGardenerPage from './gardener'
import ConsoleVerifyMapPage from './map'
import { getConsoleTab } from './tabs'

const { navigate, locationState } = vi.hoisted(() => ({
    navigate: vi.fn(),
    locationState: { pathname: '/console' }
}))

vi.mock('@tanstack/react-router', () => ({
    Outlet: () => <div data-testid="console-outlet" />,
    useNavigate: () => navigate,
    useLocation: <T,>(opts?: { select?: (loc: { pathname: string }) => T }) =>
        opts?.select ? opts.select(locationState) : locationState
}))

afterEach(() => {
    cleanup()
    setActiveWorkspaceUserId(null)
})

function makeToken(ns: string): string {
    return `x.${btoa(JSON.stringify({ ns }))}.x`
}

function makeApi(options: { pilot?: boolean } = {}): ApiClient {
    const pilot = options.pilot ?? true
    return {
        getWorkspaceUsers: vi.fn(async () => ({
            workspaceUsers: [
                { id: 'u-pilot', namespace: 'default', name: 'kzz', paths: ['/srv'], pilot, createdAt: 1, updatedAt: 1 }
            ]
        })),
        getMachines: vi.fn(async () => ({
            machines: [
                {
                    id: 'm1',
                    active: true,
                    metadata: { host: '37.1', displayName: '37.1' },
                    health: {
                        diskFreeBytes: 17 * 1024 * 1024 * 1024,
                        diskTotalBytes: 632 * 1024 * 1024 * 1024,
                        diskMinFreeBytes: 20 * 1024 * 1024 * 1024
                    }
                }
            ]
        })),
        getMachineWorktrees: vi.fn(async () => ({
            summaries: [{ machineId: 'm1', totalWorktrees: 6, reclaimableCount: 2, autoReclaimableCount: 2 }],
            retainDays: 7
        })),
        getSkillRepos: vi.fn(async () => ({
            repos: [
                {
                    id: 'r1',
                    scope: 'user',
                    enabled: true,
                    name: 'deck-toolkit',
                    skillCount: 1
                }
            ]
        })),
        getTrustSummary: vi.fn(async () => ({
            window: '30d',
            overview: { tasksTotal: 10, tasksDone: 9, tasksWithPr: 8, prsMerged: 8 },
            handoffs: { total: 10, accepted: 5, merged: 4, rejected: 1, pending: 0, withEvidence: 9, acceptanceRate: 0.9, evidenceRate: 0.9 },
            autoReviews: { total: 8, ok: 7, failed: 1, clean: 6, majorFindings: 1, minorFindings: 2, ruleFindings: 0, cleanRate: 0.85 },
            interventions: { tasksMeasured: 10, medianPerTask: 3, avgPerTask: 3.4 },
            automation: { reworkTotal: 4, ci: 2, conflict: 1, review: 0, autoreview: 1, escalatedTasks: 0 },
            byRepo: [],
            corrections: {
                total: 0,
                byTarget: { lint: 0, rule: 0, skill: 0, memory: 0 },
                repoLevelRate: null,
                landedTasks: 0,
                recent: []
            }
        })),
        listBugReports: vi.fn(async () => ({ isAdmin: true, reports: [] })),
        listDeployRuns: vi.fn(async () => ({ configured: true, runs: [] })),
        getTasks: vi.fn(async () => ({
            tasks: [
                {
                    id: 't-red',
                    namespace: 'default',
                    title: 'Fix failing CI',
                    column: 'review',
                    machineId: 'm1',
                    workdir: '/home/kzz/dugong',
                    isolation: 'worktree',
                    worktreeName: null,
                    baseRef: null,
                    branch: 'fix/ci',
                    worktreePath: null,
                    spawn: { flavor: 'agy' },
                    currentSessionId: 's-red',
                    lastRunId: null,
                    lastRunStatus: 'succeeded',
                    lastError: null,
                    pullRequest: {
                        url: 'https://github.com/ykz9527/dugong/pull/80',
                        number: 80,
                        state: 'open',
                        title: 'Fix CI',
                        headBranch: 'fix/ci',
                        baseBranch: 'main',
                        isDraft: false,
                        mergeable: false,
                        checks: 'failing',
                        mergeState: 'unstable',
                        checkedAt: 1
                    },
                    archivedAt: null,
                    createdAt: 1,
                    updatedAt: 50,
                    seq: 1
                },
                {
                    id: 't-green',
                    namespace: 'default',
                    title: 'Clean polish PR',
                    column: 'review',
                    machineId: 'm1',
                    workdir: '/home/kzz/dugong',
                    isolation: 'worktree',
                    worktreeName: null,
                    baseRef: null,
                    branch: 'feat/polish',
                    worktreePath: null,
                    spawn: { flavor: 'agy' },
                    currentSessionId: 's-green',
                    lastRunId: null,
                    lastRunStatus: 'succeeded',
                    lastError: null,
                    pullRequest: {
                        url: 'https://github.com/ykz9527/dugong/pull/81',
                        number: 81,
                        state: 'open',
                        title: 'Polish',
                        headBranch: 'feat/polish',
                        baseBranch: 'main',
                        isDraft: false,
                        mergeable: true,
                        checks: 'passing',
                        mergeState: 'clean',
                        checkedAt: 1
                    },
                    handoffSummary: { version: 1, evidenceCount: 2, questionCount: 0, decision: null },
                    autoReviewSummary: { headSha: 'abc', outcome: 'ok', majors: 0, minors: 0, pending: false },
                    archivedAt: null,
                    createdAt: 1,
                    updatedAt: 100,
                    seq: 2
                }
            ],
            counts: {}
        })),
        getSessions: vi.fn(async () => ({ sessions: [] })),
        mergeTaskPullRequest: vi.fn(async () => ({ task: {} })),
        acceptTaskHandoff: vi.fn(async () => ({ task: {} })),
        getTaskTriggers: vi.fn(async () => ({
            hasGithubToken: true,
            triggers: [
                {
                    id: 'tr-1',
                    namespace: 'default',
                    workspaceUserId: 'u-pilot',
                    name: 'ykz9527/dugong · #dugong',
                    kind: 'github_issue_label',
                    repoUrl: 'https://github.com/ykz9527/dugong',
                    repoSlug: 'ykz9527/dugong',
                    label: 'dugong',
                    branch: null,
                    workdir: '/srv/dugong',
                    machineId: 'm1',
                    baseRef: null,
                    spawn: { flavor: 'agy' },
                    promptTemplate: null,
                    autoStart: false,
                    enabled: true,
                    pollIntervalSec: 120,
                    lastPolledAt: Date.now() - 30_000,
                    lastTriggeredAt: Date.now() - 60_000,
                    lastError: null,
                    triggeredCount: 1,
                    createdAt: 1,
                    updatedAt: 1
                }
            ],
            recentEvents: [
                {
                    id: 'ev-1',
                    triggerId: 'tr-1',
                    eventKey: 'issue:42',
                    eventTitle: '#42 Fix sidebar clip',
                    eventUrl: 'https://github.com/ykz9527/dugong/issues/42',
                    taskId: 't-red',
                    taskSessionId: 's-red',
                    status: 'started',
                    error: null,
                    createdAt: Date.now() - 60_000
                }
            ]
        })),
        createTaskTrigger: vi.fn(async () => ({ trigger: { id: 'tr-new' } })),
        updateTaskTrigger: vi.fn(async () => ({ trigger: { id: 'tr-1' } })),
        deleteTaskTrigger: vi.fn(async () => ({ ok: true })),
        pollTaskTrigger: vi.fn(async () => ({
            trigger: { id: 'tr-1' },
            createdCount: 1,
            skippedCount: 0,
            events: [],
            error: null
        })),
        getGardener: vi.fn(async () => ({
            configs: [
                {
                    id: 'gd-1',
                    namespace: 'default',
                    workspaceUserId: 'u-pilot',
                    name: 'dugong',
                    workdir: '/srv/dugong',
                    machineId: 'm1',
                    spawn: { flavor: 'agy' },
                    enabled: true,
                    cadenceDays: 7,
                    autoCreateCards: false,
                    lastRunAt: Date.now() - 60_000,
                    lastError: null,
                    createdAt: 1,
                    updatedAt: 1
                }
            ],
            reports: [
                {
                    id: 'rep-1',
                    configId: 'gd-1',
                    workdir: '/srv/dugong',
                    status: 'ok',
                    summary: '1 finding (+1 new, -0 resolved)',
                    totalFindings: 1,
                    newFindings: 1,
                    resolvedFindings: 0,
                    checks: [
                        { check: 'ast_grep', status: 'clean', count: 0, detail: null },
                        { check: 'docs', status: 'issues', count: 1, detail: null }
                    ],
                    findings: [
                        {
                            key: 'docs:broken-links',
                            check: 'docs',
                            severity: 'warning',
                            trend: 'new',
                            title: 'Broken relative links in repository guides',
                            detail: '1 relative markdown link(s) point to missing files.',
                            count: 1,
                            samples: ['README.md -> docs/gone.md'],
                            spawnedTaskId: null,
                            spawnedSessionId: null
                        }
                    ],
                    createdAt: Date.now() - 60_000
                }
            ]
        })),
        createGardenerConfig: vi.fn(async () => ({ config: { id: 'gd-new' } })),
        updateGardenerConfig: vi.fn(async () => ({ config: { id: 'gd-1' } })),
        deleteGardenerConfig: vi.fn(async () => ({ ok: true })),
        runGardenerScan: vi.fn(async () => ({ config: { id: 'gd-1' }, report: { id: 'rep-2' }, autoSpawnedTaskId: null })),
        spawnGardenerCard: vi.fn(async () => ({ task: { id: 'task-clean-1' }, report: { id: 'rep-1' } }))
    } as unknown as ApiClient
}

function renderWithProviders(element: React.ReactElement, options: { token?: string; api?: ApiClient } = {}) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const api = options.api ?? makeApi()
    const token = options.token ?? makeToken('default')
    return render(
        <QueryClientProvider client={queryClient}>
            <AppContextProvider value={{ api, token, baseUrl: 'http://127.0.0.1:3006' }}>
                <I18nProvider>{element}</I18nProvider>
            </AppContextProvider>
        </QueryClientProvider>
    )
}

describe('console workspace', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        localStorage.clear()
        locationState.pathname = '/console'
    })

    it('matches console sub-routes to their active tab', () => {
        expect(getConsoleTab('/console').id).toBe('overview')
        expect(getConsoleTab('/console/').id).toBe('overview')
        expect(getConsoleTab('/console/inbox').id).toBe('inbox')
        expect(getConsoleTab('/console/triggers').id).toBe('triggers')
        expect(getConsoleTab('/console/gardener').id).toBe('gardener')
        expect(getConsoleTab('/console/usage').id).toBe('usage')
        expect(getConsoleTab('/console/deploy').id).toBe('deploy')
        expect(getConsoleTab('/console/map').id).toBe('map')
    })

    it('renders pilot and owner tabs in ConsoleLayout and switches tabs cleanly', async () => {
        setActiveWorkspaceUserId('u-pilot')
        renderWithProviders(<ConsoleLayout />)

        expect(await screen.findByRole('button', { name: 'Feature map' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Trust' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Usage' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Overview' })).toHaveAttribute('aria-current', 'page')

        fireEvent.click(screen.getByRole('button', { name: 'Skills' }))
        expect(navigate).toHaveBeenCalledWith({ to: '/console/skills' })

        fireEvent.click(screen.getByRole('button', { name: 'Preferences' }))
        expect(navigate).toHaveBeenCalledWith({ to: '/settings' })
    })

    it('hides pilot-only and owner-only tabs for non-pilot tenant users', async () => {
        setActiveWorkspaceUserId('u-pilot')
        renderWithProviders(<ConsoleLayout />, {
            api: makeApi({ pilot: false }),
            token: makeToken('tenant')
        })

        await waitFor(() => {
            expect(screen.queryByRole('button', { name: 'Usage' })).toBeNull()
            expect(screen.queryByRole('button', { name: 'Trust' })).toBeNull()
            expect(screen.queryByRole('button', { name: 'Feature map' })).toBeNull()
        })
        expect(screen.getByRole('button', { name: 'Skills' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Machines' })).toBeInTheDocument()
    })

    it('renders live KPI metrics and reclaim action in ConsoleOverviewPage', async () => {
        setActiveWorkspaceUserId('u-pilot')
        renderWithProviders(<ConsoleOverviewPage />)

        expect(await screen.findByText('90%')).toBeInTheDocument()
        expect(await screen.findByText('2 finished worktrees ready to reclaim')).toBeInTheDocument()
        fireEvent.click(screen.getByText('2 finished worktrees ready to reclaim'))
        expect(navigate).toHaveBeenCalledWith({ to: '/console/machines' })
    })

    it('loads real docs/verify feature map entries and filters them in ConsoleVerifyMapPage', async () => {
        setActiveWorkspaceUserId('u-pilot')
        renderWithProviders(<ConsoleVerifyMapPage />)

        const search = await screen.findByRole('searchbox')
        fireEvent.change(search, { target: { value: '/console' } })
        expect(await screen.findByText(/20 · 控制台工作台与验证功能地图/)).toBeInTheDocument()
        fireEvent.click(screen.getByText(/20 · 控制台工作台与验证功能地图/))
        expect(screen.getByText('docs/verify/references/features/20-console.md')).toBeInTheDocument()
    })

    it('ranks high-risk cards above low-risk cards in ConsoleInboxPage and batch-merges low-risk PRs', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const api = makeApi()
        renderWithProviders(<ConsoleInboxPage />, { api })

        const redRow = await screen.findByTestId('inbox-row-t-red')
        const greenRow = await screen.findByTestId('inbox-row-t-green')
        expect(redRow.compareDocumentPosition(greenRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

        // High-risk card cannot be batch-selected; low-risk green PR can.
        fireEvent.click(screen.getByRole('button', { name: 'Select low risk (1)' }))
        fireEvent.click(screen.getByRole('button', { name: 'Batch process (1)' }))

        await waitFor(() => {
            expect(api.mergeTaskPullRequest).toHaveBeenCalledWith('t-green', { method: 'squash', deploy: false })
        })
        expect(await screen.findByText('Completed 1, failed 0.')).toBeInTheDocument()
    })

    it('lists triggers, polls on demand, creates a new rule, and opens spawned sessions in ConsoleTriggersPage', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const api = makeApi()
        renderWithProviders(<ConsoleTriggersPage />, { api })

        expect(await screen.findByText('ykz9527/dugong · #dugong')).toBeInTheDocument()
        expect(screen.getByText('#42 Fix sidebar clip')).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Check now' }))
        await waitFor(() => {
            expect(api.pollTaskTrigger).toHaveBeenCalledWith('tr-1')
        })
        expect(await screen.findByText('Created 1 task card(s)')).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Open task session' }))
        expect(navigate).toHaveBeenCalledWith(expect.objectContaining({
            to: '/sessions/$sessionId',
            params: { sessionId: 's-red' }
        }))

        fireEvent.click(screen.getByRole('button', { name: 'New trigger' }))
        fireEvent.change(screen.getByPlaceholderText('ykz9527/dugong or full repo URL'), {
            target: { value: 'ykz9527/dugong' }
        })
        fireEvent.click(screen.getByRole('button', { name: 'Save trigger' }))
        await waitFor(() => {
            expect(api.createTaskTrigger).toHaveBeenCalledWith(expect.objectContaining({
                workspaceUserId: 'u-pilot',
                kind: 'github_issue_label',
                repoUrl: 'ykz9527/dugong',
                label: 'dugong',
                autoStart: false
            }))
        })
    })

    it('renders gardener reports, triggers on-demand scans, and spawns cleanup cards in ConsoleGardenerPage', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const api = makeApi()
        renderWithProviders(<ConsoleGardenerPage />, { api })

        expect(await screen.findByText('Broken relative links in repository guides')).toBeInTheDocument()
        expect(screen.getByText('1 total · +1 new · -0 resolved')).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Scan now' }))
        await waitFor(() => {
            expect(api.runGardenerScan).toHaveBeenCalledWith('gd-1')
        })

        fireEvent.click(screen.getByRole('button', { name: 'Create card' }))
        await waitFor(() => {
            expect(api.spawnGardenerCard).toHaveBeenCalledWith('rep-1', 'docs:broken-links')
        })
    })
})
