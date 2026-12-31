import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CREATABLE_AGENT_FLAVORS } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { AppContextProvider } from '@/lib/app-context'
import { I18nProvider } from '@/lib/i18n-context'
import { setActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import { queryKeys } from '@/lib/query-keys'
import ConsoleLayout from './layout'
import ConsoleDispatchPage from './index'
import ConsoleReportsPage from './reports'
import ConsoleAutomationPage from './automation'
import ConsoleKnowledgePage from './knowledge'
import ConsoleTriggersPage from './triggers'
import ConsoleGardenerPage from './gardener'
import { getConsoleTab } from './tabs'

const { navigate, locationState, searchState } = vi.hoisted(() => ({
    navigate: vi.fn(),
    locationState: { pathname: '/console', search: {} } as { pathname: string; search: { open?: string } },
    searchState: {} as { report?: string }
}))

vi.mock('@tanstack/react-router', () => ({
    Outlet: () => <div data-testid="console-outlet" />,
    Link: ({ children, to, params, search, ...rest }: {
        children: React.ReactNode
        to: string
        params?: { sessionId?: string }
        search?: { report?: string }
    }) => (
        <a
            href={params?.sessionId ? `/sessions/${params.sessionId}` : search?.report ? `${to}?report=${search.report}` : to}
            {...rest}
        >
            {children}
        </a>
    ),
    Navigate: ({ to, search }: { to: string; search?: Record<string, unknown> }) => (
        <div data-testid="mock-navigate" data-to={to} data-search={JSON.stringify(search ?? {})} />
    ),
    useNavigate: () => navigate,
    useLocation: <T,>(opts?: { select?: (loc: typeof locationState) => T }) =>
        opts?.select ? opts.select(locationState) : locationState,
    useSearch: () => searchState
}))

vi.mock('@/components/SessionView', () => ({
    SessionView: (props: { sessionId: string; onSettled?: () => void; onSessionChange: (id: string) => void }) => (
        <div data-testid="session-view" data-session={props.sessionId}>
            <input aria-label="draft" />
            <button type="button" onClick={props.onSettled}>settle</button>
            <button type="button" onClick={() => props.onSessionChange('s-resumed')}>resume</button>
        </div>
    )
}))

// ECharts needs a real layout; these stand in for a click on a mark.
vi.mock('@/components/charts/DispatchCharts', () => ({
    OverviewCharts: (props: { onFilter: (patch: { agent: string }) => void }) => (
        <button type="button" onClick={() => props.onFilter({ agent: 'Claude' })}>chart: Claude</button>
    ),
    DetailCharts: () => null
}))
vi.mock('@/components/charts/UserUsage', () => ({
    default: (props: { rows: unknown[] }) => <div>users: {props.rows.length}</div>
}))

afterEach(() => {
    cleanup()
    locationState.search = {}
    navigate.mockReset()
    setActiveWorkspaceUserId(null)
})

function makeToken(ns: string): string {
    return `x.${btoa(JSON.stringify({ ns }))}.x`
}

function makeApi(options: { pilot?: boolean; isAdmin?: boolean; lowDisk?: boolean } = {}): ApiClient {
    const pilot = options.pilot ?? true
    const isAdmin = options.isAdmin ?? true
    const lowDisk = options.lowDisk ?? true
    return {
        getWorkspaceUsers: vi.fn(async () => ({
            workspaceUsers: [
                { id: 'u-pilot', namespace: 'default', name: 'kzz', paths: ['/srv'], pilot, createdAt: 1, updatedAt: 1 }
            ]
        })),
        getWorkspaceUserPreferences: vi.fn(async (id: string) => ({
            workspaceUserId: id,
            preferences: {},
            updatedAt: 1
        })),
        updateWorkspaceUserPreferences: vi.fn(async (id: string, patch: Record<string, unknown>) => ({
            workspaceUserId: id,
            preferences: patch,
            updatedAt: 2
        })),
        getMachines: vi.fn(async () => ({
            machines: [
                {
                    id: 'm1',
                    active: true,
                    metadata: { host: '37.1', displayName: '37.1' },
                    health: {
                        diskFreeBytes: (lowDisk ? 17 : 200) * 1024 * 1024 * 1024,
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
        getBugReports: vi.fn(async () => ({ isAdmin, reports: [] })),
        getBugReport: vi.fn(async (id: string) => ({
            report: {
                id,
                namespace: 'default',
                sourceHub: '37.1',
                forwarding: null,
                reporterId: 'u-lee',
                reporterName: 'lee',
                text: 'Support LaTeX rendering',
                status: 'needs_human',
                sessionId: null,
                taskId: null,
                screenshotCount: 0,
                createdAt: 1,
                updatedAt: 2,
                events: [{ id: 'ev-1', at: 1, kind: 'created', status: 'received', note: null, actorName: 'lee' }],
                context: { route: '/sessions' },
                triage: {
                    classification: 'feature_request',
                    severity: null,
                    summary: 'LaTeX rendering request',
                    knownIssue: null,
                    duplicateOf: null,
                    by: 'model',
                    at: 2,
                    error: null
                },
                fix: null
            }
        })),
        addBugReportEvent: vi.fn(async () => ({ report: {} })),
        updateBugReportTriage: vi.fn(async () => ({ report: {} })),
        replyToBugReport: vi.fn(async () => ({ report: {} })),
        getDeployRuns: vi.fn(async () => ({ configured: true, paused: false, runs: [] })),
        deployAction: vi.fn(async () => ({ run: {} })),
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
        getTask: vi.fn(async (id: string) => ({
            task: {
                id,
                namespace: 'default',
                title: 'Blocked without session',
                prompt: 'Investigate dependency failure',
                column: 'blocked',
                machineId: 'm1',
                workdir: '/home/kzz/dugong',
                isolation: 'worktree',
                worktreeName: null,
                baseRef: null,
                branch: null,
                worktreePath: null,
                spawn: { flavor: 'agy' },
                currentSessionId: null,
                lastRunId: null,
                lastRunStatus: null,
                lastError: null,
                pullRequest: null,
                archivedAt: null,
                createdAt: 1,
                updatedAt: 20,
                seq: 3
            },
            runs: []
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
        discoverTriggerRepos: vi.fn(async () => ({
            repos: [
                {
                    workdir: '/srv/dugong',
                    name: 'dugong',
                    repoUrl: 'https://github.com/ykz9527/dugong',
                    displaySlug: 'ykz9527/dugong',
                    machineId: 'm1'
                },
                {
                    workdir: '/srv/local-notes',
                    name: 'local-notes',
                    repoUrl: null,
                    displaySlug: null,
                    machineId: null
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
        discoverGardenerRepos: vi.fn(async () => ({
            repos: [
                {
                    workdir: '/srv/dugong',
                    name: 'dugong',
                    repoUrl: 'https://github.com/ykz9527/dugong',
                    displaySlug: 'ykz9527/dugong',
                    machineId: 'm1',
                    configured: true
                },
                {
                    workdir: '/srv/sidecar',
                    name: 'sidecar',
                    repoUrl: 'https://github.com/ykz9527/sidecar',
                    displaySlug: 'ykz9527/sidecar',
                    machineId: 'm1',
                    configured: false
                }
            ]
        })),
        createGardenerConfig: vi.fn(async () => ({ config: { id: 'gd-new' } })),
        updateGardenerConfig: vi.fn(async () => ({ config: { id: 'gd-1' } })),
        deleteGardenerConfig: vi.fn(async () => ({ ok: true })),
        runGardenerScan: vi.fn(async () => ({ config: { id: 'gd-1' }, report: { id: 'rep-2' }, autoSpawnedTaskId: null })),
        spawnGardenerCard: vi.fn(async () => ({ task: { id: 'task-clean-1' }, report: { id: 'rep-1' } })),
        fetchGardenerScreenshot: vi.fn(async () => new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }))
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
        delete searchState.report
    })

    it('matches console sub-routes to their parent section tab', () => {
        expect(getConsoleTab('/console').id).toBe('dispatch')
        expect(getConsoleTab('/console/').id).toBe('dispatch')
        expect(getConsoleTab('/console/inbox').id).toBe('dispatch')
        expect(getConsoleTab('/console/reports').id).toBe('reports')
        expect(getConsoleTab('/console/deploy').id).toBe('reports')
        expect(getConsoleTab('/console/automation').id).toBe('automation')
        expect(getConsoleTab('/console/triggers').id).toBe('automation')
        expect(getConsoleTab('/console/gardener').id).toBe('automation')
        expect(getConsoleTab('/console/knowledge').id).toBe('knowledge')
        expect(getConsoleTab('/console/skills').id).toBe('knowledge')
        expect(getConsoleTab('/console/trust').id).toBe('knowledge')
        expect(getConsoleTab('/console/machines').id).toBe('system')
        expect(getConsoleTab('/console/usage').id).toBe('system')
    })

    it('renders Reports tab with attention count for admins and switches cleanly', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const api = makeApi({ isAdmin: true })
        vi.mocked(api.getBugReports).mockImplementation(async ({ all }) => ({
            isAdmin: true,
            reports: all ? [
                {
                    id: 'rep-human',
                    namespace: 'default',
                    sourceHub: '37.1',
                    forwarding: null,
                    reporterId: 'u-lee',
                    reporterName: 'lee',
                    text: 'Support LaTeX rendering',
                    status: 'needs_human',
                    sessionId: null,
                    taskId: null,
                    screenshotCount: 0,
                    createdAt: 1,
                    updatedAt: 20,
                    triageClassification: 'feature_request'
                },
                {
                    id: 'rep-deploy',
                    namespace: 'default',
                    sourceHub: '37.1',
                    forwarding: null,
                    reporterId: 'u-zzh',
                    reporterName: 'zzh',
                    text: 'Fix sidebar clip',
                    status: 'awaiting_deploy',
                    sessionId: null,
                    taskId: null,
                    screenshotCount: 0,
                    createdAt: 2,
                    updatedAt: 30,
                    fixPullRequestUrl: 'https://github.com/ykz9527/dugong/pull/88'
                }
            ] : []
        }))
        renderWithProviders(<ConsoleLayout />, { api })

        expect(await screen.findByRole('button', { name: 'Automation' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /Dispatch/ })).toHaveAttribute('aria-current', 'page')
        const reportsTab = await screen.findByRole('button', { name: /Reports & Deploys/ })
        expect(await within(reportsTab).findByTestId('console-reports-tab-badge')).toHaveTextContent('2')
        expect(screen.getByRole('button', { name: 'Skills & Lessons' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /System/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Feature map' })).toBeNull()
        // Mature navigation tabs no longer render pulsing FUE red dots.
        expect(document.querySelector('.animate-ping')).toBeNull()

        fireEvent.click(reportsTab)
        expect(navigate).toHaveBeenCalledWith({ to: '/console/reports' })

        fireEvent.click(screen.getByRole('button', { name: 'Automation' }))
        expect(navigate).toHaveBeenCalledWith({ to: '/console/triggers' })

        fireEvent.click(screen.getByRole('button', { name: 'Skills & Lessons' }))
        expect(navigate).toHaveBeenCalledWith({ to: '/console/skills' })

        fireEvent.click(screen.getByRole('button', { name: 'Preferences' }))
        expect(navigate).toHaveBeenCalledWith({ to: '/settings' })
    })

    it('shows Automation for regular members while keeping Reports and Usage admin-only and Triggers owner-only', async () => {
        setActiveWorkspaceUserId('u-pilot')
        locationState.pathname = '/console/machines'
        renderWithProviders(<ConsoleLayout />, {
            api: makeApi({ pilot: false, isAdmin: false }),
            token: makeToken('tenant')
        })

        await waitFor(() => {
            expect(screen.getByRole('button', { name: 'Automation' })).toBeInTheDocument()
            expect(screen.queryByRole('button', { name: /Reports/ })).toBeNull()
        })
        expect(screen.getByRole('button', { name: 'Skills & Lessons' })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Model quotas' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Feedback & updates' })).toBeNull()

        // Non-owner namespace navigates Automation straight to Gardener (Triggers stays owner-only)
        fireEvent.click(screen.getByRole('button', { name: 'Automation' }))
        expect(navigate).toHaveBeenCalledWith({ to: '/console/gardener' })
    })

    it('renders low-disk alert, waiting queue, quick merge, and project panorama in ConsoleDispatchPage', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const api = makeApi()
        renderWithProviders(<ConsoleDispatchPage />, { api })

        expect(await screen.findByTestId('dispatch-system-alert')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Clean up' }))
        expect(navigate).toHaveBeenCalledWith({ to: '/console/machines' })

        const projectsSection = await screen.findByTestId('dispatch-projects-section')
        const waitingSection = screen.getByTestId('dispatch-waiting-section')
        expect(projectsSection).toHaveTextContent('dugong')
        expect(within(waitingSection).getByText('Fix failing CI')).toBeInTheDocument()
        expect(within(waitingSection).getByText('Clean polish PR')).toBeInTheDocument()
        expect(within(projectsSection).getByText('Fix failing CI')).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Merge' }))
        await waitFor(() => {
            expect(api.mergeTaskPullRequest).toHaveBeenCalledWith('t-green', { method: 'squash', deploy: false })
        })
    })

    it('renders 3 scenario cards and active rules in ConsoleAutomationPage', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const api = makeApi()
        renderWithProviders(<ConsoleAutomationPage />, { api })

        expect(await screen.findByText('Auto-triage broken main CI')).toBeInTheDocument()
        expect(screen.getByText('Start labeled GitHub issues')).toBeInTheDocument()
        expect(screen.getByText('Weekly repository hygiene scan')).toBeInTheDocument()
        expect(await screen.findByText(/Weekly hygiene · dugong/)).toBeInTheDocument()
        expect(screen.getByText(/Issue label watch · ykz9527\/dugong/)).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Check now' }))
        await waitFor(() => {
            expect(api.pollTaskTrigger).toHaveBeenCalledWith('tr-1')
        })
    })

    it('renders skill repos, lesson ledger, and 30d trends in ConsoleKnowledgePage', async () => {
        setActiveWorkspaceUserId('u-pilot')
        renderWithProviders(<ConsoleKnowledgePage />)

        expect(await screen.findByText('deck-toolkit')).toBeInTheDocument()
        expect(await screen.findByText('90%')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: '+ Manage skill repos' }))
        expect(navigate).toHaveBeenCalledWith({ to: '/console/skills' })
    })

    it('lists triggers, polls on demand, auto-detects repo from project directory without poll-interval control, and opens spawned sessions in ConsoleTriggersPage', async () => {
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
        // Auto-selects discovered project and displays detected owner/repo without exposing manual repo URL input
        expect(await screen.findByTestId('trigger-detected-repo')).toHaveTextContent('Detected repo: ykz9527/dugong')
        expect(screen.queryByPlaceholderText('ykz9527/dugong or full repo URL')).toBeNull()
        // Poll interval selector is completely removed
        expect(screen.queryByText('Poll interval')).toBeNull()
        expect(screen.queryByText(/Every 120s/i)).toBeNull()

        // Native <details> advanced fold defaults closed with 1-line summary
        const advanced = screen.getByTestId('trigger-form-advanced')
        expect(advanced.tagName).toBe('DETAILS')
        expect(advanced).not.toHaveAttribute('open')
        expect(advanced).toHaveTextContent('Auto machine · agy')

        // Picking a repo without detected remote URL automatically reveals the repo URL input
        fireEvent.click(screen.getByRole('radio', { name: 'local-notes' }))
        expect(screen.getByPlaceholderText('ykz9527/dugong or full repo URL')).toBeInTheDocument()
        expect(screen.getByText('Remote repo not detected — enter manually')).toBeInTheDocument()

        // Switching back to dugong restores auto-detected state and hides manual input; escape hatch can still reveal it
        fireEvent.click(screen.getByRole('radio', { name: /dugong/ }))
        expect(screen.queryByPlaceholderText('ykz9527/dugong or full repo URL')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Enter repo URL manually' }))
        expect(screen.getByPlaceholderText('ykz9527/dugong or full repo URL')).toHaveValue('https://github.com/ykz9527/dugong')
        fireEvent.click(screen.getByRole('button', { name: 'Use detected repo' }))

        fireEvent.click(screen.getByRole('button', { name: 'Save trigger' }))
        await waitFor(() => {
            expect(api.createTaskTrigger).toHaveBeenCalledWith(expect.objectContaining({
                workspaceUserId: 'u-pilot',
                kind: 'github_issue_label',
                repoUrl: 'https://github.com/ykz9527/dugong',
                workdir: '/srv/dugong',
                label: 'dugong',
                autoStart: false
            }))
        })
        const payload = vi.mocked(api.createTaskTrigger).mock.calls[0]?.[0]
        expect(payload).not.toHaveProperty('pollIntervalSec')
    })

    it('surfaces discovered unconfigured repos with one-click enable and preserves manual advanced form in ConsoleGardenerPage', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const api = makeApi()
        renderWithProviders(<ConsoleGardenerPage />, { api })

        expect(await screen.findByText('Broken relative links in repository guides')).toBeInTheDocument()
        expect(screen.getByText('1 total · +1 new · -0 resolved')).toBeInTheDocument()

        // Discovered section shows only unconfigured repos (`sidecar`), not already-configured `dugong`
        const discoveredSection = await screen.findByTestId('gardener-discovered-section')
        expect(within(discoveredSection).getByText('sidecar')).toBeInTheDocument()
        expect(within(discoveredSection).getByText('ykz9527/sidecar')).toBeInTheDocument()
        expect(within(discoveredSection).queryByText('dugong')).toBeNull()

        // One-click enable creates config with defaults without opening any form
        fireEvent.click(within(discoveredSection).getByRole('button', { name: 'Enable scans' }))
        await waitFor(() => {
            expect(api.createGardenerConfig).toHaveBeenCalledWith({
                workspaceUserId: 'u-pilot',
                workdir: '/srv/sidecar',
                name: 'sidecar',
                cadenceDays: 7,
                autoCreateCards: false,
                spawn: { flavor: 'agy' },
                machineId: null
            })
        })

        // Manual directory form keeps cadence/mode/agent/machine in a native <details> fold
        fireEvent.click(screen.getByRole('button', { name: 'Add directory' }))
        const gardenerAdvanced = screen.getByTestId('gardener-form-advanced')
        expect(gardenerAdvanced.tagName).toBe('DETAILS')
        expect(gardenerAdvanced).not.toHaveAttribute('open')
        expect(gardenerAdvanced).toHaveTextContent('Weekly · Report only · Auto machine · agy')

        fireEvent.click(screen.getByRole('button', { name: 'Scan now' }))
        await waitFor(() => {
            expect(api.runGardenerScan).toHaveBeenCalledWith('gd-1')
        })

        fireEvent.click(screen.getByRole('button', { name: 'Create card' }))
        await waitFor(() => {
            expect(api.spawnGardenerCard).toHaveBeenCalledWith('rep-1', 'docs:broken-links')
        })

        // Shows monochrome auto-watch status pill and explicit Pause scans opt-out control.
        expect(screen.getByTestId('gardener-watch-state')).toHaveTextContent('Auto-watching')
        fireEvent.click(screen.getByTestId('gardener-toggle-enabled'))
        await waitFor(() => {
            expect(api.updateGardenerConfig).toHaveBeenCalledWith('gd-1', { enabled: false })
        })
    })

    it('opens a card in place, keeps it there while it changes lane or session, and folds once answered', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const api = makeApi()
        const { tasks } = await api.getTasks({} as never)
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        const page = () => (
            <QueryClientProvider client={queryClient}>
                <AppContextProvider value={{ api, token: makeToken('default'), baseUrl: 'http://127.0.0.1:3006' }}>
                    <I18nProvider><ConsoleDispatchPage /></I18nProvider>
                </AppContextProvider>
            </QueryClientProvider>
        )
        const view = render(page())
        navigate.mockImplementation((to: { to: string; search?: { open?: string } }) => {
            if (to.to === '/console') locationState.search = to.search ?? {}
        })

        const waiting = await screen.findByTestId('dispatch-waiting-section')
        fireEvent.click(await within(waiting).findByRole('button', { name: 'Fix failing CI' }))
        expect(navigate).toHaveBeenLastCalledWith(expect.objectContaining({ to: '/console', search: { open: 's-red' } }))
        view.rerender(page())
        const opened = within(waiting).getByTestId('dispatch-session-window')
        fireEvent.change(within(opened).getByLabelText('draft'), { target: { value: 'half a reply' } })

        // The agent starts working and the send resumed into a new session row,
        // which the task list only learns of later: same window, same draft.
        fireEvent.click(within(opened).getByText('resume'))
        view.rerender(page())
        api.getTasks = vi.fn(async () => ({
            tasks: tasks.map((task) => task.id === 't-red' ? { ...task, column: 'running' } : task),
            counts: {}
        })) as unknown as ApiClient['getTasks']
        await queryClient.invalidateQueries()
        await waitFor(() => expect(api.getTasks).toHaveBeenCalled())
        view.rerender(page())
        expect(within(waiting).getByTestId('dispatch-session-window')).toBe(opened)
        expect(within(opened).getByLabelText('draft')).toHaveValue('half a reply')
        expect(within(opened).getByTestId('session-view')).toHaveAttribute('data-session', 's-resumed')

        fireEvent.click(within(opened).getByText('settle'))
        expect(navigate).toHaveBeenLastCalledWith(expect.objectContaining({ to: '/console', search: {}, replace: true }))
        view.rerender(page())
        expect(screen.queryByTestId('dispatch-session-window')).not.toBeInTheDocument()
        const working = screen.getByTestId('dispatch-working-section')
        expect(working).toHaveTextContent('Fix failing CI')
        fireEvent.click(within(working).getByRole('button', { expanded: false }))
        expect(within(working).getByRole('button', { name: 'Fix failing CI' })).toBeInTheDocument()
    })

    it('defaults charts to collapsed, syncs consoleChartsHidden across devices, and filters the waiting list once expanded', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const api = makeApi()
        const zeros = new Array(28).fill(0)
        const today = [...zeros.slice(1), 60]
        api.getDispatchInsights = vi.fn(async () => ({
            days: zeros.map((_, index) => `2026-12-${String(index + 1).padStart(2, '0')}`),
            sessions: ['t-red', 't-green'].map((taskId, index) => ({
                sessionId: `s-${index}`, taskId, title: null, workdir: '/home/kzz/dugong', agent: index === 0 ? 'claude' : 'agy', model: null,
                machineId: 'm1', machineName: '37.1', ownerId: 'u-pilot', column: 'review', archived: false, lastActiveAt: 1,
                work: today, wait: zeros, tokens: zeros, turns: zeros, waiting: zeros, hours7: new Array(24).fill(0), hours14: new Array(24).fill(0)
            })),
            isAdmin: true,
            updatedAt: 1
        }))
        renderWithProviders(<ConsoleDispatchPage />, { api })
        const waiting = await screen.findByTestId('dispatch-waiting-section')
        const chartsSection = await screen.findByTestId('dispatch-charts-section')
        expect(await screen.findByText('users: 2')).toBeInTheDocument()

        // Default state is collapsed with a compact summary row and no mounted OverviewCharts.
        const showBtn = within(chartsSection).getByRole('button', { name: 'Show charts' })
        expect(showBtn).toHaveAttribute('aria-expanded', 'false')
        expect(screen.queryByRole('button', { name: 'chart: Claude' })).toBeNull()

        // Expanding updates localStorage and silently persists to workspace user preferences.
        fireEvent.click(showBtn)
        expect(localStorage.getItem('dugong.console.chartsHidden')).toBe('0')
        await waitFor(() => {
            expect(api.updateWorkspaceUserPreferences).toHaveBeenCalledWith('u-pilot', { consoleChartsHidden: false })
        })

        fireEvent.click(await screen.findByRole('button', { name: 'chart: Claude' }))
        expect(within(waiting).getByText('Fix failing CI')).toBeInTheDocument()
        expect(within(waiting).queryByText('Clean polish PR')).toBeNull()
        fireEvent.click(within(waiting).getByRole('button', { name: 'Clear filter Claude' }))
        expect(within(waiting).getByText('Clean polish PR')).toBeInTheDocument()

        // Collapsing persists `consoleChartsHidden: true`.
        fireEvent.click(within(chartsSection).getByRole('button', { name: 'Hide charts' }))
        expect(localStorage.getItem('dugong.console.chartsHidden')).toBe('1')
        await waitFor(() => {
            expect(api.updateWorkspaceUserPreferences).toHaveBeenLastCalledWith('u-pilot', { consoleChartsHidden: true })
        })
    })

    it('follows server consoleChartsHidden preference on load and on SSE invalidation', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const api = makeApi()
        const zeros = new Array(28).fill(0)
        api.getDispatchInsights = vi.fn(async () => ({
            days: zeros.map((_, index) => `2026-12-${String(index + 1).padStart(2, '0')}`),
            sessions: [],
            isAdmin: false,
            updatedAt: 1
        }))
        vi.mocked(api.getWorkspaceUserPreferences).mockResolvedValue({
            workspaceUserId: 'u-pilot',
            preferences: { consoleChartsHidden: false },
            updatedAt: 10
        })
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={queryClient}>
                <AppContextProvider value={{ api, token: makeToken('default'), baseUrl: 'http://127.0.0.1:3006' }}>
                    <I18nProvider><ConsoleDispatchPage /></I18nProvider>
                </AppContextProvider>
            </QueryClientProvider>
        )

        // Explicit server `false` expands charts even on a clean browser.
        expect(await screen.findByRole('button', { name: 'chart: Claude' })).toBeInTheDocument()

        // Cross-device update flips `consoleChartsHidden` back to `true`.
        vi.mocked(api.getWorkspaceUserPreferences).mockResolvedValueOnce({
            workspaceUserId: 'u-pilot',
            preferences: { consoleChartsHidden: true },
            updatedAt: 20
        })
        await queryClient.invalidateQueries({ queryKey: queryKeys.workspaceUserPreferences('u-pilot') })
        await waitFor(() => {
            expect(screen.queryByRole('button', { name: 'chart: Claude' })).toBeNull()
        })
    })

    it('silently retries transient quota read errors and only surfaces quotaUnknown after 3 consecutive failures, clearing on recovery', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const api = makeApi({ lowDisk: false })
        let poll = 0
        api.getUsageQuotas = vi.fn(async () => {
            poll += 1
            if (poll <= 3) {
                return {
                    machines: [{
                        machineId: 'm1',
                        machineName: '37.1',
                        supported: true,
                        fetchedAt: Date.now(),
                        accounts: [{
                            agent: 'claude',
                            available: true,
                            status: 'error',
                            buckets: [],
                            updatedAt: Date.now()
                        }]
                    }],
                    mutedSignIns: [],
                    updatedAt: Date.now()
                }
            }
            return {
                machines: [{
                    machineId: 'm1',
                    machineName: '37.1',
                    supported: true,
                    fetchedAt: Date.now(),
                    accounts: [{
                        agent: 'claude',
                        available: true,
                        status: 'ok',
                        buckets: [{ id: 'week', label: 'Weekly', usedPercent: 20, remainingPercent: 80 }],
                        updatedAt: Date.now()
                    }]
                }],
                mutedSignIns: [],
                updatedAt: Date.now()
            }
        }) as unknown as ApiClient['getUsageQuotas']

        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={queryClient}>
                <AppContextProvider value={{ api, token: makeToken('default'), baseUrl: 'http://127.0.0.1:3006' }}>
                    <I18nProvider><ConsoleDispatchPage /></I18nProvider>
                </AppContextProvider>
            </QueryClientProvider>
        )

        // 1st failure: suppressed.
        await waitFor(() => expect(api.getUsageQuotas).toHaveBeenCalledTimes(1))
        expect(screen.queryByTestId('dispatch-system-alert')).toBeNull()

        // 2nd failure: still suppressed.
        await queryClient.refetchQueries({ queryKey: queryKeys.usageQuotas })
        await waitFor(() => expect(api.getUsageQuotas).toHaveBeenCalledTimes(2))
        expect(screen.queryByTestId('dispatch-system-alert')).toBeNull()

        // 3rd consecutive failure: gentle quotaUnknown notice surfaces.
        await queryClient.refetchQueries({ queryKey: queryKeys.usageQuotas })
        const alert = await screen.findByTestId('dispatch-system-alert')
        expect(alert.querySelector('[data-alert="quotaUnknown"]')).not.toBeNull()

        // 4th poll recovers: alert disappears and failure tracking resets.
        await queryClient.refetchQueries({ queryKey: queryKeys.usageQuotas })
        await waitFor(() => {
            expect(screen.queryByTestId('dispatch-system-alert')).toBeNull()
        })
    })

    it('keeps muted failing quota sign-ins quiet even after 3 consecutive failures in ConsoleDispatchPage', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const api = makeApi({ lowDisk: false })
        api.getUsageQuotas = vi.fn(async () => ({
            machines: [{
                machineId: 'm1',
                machineName: '37.1',
                supported: true,
                fetchedAt: Date.now(),
                accounts: [{
                    agent: 'claude',
                    available: true,
                    status: 'error',
                    buckets: [],
                    updatedAt: Date.now()
                }]
            }],
            mutedSignIns: ['m1:claude'],
            updatedAt: Date.now()
        })) as unknown as ApiClient['getUsageQuotas']

        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={queryClient}>
                <AppContextProvider value={{ api, token: makeToken('default'), baseUrl: 'http://127.0.0.1:3006' }}>
                    <I18nProvider><ConsoleDispatchPage /></I18nProvider>
                </AppContextProvider>
            </QueryClientProvider>
        )

        await waitFor(() => expect(api.getUsageQuotas).toHaveBeenCalledTimes(1))
        await queryClient.refetchQueries({ queryKey: queryKeys.usageQuotas })
        await queryClient.refetchQueries({ queryKey: queryKeys.usageQuotas })
        await waitFor(() => expect(api.getUsageQuotas).toHaveBeenCalledTimes(3))
        expect(screen.queryByTestId('dispatch-system-alert')).toBeNull()
    })

    it('opens TaskDetailPanel for sessionless blocked tasks in ConsoleDispatchPage', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const api = makeApi()
        api.getTasks = vi.fn(async () => ({
            tasks: [
                {
                    id: 't-blocked',
                    namespace: 'default',
                    title: 'Blocked without session',
                    column: 'blocked',
                    machineId: 'm1',
                    workdir: '/home/kzz/dugong',
                    isolation: 'worktree',
                    worktreeName: null,
                    baseRef: null,
                    branch: null,
                    worktreePath: null,
                    spawn: { flavor: 'agy' },
                    currentSessionId: null,
                    lastRunId: null,
                    lastRunStatus: null,
                    lastError: null,
                    pullRequest: null,
                    archivedAt: null,
                    createdAt: 1,
                    updatedAt: 20,
                    seq: 3
                }
            ],
            counts: {}
        })) as unknown as ApiClient['getTasks']
        renderWithProviders(<ConsoleDispatchPage />, { api })

        const detailsButton = await screen.findByRole('button', { name: 'Details' })
        fireEvent.click(detailsButton)
        // First use loads the panel's own chunk, which takes over a second on a busy machine.
        expect(await screen.findByRole('dialog', undefined, { timeout: 4000 })).toBeInTheDocument()
        await waitFor(() => {
            expect(api.getTask).toHaveBeenCalledWith('t-blocked')
        })
    })

    it('localizes gardener finding titles, discovered one-click button, and cancel button in zh-CN', async () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        setActiveWorkspaceUserId('u-pilot')
        renderWithProviders(<ConsoleGardenerPage />)

        expect(await screen.findByText('仓库文档存在失效相对链接')).toBeInTheDocument()
        expect(await screen.findByRole('button', { name: '一键开启巡检' })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: '手动添加目录' }))
        expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument()
    })

    it('hides skipped gui_regression pill and renders GUI failures with screenshots and repair card links in ConsoleGardenerPage', async () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        setActiveWorkspaceUserId('u-pilot')

        const origCreateObjectUrl = URL.createObjectURL
        const origRevokeObjectUrl = URL.revokeObjectURL
        URL.createObjectURL = vi.fn(() => 'blob:mock-shot')
        URL.revokeObjectURL = vi.fn()

        try {
            const api = makeApi()
            vi.mocked(api.getGardener).mockResolvedValueOnce({
                configs: [
                    {
                        id: 'gd-clean',
                        namespace: 'default',
                        workspaceUserId: 'u-pilot',
                        name: 'sidecar',
                        workdir: '/srv/sidecar',
                        machineId: 'm1',
                        spawn: { flavor: 'agy' },
                        enabled: true,
                        cadenceDays: 7,
                        autoCreateCards: false,
                        lastRunAt: Date.now() - 60_000,
                        lastError: null,
                        createdAt: 1,
                        updatedAt: 1
                    },
                    {
                        id: 'gd-gui',
                        namespace: 'default',
                        workspaceUserId: 'u-pilot',
                        name: 'cokep-platform',
                        workdir: '/srv/cokep-platform',
                        machineId: 'm1',
                        spawn: { flavor: 'agy' },
                        enabled: true,
                        cadenceDays: 7,
                        autoCreateCards: false,
                        lastRunAt: Date.now() - 30_000,
                        lastError: null,
                        createdAt: 2,
                        updatedAt: 2
                    }
                ],
                reports: [
                    {
                        id: 'rep-clean',
                        configId: 'gd-clean',
                        workdir: '/srv/sidecar',
                        status: 'ok',
                        summary: 'Clean',
                        totalFindings: 0,
                        newFindings: 0,
                        resolvedFindings: 0,
                        checks: [
                            { check: 'docs', status: 'clean', count: 0, detail: null },
                            { check: 'gui_regression', status: 'skipped', count: 0, detail: 'No matching target' }
                        ],
                        findings: [],
                        createdAt: Date.now() - 60_000
                    },
                    {
                        id: 'rep-gui',
                        configId: 'gd-gui',
                        workdir: '/srv/cokep-platform',
                        status: 'ok',
                        summary: '1 finding(s) (+1 new, -0 resolved)',
                        totalFindings: 1,
                        newFindings: 1,
                        resolvedFindings: 0,
                        checks: [
                            { check: 'docs', status: 'clean', count: 0, detail: null },
                            { check: 'gui_regression', status: 'issues', count: 1, detail: 'cokep: 1 failed' }
                        ],
                        findings: [
                            {
                                key: 'gui_regression:cokep:M01-01.spec.ts:home-counts',
                                check: 'gui_regression',
                                severity: 'error',
                                trend: 'new',
                                title: 'M01-01.spec.ts: 首页运行摘要计数',
                                detail: 'Expected "131 个结点" but received "0 个结点"',
                                count: 1,
                                samples: ['M01-01.spec.ts:67'],
                                screenshots: [{ label: 'screenshot', path: '/data/gardener-gui-reports/gd-gui/1/test-failed-1.png' }],
                                spawnedTaskId: 't-fix-gui',
                                spawnedSessionId: null
                            }
                        ],
                        createdAt: Date.now() - 30_000
                    }
                ]
            })

            const { container } = renderWithProviders(<ConsoleGardenerPage />, { api })

            expect(await screen.findByText('M01-01.spec.ts: 首页运行摘要计数')).toBeInTheDocument()
            // Skipped gui_regression pill is omitted from DOM
            expect(container.querySelector('[data-check="gui_regression"][data-status="skipped"]')).toBeNull()
            // Failing gui_regression pill renders with issue count
            const guiPill = container.querySelector('[data-check="gui_regression"][data-status="issues"]')
            expect(guiPill).not.toBeNull()
            expect(guiPill).toHaveTextContent('GUI 回归 1')

            // Thumbnail loads from authenticated screenshot endpoint and opens in new tab
            const thumb = await screen.findByTestId('gardener-screenshot-thumb')
            expect(thumb).toHaveAttribute('href', 'blob:mock-shot')
            expect(thumb).toHaveAttribute('target', '_blank')
            expect(api.fetchGardenerScreenshot).toHaveBeenCalledWith('rep-gui', 0, 0)

            // Clicking repair card button opens TaskDetailPanel
            const repairBtn = screen.getByRole('button', { name: '查看修复卡' })
            fireEvent.click(repairBtn)
            expect(await screen.findByRole('dialog', undefined, { timeout: 4000 })).toBeInTheDocument()
            await waitFor(() => {
                expect(api.getTask).toHaveBeenCalledWith('t-fix-gui')
            })
        } finally {
            URL.createObjectURL = origCreateObjectUrl
            URL.revokeObjectURL = origRevokeObjectUrl
        }
    })

    it('surfaces hub-wide admin reports via alert or compact link strip without duplicating full lists in ConsoleDispatchPage', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const reports = [
            {
                id: 'rep-human',
                namespace: 'default',
                sourceHub: '37.1',
                forwarding: null,
                reporterId: 'u-lee',
                reporterName: 'lee',
                text: 'Support LaTeX rendering',
                status: 'needs_human' as const,
                sessionId: null,
                taskId: null,
                screenshotCount: 0,
                createdAt: 1,
                updatedAt: 20,
                triageClassification: 'feature_request' as const
            },
            {
                id: 'rep-fixing',
                namespace: 'default',
                sourceHub: '37.1',
                forwarding: null,
                reporterId: 'u-zzh',
                reporterName: 'zzh',
                text: 'Message stuck sending',
                status: 'fixing' as const,
                sessionId: null,
                taskId: null,
                screenshotCount: 0,
                createdAt: 2,
                updatedAt: 15
            }
        ]
        const api = makeApi({ isAdmin: true, lowDisk: false })
        vi.mocked(api.getBugReports).mockImplementation(async ({ all }) => ({
            isAdmin: true,
            reports: all ? reports : []
        }))
        renderWithProviders(<ConsoleDispatchPage />, { api })

        const alert = await screen.findByTestId('dispatch-system-alert')
        await waitFor(() => {
            expect(alert).toHaveTextContent('1 problem report(s) waiting for admin judgment.')
        })
        // When the top alert already points to reports, Dispatch does not duplicate another reports block below.
        expect(screen.queryByTestId('dispatch-reports-section')).toBeNull()
        fireEvent.click(within(alert).getByRole('button', { name: 'Review →' }))
        expect(navigate).toHaveBeenCalledWith({ to: '/console/reports' })

        // A full disk no longer hides the reports: both are listed, and the strip stays away.
        cleanup()
        vi.clearAllMocks()
        const diskApi = makeApi({ isAdmin: true, lowDisk: true })
        vi.mocked(diskApi.getBugReports).mockImplementation(async ({ all }) => ({
            isAdmin: true,
            reports: all ? reports : []
        }))
        renderWithProviders(<ConsoleDispatchPage />, { api: diskApi })

        const both = await screen.findByTestId('dispatch-system-alert')
        await waitFor(() => {
            expect([...both.querySelectorAll('[data-alert]')].map((row) => row.getAttribute('data-alert'))).toEqual(['disk', 'reports'])
        })
        expect(screen.queryByTestId('dispatch-reports-section')).toBeNull()

        // Nothing for a person to do, but reports are moving: only the strip.
        cleanup()
        const quietApi = makeApi({ isAdmin: true, lowDisk: true })
        vi.mocked(quietApi.getBugReports).mockImplementation(async ({ all }) => ({
            isAdmin: true,
            reports: all ? reports.filter((report) => report.status === 'fixing') : []
        }))
        renderWithProviders(<ConsoleDispatchPage />, { api: quietApi })
        const reportsStrip = await screen.findByTestId('dispatch-reports-section')
        expect(reportsStrip).toHaveTextContent('1 in progress')
        fireEvent.click(within(reportsStrip).getByRole('button', { name: 'All reports & deploys →' }))
        expect(navigate).toHaveBeenCalledWith({ to: '/console/reports' })
    })

    it('renders KPI counts, filters, deep-link expansion, and replies in ConsoleReportsPage', async () => {
        setActiveWorkspaceUserId('u-pilot')
        searchState.report = 'rep-human'
        const api = makeApi({ isAdmin: true })
        vi.mocked(api.getBugReports).mockImplementation(async ({ all }) => ({
            isAdmin: true,
            reports: all ? [
                {
                    id: 'rep-human',
                    namespace: 'default',
                    sourceHub: '37.1',
                    forwarding: null,
                    reporterId: 'u-lee',
                    reporterName: 'lee',
                    text: 'Support LaTeX rendering',
                    status: 'needs_human',
                    sessionId: null,
                    taskId: null,
                    screenshotCount: 0,
                    createdAt: 1,
                    updatedAt: 20,
                    triageClassification: 'feature_request'
                },
                {
                    id: 'rep-done',
                    namespace: 'default',
                    sourceHub: '37.1',
                    forwarding: null,
                    reporterId: 'u-zzh',
                    reporterName: 'zzh',
                    text: 'Old fixed bug',
                    status: 'deployed',
                    sessionId: null,
                    taskId: null,
                    screenshotCount: 0,
                    createdAt: 1,
                    updatedAt: 10
                }
            ] : []
        }))
        renderWithProviders(<ConsoleReportsPage />, { api })

        const kpis = await screen.findByTestId('console-reports-kpis')
        await waitFor(() => {
            expect(kpis).toHaveTextContent('Needs admin')
            expect(kpis).toHaveTextContent('1')
        })
        // Deep-linked report expands automatically; opening Details lets admin reply to reporter.
        fireEvent.click(await screen.findByRole('button', { name: 'Details' }))
        const replyInput = await screen.findByLabelText('Reply to reporter / Note')
        fireEvent.change(replyInput, { target: { value: 'Scheduled for this sprint' } })
        const saveButtons = screen.getAllByRole('button', { name: 'Save' })
        fireEvent.click(saveButtons[saveButtons.length - 1]!)
        await waitFor(() => {
            expect(api.addBugReportEvent).toHaveBeenCalledWith('rep-human', expect.objectContaining({
                workspaceUserId: 'u-pilot',
                note: 'Scheduled for this sprint'
            }))
        })

        // Filter to settled reports only.
        delete searchState.report
        fireEvent.click(screen.getByRole('tab', { name: /Settled/ }))
        expect(screen.queryByText('Support LaTeX rendering')).toBeNull()
        expect(screen.getByText('Old fixed bug')).toBeInTheDocument()
    })

    it('redirects non-admin deep links on ConsoleReportsPage to the sidebar detail drawer', async () => {
        setActiveWorkspaceUserId('u-lee')
        searchState.report = 'rep-lee'
        const api = makeApi({ isAdmin: false })
        renderWithProviders(<ConsoleReportsPage />, { api })

        await waitFor(() => {
            expect(navigate).toHaveBeenCalledWith({
                to: '/sessions',
                search: { report: 'rep-lee' },
                replace: true
            })
        })
    })

    it('counts attention goals on ConsoleLayout Dispatch tab badge without double-counting goal tasks', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const api = makeApi({ pilot: true, isAdmin: false })
        api.getTasks = vi.fn(async () => ({
            tasks: [
                {
                    id: 'lead-1',
                    namespace: 'default',
                    title: 'Goal lead',
                    column: 'review',
                    machineId: 'm1',
                    workdir: '/workspace/demo-app',
                    isolation: 'simple',
                    worktreeName: null,
                    baseRef: null,
                    branch: null,
                    worktreePath: null,
                    spawn: { flavor: CREATABLE_AGENT_FLAVORS[0] },
                    currentSessionId: 's-lead',
                    lastRunId: null,
                    lastRunStatus: 'succeeded',
                    lastError: null,
                    pullRequest: null,
                    archivedAt: null,
                    createdAt: 1,
                    updatedAt: 5000,
                    seq: 1
                }
            ],
            counts: {}
        })) as unknown as ApiClient['getTasks']
        api.getSessions = vi.fn(async () => ({
            sessions: [{
                id: 's-lead',
                active: true,
                thinking: false,
                pendingRequestsCount: 0,
                updatedAt: 5000
            }]
        })) as unknown as ApiClient['getSessions']
        api.getTaskGoals = vi.fn(async () => ({
            goals: [{
                id: 'goal-1',
                namespace: 'default',
                workspaceUserId: 'u-pilot',
                title: 'Demo goal',
                status: 'aligning',
                pauseReason: null,
                machineId: 'm1',
                workdir: '/workspace/demo-app',
                isolation: 'worktree',
                brief: null,
                briefConfirmedAt: null,
                pendingBrief: null,
                grantLevel: 2,
                leadTaskId: 'lead-1',
                taskIds: [],
                cardBudget: 12,
                wakesToday: 0,
                asks: [],
                createdAt: 1,
                updatedAt: 5000,
                doneAt: null
            }]
        })) as unknown as ApiClient['getTaskGoals']

        renderWithProviders(<ConsoleLayout />, { api })

        const dispatchTab = await screen.findByRole('button', { name: /Dispatch/ })
        await waitFor(() => {
            expect(dispatchTab).toHaveTextContent('Dispatch1')
        })
    })

    it('includes open proactive assistant proposals in ConsoleLayout Dispatch tab badge', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const api = makeApi({ pilot: true, isAdmin: false })
        api.getAssistantProposals = vi.fn(async () => ({
            proposals: [
                {
                    id: 'prop-open-1',
                    namespace: 'default',
                    workspaceUserId: 'u-pilot',
                    kind: 'batch_merge',
                    severity: 'attention',
                    title: 'Merge 2 green PRs',
                    summary: 'Ready to merge safely',
                    rationale: 'CI passed on both',
                    action: { type: 'batch_merge', taskIds: ['t-green'] },
                    dedupeKey: null,
                    status: 'open',
                    decisionNote: null,
                    executionResult: null,
                    sourceTrigger: 'event',
                    createdAt: Date.now() - 60_000,
                    updatedAt: Date.now() - 60_000,
                    decidedAt: null,
                    expiresAt: null
                },
                {
                    id: 'prop-done-1',
                    namespace: 'default',
                    workspaceUserId: 'u-pilot',
                    kind: 'gardener_fix',
                    severity: 'info',
                    title: 'Already executed',
                    summary: 'Done',
                    rationale: 'Done',
                    action: { type: 'gardener_fix', workdir: '/srv/dugong', title: 'Clean', prompt: 'Clean' },
                    dedupeKey: null,
                    status: 'executed',
                    decisionNote: null,
                    executionResult: { ok: true, summary: 'Created card' },
                    sourceTrigger: 'heartbeat',
                    createdAt: Date.now() - 120_000,
                    updatedAt: Date.now() - 120_000,
                    decidedAt: Date.now() - 110_000,
                    expiresAt: null
                }
            ]
        })) as unknown as ApiClient['getAssistantProposals']

        renderWithProviders(<ConsoleLayout />, { api })

        // 2 default inbox tasks (t-red, t-green) + 1 open proposal = 3
        const dispatchTab = await screen.findByRole('button', { name: /Dispatch/ })
        await waitFor(() => {
            expect(dispatchTab).toHaveTextContent('Dispatch3')
        })
    })

    it('renders Global Run Pulse (capacity, queued dequeue, decisions, stalled filter) in ConsoleDispatchPage', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const now = Date.now()
        const api = makeApi({ lowDisk: false })
        api.getTaskQueuePulse = vi.fn(async () => ({
            machines: [
                {
                    machineId: 'm1',
                    name: 'box-1',
                    online: true,
                    diskLow: true,
                    running: 2,
                    maxConcurrent: 4,
                    availableSlots: 2,
                    quotaDegradedFlavors: ['claude']
                }
            ],
            queued: [
                {
                    taskId: 't-queued',
                    title: 'Queued nightly build',
                    workdir: '/home/kzz/dugong',
                    position: 1,
                    queuedAt: now - 30_000,
                    reason: 'capacity_full',
                    machineId: 'm1'
                }
            ],
            totalRunning: 2,
            totalCapacity: 4,
            totalAvailableSlots: 2,
            totalQueued: 1
        })) as unknown as ApiClient['getTaskQueuePulse']
        api.dequeueTask = vi.fn(async () => ({ task: {} as never, dequeued: true })) as unknown as ApiClient['dequeueTask']
        api.getTasks = vi.fn(async () => ({
            tasks: [
                {
                    id: 't-quiet',
                    namespace: 'default',
                    title: 'Silent running agent',
                    column: 'running',
                    machineId: 'm1',
                    workdir: '/home/kzz/dugong',
                    isolation: 'worktree',
                    worktreeName: null,
                    baseRef: 'main',
                    branch: 'feat/quiet',
                    worktreePath: null,
                    spawn: { flavor: 'agy' },
                    currentSessionId: 's-quiet',
                    lastRunId: null,
                    lastRunStatus: 'running',
                    lastError: null,
                    pullRequest: null,
                    archivedAt: null,
                    createdAt: now - 3 * 60 * 60 * 1000,
                    updatedAt: now - 2 * 60 * 60 * 1000,
                    seq: 1
                },
                {
                    id: 't-quota',
                    namespace: 'default',
                    title: 'Quota exhausted task',
                    column: 'blocked',
                    machineId: 'm1',
                    workdir: '/home/kzz/dugong',
                    isolation: 'worktree',
                    worktreeName: null,
                    baseRef: 'main',
                    branch: 'feat/quota',
                    worktreePath: null,
                    spawn: { flavor: 'claude' },
                    currentSessionId: 's-quota',
                    lastRunId: null,
                    lastRunStatus: 'failed',
                    lastError: 'HTTP 429 rate limit exceeded: quota reached',
                    pullRequest: null,
                    archivedAt: null,
                    createdAt: now - 10_000,
                    updatedAt: now - 5_000,
                    seq: 2
                },
                {
                    id: 't-normal',
                    namespace: 'default',
                    title: 'Normal review task',
                    column: 'review',
                    machineId: 'm1',
                    workdir: '/home/kzz/dugong',
                    isolation: 'worktree',
                    worktreeName: null,
                    baseRef: 'main',
                    branch: 'feat/normal',
                    worktreePath: null,
                    spawn: { flavor: 'agy' },
                    currentSessionId: 's-normal',
                    lastRunId: null,
                    lastRunStatus: 'succeeded',
                    lastError: null,
                    pullRequest: null,
                    handoffSummary: { version: 1, evidenceCount: 1, questionCount: 0, decision: null, summary: 'Refactored config loader' },
                    archivedAt: null,
                    createdAt: now - 10_000,
                    updatedAt: now - 4_000,
                    seq: 3
                }
            ],
            counts: {}
        })) as unknown as ApiClient['getTasks']
        api.getSessions = vi.fn(async () => ({
            sessions: [
                {
                    id: 's-quiet',
                    active: true,
                    thinking: true,
                    activeAt: now - 2 * 60 * 60 * 1000,
                    updatedAt: now - 2 * 60 * 60 * 1000,
                    pendingRequestsCount: 0,
                    pendingRequestKinds: [],
                    pendingRequests: []
                }
            ]
        })) as unknown as ApiClient['getSessions']

        renderWithProviders(<ConsoleDispatchPage />, { api })

        const pulseBar = await screen.findByTestId('console-pulse-bar')
        await waitFor(() => {
            expect(within(pulseBar).getByTestId('pulse-running')).toHaveTextContent('2 / 4')
            expect(within(pulseBar).getByTestId('pulse-machine-m1')).toHaveTextContent('box-1')
            expect(within(pulseBar).getByTestId('pulse-machine-m1')).toHaveTextContent('2/4')
            expect(within(pulseBar).getByTestId('pulse-machine-m1')).toHaveTextContent('Low disk')
            expect(within(pulseBar).getByTestId('pulse-machine-m1')).toHaveTextContent('Quota degraded')
        })

        // Expand queued tasks and click Cancel queue -> calls api.dequeueTask
        fireEvent.click(within(pulseBar).getByTestId('pulse-queued-toggle'))
        const queuedList = await screen.findByTestId('pulse-queued-list')
        expect(queuedList).toHaveTextContent('#1')
        expect(queuedList).toHaveTextContent('Queued nightly build')
        expect(queuedList).toHaveTextContent('Capacity full')
        fireEvent.click(within(queuedList).getByTestId('pulse-dequeue-t-queued'))
        await waitFor(() => {
            expect(api.dequeueTask).toHaveBeenCalledWith('t-queued', { moveToBacklog: true })
        })

        // Stalled alerts count = 2 (1 silent running + 1 quota blocked); clicking filters inbox & expands working
        const stalledBtn = within(pulseBar).getByTestId('pulse-stalled')
        expect(stalledBtn).toHaveTextContent('2')
        fireEvent.click(stalledBtn)
        expect(await screen.findByTestId('stalled-filter-chip')).toBeInTheDocument()
        const waiting = screen.getByTestId('dispatch-waiting-section')
        expect(within(waiting).getByText('Quota exhausted task')).toBeInTheDocument()
        expect(within(waiting).queryByText('Normal review task')).toBeNull()
        const working = screen.getByTestId('dispatch-working-section')
        expect(within(working).getByRole('button', { name: 'Silent running agent' })).toBeInTheDocument()
    })

    it('approves and rejects proactive assistant proposals inline with structured feedback in ConsoleDispatchPage', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const now = Date.now()
        const api = makeApi({ lowDisk: false })
        api.getAssistantProposals = vi.fn(async () => ({
            proposals: [
                {
                    id: 'prop-1',
                    namespace: 'default',
                    workspaceUserId: 'u-pilot',
                    kind: 'batch_merge',
                    severity: 'urgent',
                    title: 'Merge ready PR batch',
                    summary: 'Merge 2 green PRs in dugong',
                    rationale: 'Both passed CI and cross-model review',
                    action: { type: 'batch_merge', taskIds: ['t-green'] },
                    dedupeKey: null,
                    status: 'open',
                    decisionNote: null,
                    executionResult: null,
                    sourceTrigger: 'event',
                    createdAt: now - 60_000,
                    updatedAt: now - 60_000,
                    decidedAt: null,
                    expiresAt: null
                },
                {
                    id: 'prop-2',
                    namespace: 'default',
                    workspaceUserId: 'u-pilot',
                    kind: 'recover_stalled',
                    severity: 'attention',
                    title: 'Restart stalled worker',
                    summary: 'Task silent for 75 minutes',
                    rationale: 'No tool output since 14:00',
                    action: { type: 'recover_stalled', taskId: 't-red', mode: 'restart' },
                    dedupeKey: null,
                    status: 'open',
                    decisionNote: null,
                    executionResult: null,
                    sourceTrigger: 'heartbeat',
                    createdAt: now - 30_000,
                    updatedAt: now - 30_000,
                    decidedAt: null,
                    expiresAt: null
                }
            ]
        })) as unknown as ApiClient['getAssistantProposals']
        api.approveAssistantProposal = vi.fn(async (id: string) => ({
            proposal: { id, status: 'executed' },
            result: { ok: true, summary: 'Safely merged 1 PR', details: ['PR #81 merged cleanly'] }
        })) as unknown as ApiClient['approveAssistantProposal']
        api.rejectAssistantProposal = vi.fn(async (id: string) => ({
            proposal: { id, status: 'rejected' }
        })) as unknown as ApiClient['rejectAssistantProposal']

        renderWithProviders(<ConsoleDispatchPage />, { api })

        const section = await screen.findByTestId('console-proposals-section')
        expect(within(section).getByText('Merge ready PR batch')).toBeInTheDocument()
        expect(within(section).getByText('Restart stalled worker')).toBeInTheDocument()

        // Approve proposal 1 -> structured execution feedback rendered
        fireEvent.click(within(section).getByTestId('console-proposal-approve-prop-1'))
        await waitFor(() => {
            expect(api.approveAssistantProposal).toHaveBeenCalledWith('prop-1')
        })
        const feedback = await screen.findByTestId('console-proposal-feedback')
        expect(feedback).toHaveTextContent('Safely merged 1 PR')
        expect(feedback).toHaveTextContent('PR #81 merged cleanly')

        // Reject proposal 2 with optional note
        fireEvent.click(within(section).getByTestId('console-proposal-reject-prop-2'))
        const noteInput = within(section).getByPlaceholderText('Rejection reason (optional)')
        fireEvent.change(noteInput, { target: { value: 'Waiting on manual check' } })
        fireEvent.click(within(section).getByTestId('console-proposal-reject-confirm-prop-2'))
        await waitFor(() => {
            expect(api.rejectAssistantProposal).toHaveBeenCalledWith('prop-2', 'Waiting on manual check')
        })
    })

    it('renders zero-drilldown inbox metadata, inline permission allow/deny, inline send-back, and serial safe batch merge', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const api = makeApi({ lowDisk: false })
        api.getTasks = vi.fn(async () => ({
            tasks: [
                {
                    id: 't-perm',
                    namespace: 'default',
                    title: 'Run database migration',
                    column: 'running',
                    machineId: 'm1',
                    workdir: '/home/kzz/dugong',
                    isolation: 'worktree',
                    worktreeName: null,
                    baseRef: 'main',
                    branch: 'feat/migrate',
                    worktreePath: null,
                    spawn: { flavor: 'claude' },
                    currentSessionId: 's-perm',
                    lastRunId: null,
                    lastRunStatus: 'running',
                    lastError: null,
                    pullRequest: null,
                    archivedAt: null,
                    createdAt: 1,
                    updatedAt: 300,
                    seq: 1
                },
                {
                    id: 't-review',
                    namespace: 'default',
                    title: 'Update billing copy',
                    column: 'review',
                    machineId: 'm1',
                    workdir: '/home/kzz/dugong',
                    isolation: 'worktree',
                    worktreeName: null,
                    baseRef: 'main',
                    branch: 'feat/copy',
                    worktreePath: null,
                    spawn: { flavor: 'agy' },
                    currentSessionId: 's-review',
                    lastRunId: null,
                    lastRunStatus: 'succeeded',
                    lastError: null,
                    pullRequest: null,
                    handoffSummary: {
                        version: 1,
                        evidenceCount: 3,
                        questionCount: 1,
                        decision: null,
                        summary: 'Rewrote onboarding copy and added regression tests'
                    },
                    autoReviewSummary: { headSha: 'aaa', outcome: 'ok', majors: 2, minors: 1, pending: false },
                    archivedAt: null,
                    createdAt: 1,
                    updatedAt: 250,
                    seq: 2
                },
                {
                    id: 't-merge-1',
                    namespace: 'default',
                    title: 'Green PR Alpha',
                    column: 'review',
                    machineId: 'm1',
                    workdir: '/home/kzz/dugong',
                    isolation: 'worktree',
                    worktreeName: null,
                    baseRef: 'main',
                    branch: 'feat/alpha',
                    worktreePath: null,
                    spawn: { flavor: 'agy' },
                    currentSessionId: 's-alpha',
                    lastRunId: null,
                    lastRunStatus: 'succeeded',
                    lastError: null,
                    pullRequest: {
                        url: 'https://github.com/ykz9527/dugong/pull/101',
                        number: 101,
                        state: 'open',
                        title: 'Add Alpha helper',
                        headBranch: 'feat/alpha',
                        baseBranch: 'main',
                        isDraft: false,
                        mergeable: true,
                        checks: 'passing',
                        mergeState: 'clean',
                        checkedAt: 1
                    },
                    handoffSummary: { version: 1, evidenceCount: 2, questionCount: 0, decision: null, summary: 'Added Alpha helper' },
                    autoReviewSummary: { headSha: 'bbb', outcome: 'ok', majors: 0, minors: 0, pending: false },
                    archivedAt: null,
                    createdAt: 1,
                    updatedAt: 200,
                    seq: 3
                },
                {
                    id: 't-merge-2',
                    namespace: 'default',
                    title: 'Green PR Beta',
                    column: 'review',
                    machineId: 'm1',
                    workdir: '/home/kzz/dugong',
                    isolation: 'worktree',
                    worktreeName: null,
                    baseRef: 'main',
                    branch: 'feat/beta',
                    worktreePath: null,
                    spawn: { flavor: 'agy' },
                    currentSessionId: 's-beta',
                    lastRunId: null,
                    lastRunStatus: 'succeeded',
                    lastError: null,
                    pullRequest: {
                        url: 'https://github.com/ykz9527/dugong/pull/102',
                        number: 102,
                        state: 'open',
                        title: 'Add Beta helper',
                        headBranch: 'feat/beta',
                        baseBranch: 'main',
                        isDraft: false,
                        mergeable: true,
                        checks: 'passing',
                        mergeState: 'clean',
                        checkedAt: 1
                    },
                    handoffSummary: { version: 1, evidenceCount: 1, questionCount: 0, decision: null },
                    autoReviewSummary: { headSha: 'ccc', outcome: 'ok', majors: 0, minors: 0, pending: false },
                    archivedAt: null,
                    createdAt: 1,
                    updatedAt: 180,
                    seq: 4
                }
            ],
            counts: {}
        })) as unknown as ApiClient['getTasks']
        api.getSessions = vi.fn(async () => ({
            sessions: [
                {
                    id: 's-perm',
                    active: true,
                    thinking: false,
                    activeAt: 300,
                    updatedAt: 300,
                    pendingRequestsCount: 2,
                    pendingRequestKinds: ['permission'],
                    pendingRequests: [
                        { id: 'req-1', kind: 'permission', tool: 'Bash', since: 290 },
                        { id: 'req-2', kind: 'permission', tool: 'Write', since: 295 }
                    ]
                }
            ]
        })) as unknown as ApiClient['getSessions']
        api.getSession = vi.fn(async (sessionId: string) => ({
            session: {
                id: sessionId,
                active: true,
                thinking: false,
                agentState: {
                    requests: {
                        'req-1': { tool: 'Bash', arguments: { command: 'bun run migrate' }, createdAt: 290 },
                        'req-2': { tool: 'Write', arguments: { file_path: 'src/schema.sql' }, createdAt: 295 }
                    }
                }
            }
        })) as unknown as ApiClient['getSession']
        api.approvePermission = vi.fn(async () => {}) as unknown as ApiClient['approvePermission']
        api.denyPermission = vi.fn(async () => {}) as unknown as ApiClient['denyPermission']
        api.rejectTaskHandoff = vi.fn(async () => ({
            task: {} as never,
            handoff: null,
            autoSavedMemory: { id: 'm-1', name: 'Copy tone', description: 'Keep concise', scope: 'repo' as const }
        })) as unknown as ApiClient['rejectTaskHandoff']
        api.batchMergeTasks = vi.fn(async () => ({
            results: [
                { taskId: 't-merge-1', prNumber: 101, status: 'merged' as const, message: 'Merged PR #101' },
                { taskId: 't-merge-2', prNumber: 102, status: 'conflict_requeued' as const, message: 'Rebased conflict sent back to agent' }
            ],
            summary: { total: 2, merged: 1, conflictRequeued: 1, skipped: 0, failed: 0 }
        })) as unknown as ApiClient['batchMergeTasks']

        renderWithProviders(<ConsoleDispatchPage />, { api })

        // Zero-drilldown metadata: change summary, evidence, questions, auto-review verdicts
        expect(await screen.findByTestId('inbox-summary-t-review')).toHaveTextContent('Rewrote onboarding copy and added regression tests')
        expect(screen.getByTestId('inbox-evidence-t-review')).toHaveTextContent('3 evidence')
        expect(screen.getByTestId('inbox-questions-t-review')).toHaveTextContent('1 open question(s)')
        expect(screen.getByTestId('inbox-autoreview-t-review')).toHaveTextContent('Auto-review: 2 major')
        expect(screen.getByTestId('inbox-autoreview-t-merge-1')).toHaveTextContent('Auto-review passed · 0 major')
        // Fallback to PR title when handoffSummary.summary is absent
        expect(screen.getByTestId('inbox-summary-t-merge-2')).toHaveTextContent('Add Beta helper')

        // Inline permission approval & denial without entering session
        const permStrip = await screen.findByTestId('inbox-permissions-s-perm')
        await waitFor(() => {
            expect(permStrip).toHaveTextContent('bun run migrate')
            expect(permStrip).toHaveTextContent('src/schema.sql')
        })
        fireEvent.click(within(permStrip).getByTestId('inbox-permission-approve-req-1'))
        await waitFor(() => {
            expect(api.approvePermission).toHaveBeenCalledWith('s-perm', 'req-1')
        })
        fireEvent.click(within(permStrip).getByTestId('inbox-permission-deny-req-2'))
        await waitFor(() => {
            expect(api.denyPermission).toHaveBeenCalledWith('s-perm', 'req-2')
        })

        // Inline send-back on review task
        fireEvent.click(screen.getByTestId('inbox-reject-trigger-t-review'))
        const rejectForm = screen.getByTestId('inbox-reject-form-t-review')
        fireEvent.change(within(rejectForm).getByPlaceholderText('Write a brief reason to send back'), {
            target: { value: 'Keep headlines under 40 chars' }
        })
        fireEvent.click(within(rejectForm).getByTestId('inbox-reject-submit-t-review'))
        await waitFor(() => {
            expect(api.rejectTaskHandoff).toHaveBeenCalledWith('t-review', 'Keep headlines under 40 chars')
        })
        expect(await screen.findByTestId('inbox-reject-notice')).toHaveTextContent('saved feedback to repo memory')

        // Select all low-risk PRs and run serial safe batch merge via POST /api/tasks/batch-merge
        fireEvent.click(screen.getByTestId('inbox-select-all-merge'))
        fireEvent.click(screen.getByTestId('inbox-batch-merge-btn'))
        await waitFor(() => {
            expect(api.batchMergeTasks).toHaveBeenCalledWith({
                taskIds: ['t-merge-1', 't-merge-2'],
                method: 'squash'
            })
        })
        expect(api.mergeTaskPullRequest).not.toHaveBeenCalled()

        const batchBanner = await screen.findByTestId('console-batch-merge-result')
        expect(batchBanner).toHaveTextContent('Safely merged 1')
        expect(batchBanner).toHaveTextContent('Conflict auto-requeued to agent 1')
        const conflictRow = within(batchBanner).getByTestId('batch-merge-conflict-t-merge-2')
        expect(conflictRow).toHaveTextContent('Green PR Beta')
        expect(conflictRow).toHaveTextContent('PR #102')
        // Clicking the conflict-requeued task opens it in place / directly
        fireEvent.click(within(conflictRow).getByRole('button', { name: 'Green PR Beta' }))
        expect(navigate).toHaveBeenCalledWith(expect.objectContaining({
            to: '/console',
            search: { open: 's-beta' }
        }))
    })
})
