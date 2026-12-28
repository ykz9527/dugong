import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Task, WorkspaceUserPreferences } from '@hapi/protocol'
import { ApiError, type ApiClient } from '@/api/client'
import { setActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import { AppContextProvider } from '@/lib/app-context'
import { I18nProvider } from '@/lib/i18n-context'
import { useNewTaskDialog } from './useNewTaskDialog'

// The composer's adopt picker links to sessions; a full router is more
// machinery than these assertions need.
vi.mock('@tanstack/react-router', () => ({
    Link: ({ children, ...rest }: { children: React.ReactNode }) => <a {...rest}>{children}</a>,
    useNavigate: () => () => undefined
}))

afterEach(() => {
    cleanup()
    localStorage.clear()
    vi.restoreAllMocks()
    setActiveWorkspaceUserId(null)
})

function makeApi(tasks: Task[], overrides: Partial<Record<keyof ApiClient, unknown>> = {}): ApiClient {
    return {
        getTasks: vi.fn(async () => ({
            tasks,
            counts: tasks.reduce<Record<string, number>>((acc, task) => {
                acc[task.column] = (acc[task.column] ?? 0) + 1
                return acc
            }, {})
        })),
        getSessions: vi.fn(async () => ({ sessions: [] })),
        getWorkspaceUsers: vi.fn(async () => ({ workspaceUsers: [] })),
        getWorkspaceUserPreferences: vi.fn(async (id: string) => ({
            workspaceUserId: id,
            preferences: {} as WorkspaceUserPreferences,
            updatedAt: 0
        })),
        updateWorkspaceUserPreferences: vi.fn(async (id: string, patch: WorkspaceUserPreferences) => ({
            workspaceUserId: id,
            preferences: patch,
            updatedAt: Date.now()
        })),
        getMachines: vi.fn(async () => ({
            machines: [{
                id: 'box-1',
                active: true,
                metadata: { displayName: 'Workstation', workspaceRoots: ['/srv'], homeDir: '/home/dev' }
            }]
        })),
        listMachineDirectory: vi.fn(async (_machineId: string, path: string) => ({
            success: true,
            entries: path === '/srv'
                ? [
                    { name: 'repo', type: 'directory' as const, isGitRepo: true },
                    { name: 'notes', type: 'directory' as const, isGitRepo: false },
                    { name: 'README.md', type: 'file' as const }
                ]
                : []
        })),
        checkMachinePathsExists: vi.fn(async (_machineId: string, paths: string[]) => ({
            exists: Object.fromEntries(paths.map((path) => [path, true]))
        })),
        createMachineDirectory: vi.fn(async (_machineId: string, path: string) => ({ success: true, path })),
        updateWorkspaceUser: vi.fn(async (id: string, patch: { paths?: string[] }) => ({
            workspaceUser: { id, namespace: 'default', name: 'kzz', paths: patch.paths ?? [], createdAt: 0, updatedAt: 0 }
        })),
        moveTask: vi.fn(async () => ({ task: tasks[0] })),
        createTask: vi.fn(async () => ({ task: tasks[0] })),
        startTask: vi.fn(async () => ({ task: tasks[0], runId: 'run-1', sessionId: 'sess-1' })),
        cancelTask: vi.fn(async () => ({ task: tasks[0] })),
        archiveTask: vi.fn(async () => ({ task: tasks[0] })),
        openTaskPullRequest: vi.fn(async () => ({ task: tasks[0], pullRequest: null })),
        refreshTaskPullRequest: vi.fn(async () => ({ task: tasks[0], pullRequest: null })),
        deleteTask: vi.fn(async () => ({ deleted: true, worktree: { outcome: 'skipped', reason: 'no-worktree' } })),
        ...overrides
    } as unknown as ApiClient
}

function Composer(props: { api: ApiClient }) {
    const newTask = useNewTaskDialog(props.api)
    return (
        <>
            <button type="button" onClick={() => newTask.open()}>New task</button>
            {newTask.dialog}
        </>
    )
}

function renderComposer(api: ApiClient) {
    return render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AppContextProvider value={{ api, token: 't', baseUrl: 'http://localhost' }}>
                <I18nProvider>
                    <Composer api={api} />
                </I18nProvider>
            </AppContextProvider>
        </QueryClientProvider>
    )
}

/** Open the composer and walk the directory picker to `/srv/repo`. */
async function composeWithDirectory(prompt: string) {
    fireEvent.click(screen.getByRole('button', { name: 'New task' }))
    fireEvent.change(screen.getByPlaceholderText('What should the agent do?'), { target: { value: prompt } })
    await waitFor(() =>
        expect((screen.getByRole('button', { name: 'Browse…' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'Browse…' }))
    await screen.findByRole('button', { name: /repo/ })
    fireEvent.click(screen.getByRole('button', { name: /^repo/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Use this directory' }))
}

function openMoreOptions() {
    const toggle = screen.getByTestId('new-task-more-options')
    if (toggle.getAttribute('aria-expanded') !== 'true') {
        fireEvent.click(toggle)
    }
}

describe('New task composer', () => {
    it('creates and starts immediately by default (with auto machine) and offers Save to backlog', async () => {
        const api = makeApi([])
        renderComposer(api)

        await composeWithDirectory('Rewrite the tokenizer')
        // Summary strip shows auto machine, agent, auto isolation, and permission; advanced options stay folded.
        expect(screen.getByTestId('new-task-summary').textContent).toContain('Workstation (auto)')
        expect(screen.queryByTestId('new-task-advanced')).toBeNull()

        fireEvent.click(screen.getByRole('button', { name: 'Create & start' }))

        await waitFor(() => expect(api.createTask).toHaveBeenCalledWith(expect.objectContaining({
            prompt: 'Rewrite the tokenizer',
            workdir: '/srv/repo',
            isolation: 'simple',
            spawn: { flavor: 'claude', permissionMode: 'auto' },
            machineId: undefined,
            start: true
        })))

        // Secondary action saves directly to backlog without starting.
        await composeWithDirectory('Backlog item')
        fireEvent.click(screen.getByRole('button', { name: 'Save to backlog' }))

        await waitFor(() => expect(api.createTask).toHaveBeenCalledWith(expect.objectContaining({
            prompt: 'Backlog item',
            workdir: '/srv/repo',
            start: false
        })))
    })

    it('submits immediately on Cmd/Ctrl + Enter inside the prompt box', async () => {
        const api = makeApi([])
        renderComposer(api)

        await composeWithDirectory('Ship keyboard submit')
        fireEvent.keyDown(screen.getByPlaceholderText('What should the agent do?'), {
            key: 'Enter',
            ctrlKey: true
        })

        await waitFor(() => expect(api.createTask).toHaveBeenCalledWith(expect.objectContaining({
            prompt: 'Ship keyboard submit',
            workdir: '/srv/repo',
            start: true
        })))
    })

    it('prefills last workdir, recent project quick pills, flavor, and goal preferences from server and persists updates asynchronously', async () => {
        setActiveWorkspaceUserId('u1')
        const api = makeApi([], {
            getWorkspaceUsers: vi.fn(async () => ({
                workspaceUsers: [{ id: 'u1', namespace: 'default', name: 'kzz', paths: ['/srv'], pilot: true, createdAt: 0, updatedAt: 0 }]
            })),
            getWorkspaceUserPreferences: vi.fn(async () => ({
                workspaceUserId: 'u1',
                preferences: {
                    lastWorkdir: '/srv/repo',
                    recentWorkdirs: ['/srv/repo', '/srv/notes'],
                    lastFlavor: 'codex',
                    lastGoalFlavor: 'agy',
                    lastGoalModel: 'gemini-4-neon-xhigh'
                },
                updatedAt: 100
            }))
        })
        renderComposer(api)

        fireEvent.click(screen.getByRole('button', { name: 'New task' }))
        // Prefilled from preferences without touching the directory picker.
        await waitFor(() => expect(screen.getByRole('status').textContent).toBe('/srv/repo'))
        expect(screen.getByTestId('new-task-summary').textContent).toContain('Codex')

        // One-click recent project pill switches workdir immediately.
        fireEvent.click(screen.getByRole('button', { name: 'notes' }))
        expect(screen.getByRole('status').textContent).toBe('/srv/notes')

        fireEvent.change(screen.getByPlaceholderText('What should the agent do?'), { target: { value: 'Run nightly check' } })
        fireEvent.click(screen.getByRole('button', { name: 'Create & start' }))

        await waitFor(() => expect(api.createTask).toHaveBeenCalledWith(expect.objectContaining({
            prompt: 'Run nightly check',
            workdir: '/srv/notes',
            spawn: { flavor: 'codex', permissionMode: 'auto' },
            machineId: undefined,
            start: true
        })))

        // Preference PATCH saves latest workdir/recent/flavor, and omits lastMachineId because machine stayed Auto.
        await waitFor(() => expect(api.updateWorkspaceUserPreferences).toHaveBeenCalledWith('u1', {
            lastWorkdir: '/srv/notes',
            recentWorkdirs: ['/srv/notes', '/srv/repo'],
            lastFlavor: 'codex'
        }))
    })

    it('auto-selects best online machine across multiple machines and only persists lastMachineId when explicitly changed', async () => {
        setActiveWorkspaceUserId('u1')
        const gib = 1024 ** 3
        const api = makeApi([], {
            getWorkspaceUsers: vi.fn(async () => ({
                workspaceUsers: [{ id: 'u1', namespace: 'default', name: 'kzz', paths: ['/srv'], pilot: false, createdAt: 0, updatedAt: 0 }]
            })),
            getWorkspaceUserPreferences: vi.fn(async () => ({
                workspaceUserId: 'u1',
                preferences: { lastWorkdir: '/srv/repo', recentWorkdirs: ['/srv/repo'] },
                updatedAt: 100
            })),
            getMachines: vi.fn(async () => ({
                machines: [
                    {
                        id: 'box-1',
                        active: true,
                        metadata: { displayName: '37.1', workspaceRoots: ['/srv'] },
                        health: { collectedAt: 1, diskFreeBytes: 250 * gib, diskTotalBytes: 600 * gib, diskMinFreeBytes: 10 * gib }
                    },
                    {
                        id: 'box-2',
                        active: true,
                        metadata: { displayName: '37.2', workspaceRoots: ['/srv'] },
                        health: { collectedAt: 1, diskFreeBytes: 250 * gib, diskTotalBytes: 600 * gib, diskMinFreeBytes: 10 * gib }
                    }
                ]
            })),
            checkMachinePathsExists: vi.fn(async (machineId: string, paths: string[]) => ({
                exists: Object.fromEntries(paths.map((p) => [p, machineId === 'box-2']))
            }))
        })
        renderComposer(api)

        fireEvent.click(await screen.findByRole('button', { name: 'New task' }))
        // Auto mode probes both machines and live-displays 37.2 (auto) because /srv/repo exists on box-2.
        await waitFor(() => expect(screen.getByTestId('new-task-summary').textContent).toContain('37.2 (auto)'))
        // Browse is usable immediately without manually picking a machine first.
        await waitFor(() =>
            expect((screen.getByRole('button', { name: 'Browse…' }) as HTMLButtonElement).disabled).toBe(false)
        )

        // Expand More options and explicitly pin box-2.
        openMoreOptions()
        expect((screen.getByLabelText('Machine') as HTMLSelectElement).value).toBe('')
        fireEvent.change(screen.getByLabelText('Machine'), { target: { value: 'box-2' } })
        expect(screen.getByTestId('new-task-summary').textContent).not.toContain('(auto)')
        expect(screen.getByTestId('new-task-summary').textContent).toContain('37.2')

        fireEvent.change(screen.getByPlaceholderText('What should the agent do?'), { target: { value: 'Pin machine test' } })
        fireEvent.click(screen.getByRole('button', { name: 'Create & start' }))

        await waitFor(() => expect(api.createTask).toHaveBeenCalledWith(expect.objectContaining({
            machineId: 'box-2',
            start: true
        })))
        await waitFor(() => expect(api.updateWorkspaceUserPreferences).toHaveBeenCalledWith('u1', expect.objectContaining({
            lastMachineId: 'box-2'
        })))

        // Reopen, explicitly switch back to Auto, and verify `lastMachineId: null` is saved.
        fireEvent.click(screen.getByRole('button', { name: 'New task' }))
        openMoreOptions()
        fireEvent.change(screen.getByLabelText('Machine'), { target: { value: '' } })
        fireEvent.change(screen.getByPlaceholderText('What should the agent do?'), { target: { value: 'Return to auto' } })
        fireEvent.click(screen.getByRole('button', { name: 'Create & start' }))

        await waitFor(() => expect(api.createTask).toHaveBeenLastCalledWith(expect.objectContaining({
            machineId: undefined,
            start: true
        })))
        await waitFor(() => expect(api.updateWorkspaceUserPreferences).toHaveBeenLastCalledWith('u1', expect.objectContaining({
            lastMachineId: null
        })))
    })

    it('defaults agy tasks to always-proceed and direct-directory isolation when switched in More options', async () => {
        const api = makeApi([])
        renderComposer(api)

        await composeWithDirectory('Run evaluation script')
        openMoreOptions()
        fireEvent.change(screen.getByLabelText('Agent'), { target: { value: 'agy' } })
        fireEvent.click(screen.getByRole('button', { name: 'Create & start' }))

        await waitFor(() => expect(api.createTask).toHaveBeenCalledWith(expect.objectContaining({
            prompt: 'Run evaluation script',
            workdir: '/srv/repo',
            isolation: 'simple',
            spawn: { flavor: 'agy', permissionMode: 'always-proceed' },
            start: true
        })))
    })

    it('auto-picks worktree for concurrent repo tasks or code/PR prompts, and remembers manual choice per directory', async () => {
        const runningInRepo = {
            id: 't-active',
            namespace: 'default',
            title: 'Active task',
            column: 'running',
            machineId: 'box-1',
            workdir: '/srv/repo',
            isolation: 'worktree',
            worktreeName: null,
            baseRef: null,
            branch: null,
            worktreePath: null,
            spawn: { flavor: 'claude' },
            currentSessionId: null,
            lastRunId: null,
            lastRunStatus: null,
            lastError: null,
            pullRequest: null,
            archivedAt: null,
            createdAt: 1,
            updatedAt: 1,
            seq: 1
        } as unknown as Task
        const api = makeApi([runningInRepo])
        renderComposer(api)

        await composeWithDirectory('Inspect logs')
        openMoreOptions()
        await waitFor(() =>
            expect((screen.getByLabelText('Isolation') as HTMLSelectElement).value).toBe('worktree')
        )
        expect(screen.getByText('Another active task is in this repo — picked Git worktree to avoid conflicts.')).toBeTruthy()

        fireEvent.change(screen.getByLabelText('Isolation'), { target: { value: 'simple' } })
        fireEvent.click(screen.getByRole('button', { name: 'Create & start' }))
        await waitFor(() => expect(api.createTask).toHaveBeenCalledWith(expect.objectContaining({
            workdir: '/srv/repo',
            isolation: 'simple'
        })))

        await composeWithDirectory('Fix timeout and open PR')
        openMoreOptions()
        await waitFor(() =>
            expect((screen.getByLabelText('Isolation') as HTMLSelectElement).value).toBe('simple')
        )
        expect(screen.getByText('Remembered from your last task in this directory.')).toBeTruthy()
    })

    it('keeps Create & start disabled until prompt and directory are both set', async () => {
        renderComposer(makeApi([]))

        fireEvent.click(await screen.findByRole('button', { name: 'New task' }))
        await waitFor(() => expect(screen.getByRole('button', { name: 'Create & start' })).toBeTruthy())
        expect((screen.getByRole('button', { name: 'Create & start' }) as HTMLButtonElement).disabled).toBe(true)

        fireEvent.change(screen.getByPlaceholderText('What should the agent do?'), { target: { value: 'x' } })
        expect((screen.getByRole('button', { name: 'Create & start' }) as HTMLButtonElement).disabled).toBe(true)
    })

    it('falls back to Save to backlog and names the real blocker when no runner is connected', async () => {
        const api = makeApi([], { getMachines: vi.fn(async () => ({ machines: [] })) })
        renderComposer(api)

        fireEvent.click(await screen.findByRole('button', { name: 'New task' }))
        expect((screen.getByRole('button', { name: 'Browse…' }) as HTMLButtonElement).disabled).toBe(true)
        expect(screen.getByText('No machine connected. Start a runner on the machine with your code.')).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Create & start' })).toBeNull()
        expect(screen.getByRole('button', { name: 'Save to backlog' })).toBeTruthy()
    })

    it('browses from the machine workspace root and marks git repos', async () => {
        const api = makeApi([])
        renderComposer(api)

        fireEvent.click(await screen.findByRole('button', { name: 'New task' }))
        fireEvent.click(await screen.findByRole('button', { name: 'Browse…' }))

        await waitFor(() => expect(api.listMachineDirectory).toHaveBeenCalledWith('box-1', '/srv'))
        const repoEntry = await screen.findByRole('button', { name: /^repo/ })
        expect(repoEntry.textContent).toContain('git')
        expect(screen.queryByRole('button', { name: /README/ })).toBeNull()
        expect(screen.queryByRole('button', { name: '← Up one level' })).toBeNull()
        expect(screen.getByText('Runner allows:')).toBeTruthy()

        fireEvent.click(screen.getByRole('button', { name: /^notes/ }))
        expect(await screen.findByText('No sub-folders.')).toBeTruthy()
        expect(screen.getByText('The task can still run here.')).toBeTruthy()
        expect(screen.getByRole('button', { name: '← Up one level' })).toBeTruthy()
    })

    it('makes a folder where it stands and lands in it', async () => {
        const api = makeApi([])
        renderComposer(api)

        fireEvent.click(await screen.findByRole('button', { name: 'New task' }))
        fireEvent.click(await screen.findByRole('button', { name: 'Browse…' }))
        await screen.findByRole('button', { name: /^repo/ })

        fireEvent.click(screen.getByRole('button', { name: 'New folder' }))
        fireEvent.change(screen.getByLabelText('New folder'), { target: { value: 'new-project' } })
        fireEvent.click(screen.getByRole('button', { name: 'Create' }))

        await waitFor(() => expect(api.createMachineDirectory).toHaveBeenCalledWith('box-1', '/srv/new-project'))
        await waitFor(() => expect(api.listMachineDirectory).toHaveBeenCalledWith('box-1', '/srv/new-project'))
        fireEvent.click(screen.getByRole('button', { name: 'Use this directory' }))
        expect(await screen.findByTitle('/srv/new-project')).toBeTruthy()
    })

    it('claims a directory outside the user\'s own before making the task', async () => {
        setActiveWorkspaceUserId('u1')
        const api = makeApi([], {
            getWorkspaceUsers: vi.fn(async () => ({
                workspaceUsers: [{ id: 'u1', namespace: 'default', name: 'kzz', paths: ['/srv/notes'], pilot: false, createdAt: 0, updatedAt: 0 }]
            }))
        })
        renderComposer(api)

        fireEvent.click(screen.getByRole('button', { name: 'New task' }))
        fireEvent.change(screen.getByPlaceholderText('What should the agent do?'), { target: { value: 'Rewrite the tokenizer' } })
        await waitFor(() =>
            expect((screen.getByRole('button', { name: 'Browse…' }) as HTMLButtonElement).disabled).toBe(false))
        fireEvent.click(screen.getByRole('button', { name: 'Browse…' }))
        await waitFor(() => expect(api.listMachineDirectory).toHaveBeenCalledWith('box-1', '/srv/notes'))
        fireEvent.click(await screen.findByRole('button', { name: '← Up one level' }))
        fireEvent.click(await screen.findByRole('button', { name: /^repo/ }))
        fireEvent.click(await screen.findByRole('button', { name: 'Use this directory' }))
        expect(await screen.findByText("Will be added to kzz's directories")).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: 'Create & start' }))

        await waitFor(() => expect(api.updateWorkspaceUser).toHaveBeenCalledWith('u1', { paths: ['/srv/notes', '/srv/repo'] }))
        await waitFor(() => expect(api.createTask).toHaveBeenCalled())
    })

    it('creates a goal with auto machine for a pilot user and saves goal preferences', async () => {
        setActiveWorkspaceUserId('u1')
        const api = makeApi([], {
            getWorkspaceUsers: vi.fn(async () => ({
                workspaceUsers: [{ id: 'u1', namespace: 'default', name: 'kzz', paths: ['/srv'], pilot: true, createdAt: 0, updatedAt: 0 }]
            })),
            createTaskGoal: vi.fn(async () => ({ goal: { id: 'g1' } }))
        })
        renderComposer(api)

        await composeWithDirectory('Ship the tokenizer')
        fireEvent.click(await screen.findByRole('button', { name: 'Goal' }))
        fireEvent.click(screen.getByRole('button', { name: 'Create goal' }))

        await waitFor(() => expect(api.createTaskGoal).toHaveBeenCalledWith(expect.objectContaining({
            workspaceUserId: 'u1',
            text: 'Ship the tokenizer',
            workdir: '/srv/repo',
            isolation: 'worktree',
            spawn: { flavor: 'claude' }
        })))
        expect(api.createTask).not.toHaveBeenCalled()
        await waitFor(() => expect(api.updateWorkspaceUserPreferences).toHaveBeenCalledWith('u1', expect.objectContaining({
            lastWorkdir: '/srv/repo',
            lastGoalFlavor: 'claude',
            lastGoalModel: 'auto'
        })))
    })

    it('lets pilot users create an agy goal with gemini-4-neon-xhigh and auto-selects simple isolation for non-Git directories', async () => {
        setActiveWorkspaceUserId('u1')
        const api = makeApi([], {
            getWorkspaceUsers: vi.fn(async () => ({
                workspaceUsers: [{ id: 'u1', namespace: 'default', name: 'kzz', paths: ['/srv'], pilot: true, createdAt: 0, updatedAt: 0 }]
            })),
            getMachineAgyModels: vi.fn(async () => ({
                success: true,
                availableModels: [
                    { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
                    { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' }
                ],
                currentModelId: 'gemini-4-neon-xhigh'
            })),
            getMachineClaudeModels: vi.fn(async () => ({ success: true, models: [] })),
            createTaskGoal: vi.fn(async () => ({ goal: { id: 'g-agy' } }))
        })
        renderComposer(api)

        fireEvent.click(screen.getByRole('button', { name: 'New task' }))
        fireEvent.click(await screen.findByRole('button', { name: 'Goal' }))
        fireEvent.change(
            screen.getByPlaceholderText('In your own words: how far it should go and what not to touch. The lead conversation agrees it with you first.'),
            { target: { value: 'Build launch PPT in parallel tracks' } }
        )

        await waitFor(() =>
            expect((screen.getByRole('button', { name: 'Browse…' }) as HTMLButtonElement).disabled).toBe(false))
        fireEvent.click(screen.getByRole('button', { name: 'Browse…' }))
        fireEvent.click(await screen.findByRole('button', { name: /^notes/ }))
        fireEvent.click(await screen.findByRole('button', { name: 'Use this directory' }))

        openMoreOptions()
        await waitFor(() =>
            expect((screen.getByLabelText('Card isolation') as HTMLSelectElement).value).toBe('simple')
        )
        expect(screen.getByText('Not a Git repo — cards run directly here with separate subdirs per parallel card.')).toBeTruthy()

        fireEvent.change(screen.getByLabelText('Agent'), { target: { value: 'agy' } })
        await waitFor(() =>
            expect(screen.getByRole('option', { name: 'Gemini 4 Neon (XHigh)' })).toBeTruthy()
        )
        fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'gemini-4-neon-xhigh' } })

        fireEvent.click(screen.getByRole('button', { name: 'Create goal' }))
        await waitFor(() => expect(api.createTaskGoal).toHaveBeenCalledWith(expect.objectContaining({
            workspaceUserId: 'u1',
            text: 'Build launch PPT in parallel tracks',
            workdir: '/srv/notes',
            isolation: 'simple',
            spawn: { flavor: 'agy', model: 'gemini-4-neon-xhigh' }
        })))
        await waitFor(() => expect(api.updateWorkspaceUserPreferences).toHaveBeenCalledWith('u1', expect.objectContaining({
            lastGoalFlavor: 'agy',
            lastGoalModel: 'gemini-4-neon-xhigh'
        })))
        expect(api.createTask).not.toHaveBeenCalled()
    })

    it('clears a chosen directory when switching to a different explicit machine', async () => {
        const api = makeApi([], {
            getMachines: vi.fn(async () => ({
                machines: [
                    { id: 'box-1', active: true, metadata: { displayName: 'One', workspaceRoots: ['/srv'] } },
                    { id: 'box-2', active: true, metadata: { displayName: 'Two', workspaceRoots: ['/opt'] } }
                ]
            }))
        })
        renderComposer(api)
        await composeWithDirectory('x')
        expect(screen.getByTitle('/srv/repo')).toBeTruthy()

        openMoreOptions()
        fireEvent.change(screen.getByLabelText('Machine'), { target: { value: 'box-2' } })
        expect(screen.getByText('No directory chosen')).toBeTruthy()
    })

    it('says so when the task was created but did not start, and does not offer Create again', async () => {
        const api = makeApi([], {
            createTask: vi.fn(async () => ({
                task: { id: 'task-1' },
                start: { outcome: 'spawn-failed', message: 'runner offline' }
            }))
        })
        renderComposer(api)

        await composeWithDirectory('Rewrite the tokenizer')
        fireEvent.click(screen.getByRole('button', { name: 'Create & start' }))

        expect((await screen.findByRole('alert')).textContent)
            .toBe('Task created, but it did not start: runner offline')
        expect(screen.queryByRole('button', { name: 'Create & start' })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Close' }))
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('shows the hub\'s reason for a refused create, and forgets it when reopened', async () => {
        const body = '{"error":"Directory is outside the workspace roots"}'
        const api = makeApi([], {
            createTask: vi.fn(async () => {
                throw new ApiError(`HTTP 400 Bad Request: ${body}`, 400, undefined, body)
            })
        })
        renderComposer(api)

        await composeWithDirectory('Rewrite the tokenizer')
        fireEvent.click(screen.getByRole('button', { name: 'Create & start' }))
        expect((await screen.findByRole('alert')).textContent).toBe('Directory is outside the workspace roots')

        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        fireEvent.click(screen.getByRole('button', { name: 'New task' }))
        expect(await screen.findByRole('dialog', { name: 'New task' })).toBeTruthy()
        expect(screen.queryByRole('alert')).toBeNull()
    })

    it('keeps base ref, title, kind, and adopt session accessible under More options', async () => {
        renderComposer(makeApi([]))
        fireEvent.click(await screen.findByRole('button', { name: 'New task' }))

        // Folded by default
        expect(screen.queryByLabelText('Isolation')).toBeNull()
        expect(screen.queryByLabelText('Title (optional)')).toBeNull()

        openMoreOptions()
        expect(screen.queryByLabelText('Base ref')).toBeNull()
        fireEvent.change(screen.getByLabelText('Isolation'), { target: { value: 'worktree' } })
        expect(screen.getByLabelText('Base ref')).toBeTruthy()
        fireEvent.change(screen.getByLabelText('Isolation'), { target: { value: 'simple' } })
        expect(screen.queryByLabelText('Base ref')).toBeNull()

        expect(screen.getByLabelText('Title (optional)')).toBeTruthy()
        expect(screen.getByTestId('new-task-kind-conversation')).toBeTruthy()

        // Switch to Adopt a session and back to prompt
        fireEvent.click(screen.getByRole('button', { name: 'Adopt a session' }))
        expect(screen.getByText('Session to adopt')).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: 'Back to prompt' }))
        expect(screen.getByPlaceholderText('What should the agent do?')).toBeTruthy()
    })
})
