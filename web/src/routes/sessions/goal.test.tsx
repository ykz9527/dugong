// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { TaskGoal, TaskSummary } from '@hapi/protocol'
import { I18nProvider } from '@/lib/i18n-context'

const state = vi.hoisted(() => ({
    goalId: 'goal-1',
    goals: [] as TaskGoal[],
    tasks: [] as TaskSummary[]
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
    useTasks: () => ({
        tasks: state.tasks,
        isLoading: false
    })
}))

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: {
            taskGoalAction: vi.fn(async () => ({})),
            answerTaskGoalAsk: vi.fn(async () => ({}))
        }
    })
}))

vi.mock('@/components/SessionView', () => ({
    SessionView: ({ sessionId }: { sessionId: string }) => (
        <div data-testid="mock-session-view">session:{sessionId}</div>
    )
}))

import GoalPage from './goal'

function makeGoal(overrides: Partial<TaskGoal> = {}): TaskGoal {
    return {
        id: 'goal-1',
        namespace: 'default',
        workspaceUserId: 'user-1',
        title: '做出满意的 PPT',
        status: 'review',
        pauseReason: null,
        machineId: 'machine-1',
        workdir: '/home/fdse/ytest/pppt',
        isolation: 'simple',
        brief: {
            goal: '交付 4 页精华版原生可编辑 PPTX 与两支自动播放短片',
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
            model: 'gemini-4-neon-xhigh'
        },
        currentSessionId: 'session-lead'
    } as unknown as TaskSummary
}

function renderGoalPage() {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } }
    })
    return render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <GoalPage />
            </I18nProvider>
        </QueryClientProvider>
    )
}

describe('GoalPage collapsible header strip', () => {
    beforeEach(() => {
        window.sessionStorage.clear()
        state.goalId = 'goal-1'
        state.tasks = [makeLeadTask()]
    })

    afterEach(() => {
        cleanup()
    })

    it('defaults to collapsed in review status so chat stays unobstructed, with quick Finish and expand toggle', () => {
        state.goals = [makeGoal({ status: 'review' })]
        renderGoalPage()

        expect(screen.queryByTestId('goal-strip')).toBeNull()
        const toggle = screen.getByTestId('goal-strip-toggle')
        expect(toggle.getAttribute('aria-expanded')).toBe('false')

        // Clicking expand reveals the full strip
        fireEvent.click(toggle)
        expect(screen.getByTestId('goal-strip')).toBeTruthy()
        expect(toggle.getAttribute('aria-expanded')).toBe('true')
        expect(window.sessionStorage.getItem('dugong.goalStripCollapsed.goal-1')).toBe('0')

        // Clicking collapse hides it again and persists choice
        fireEvent.click(toggle)
        expect(screen.queryByTestId('goal-strip')).toBeNull()
        expect(window.sessionStorage.getItem('dugong.goalStripCollapsed.goal-1')).toBe('1')
    })

    it('opens the finish confirmation panel when clicking Finish from the collapsed review header', () => {
        state.goals = [makeGoal({ status: 'review' })]
        renderGoalPage()

        expect(screen.queryByTestId('goal-strip')).toBeNull()
        const finishButtons = screen.getAllByRole('button', { name: /Finish goal|完成目标/ })
        fireEvent.click(finishButtons[0])

        expect(screen.getByTestId('goal-strip')).toBeTruthy()
        expect(screen.getByTestId('goal-finish')).toBeTruthy()
    })

    it('defaults to expanded when the brief waits for confirmation and allows manual collapse', () => {
        state.goals = [makeGoal({ status: 'aligning', briefConfirmedAt: null })]
        renderGoalPage()

        expect(screen.getByTestId('goal-strip')).toBeTruthy()
        const toggle = screen.getByTestId('goal-strip-toggle')
        expect(toggle.getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(toggle)
        expect(screen.queryByTestId('goal-strip')).toBeNull()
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
                spawn: { flavor: 'claude' },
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
})
