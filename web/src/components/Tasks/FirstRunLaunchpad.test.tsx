import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { CREATABLE_AGENT_FLAVORS, type Machine, type TaskSummary, type WorkspaceUser, type WorkspaceUserPreferences } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { AppContextProvider } from '@/lib/app-context'
import { I18nProvider } from '@/lib/i18n-context'
import { FirstRunLaunchpad, resolveAutoWorkdir } from './FirstRunLaunchpad'

const mocks = vi.hoisted(() => ({
    navigate: vi.fn(),
    activeUserId: null as string | null,
}))

vi.mock('@tanstack/react-router', () => ({
    useNavigate: () => mocks.navigate,
}))

vi.mock('@/lib/activeWorkspaceUser', () => ({
    getActiveWorkspaceUserId: () => mocks.activeUserId,
    useActiveWorkspaceUserId: () => mocks.activeUserId,
}))

afterEach(() => {
    cleanup()
})

beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    mocks.activeUserId = 'u-1'
})

function makeMachine(overrides: Partial<Machine> & { id: string }): Machine {
    return {
        namespace: 'default',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: true,
        activeAt: 1,
        metadataVersion: 1,
        metadata: {
            host: overrides.id,
            platform: 'linux',
            happyCliVersion: '1.0.0',
            homeDir: '/home/dev',
            workspaceRoots: ['/workspace']
        },
        ...overrides
    } as Machine
}

function makeTask(overrides: Partial<TaskSummary> & { id: string }): TaskSummary {
    return {
        title: 'Existing task',
        column: 'running',
        workdir: '/workspace/app',
        isolation: 'simple',
        machineId: 'm-1',
        currentSessionId: 'sess-existing',
        archivedAt: null,
        createdAt: 1000,
        updatedAt: 2000,
        ...overrides
    } as TaskSummary
}

function renderLaunchpad(options: {
    tasks?: TaskSummary[]
    machines?: Machine[]
    workspaceUsers?: WorkspaceUser[]
    preferences?: WorkspaceUserPreferences | null
    pathExists?: Record<string, boolean>
    createTaskResult?: unknown
} = {}) {
    const createTask = vi.fn().mockResolvedValue(options.createTaskResult ?? {
        task: { id: 'task-1', currentSessionId: 'sess-new' },
        start: { outcome: 'started', runId: 'run-1', sessionId: 'sess-new' }
    })
    const updateWorkspaceUser = vi.fn().mockResolvedValue({
        workspaceUser: {
            id: 'u-1',
            namespace: 'default',
            name: 'Alice',
            paths: ['/workspace/new'],
            createdAt: 1,
            updatedAt: 2
        }
    })
    const updateWorkspaceUserPreferences = vi.fn().mockResolvedValue({
        preferences: options.preferences ?? {}
    })
    const checkMachinePathsExists = vi.fn(async (_machineId: string, paths: string[]) => ({
        exists: Object.fromEntries(paths.map((p) => [p, options.pathExists?.[p] ?? true]))
    }))

    const api = {
        getTasks: vi.fn().mockResolvedValue({ tasks: options.tasks ?? [], counts: {} }),
        getSessions: vi.fn().mockResolvedValue({ sessions: [] }),
        getMachines: vi.fn().mockResolvedValue({ machines: options.machines ?? [], offline: [] }),
        getWorkspaceUsers: vi.fn().mockResolvedValue({
            workspaceUsers: options.workspaceUsers ?? [{
                id: 'u-1',
                namespace: 'default',
                name: 'Alice',
                paths: ['/workspace/solo'],
                pilot: false,
                createdAt: 1,
                updatedAt: 1
            }]
        }),
        getWorkspaceUserPreferences: vi.fn().mockResolvedValue({
            preferences: options.preferences ?? {}
        }),
        updateWorkspaceUser,
        updateWorkspaceUserPreferences,
        checkMachinePathsExists,
        createTask,
    } as unknown as ApiClient

    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } }
    })

    render(
        <QueryClientProvider client={queryClient}>
            <AppContextProvider value={{ api, token: 't', baseUrl: 'http://127.0.0.1:3006' }}>
                <I18nProvider>
                    <FirstRunLaunchpad />
                </I18nProvider>
            </AppContextProvider>
        </QueryClientProvider>
    )

    return {
        api,
        createTask,
        updateWorkspaceUser,
        updateWorkspaceUserPreferences,
        checkMachinePathsExists
    }
}

describe('resolveAutoWorkdir', () => {
    it('follows priority: lastWorkdir -> single userPath -> recentWorkdirs -> sole machineRoot', () => {
        expect(resolveAutoWorkdir({
            lastWorkdir: '/last',
            userPaths: ['/only-owned'],
            recentWorkdirs: ['/recent'],
            machineRoots: ['/root']
        })).toBe('/last')

        expect(resolveAutoWorkdir({
            lastWorkdir: '',
            userPaths: ['/only-owned'],
            recentWorkdirs: ['/recent'],
            machineRoots: ['/root']
        })).toBe('/only-owned')

        expect(resolveAutoWorkdir({
            lastWorkdir: '',
            userPaths: ['/owned-a', '/owned-b'],
            recentWorkdirs: ['/recent'],
            machineRoots: ['/root']
        })).toBe('/recent')

        expect(resolveAutoWorkdir({
            lastWorkdir: '',
            userPaths: ['/owned-a', '/owned-b'],
            recentWorkdirs: [],
            machineRoots: ['/sole-root']
        })).toBe('/sole-root')

        expect(resolveAutoWorkdir({
            lastWorkdir: '',
            userPaths: [],
            recentWorkdirs: [],
            machineRoots: ['/root-a', '/root-b']
        })).toBe('')
    })
})

describe('FirstRunLaunchpad', () => {
    it('auto-selects sole user path, creates & starts on Enter, updates preferences, and navigates to the new session', async () => {
        const machine = makeMachine({ id: 'm-fast', metadata: { host: 'fast', platform: 'linux', happyCliVersion: '1.0.0', workspaceRoots: ['/workspace'] } })
        const { createTask, updateWorkspaceUserPreferences } = renderLaunchpad({
            tasks: [],
            machines: [machine],
            workspaceUsers: [{
                id: 'u-1',
                namespace: 'default',
                name: 'Alice',
                paths: ['/workspace/solo'],
                pilot: false,
                createdAt: 1,
                updatedAt: 1
            }],
            pathExists: {
                '/workspace/solo': true,
                '/workspace/solo/.git': true
            }
        })

        const workdirInput = await screen.findByLabelText('Project folder') as HTMLInputElement
        await waitFor(() => {
            expect(workdirInput.value).toBe('/workspace/solo')
        })

        const textarea = screen.getByLabelText('What do you need?')
        fireEvent.change(textarea, { target: { value: 'Fix the failing unit test' } })

        // Shift+Enter inserts a newline instead of submitting.
        fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true })
        expect(createTask).not.toHaveBeenCalled()

        // Plain Enter submits and starts immediately.
        fireEvent.keyDown(textarea, { key: 'Enter' })

        await waitFor(() => {
            expect(createTask).toHaveBeenCalledWith(expect.objectContaining({
                prompt: 'Fix the failing unit test',
                workdir: '/workspace/solo',
                machineId: 'm-fast',
                start: true,
                spawn: expect.objectContaining({ flavor: CREATABLE_AGENT_FLAVORS[0] })
            }))
        })

        await waitFor(() => {
            expect(mocks.navigate).toHaveBeenCalledWith(expect.objectContaining({
                to: '/sessions/$sessionId',
                params: { sessionId: 'sess-new' }
            }))
        })

        expect(updateWorkspaceUserPreferences).toHaveBeenCalledWith(
            'u-1',
            expect.objectContaining({ lastWorkdir: '/workspace/solo', lastFlavor: CREATABLE_AGENT_FLAVORS[0] })
        )
    })

    it('binds an unowned project folder and submits on Cmd+Enter', async () => {
        const machine = makeMachine({ id: 'm-1', metadata: { host: 'box', platform: 'linux', happyCliVersion: '1.0.0', workspaceRoots: ['/workspace/root-only'] } })
        const { createTask, updateWorkspaceUser } = renderLaunchpad({
            tasks: [],
            machines: [machine],
            workspaceUsers: [{
                id: 'u-1',
                namespace: 'default',
                name: 'Alice',
                paths: [],
                pilot: false,
                createdAt: 1,
                updatedAt: 1
            }],
            pathExists: { '/workspace/root-only/.git': false }
        })

        const workdirInput = await screen.findByLabelText('Project folder') as HTMLInputElement
        await waitFor(() => {
            expect(workdirInput.value).toBe('/workspace/root-only')
        })

        const textarea = screen.getByLabelText('What do you need?')
        fireEvent.change(textarea, { target: { value: 'Summarize the docs folder' } })
        fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true })

        await waitFor(() => {
            expect(updateWorkspaceUser).toHaveBeenCalledWith('u-1', { paths: ['/workspace/root-only'] })
            expect(createTask).toHaveBeenCalledWith(expect.objectContaining({
                prompt: 'Summarize the docs folder',
                workdir: '/workspace/root-only',
                isolation: 'simple',
                start: true
            }))
        })
    })

    it('shows offline guidance and saves as to-do when no machine is online', async () => {
        const { createTask } = renderLaunchpad({
            tasks: [],
            machines: [],
            preferences: { lastWorkdir: '/workspace/offline-proj', recentWorkdirs: ['/workspace/offline-proj'] },
            createTaskResult: {
                task: { id: 'task-todo', currentSessionId: null }
            }
        })

        expect(await screen.findByText(/No online device right now/i)).toBeInTheDocument()
        const workdirInput = screen.getByLabelText('Project folder') as HTMLInputElement
        await waitFor(() => {
            expect(workdirInput.value).toBe('/workspace/offline-proj')
        })

        fireEvent.change(screen.getByLabelText('What do you need?'), { target: { value: 'Clean up old logs' } })
        fireEvent.click(screen.getByRole('button', { name: 'Save as to-do' }))

        await waitFor(() => {
            expect(createTask).toHaveBeenCalledWith(expect.objectContaining({
                prompt: 'Clean up old logs',
                workdir: '/workspace/offline-proj',
                start: false
            }))
        })
        expect(mocks.navigate).not.toHaveBeenCalled()
        expect(await screen.findByText(/Saved as a to-do/i)).toBeInTheDocument()
    })

    it('renders a calm welcome guide instead of a blank screen when tasks already exist', async () => {
        renderLaunchpad({
            tasks: [
                makeTask({ id: 't-1', column: 'review' }),
                makeTask({ id: 't-2', column: 'running' })
            ],
            machines: [makeMachine({ id: 'm-1' })]
        })

        expect(await screen.findByTestId('launchpad-welcome')).toBeInTheDocument()
        expect(screen.getByText('Pick a task to continue')).toBeInTheDocument()
        expect(screen.getByText('1 task(s) waiting for you')).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Start a new task' }))
        expect(await screen.findByTestId('first-run-launchpad')).toBeInTheDocument()
    })

    it('keeps auto-filled workdir when machines resolve before workspaceUsers for the same sole path', async () => {
        let resolveUsers!: (value: { workspaceUsers: WorkspaceUser[] }) => void
        const usersPromise = new Promise<{ workspaceUsers: WorkspaceUser[] }>((resolve) => {
            resolveUsers = resolve
        })
        const machine = makeMachine({
            id: 'm-1',
            metadata: { host: 'box', platform: 'linux', happyCliVersion: '1.0.0', workspaceRoots: ['/workspace/demo-app'] }
        })
        const api = {
            getTasks: vi.fn().mockResolvedValue({ tasks: [], counts: {} }),
            getSessions: vi.fn().mockResolvedValue({ sessions: [] }),
            getMachines: vi.fn().mockResolvedValue({ machines: [machine], offline: [] }),
            getWorkspaceUsers: vi.fn(() => usersPromise),
            getWorkspaceUserPreferences: vi.fn().mockResolvedValue({ preferences: {} }),
            updateWorkspaceUser: vi.fn(),
            updateWorkspaceUserPreferences: vi.fn(),
            checkMachinePathsExists: vi.fn(async (_machineId: string, paths: string[]) => ({
                exists: Object.fromEntries(paths.map((p) => [p, true]))
            })),
            createTask: vi.fn()
        } as unknown as ApiClient

        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })

        render(
            <QueryClientProvider client={queryClient}>
                <AppContextProvider value={{ api, token: 't', baseUrl: 'http://127.0.0.1:3006' }}>
                    <I18nProvider>
                        <FirstRunLaunchpad />
                    </I18nProvider>
                </AppContextProvider>
            </QueryClientProvider>
        )

        const workdirInput = await screen.findByLabelText('Project folder') as HTMLInputElement
        // Let getMachines settle before workspaceUsers resolves.
        await new Promise((r) => setTimeout(r, 20))

        resolveUsers({
            workspaceUsers: [{
                id: 'u-1',
                namespace: 'default',
                name: 'Alice',
                paths: ['/workspace/demo-app'],
                pilot: false,
                createdAt: 1,
                updatedAt: 1
            }]
        })

        await waitFor(() => {
            expect(workdirInput.value).toBe('/workspace/demo-app')
        })
    })

    it('includes attention goals in the welcome attention summary without double-counting goal lead cards', async () => {
        const api = {
            getTasks: vi.fn().mockResolvedValue({
                tasks: [
                    makeTask({ id: 'lead-1', column: 'review', workdir: '/workspace/demo-app', currentSessionId: 'sess-lead' })
                ],
                counts: {}
            }),
            getSessions: vi.fn().mockResolvedValue({
                sessions: [{
                    id: 'sess-lead',
                    active: true,
                    thinking: false,
                    pendingRequestsCount: 1,
                    updatedAt: 5000
                }]
            }),
            getMachines: vi.fn().mockResolvedValue({ machines: [], offline: [] }),
            getWorkspaceUsers: vi.fn().mockResolvedValue({
                workspaceUsers: [{
                    id: 'u-1',
                    namespace: 'default',
                    name: 'Alice',
                    paths: ['/workspace/demo-app'],
                    pilot: true,
                    createdAt: 1,
                    updatedAt: 1
                }]
            }),
            getWorkspaceUserPreferences: vi.fn().mockResolvedValue({ preferences: {} }),
            getTaskGoals: vi.fn().mockResolvedValue({
                goals: [{
                    id: 'goal-1',
                    namespace: 'default',
                    workspaceUserId: 'u-1',
                    title: 'Demo goal',
                    status: 'active',
                    pauseReason: null,
                    machineId: 'm-1',
                    workdir: '/workspace/demo-app',
                    isolation: 'worktree',
                    brief: { goal: 'g', accept: 'a', dont: 'd' },
                    briefConfirmedAt: 1,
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
            })
        } as unknown as ApiClient

        render(
            <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
                <AppContextProvider value={{ api, token: 't', baseUrl: 'http://127.0.0.1:3006' }}>
                    <I18nProvider>
                        <FirstRunLaunchpad />
                    </I18nProvider>
                </AppContextProvider>
            </QueryClientProvider>
        )

        const welcome = await screen.findByTestId('launchpad-welcome')
        await waitFor(() => {
            expect(welcome.textContent).toContain('1 task(s) waiting for you')
        })
    })
})
