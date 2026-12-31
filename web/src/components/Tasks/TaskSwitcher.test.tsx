import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CREATABLE_AGENT_FLAVORS, type Task, type TaskGoal } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { buildGoalView } from '@/components/Goals/goalView'
import { AppContextProvider } from '@/lib/app-context'
import { I18nProvider } from '@/lib/i18n-context'
import { setActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import { markSessionSeen } from '@/lib/sessionLastSeen'
import { TaskSwitcher, collectArchivedTasks, countAttentionTasks } from './TaskSwitcher'

// Rows are links; a full router is more machinery than these assertions need.
vi.mock('@tanstack/react-router', () => ({
    useRouterState: (options?: { select?: (state: { location: { pathname: string } }) => unknown }) =>
        options?.select?.({ location: { pathname: '/sessions' } }),
    Link: ({ children, to, params, onClick, resetScroll: _resetScroll, ...rest }: {
        children: React.ReactNode
        to: string
        params?: { sessionId?: string }
        onClick?: (event: React.MouseEvent) => void
        resetScroll?: boolean
    }) => (
        <a
            href={params?.sessionId ? `/sessions/${params.sessionId}` : to}
            // jsdom refuses real navigation and logs it; the assertions are
            // about the href and the click handler, not about leaving the page.
            onClick={(event) => { event.preventDefault(); onClick?.(event) }}
            {...rest}
        >
            {children}
        </a>
    )
}))

afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
})

function makeTask(overrides: Partial<Task> = {}): Task {
    return {
        id: 'task-1',
        namespace: 'default',
        title: 'Fix the parser',
        prompt: 'Fix it.',
        column: 'backlog',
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
        seq: 0,
        ...overrides
    }
}

function makeApi(tasks: Task[], sessions: unknown[] = []): ApiClient {
    return {
        getTasks: vi.fn(async () => ({ tasks, counts: {} })),
        getSessions: vi.fn(async () => ({ sessions })),
        getMachines: vi.fn(async () => ({ machines: [] })),
        getWorkspaceUsers: vi.fn(async () => ({ workspaceUsers: [] })),
        getTask: vi.fn(async (taskId: string) => ({
            task: tasks.find((task) => task.id === taskId),
            runs: []
        })),
        getSession: vi.fn(async () => ({ session: null })),
        moveTask: vi.fn(async () => ({ task: tasks[0] })),
        archiveTask: vi.fn(async () => ({ task: tasks[0] })),
        unarchiveTask: vi.fn(async () => ({ task: tasks[0] })),
        deleteTask: vi.fn(async () => ({ ok: true }))
    } as unknown as ApiClient
}

function renderSwitcher(api: ApiClient, selectedSessionId: string | null = null, onNavigate?: () => void) {
    return render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AppContextProvider value={{ api, token: 't', baseUrl: 'http://localhost' }}>
                <I18nProvider>
                    <TaskSwitcher api={api} selectedSessionId={selectedSessionId} onNavigate={onNavigate} />
                </I18nProvider>
            </AppContextProvider>
        </QueryClientProvider>
    )
}

async function findRow(title: string): Promise<HTMLElement> {
    return (await screen.findByText(title)).closest('[data-task-id]') as HTMLElement
}

describe('dugong 2.0 lanes', () => {
    const users = (pilot: boolean) => [{ id: 'u1', namespace: 'default', name: 'Kai', paths: ['/srv'], pilot, createdAt: 1, updatedAt: 1 }]
    const tasks = [makeTask({ id: 'r', column: 'review', title: 'Waiting' }), makeTask({ id: 'b', column: 'blocked', title: 'Stuck' })]

    afterEach(() => setActiveWorkspaceUserId(null))
    const headings = () => screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)

    it('groups a pilot user\'s cards into lanes', async () => {
        setActiveWorkspaceUserId('u1')
        const api = makeApi(tasks)
        vi.mocked(api.getWorkspaceUsers).mockResolvedValue({ workspaceUsers: users(true) })
        renderSwitcher(api)

        await screen.findByText('Needs you')
        expect(headings()).toEqual(['Needs you1', 'In review1'])
    })

    it('shows a pilot user\'s goal with its open cards, and keeps the goal\'s cards and lead out of the lanes', async () => {
        setActiveWorkspaceUserId('u1')
        const api = makeApi([
            ...tasks,
            makeTask({ id: 'g-lead', column: 'running', title: 'Goal lead' }),
            makeTask({ id: 'g-merged', column: 'done', title: 'Goal card one', pullRequest: { number: 1, url: 'u', state: 'merged' } as never }),
            makeTask({ id: 'g-now', column: 'running', title: 'Goal card two' })
        ])
        vi.mocked(api.getWorkspaceUsers).mockResolvedValue({ workspaceUsers: users(true) })
        ;(api as unknown as { getTaskGoals: unknown }).getTaskGoals = vi.fn(async () => ({
            goals: [{
                id: 'goal-1', namespace: 'default', workspaceUserId: 'u1', title: 'Ship exports', status: 'active',
                pauseReason: null, machineId: 'box-1', workdir: '/srv/repo',
                brief: { goal: 'g', accept: 'a', dont: '' }, briefConfirmedAt: 1, pendingBrief: null, grantLevel: 2,
                leadTaskId: 'g-lead', taskIds: ['g-merged', 'g-now'], cardBudget: 12, wakesToday: 1, asks: [],
                createdAt: 1, updatedAt: 1, doneAt: null
            }]
        }))
        renderSwitcher(api)

        await screen.findByText('Ship exports')
        expect(screen.getByText('Active · 1 running')).toBeTruthy()
        expect(screen.getByText('1/2')).toBeTruthy()
        expect(screen.getByText('Goal card two')).toBeTruthy()
        expect(screen.queryByText('Goal card one')).toBeNull()
        expect(screen.queryByText('Goal lead')).toBeNull()
        expect(headings()).toEqual(['Goals1', 'Needs you1', 'In review1'])

        // Folding a live goal hides its open child cards; unfolding brings them back.
        const liveToggle = screen.getByTestId('goal-toggle-goal-1')
        expect(liveToggle).toHaveAttribute('aria-expanded', 'true')
        fireEvent.click(liveToggle)
        expect(liveToggle).toHaveAttribute('aria-expanded', 'false')
        expect(screen.queryByText('Goal card two')).toBeNull()
        fireEvent.click(liveToggle)
        expect(screen.getByText('Goal card two')).toBeTruthy()
    })

    it('keeps a finished goal visible as a foldable goal row inside Done instead of scattering its cards', async () => {
        setActiveWorkspaceUserId('u1')
        const api = makeApi([
            makeTask({ id: 'plain-done', column: 'done', title: 'Plain finished card' }),
            makeTask({ id: 'g-lead', column: 'done', title: 'Finished goal lead' }),
            makeTask({ id: 'g-card-1', column: 'done', title: 'Finished child 1', currentSessionId: 's-child-1' }),
            makeTask({ id: 'g-card-2', column: 'done', title: 'Finished child 2', currentSessionId: 's-child-2' })
        ])
        vi.mocked(api.getWorkspaceUsers).mockResolvedValue({ workspaceUsers: users(true) })
        ;(api as unknown as { getTaskGoals: unknown }).getTaskGoals = vi.fn(async () => ({
            goals: [{
                id: 'goal-done-1', namespace: 'default', workspaceUserId: 'u1', title: 'Deck milestone', status: 'done',
                pauseReason: null, machineId: 'box-1', workdir: '/srv/pppt', isolation: 'simple',
                brief: { goal: 'g', accept: 'a', dont: '' }, briefConfirmedAt: 1, pendingBrief: null, grantLevel: 2,
                leadTaskId: 'g-lead', taskIds: ['g-card-1', 'g-card-2'], cardBudget: 12, wakesToday: 1, asks: [],
                createdAt: 1, updatedAt: 10, doneAt: 10
            }]
        }))
        renderSwitcher(api)

        const doneSectionToggle = await screen.findByRole('button', { name: /Done/ })
        expect(doneSectionToggle).toHaveAttribute('aria-expanded', 'false')
        expect(headings()).toEqual(['Done2▸'])
        expect(screen.queryByText('Deck milestone')).toBeNull()
        expect(screen.queryByText('Plain finished card')).toBeNull()

        fireEvent.click(doneSectionToggle)
        expect(doneSectionToggle).toHaveAttribute('aria-expanded', 'true')
        expect(headings()).toEqual(['Done2▾'])
        expect(screen.getByTestId('done-goal-row-goal-done-1')).toBeTruthy()
        expect(screen.getByText('2 cards')).toBeTruthy()
        expect(screen.getByText('Plain finished card')).toBeTruthy()
        expect(screen.queryByText('Finished goal lead')).toBeNull()
        expect(screen.queryByText('Finished child 1')).toBeNull()
        expect(screen.queryByText('Finished child 2')).toBeNull()

        // Clicking the card-count toggle expands the associated child cards in place.
        const doneToggle = screen.getByTestId('done-goal-toggle-goal-done-1')
        expect(doneToggle).toHaveAttribute('aria-expanded', 'false')
        fireEvent.click(doneToggle)
        expect(doneToggle).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByTestId('done-goal-cards-goal-done-1')).toBeTruthy()
        expect(screen.getByText('Finished child 1')).toBeTruthy()
        expect(screen.getByText('Finished child 2')).toBeTruthy()

        // Clicking again folds them back up.
        fireEvent.click(doneToggle)
        expect(screen.queryByText('Finished child 1')).toBeNull()
    })

    it('groups regular (pilot: false) users into smart intent lanes and shows their goals too', async () => {
        setActiveWorkspaceUserId('u1')
        const api = makeApi([
            ...tasks,
            makeTask({ id: 'g-lead', column: 'running', title: 'Goal lead' })
        ])
        vi.mocked(api.getWorkspaceUsers).mockResolvedValue({ workspaceUsers: users(false) })
        ;(api as unknown as { getTaskGoals: unknown }).getTaskGoals = vi.fn(async () => ({
            goals: [{
                id: 'goal-1', namespace: 'default', workspaceUserId: 'u1', title: 'Regular member goal', status: 'active',
                pauseReason: null, machineId: 'box-1', workdir: '/srv/repo',
                brief: { goal: 'g', accept: 'a', dont: '' }, briefConfirmedAt: 1, pendingBrief: null, grantLevel: 2,
                leadTaskId: 'g-lead', taskIds: [], cardBudget: 12, wakesToday: 1, asks: [],
                createdAt: 1, updatedAt: 1, doneAt: null
            }]
        }))
        renderSwitcher(api)

        await screen.findByText('Regular member goal')
        expect(headings()).toEqual(['Goals1', 'Needs you1', 'In review1'])
        expect(screen.queryByText('Goal lead')).toBeNull()
        expect(within(await findRow('Waiting')).queryByRole('combobox')).toBeNull()
    })

    it('splits ready/backlog into a collapsible Parked section collapsed by default', async () => {
        setActiveWorkspaceUserId('u1')
        const api = makeApi([
            makeTask({ id: 'run', column: 'running', title: 'Active work' }),
            makeTask({ id: 'later', column: 'backlog', title: 'Idea for later', currentSessionId: 's-later' }),
            makeTask({ id: 'ready', column: 'ready', title: 'Scheduled check' })
        ])
        vi.mocked(api.getWorkspaceUsers).mockResolvedValue({ workspaceUsers: users(true) })
        renderSwitcher(api)

        await screen.findByText('Active work')
        expect(screen.queryByText('Idea for later')).toBeNull()
        const toggle = screen.getByRole('button', { name: /Parked/ })
        expect(toggle).toHaveAttribute('aria-expanded', 'false')

        fireEvent.click(toggle)
        expect(toggle).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByText('Idea for later')).toBeTruthy()
        expect(screen.getByText('Scheduled check')).toBeTruthy()
    })

    it('auto-expands Parked when the currently open session lives in it', async () => {
        setActiveWorkspaceUserId('u1')
        const api = makeApi([
            makeTask({ id: 'later', column: 'backlog', title: 'Open parked card', currentSessionId: 's-later' })
        ])
        vi.mocked(api.getWorkspaceUsers).mockResolvedValue({ workspaceUsers: users(true) })
        renderSwitcher(api, 's-later')

        expect(await screen.findByText('Open parked card')).toBeTruthy()
    })

    it('auto-expands Done when the currently open session lives in it and lets the user collapse it again', async () => {
        const defaultFlavor = CREATABLE_AGENT_FLAVORS[0]
        const api = makeApi([
            makeTask({
                id: 'done-open',
                column: 'done',
                title: 'Open done card',
                currentSessionId: 's-done',
                spawn: { flavor: defaultFlavor }
            })
        ])
        renderSwitcher(api, 's-done')

        expect(await screen.findByText('Open done card')).toBeTruthy()
        const toggle = screen.getByRole('button', { name: /Done/ })
        expect(toggle).toHaveAttribute('aria-expanded', 'true')

        fireEvent.click(toggle)
        expect(toggle).toHaveAttribute('aria-expanded', 'false')
        expect(screen.queryByText('Open done card')).toBeNull()
    })

    it('pins mergeable PRs at the top of In review with an inline badge, orders main lanes, hides empty Parked, and collapses Done by default', async () => {
        const defaultFlavor = CREATABLE_AGENT_FLAVORS[0]
        const api = makeApi([
            makeTask({
                id: 'done-1',
                column: 'done',
                title: 'Shipped fix',
                spawn: { flavor: defaultFlavor },
                updatedAt: 5
            }),
            makeTask({
                id: 'work-1',
                column: 'running',
                title: 'Active run',
                spawn: { flavor: defaultFlavor },
                updatedAt: 300
            }),
            makeTask({
                id: 'review-newer',
                column: 'review',
                title: 'Regular review card',
                spawn: { flavor: defaultFlavor },
                handoffSummary: { version: 1, evidenceCount: 1, questionCount: 0, decision: null },
                updatedAt: 200
            }),
            makeTask({
                id: 'mergeable-older',
                column: 'review',
                title: 'Green PR ready',
                spawn: { flavor: defaultFlavor },
                pullRequest: {
                    url: 'https://github.com/a/b/pull/42',
                    number: 42,
                    state: 'open',
                    title: 'Green PR',
                    headBranch: 'feat/green',
                    baseBranch: 'main',
                    isDraft: false,
                    mergeable: true,
                    checks: 'passing',
                    checkedAt: 10,
                    mergeState: 'clean'
                },
                autoReviewSummary: { headSha: 'abc', outcome: 'ok', majors: 0, minors: 0, pending: false },
                handoffSummary: { version: 2, evidenceCount: 2, questionCount: 0, decision: 'accepted' },
                updatedAt: 50
            }),
            makeTask({
                id: 'need-1',
                column: 'blocked',
                title: 'Blocked item',
                spawn: { flavor: defaultFlavor },
                updatedAt: 10
            })
        ])

        renderSwitcher(api)

        await screen.findByText('Green PR ready')
        expect(headings()).toEqual(['Needs you1', 'In review2', 'Working1', 'Done1▸'])
        expect(screen.queryByRole('heading', { name: /Ready to merge|Mergeable/i })).toBeNull()
        expect(screen.queryByRole('heading', { name: /Parked/ })).toBeNull()

        const inReviewSection = screen.getByRole('heading', { name: /In review/ }).closest('section') as HTMLElement
        const inReviewTaskIds = Array.from(inReviewSection.querySelectorAll('[data-task-id]'))
            .map((node) => node.getAttribute('data-task-id'))
        expect(inReviewTaskIds).toEqual(['mergeable-older', 'review-newer'])

        const mergeableRow = await findRow('Green PR ready')
        const mergeableMeta = within(mergeableRow).getByTestId('task-row-meta')
        const mergeableTag = within(mergeableMeta).getByTestId('task-row-mergeable-tag')
        expect(mergeableTag).toHaveTextContent('Mergeable')
        expect(mergeableTag.className).not.toContain('badge-success')
        expect(mergeableTag.className).toContain('border-[var(--app-fg)]')
        expect(mergeableTag.className).toContain('text-[var(--app-fg)]')
        expect(within(mergeableMeta).getByText('2 evidence')).toBeTruthy()
        expect(within(mergeableMeta).getByText('CI passed · reviewed')).toBeTruthy()

        const regularRow = await findRow('Regular review card')
        expect(within(regularRow).queryByTestId('task-row-mergeable-tag')).toBeNull()
        expect(within(regularRow).getByText('Ready to accept')).toBeTruthy()

        // Done stays collapsed until toggled open.
        expect(screen.queryByText('Shipped fix')).toBeNull()
        const doneToggle = screen.getByRole('button', { name: /Done/ })
        expect(doneToggle).toHaveAttribute('aria-expanded', 'false')
        fireEvent.click(doneToggle)
        expect(doneToggle).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByText('Shipped fix')).toBeTruthy()
    })

    it('uses monochrome border-current styling on selected mergeable tags without green classes', async () => {
        const defaultFlavor = CREATABLE_AGENT_FLAVORS[0]
        const api = makeApi([
            makeTask({
                id: 'mergeable-selected',
                column: 'review',
                title: 'Ready PR selected',
                workdir: '/workspace/demo',
                currentSessionId: 's-mergeable',
                spawn: { flavor: defaultFlavor },
                pullRequest: {
                    url: 'https://github.com/a/b/pull/43',
                    number: 43,
                    state: 'open',
                    title: 'Ready PR',
                    headBranch: 'feat/ready',
                    baseBranch: 'main',
                    isDraft: false,
                    mergeable: true,
                    checks: 'passing',
                    checkedAt: 10,
                    mergeState: 'clean'
                },
                autoReviewSummary: { headSha: 'def', outcome: 'ok', majors: 0, minors: 0, pending: false },
                handoffSummary: { version: 1, evidenceCount: 3, questionCount: 0, decision: 'accepted' }
            })
        ])

        renderSwitcher(api, 's-mergeable')

        const selectedRow = await findRow('Ready PR selected')
        const mergeableTag = within(selectedRow).getByTestId('task-row-mergeable-tag')
        expect(mergeableTag.className).not.toContain('badge-success')
        expect(mergeableTag.className).toContain('border-current')
        expect(mergeableTag.className).toContain('opacity-90')
    })

    it('renders progress on a second line and hides inline column select in pilot lanes', async () => {
        setActiveWorkspaceUserId('u1')
        const api = makeApi([
            makeTask({
                id: 'prog',
                column: 'running',
                title: 'Run eval',
                currentSessionId: 's-prog',
                progress: { text: 'Running constraint evaluation (0/241)', percent: 20, updatedAt: 10 }
            }),
            makeTask({
                id: 'plain',
                column: 'running',
                title: 'Plain working card',
                currentSessionId: 's-plain'
            })
        ])
        vi.mocked(api.getWorkspaceUsers).mockResolvedValue({ workspaceUsers: users(true) })
        renderSwitcher(api, 's-prog')

        const progRow = await findRow('Run eval')
        const meta = within(progRow).getByTestId('task-row-meta')
        expect(within(meta).getByText('Running constraint evaluation (0/241)')).toBeTruthy()
        expect(within(meta).getByText('20%')).toBeTruthy()
        expect(within(progRow).queryByRole('combobox')).toBeNull()
        expect(within(progRow).getByRole('button', { name: 'Details' })).toBeTruthy()

        const plainRow = await findRow('Plain working card')
        expect(within(plainRow).queryByTestId('task-row-meta')).toBeNull()
        expect(within(plainRow).queryByRole('combobox')).toBeNull()
    })
})

describe('collectArchivedTasks', () => {
    it('keeps only archived cards, most recently archived first', () => {
        const archived = collectArchivedTasks([
            makeTask({ id: 'live' }),
            makeTask({ id: 'old', archivedAt: 10 }),
            makeTask({ id: 'new', archivedAt: 20 })
        ])

        expect(archived.map((task) => task.id)).toEqual(['new', 'old'])
    })
})

describe('countAttentionTasks', () => {
    it('counts needs-you, in-review, and mergeable lanes uniformly for all users regardless of pilot flag', () => {
        const defaultFlavor = CREATABLE_AGENT_FLAVORS[0]
        const items = [
            makeTask({ id: 'perm', column: 'running', currentSessionId: 's-1', spawn: { flavor: defaultFlavor } }),
            makeTask({ id: 'settled', column: 'review', spawn: { flavor: defaultFlavor } }),
            makeTask({
                id: 'mergeable',
                column: 'review',
                spawn: { flavor: defaultFlavor },
                pullRequest: {
                    url: 'https://github.com/a/b/pull/2',
                    number: 2,
                    state: 'open',
                    title: 'ready',
                    headBranch: 'h2',
                    baseBranch: 'main',
                    isDraft: false,
                    mergeable: true,
                    checks: 'passing',
                    checkedAt: 1,
                    mergeState: 'clean'
                }
            }),
            makeTask({
                id: 'ci-wait',
                column: 'review',
                spawn: { flavor: defaultFlavor },
                pullRequest: {
                    url: 'https://github.com/a/b/pull/1',
                    number: 1,
                    state: 'open',
                    title: 'x',
                    headBranch: 'h',
                    baseBranch: 'main',
                    isDraft: false,
                    mergeable: true,
                    checks: 'pending',
                    checkedAt: 1,
                    mergeState: 'unknown'
                }
            }),
            makeTask({ id: 'parked', column: 'backlog', spawn: { flavor: defaultFlavor } }),
            makeTask({ id: 'done', column: 'done', spawn: { flavor: defaultFlavor } })
        ]
        const pendingBySession = new Map([['s-1', 1]])

        expect(countAttentionTasks(items, { pilot: false, pendingBySession })).toBe(3)
        expect(countAttentionTasks(items, { pilot: true, pendingBySession })).toBe(3)
        expect(countAttentionTasks(items, { pendingBySession })).toBe(3)
        expect(countAttentionTasks([
            makeTask({ id: 'a', column: 'blocked', spawn: { flavor: defaultFlavor } }),
            makeTask({ id: 'b', column: 'review', spawn: { flavor: defaultFlavor } }),
            makeTask({ id: 'c', column: 'running', spawn: { flavor: defaultFlavor } }),
            makeTask({ id: 'd', column: 'done', spawn: { flavor: defaultFlavor } })
        ])).toBe(2)
    })

    it('includes attention goals and excludes goal-held lead and child cards to avoid double counting', () => {
        const defaultFlavor = CREATABLE_AGENT_FLAVORS[0]
        const tasks = [
            makeTask({ id: 'standalone', column: 'review', workdir: '/workspace/demo-app', spawn: { flavor: defaultFlavor } }),
            makeTask({ id: 'lead-att', column: 'review', workdir: '/workspace/demo-app', currentSessionId: 's-lead-att', spawn: { flavor: defaultFlavor } }),
            makeTask({ id: 'child-att', column: 'blocked', workdir: '/workspace/demo-app', spawn: { flavor: defaultFlavor } }),
            makeTask({ id: 'lead-work', column: 'review', workdir: '/workspace/demo-app', currentSessionId: 's-lead-work', spawn: { flavor: defaultFlavor } }),
            makeTask({ id: 'child-work', column: 'running', workdir: '/workspace/demo-app', spawn: { flavor: defaultFlavor } }),
            makeTask({ id: 'lead-done', column: 'done', workdir: '/workspace/demo-app', spawn: { flavor: defaultFlavor } }),
            makeTask({ id: 'child-done', column: 'review', workdir: '/workspace/demo-app', spawn: { flavor: defaultFlavor } })
        ]
        const tasksById = new Map(tasks.map((t) => [t.id, t]))
        const baseGoal = (patch: Partial<TaskGoal>): TaskGoal => ({
            id: 'g-1',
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
            leadTaskId: 'lead-att',
            taskIds: [],
            cardBudget: 12,
            wakesToday: 0,
            asks: [],
            createdAt: 1,
            updatedAt: 1,
            doneAt: null,
            ...patch
        })
        const goalViews = [
            // Attention goal (aligning with unread lead reply) holding lead-att + child-att
            buildGoalView(baseGoal({ id: 'g-att', status: 'aligning', brief: null, briefConfirmedAt: null, leadTaskId: 'lead-att', taskIds: ['child-att'] }), tasksById, {
                leadSession: { active: true, thinking: false, pendingRequestsCount: 0, updatedAt: 500 },
                leadUnread: true
            }),
            // Working goal whose lead task is in review (must NOT add to attention)
            buildGoalView(baseGoal({ id: 'g-work', status: 'active', leadTaskId: 'lead-work', taskIds: ['child-work'] }), tasksById, {
                leadSession: { active: true, thinking: false, pendingRequestsCount: 0, updatedAt: 500 },
                leadUnread: false
            }),
            // Done goal holding child-done in review (must NOT add to attention)
            buildGoalView(baseGoal({ id: 'g-done', status: 'done', leadTaskId: 'lead-done', taskIds: ['child-done'] }), tasksById)
        ]

        // 1 standalone review task + 1 attention goal = 2 (no double count for lead-att/child-att/lead-work/child-done).
        expect(countAttentionTasks(tasks, { pilot: true, goalViews })).toBe(2)
    })
})

describe('TaskSwitcher', () => {
    it('groups tasks under their smart intent lane headings', async () => {
        renderSwitcher(makeApi([
            makeTask({ id: 'a', title: 'Parser work', column: 'review', currentSessionId: 'sess-a' }),
            makeTask({ id: 'b', title: 'Docs pass', column: 'running', currentSessionId: 'sess-b' })
        ]))

        const inReview = (await screen.findByRole('heading', { name: /In review/ })).closest('section') as HTMLElement
        expect(within(inReview).getByText('Parser work')).toBeTruthy()
        expect(within(inReview).queryByText('Docs pass')).toBeNull()
        const working = screen.getByRole('heading', { name: /Working/ }).closest('section') as HTMLElement
        expect(within(working).getByText('Docs pass')).toBeTruthy()
    })

    it('links a row to the task\'s session', async () => {
        renderSwitcher(makeApi([
            makeTask({ id: 'a', title: 'Parser work', column: 'review', currentSessionId: 'sess-a' })
        ]))

        const row = (await screen.findByText('Parser work')).closest('a') as HTMLAnchorElement
        expect(row.getAttribute('href')).toBe('/sessions/sess-a')
    })

    it('marks the row of the session already open', async () => {
        renderSwitcher(makeApi([
            makeTask({ id: 'a', title: 'Parser work', column: 'review', currentSessionId: 'sess-a' }),
            makeTask({ id: 'b', title: 'Docs pass', column: 'review', currentSessionId: 'sess-b' })
        ]), 'sess-a')

        const open = (await screen.findByText('Parser work')).closest('a') as HTMLAnchorElement
        const other = (await screen.findByText('Docs pass')).closest('a') as HTMLAnchorElement
        expect(open.getAttribute('aria-current')).toBe('page')
        expect(other.getAttribute('aria-current')).toBeNull()
    })

    it('highlights only the Needs you lane heading in accent color and keeps rows uncoloured', async () => {
        renderSwitcher(makeApi([
            makeTask({ id: 'a', title: 'Blocked work', column: 'blocked', currentSessionId: 'sess-a' }),
            makeTask({ id: 'b', title: 'Docs pass', column: 'review', currentSessionId: 'sess-b' })
        ]))

        const blocked = await findRow('Blocked work')
        expect(blocked.className).not.toContain('accent')
        expect(screen.getByRole('heading', { name: /Needs you/ }).className).toContain('text-[var(--app-accent)]')
        expect(screen.getByRole('heading', { name: /In review/ }).className).toContain('text-[var(--app-hint)]')

        const quiet = await findRow('Docs pass')
        expect(quiet.className).not.toContain('accent')
    })

    it('opens the detail panel for a task that never ran instead of a dead row', async () => {
        renderSwitcher(makeApi([makeTask({ id: 'a', title: 'Parser work', column: 'ready' })]))

        fireEvent.click(await screen.findByRole('button', { name: /Parked/ }))
        const row = await findRow('Parser work')
        expect(within(row).queryByRole('link')).toBeNull()
        fireEvent.click(within(row).getByText('Parser work'))

        const panel = await screen.findByRole('dialog')
        expect(within(panel).getByRole('button', { name: 'Start' })).toBeTruthy()
    })

    it('offers the workspace user picker, including managing the list', async () => {
        renderSwitcher(makeApi([makeTask({ id: 'a', title: 'Parser work', column: 'review' })]))

        const picker = await screen.findByLabelText('Show work belonging to')
        expect(within(picker).getByRole('option', { name: /Manage/ })).toBeTruthy()
    })

    it('keeps archived cards out of the way until asked for', async () => {
        renderSwitcher(makeApi([
            makeTask({ id: 'a', title: 'Parser work', column: 'review' }),
            makeTask({ id: 'b', title: 'Old chore', column: 'done', archivedAt: 5 })
        ]))

        await screen.findByText('Parser work')
        expect(screen.queryByText('Old chore')).toBeNull()

        fireEvent.click(screen.getByRole('button', { name: 'Archived (1)' }))
        const row = await findRow('Old chore')
        // Restoring comes before moving: the row has no column select.
        expect(within(row).queryByRole('combobox')).toBeNull()
    })

    it('restores an archived card from its detail panel', async () => {
        const api = makeApi([makeTask({ id: 'b', title: 'Old chore', column: 'done', archivedAt: 5 })])
        renderSwitcher(api)

        fireEvent.click(await screen.findByRole('button', { name: 'Archived (1)' }))
        fireEvent.click(within(await findRow('Old chore')).getByRole('button', { name: 'Details' }))
        const panel = await screen.findByRole('dialog')
        expect(within(panel).queryByRole('button', { name: 'Archive' })).toBeNull()

        fireEvent.click(within(panel).getByRole('button', { name: 'Unarchive' }))
        await waitFor(() => expect(api.unarchiveTask).toHaveBeenCalledWith('b'))
    })

    it('archives a finished card from the expanded full details view', async () => {
        const api = makeApi([makeTask({ id: 'a', title: 'Parser work', column: 'done', currentSessionId: 'sess-a' })])
        renderSwitcher(api)

        fireEvent.click(await screen.findByRole('button', { name: /Done/ }))
        fireEvent.click(within(await findRow('Parser work')).getByRole('button', { name: 'Details' }))
        const panel = await screen.findByRole('dialog')
        expect(within(panel).queryByRole('button', { name: 'Archive' })).toBeNull()
        fireEvent.click(within(panel).getByTestId('task-detail-expand-full'))
        fireEvent.click(within(panel).getByRole('button', { name: 'Archive' }))

        await waitFor(() => expect(api.archiveTask).toHaveBeenCalledWith('a', {
            force: false,
            stopRun: false,
            keepWorktree: undefined,
            forceWorktree: false
        }))
    })

    it('deletes a card from the expanded full details view after a second press, then closes it', async () => {
        const api = makeApi([makeTask({ id: 'a', title: 'Parser work', column: 'backlog' })])
        renderSwitcher(api)

        fireEvent.click(await screen.findByRole('button', { name: /Parked/ }))
        fireEvent.click(within(await findRow('Parser work')).getByRole('button', { name: 'Details' }))
        const panel = await screen.findByRole('dialog')
        expect(within(panel).queryByRole('button', { name: 'Delete' })).toBeNull()
        fireEvent.click(within(panel).getByTestId('task-detail-expand-full'))
        fireEvent.click(within(panel).getByRole('button', { name: 'Delete' }))
        expect(api.deleteTask).not.toHaveBeenCalled()

        fireEvent.click(within(panel).getByRole('button', { name: 'Confirm delete' }))
        await waitFor(() => expect(api.deleteTask).toHaveBeenCalledWith('a', { force: false, stopRun: false }))
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('shows the pending-request count of the row\'s session', async () => {
        renderSwitcher(makeApi(
            [makeTask({ id: 'a', title: 'Parser work', column: 'blocked', currentSessionId: 'sess-a' })],
            [{ id: 'sess-a', pendingRequestsCount: 2 }]
        ))

        const row = (await screen.findByText('Parser work')).closest('a') as HTMLElement
        expect(within(row).getByText('2')).toBeTruthy()
    })

    it('closes its host after a row navigates', async () => {
        const onNavigate = vi.fn()
        renderSwitcher(makeApi([
            makeTask({ id: 'a', title: 'Parser work', column: 'review', currentSessionId: 'sess-a' })
        ]), null, onNavigate)

        const row = (await screen.findByText('Parser work')).closest('a') as HTMLAnchorElement
        row.click()
        expect(onNavigate).toHaveBeenCalled()
    })

    it('hides inline row column select and delegates column moves to expanded full details', async () => {
        const onNavigate = vi.fn()
        const api = makeApi([
            makeTask({ id: 'a', title: 'Parser work', column: 'review', currentSessionId: 'sess-a' })
        ])
        renderSwitcher(api, 'sess-a', onNavigate)

        const row = await findRow('Parser work')
        expect(within(row).queryByRole('combobox')).toBeNull()

        fireEvent.click(within(row).getByRole('button', { name: 'Details' }))
        const panel = await screen.findByRole('dialog')
        fireEvent.click(within(panel).getByTestId('task-detail-expand-full'))
        fireEvent.change(within(panel).getByLabelText('Status'), { target: { value: 'done' } })

        await waitFor(() => expect(api.moveTask).toHaveBeenCalledWith('a', 'done'))
        expect(onNavigate).not.toHaveBeenCalled()
    })

    it('leaves composing a card to the sidebar\'s plus button', async () => {
        renderSwitcher(makeApi([
            makeTask({ id: 'a', title: 'Parser work', column: 'review', currentSessionId: 'sess-a' })
        ]))

        await screen.findByText('Parser work')
        expect(screen.queryByRole('button', { name: /New task/ })).toBeNull()
    })

    it('hides the My reports section when the user has not filed any reports', async () => {
        const api = makeApi([makeTask({ id: 'a', title: 'Parser work', column: 'review', currentSessionId: 'sess-a' })])
        api.getBugReports = vi.fn(async () => ({ isAdmin: false, reports: [] })) as unknown as ApiClient['getBugReports']
        renderSwitcher(api)

        await screen.findByText('Parser work')
        expect(screen.queryByTestId('sidebar-bug-reports')).toBeNull()
    })

    it('shows active reports directly in the sidebar, highlights only reply-needed items red, and opens the detail drawer', async () => {
        setActiveWorkspaceUserId('u-lee')
        const api = makeApi([
            makeTask({ id: 'a', title: 'Parser work', column: 'running', currentSessionId: 'sess-a' }),
            makeTask({ id: 'd', title: 'Old task', column: 'done', currentSessionId: 'sess-d' })
        ])
        api.getBugReports = vi.fn(async () => ({
            isAdmin: false,
            reports: [
                {
                    id: 'rep-info',
                    namespace: 'default',
                    sourceHub: '37.1',
                    forwarding: null,
                    reporterId: 'u-lee',
                    reporterName: 'lee',
                    text: 'Send button stuck spinning',
                    status: 'needs_info',
                    sessionId: null,
                    taskId: null,
                    screenshotCount: 0,
                    createdAt: 10,
                    updatedAt: 30
                },
                {
                    id: 'rep-human',
                    namespace: 'default',
                    sourceHub: '37.1',
                    forwarding: null,
                    reporterId: 'u-lee',
                    reporterName: 'lee',
                    text: 'Add LaTeX formula preview',
                    status: 'needs_human',
                    sessionId: null,
                    taskId: null,
                    screenshotCount: 0,
                    createdAt: 5,
                    updatedAt: 20
                },
                {
                    id: 'rep-done',
                    namespace: 'default',
                    sourceHub: '37.1',
                    forwarding: null,
                    reporterId: 'u-lee',
                    reporterName: 'lee',
                    text: 'Fixed dark mode contrast',
                    status: 'deployed',
                    sessionId: null,
                    taskId: null,
                    screenshotCount: 0,
                    createdAt: 1,
                    updatedAt: 10
                }
            ]
        })) as unknown as ApiClient['getBugReports']
        api.getBugReport = vi.fn(async (id: string) => ({
            report: {
                id,
                namespace: 'default',
                sourceHub: '37.1',
                forwarding: null,
                reporterId: 'u-lee',
                reporterName: 'lee',
                text: 'Send button stuck spinning',
                status: 'needs_info',
                sessionId: null,
                taskId: null,
                screenshotCount: 0,
                createdAt: 10,
                updatedAt: 30,
                events: [
                    { id: 'e1', at: 10, kind: 'created', status: 'received', note: null, actorName: 'lee' },
                    { id: 'e2', at: 20, kind: 'status', status: 'needs_info', note: 'Which page were you on?', actorName: '自动分诊' }
                ],
                context: null,
                triage: null,
                fix: null
            }
        })) as unknown as ApiClient['getBugReport']
        api.replyToBugReport = vi.fn(async () => ({ report: {} })) as unknown as ApiClient['replyToBugReport']

        renderSwitcher(api)

        const section = await screen.findByTestId('sidebar-bug-reports')
        expect(within(section).getByText('Send button stuck spinning')).toBeTruthy()
        expect(within(section).getByText('Add LaTeX formula preview')).toBeTruthy()
        // Settled report stays tucked behind a quiet toggle until expanded.
        expect(within(section).queryByText('Fixed dark mode contrast')).toBeNull()

        // Active reports sit before Done so history does not bury them.
        const doneHeading = screen.getByRole('heading', { name: /Done/ })
        expect(section.compareDocumentPosition(doneHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

        // Heading is red because needs_info awaits reporter reply; row itself has no colored wash.
        const heading = within(section).getByRole('heading', { name: /My reports/ })
        expect(heading.className).toContain('text-[var(--app-accent)]')
        const needsHumanRow = within(section).getByText('Add LaTeX formula preview').closest('button') as HTMLElement
        expect(needsHumanRow.className).not.toContain('accent')
        expect(within(needsHumanRow).getByText('Waiting for an admin').className).not.toContain('accent')

        // Clicking opens the slide-over detail drawer and allows submitting a reply.
        fireEvent.click(within(section).getByText('Send button stuck spinning'))
        const drawer = await screen.findByTestId('bug-report-detail-panel')
        expect(await within(drawer).findByText(/Which page were you on/)).toBeTruthy()

        const input = within(drawer).getByPlaceholderText('Answer the question above')
        fireEvent.change(input, { target: { value: 'On the session chat page' } })
        fireEvent.click(within(drawer).getByRole('button', { name: 'Send' }))
        await waitFor(() => {
            expect(api.replyToBugReport).toHaveBeenCalledWith('rep-info', {
                workspaceUserId: 'u-lee',
                text: 'On the session chat page'
            })
        })
        setActiveWorkspaceUserId(null)
    })

    it('collapses My reports by default when only settled reports exist', async () => {
        const api = makeApi([makeTask({ id: 'a', title: 'Parser work', column: 'running', currentSessionId: 'sess-a' })])
        api.getBugReports = vi.fn(async () => ({
            isAdmin: false,
            reports: [
                {
                    id: 'rep-done',
                    namespace: 'default',
                    sourceHub: '37.1',
                    forwarding: null,
                    reporterId: null,
                    reporterName: 'lee',
                    text: 'Old resolved issue',
                    status: 'deployed',
                    sessionId: null,
                    taskId: null,
                    screenshotCount: 0,
                    createdAt: 1,
                    updatedAt: 10
                }
            ]
        })) as unknown as ApiClient['getBugReports']

        renderSwitcher(api)

        const section = await screen.findByTestId('sidebar-bug-reports')
        const toggle = within(section).getByRole('button', { name: /My reports/ })
        expect(toggle).toHaveAttribute('aria-expanded', 'false')
        expect(screen.queryByText('Old resolved issue')).toBeNull()

        fireEvent.click(toggle)
        expect(toggle).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByText('Old resolved issue')).toBeTruthy()
    })

    it('renders distinct monochrome kind icons for conversation and task rows', async () => {
        const api = makeApi([
            makeTask({ id: 'conv-1', title: 'Ongoing workbench', column: 'review', currentSessionId: 'sess-conv', spawn: { flavor: 'agy', kind: 'conversation' } }),
            makeTask({ id: 'task-1', title: 'Ship PR #98', column: 'review', currentSessionId: 'sess-task', spawn: { flavor: 'claude', kind: 'task' } })
        ])

        renderSwitcher(api, 'sess-conv')

        const convRow = await findRow('Ongoing workbench')
        const taskRow = await findRow('Ship PR #98')
        const convMarker = convRow.querySelector('[data-task-kind="conversation"]') as HTMLElement
        const taskMarker = taskRow.querySelector('[data-task-kind="task"]') as HTMLElement

        expect(convMarker).toBeTruthy()
        expect(taskMarker).toBeTruthy()
        // Selected conversation row inherits inverted bar text; unselected task row stays subtle grey.
        expect(convMarker.className).toContain('text-current')
        expect(taskMarker.className).toContain('text-[var(--p-grey-3)]')
    })

    it('renders stateful GoalSidebarSection dots from live lead session and clears unread dot on markSessionSeen', async () => {
        localStorage.clear()
        setActiveWorkspaceUserId('u-pilot')
        try {
            const leadTask = makeTask({
                id: 'lead-1',
                title: 'Align goal',
                column: 'review',
                workdir: '/workspace/demo-app',
                currentSessionId: 'sess-goal-lead'
            })
            const api = makeApi(
                [leadTask],
                [{
                    id: 'sess-goal-lead',
                    active: true,
                    thinking: false,
                    pendingRequestsCount: 0,
                    updatedAt: 5000
                }]
            )
            api.getWorkspaceUsers = vi.fn(async () => ({
                workspaceUsers: [{
                    id: 'u-pilot',
                    namespace: 'default',
                    name: 'Owner',
                    paths: ['/workspace/demo-app'],
                    pilot: true,
                    createdAt: 1,
                    updatedAt: 1
                }]
            })) as unknown as ApiClient['getWorkspaceUsers']
            api.getTaskGoals = vi.fn(async () => ({
                goals: [{
                    id: 'goal-live',
                    namespace: 'default',
                    workspaceUserId: 'u-pilot',
                    title: 'Ship goal signals',
                    status: 'aligning',
                    pauseReason: null,
                    machineId: 'box-1',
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

            renderSwitcher(api)

            const section = await screen.findByTestId('sidebar-goals')
            const link = within(section).getByText('Ship goal signals').closest('a') as HTMLElement
            expect(link.getAttribute('data-goal-state')).toBe('attention')
            expect(link.textContent).toContain('Your reply')

            // Marking the lead session seen clears unread red attention immediately.
            markSessionSeen('sess-goal-lead', 5000)
            await waitFor(() => {
                expect(link.getAttribute('data-goal-state')).toBe('idle')
                expect(link.textContent).toContain('Agreeing the brief')
            })
        } finally {
            setActiveWorkspaceUserId(null)
            localStorage.clear()
        }
    })
})
