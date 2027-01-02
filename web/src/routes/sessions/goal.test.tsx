// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
    TASK_GOAL_DAILY_WAKES,
    type TaskGoal,
    type TaskSummary,
    type UpdateWorkspaceUserPreferencesRequest,
    type WorkspaceUser,
    type WorkspaceUserPreferences
} from '@hapi/protocol'
import { I18nProvider } from '@/lib/i18n-context'
import { clearMessageWindow } from '@/lib/message-window-store'
import { queryKeys } from '@/lib/query-keys'
import { getSessionLastSeenAt } from '@/lib/sessionLastSeen'

const state = vi.hoisted(() => ({
    goalId: 'goal-1',
    goals: [] as TaskGoal[],
    tasks: [] as TaskSummary[],
    token: undefined as string | undefined,
    baseUrl: undefined as string | undefined,
    lastUseTasksFilter: undefined as { includeArchived?: boolean } | undefined,
    lastSessionViewProps: null as { sessionId: string; embedded?: boolean; hideTaskHandoffBanner?: boolean } | null,
    activeUser: {
        id: 'user-1',
        namespace: 'default',
        name: 'Owner',
        paths: ['/home/dev/repo'],
        pilot: true,
        createdAt: 1000,
        updatedAt: 1000
    } as WorkspaceUser | null,
    preferences: {} as WorkspaceUserPreferences | null
}))

const apiMocks = vi.hoisted(() => ({
    taskGoalAction: vi.fn(async () => ({})),
    answerTaskGoalAsk: vi.fn(async () => ({})),
    getMessages: vi.fn(async () => ({
        messages: [],
        page: {
            direction: 'latest' as const,
            limit: 30,
            epoch: 0,
            reset: false,
            nextBeforeAt: null,
            nextBeforeSeq: null,
            nextAfterAt: null,
            nextAfterSeq: null,
            snapshotHeadAt: null,
            snapshotHeadSeq: null,
            hasMore: false
        }
    })),
    updateWorkspaceUserPreferences: vi.fn(async (id: string, patch: UpdateWorkspaceUserPreferencesRequest) => ({
        workspaceUserId: id,
        preferences: { ...(state.preferences ?? {}), ...patch },
        updatedAt: 2000
    }))
}))

vi.mock('@tanstack/react-router', () => ({
    Link: ({ children, resetScroll: _resetScroll, ...props }: { children: React.ReactNode; resetScroll?: boolean; [key: string]: unknown }) => (
        <a {...props}>{children}</a>
    ),
    useNavigate: () => vi.fn(),
    useParams: () => ({ goalId: state.goalId })
}))

vi.mock('@/hooks/queries/useTaskGoals', () => ({
    useTaskGoals: () => ({
        goals: state.goals,
        enabled: true,
        isLoading: false
    })
}))

vi.mock('@/hooks/queries/useTasks', () => ({
    useTasks: (_api: unknown, filter?: { includeArchived?: boolean }) => {
        state.lastUseTasksFilter = filter
        const filtered = filter?.includeArchived === true
            ? state.tasks
            : state.tasks.filter((task) => task.archivedAt === null)
        return {
            tasks: filtered,
            isLoading: false
        }
    }
}))

vi.mock('@/hooks/queries/useWorkspaceUsers', () => ({
    useActiveWorkspaceUser: () => ({
        activeId: state.activeUser?.id ?? null,
        activeUser: state.activeUser,
        workspaceUsers: state.activeUser ? [state.activeUser] : [],
        isLoading: false
    }),
    useWorkspaceUserPreferences: () => ({
        preferences: state.preferences,
        isLoading: false
    })
}))

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: apiMocks,
        token: state.token,
        baseUrl: state.baseUrl
    })
}))

vi.mock('@/components/SessionView', () => ({
    SessionView: (props: { sessionId: string; embedded?: boolean; hideTaskHandoffBanner?: boolean }) => {
        state.lastSessionViewProps = props
        return (
            <div data-testid="mock-session-view">session:{props.sessionId}</div>
        )
    }
}))

import GoalPage from './goal'

function makeGoal(overrides: Partial<TaskGoal> = {}): TaskGoal {
    return {
        id: 'goal-1',
        namespace: 'default',
        workspaceUserId: 'user-1',
        title: '做出满意的 PPT',
        status: 'active',
        pauseReason: null,
        machineId: 'machine-1',
        workdir: '/home/dev/demo-project',
        isolation: 'worktree',
        brief: {
            goal: '交付 4 页精华版可编辑幻灯片与两支短片',
            accept: '1. 四页内容完整\n2. 视频自动播放',
            dont: '不要改动源文件'
        },
        briefConfirmedAt: 1000,
        pendingBrief: null,
        grantLevel: 2,
        leadTaskId: 'task-lead',
        taskIds: ['task-1', 'task-2'],
        cardBudget: 12,
        wakesToday: 5,
        asks: [],
        createdAt: 1000,
        updatedAt: 2000,
        doneAt: null,
        ...overrides
    }
}

function makeLeadTask(): TaskSummary {
    return {
        id: 'task-lead',
        title: '做出满意的 PPT',
        column: 'running',
        archivedAt: null,
        pullRequest: null,
        spawn: {
            flavor: 'agy',
            model: 'lead-model-v1'
        },
        currentSessionId: 'session-lead'
    } as unknown as TaskSummary
}

function renderGoalPage() {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } }
    })
    const ui = () => (
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <GoalPage />
            </I18nProvider>
        </QueryClientProvider>
    )
    const rendered = render(ui())
    return {
        ...rendered,
        queryClient,
        rerenderPage: () => rendered.rerender(ui())
    }
}

describe('GoalPage calm layout, smart strip, and cross-device grant memory', () => {
    beforeEach(() => {
        window.sessionStorage.clear()
        state.goalId = 'goal-1'
        state.tasks = [makeLeadTask()]
        state.token = undefined
        state.baseUrl = undefined
        state.lastUseTasksFilter = undefined
        state.lastSessionViewProps = null
        clearMessageWindow('session-lead')
        apiMocks.getMessages.mockReset()
        apiMocks.getMessages.mockResolvedValue({
            messages: [],
            page: {
                direction: 'latest' as const,
                limit: 30,
                epoch: 0,
                reset: false,
                nextBeforeAt: null,
                nextBeforeSeq: null,
                nextAfterAt: null,
                nextAfterSeq: null,
                snapshotHeadAt: null,
                snapshotHeadSeq: null,
                hasMore: false
            }
        })
        state.activeUser = {
            id: 'user-1',
            namespace: 'default',
            name: 'Owner',
            paths: ['/home/dev/demo-project'],
            pilot: true,
            createdAt: 1000,
            updatedAt: 1000
        }
        state.preferences = {}
        apiMocks.taskGoalAction.mockReset()
        apiMocks.taskGoalAction.mockResolvedValue({})
        apiMocks.answerTaskGoalAsk.mockReset()
        apiMocks.answerTaskGoalAsk.mockResolvedValue({})
        apiMocks.updateWorkspaceUserPreferences.mockReset()
        apiMocks.updateWorkspaceUserPreferences.mockImplementation(async (id, patch) => ({
            workspaceUserId: id,
            preferences: { ...(state.preferences ?? {}), ...patch },
            updatedAt: 2000
        }))
    })

    afterEach(() => {
        cleanup()
    })

    it('keeps active goals collapsed with a calm subtitle and hides orchestrator meters by default', () => {
        state.goals = [makeGoal({ status: 'active', isolation: 'simple', taskIds: ['task-1', 'task-2'], cardBudget: 12, wakesToday: 5 })]
        renderGoalPage()

        expect(screen.queryByTestId('goal-strip')).toBeNull()
        const subtitle = screen.getByTestId('goal-header-subtitle')
        expect(subtitle.textContent).toContain('demo-project')
        expect(subtitle.textContent).not.toMatch(/2\/12/)
        expect(subtitle.textContent).not.toMatch(/Direct dir|目录直跑/)
        expect(subtitle.textContent).not.toContain('lead-model-v1')
        expect(screen.queryByTestId('goal-limit-alert')).toBeNull()

        const toggle = screen.getByTestId('goal-strip-toggle')
        expect(toggle.getAttribute('aria-expanded')).toBe('false')

        // Expanding reveals cards/actions without persistent budget/wakes meters or grant select
        fireEvent.click(toggle)
        const strip = screen.getByTestId('goal-strip')
        expect(toggle.getAttribute('aria-expanded')).toBe('true')
        expect(window.sessionStorage.getItem('dugong.goalStripCollapsed.goal-1')).toBe('0')
        expect(strip.textContent).not.toMatch(/Cards 2\/12|卡 2\/12/)
        expect(strip.textContent).not.toMatch(/Wakes today|今天唤醒/)
        expect(screen.queryByTestId('goal-details')).toBeNull()
        expect(screen.queryByTestId('goal-details-grant-select')).toBeNull()

        // Collapsing persists user choice
        fireEvent.click(toggle)
        expect(screen.queryByTestId('goal-strip')).toBeNull()
        expect(window.sessionStorage.getItem('dugong.goalStripCollapsed.goal-1')).toBe('1')
    })

    it('auto-expands on review/paused/asks states and supports quick Finish when review is manually collapsed', () => {
        state.goals = [makeGoal({ status: 'review' })]
        renderGoalPage()

        // Review needs owner acceptance, so it auto-expands
        expect(screen.getByTestId('goal-strip')).toBeTruthy()
        const toggle = screen.getByTestId('goal-strip-toggle')
        expect(toggle.getAttribute('aria-expanded')).toBe('true')

        // Manual collapse still shows quick Finish in header, which opens the finish panel
        fireEvent.click(toggle)
        expect(screen.queryByTestId('goal-strip')).toBeNull()
        const finishButton = screen.getByRole('button', { name: /Finish goal|完成目标/ })
        fireEvent.click(finishButton)

        expect(screen.getByTestId('goal-strip')).toBeTruthy()
        expect(screen.getByTestId('goal-finish')).toBeTruthy()
    })

    it('renders Continue work button in review state (expanded strip and collapsed header) and triggers resume directly', async () => {
        state.goals = [makeGoal({ status: 'review' })]
        renderGoalPage()

        // Expanded review strip renders Continue work next to Finish goal and triggers resume
        const expandedContinue = screen.getByRole('button', { name: /Continue work|继续推进/ })
        fireEvent.click(expandedContinue)
        await waitFor(() => {
            expect(apiMocks.taskGoalAction).toHaveBeenCalledWith('goal-1', 'resume', undefined)
        })

        // Opening the finish confirmation panel then clicking Continue work closes it and triggers resume
        fireEvent.click(screen.getByRole('button', { name: /Finish goal|完成目标/ }))
        expect(screen.getByTestId('goal-finish')).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: /Continue work|继续推进/ }))
        expect(screen.queryByTestId('goal-finish')).toBeNull()
        await waitFor(() => {
            expect(apiMocks.taskGoalAction).toHaveBeenCalledTimes(2)
            expect(apiMocks.taskGoalAction).toHaveBeenLastCalledWith('goal-1', 'resume', undefined)
        })

        // Collapsed review header also offers one-click Continue work
        fireEvent.click(screen.getByTestId('goal-strip-toggle'))
        expect(screen.queryByTestId('goal-strip')).toBeNull()
        const collapsedContinue = screen.getByRole('button', { name: /Continue work|继续推进/ })
        fireEvent.click(collapsedContinue)
        await waitFor(() => {
            expect(apiMocks.taskGoalAction).toHaveBeenCalledTimes(3)
            expect(apiMocks.taskGoalAction).toHaveBeenLastCalledWith('goal-1', 'resume', undefined)
        })
    })

    it('auto-expands when transitioning from active into an attention state even after prior manual collapse', () => {
        state.goals = [makeGoal({ status: 'active' })]
        const { rerenderPage } = renderGoalPage()

        // Manually expand then collapse during active execution
        const toggle = screen.getByTestId('goal-strip-toggle')
        fireEvent.click(toggle)
        fireEvent.click(toggle)
        expect(screen.queryByTestId('goal-strip')).toBeNull()

        // An ask arrives -> automatically expands
        state.goals = [makeGoal({
            status: 'active',
            asks: [{
                id: 'ask-1',
                kind: 'merge',
                title: 'Merge PR #42',
                detail: 'CI passed',
                taskId: 'task-1',
                runId: null,
                createdAt: 1500
            }]
        })]
        rerenderPage()
        expect(screen.getByTestId('goal-strip')).toBeTruthy()

        // Once asks clear, falls back to collapsed automatically
        state.goals = [makeGoal({ status: 'active', asks: [] })]
        rerenderPage()
        expect(screen.queryByTestId('goal-strip')).toBeNull()
    })

    it('surfaces limit warning and Allow more button when card budget or daily wakes approach limits', async () => {
        const elevenCards = Array.from({ length: 11 }, (_, i) => `task-${i + 1}`)
        state.goals = [makeGoal({
            status: 'active',
            taskIds: elevenCards,
            cardBudget: 12,
            wakesToday: TASK_GOAL_DAILY_WAKES - 5
        })]
        renderGoalPage()

        // Visible immediately even while active strip is collapsed
        expect(screen.queryByTestId('goal-strip')).toBeNull()
        const alert = screen.getByTestId('goal-limit-alert')
        expect(alert.textContent).toContain('11/12')
        expect(alert.textContent).toContain(`${TASK_GOAL_DAILY_WAKES - 5}/${TASK_GOAL_DAILY_WAKES}`)

        const addMore = screen.getByRole('button', { name: /Allow 12 more|再给 12 张/ })
        fireEvent.click(addMore)
        await waitFor(() => {
            expect(apiMocks.taskGoalAction).toHaveBeenCalledWith('goal-1', 'budget', undefined)
        })
    })

    it('reveals full orchestration metrics, isolation, lead model, and grant selector when details are expanded', async () => {
        state.goals = [makeGoal({
            status: 'active',
            isolation: 'simple',
            grantLevel: 2,
            taskIds: ['task-1', 'task-2'],
            cardBudget: 12,
            wakesToday: 7
        })]
        const { queryClient } = renderGoalPage()

        fireEvent.click(screen.getByTestId('goal-strip-toggle'))
        const detailsToggle = screen.getByTestId('goal-details-toggle')
        expect(detailsToggle.getAttribute('aria-expanded')).toBe('false')
        expect(screen.queryByTestId('goal-details')).toBeNull()

        fireEvent.click(detailsToggle)
        expect(detailsToggle.getAttribute('aria-expanded')).toBe('true')
        const details = screen.getByTestId('goal-details')
        expect(details.textContent).toMatch(/2\/12/)
        expect(details.textContent).toMatch(new RegExp(`7/${TASK_GOAL_DAILY_WAKES}`))
        expect(details.textContent).toMatch(/Direct dir|目录直跑/)
        expect(details.textContent).toContain('lead-model-v1')

        const grantSelect = screen.getByTestId('goal-details-grant-select') as HTMLSelectElement
        expect(grantSelect.value).toBe('2')
        fireEvent.change(grantSelect, { target: { value: '3' } })

        await waitFor(() => {
            expect(apiMocks.taskGoalAction).toHaveBeenCalledWith('goal-1', 'grant', { grantLevel: 3 })
            expect(apiMocks.updateWorkspaceUserPreferences).toHaveBeenCalledWith('user-1', { defaultGoalGrantLevel: 3 })
        })
        await waitFor(() => {
            const cached = queryClient.getQueryData<{ preferences: WorkspaceUserPreferences }>(
                queryKeys.workspaceUserPreferences('user-1')
            )
            expect(cached?.preferences.defaultGoalGrantLevel).toBe(3)
        })
    })

    it('shows compact remembered grant in brief confirmation, expands radio picker on Change, saves preference and auto-collapses on confirm', async () => {
        state.preferences = { defaultGoalGrantLevel: 3 }
        state.goals = [makeGoal({ status: 'aligning', isolation: 'worktree', briefConfirmedAt: null })]
        const { queryClient } = renderGoalPage()

        expect(screen.getByTestId('goal-strip')).toBeTruthy()
        const summary = screen.getByTestId('goal-grant-summary')
        expect(summary.textContent).toMatch(/May merge and deploy|能合并和部署/)
        // Radio picker is collapsed by default
        expect(screen.queryByTestId('goal-grant-picker')).toBeNull()

        // Clicking Change reveals the 3-option radio group and description
        fireEvent.click(screen.getByTestId('goal-grant-edit'))
        expect(screen.getByTestId('goal-grant-picker')).toBeTruthy()
        const radios = screen.getAllByRole('radio')
        expect(radios).toHaveLength(3)
        expect(radios[2].getAttribute('aria-checked')).toBe('true')

        // Picking level 2 updates summary and persists cross-device preference
        fireEvent.click(radios[1])
        expect(summary.textContent).toMatch(/May merge|能合并/)
        await waitFor(() => {
            expect(apiMocks.updateWorkspaceUserPreferences).toHaveBeenCalledWith('user-1', { defaultGoalGrantLevel: 2 })
        })

        // Confirming brief submits selected grant, writes preference + cache, and auto-collapses strip
        fireEvent.click(screen.getByRole('button', { name: /Confirm brief|确认说明/ }))
        await waitFor(() => {
            expect(apiMocks.taskGoalAction).toHaveBeenCalledWith('goal-1', 'confirm', { grantLevel: 2 })
            expect(screen.queryByTestId('goal-strip')).toBeNull()
        })
        await waitFor(() => {
            const cached = queryClient.getQueryData<{ preferences: WorkspaceUserPreferences }>(
                queryKeys.workspaceUserPreferences('user-1')
            )
            expect(cached?.preferences.defaultGoalGrantLevel).toBe(2)
        })
    })

    it('keeps strip expanded after confirm if the user manually expanded it, and defaults simple isolation to level 1', async () => {
        state.preferences = { defaultGoalGrantLevel: 3 }
        state.goals = [makeGoal({ status: 'aligning', isolation: 'simple', briefConfirmedAt: null })]
        renderGoalPage()

        // Simple non-Git goal defaults to level 1 even when remembered preference is 3
        const summary = screen.getByTestId('goal-grant-summary')
        expect(summary.textContent).toMatch(/Cards only|只开卡/)

        // User explicitly collapses then manually expands
        const toggle = screen.getByTestId('goal-strip-toggle')
        fireEvent.click(toggle)
        expect(screen.queryByTestId('goal-strip')).toBeNull()
        fireEvent.click(toggle)
        expect(screen.getByTestId('goal-strip')).toBeTruthy()

        // Explicit grant change is respected even in simple mode
        fireEvent.click(screen.getByTestId('goal-grant-edit'))
        fireEvent.click(screen.getAllByRole('radio')[1])
        expect(screen.getByTestId('goal-grant-summary').textContent).toMatch(/May merge|能合并/)

        fireEvent.click(screen.getByRole('button', { name: /Confirm brief|确认说明/ }))
        await waitFor(() => {
            expect(apiMocks.taskGoalAction).toHaveBeenCalledWith('goal-1', 'confirm', { grantLevel: 2 })
        })
        // Remains expanded because the user manually clicked Expand
        expect(screen.getByTestId('goal-strip')).toBeTruthy()
    })

    it('adopts asynchronously loaded defaultGoalGrantLevel unless the user already changed it', () => {
        state.preferences = null
        state.goals = [makeGoal({ status: 'aligning', isolation: 'worktree', briefConfirmedAt: null })]
        const { rerenderPage } = renderGoalPage()

        expect(screen.getByTestId('goal-grant-summary').textContent).toMatch(/May merge|能合并/)

        // Preferences finish loading before any user edit -> adopts remembered level 3
        state.preferences = { defaultGoalGrantLevel: 3 }
        rerenderPage()
        expect(screen.getByTestId('goal-grant-summary').textContent).toMatch(/May merge and deploy|能合并和部署/)

        // User explicitly changes to level 1 -> later preference updates do not overwrite user choice
        fireEvent.click(screen.getByTestId('goal-grant-edit'))
        fireEvent.click(screen.getAllByRole('radio')[0])
        expect(screen.getByTestId('goal-grant-summary').textContent).toMatch(/Cards only|只开卡/)

        state.preferences = { defaultGoalGrantLevel: 2 }
        rerenderPage()
        expect(screen.getByTestId('goal-grant-summary').textContent).toMatch(/Cards only|只开卡/)
    })

    it('renders done goal child cards as Done rather than Running even with stale lastRunStatus', () => {
        state.goals = [makeGoal({ status: 'active', taskIds: ['task-done'] })]
        state.tasks = [
            makeLeadTask(),
            {
                id: 'task-done',
                title: '已合入子卡',
                column: 'done',
                lastRunStatus: 'running',
                archivedAt: null,
                pullRequest: null,
                spawn: { flavor: 'agy' },
                currentSessionId: 'session-done'
            } as unknown as TaskSummary
        ]
        renderGoalPage()

        fireEvent.click(screen.getByTestId('goal-strip-toggle'))
        const strip = screen.getByTestId('goal-strip')
        expect(strip.textContent).toContain('已合入子卡')
        expect(strip.textContent).toMatch(/Done|已完成/)
        expect(strip.textContent).not.toMatch(/· Running|· 运行中/)
    })

    it('suppresses TaskHandoffBanner on the lead SessionView and still resolves an archived lead without leaking archived child cards', () => {
        state.goals = [makeGoal({ status: 'active', taskIds: ['task-live', 'task-archived'] })]
        state.tasks = [
            {
                ...makeLeadTask(),
                archivedAt: 123456
            } as unknown as TaskSummary,
            {
                id: 'task-live',
                title: '活跃子卡',
                column: 'running',
                archivedAt: null,
                pullRequest: null,
                spawn: { flavor: 'agy' },
                currentSessionId: 'session-live'
            } as unknown as TaskSummary,
            {
                id: 'task-archived',
                title: '已归档子卡',
                column: 'done',
                archivedAt: 999999,
                pullRequest: null,
                spawn: { flavor: 'agy' },
                currentSessionId: 'session-archived'
            } as unknown as TaskSummary
        ]
        renderGoalPage()

        expect(state.lastUseTasksFilter).toEqual({ includeArchived: true })
        expect(screen.getByTestId('mock-session-view').textContent).toBe('session:session-lead')
        expect(state.lastSessionViewProps).toMatchObject({
            sessionId: 'session-lead',
            embedded: true,
            hideTaskHandoffBanner: true
        })

        fireEvent.click(screen.getByTestId('goal-strip-toggle'))
        const strip = screen.getByTestId('goal-strip')
        expect(strip.textContent).toContain('活跃子卡')
        expect(strip.textContent).not.toContain('已归档子卡')
    })

    it('subscribes to the lead session SSE stream and resyncs messages on non-resumed connect', async () => {
        class StubEventSource {
            static instances: StubEventSource[] = []
            static readonly CONNECTING = 0
            static readonly OPEN = 1
            static readonly CLOSED = 2
            url: string
            readyState = StubEventSource.CONNECTING
            onopen: (() => void) | null = null
            onmessage: ((event: MessageEvent<string>) => void) | null = null
            onerror: ((error: unknown) => void) | null = null
            constructor(url: string) {
                this.url = url
                StubEventSource.instances.push(this)
            }
            close() { this.readyState = StubEventSource.CLOSED }
        }
        vi.stubGlobal('EventSource', StubEventSource)
        try {
            state.goals = [makeGoal({ status: 'active' })]
            state.token = 'goal-token'
            state.baseUrl = 'http://localhost'
            renderGoalPage()

            await waitFor(() => {
                expect(StubEventSource.instances).toHaveLength(1)
            })
            const source = StubEventSource.instances[0]!
            expect(new URL(source.url).searchParams.get('sessionId')).toBe('session-lead')

            source.readyState = StubEventSource.OPEN
            source.onopen?.()
            source.onmessage?.({
                data: JSON.stringify({
                    type: 'connection-changed',
                    data: { status: 'connected', subscriptionId: 'sub-lead', resume: 'gap', serverTime: 1000 }
                }),
                lastEventId: ''
            } as MessageEvent<string>)

            await waitFor(() => {
                expect(apiMocks.getMessages).toHaveBeenCalledWith('session-lead', { limit: 30 })
            })
        } finally {
            vi.unstubAllGlobals()
            clearMessageWindow('session-lead')
        }
    })

    it('marks the lead session as seen on open and refreshes watermark on live lead updates', async () => {
        localStorage.clear()
        try {
            let leadUpdatedAt = 5000
            const getSessions = vi.fn(async () => ({
                sessions: [{
                    id: 'session-lead',
                    active: true,
                    thinking: false,
                    pendingRequestsCount: 0,
                    updatedAt: leadUpdatedAt
                }]
            }))
            ;(apiMocks as Record<string, unknown>).getSessions = getSessions
            state.goals = [makeGoal({ status: 'aligning', brief: null, briefConfirmedAt: null })]
            state.tasks = [{ ...makeLeadTask(), column: 'review', updatedAt: 4000 } as unknown as TaskSummary]

            const { queryClient } = renderGoalPage()

            await waitFor(() => {
                expect(getSessionLastSeenAt('session-lead')).toBe(5000)
            })

            // Live lead update arrives while viewing GoalPage -> watermark advances in sync.
            leadUpdatedAt = 9000
            await queryClient.invalidateQueries({ queryKey: queryKeys.sessions })

            await waitFor(() => {
                expect(getSessionLastSeenAt('session-lead')).toBe(9000)
            })
        } finally {
            delete (apiMocks as Record<string, unknown>).getSessions
            localStorage.clear()
        }
    })
})
