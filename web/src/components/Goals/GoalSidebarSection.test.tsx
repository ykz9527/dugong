// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { TaskGoal, TaskSummary } from '@hapi/protocol'
import { I18nProvider } from '@/lib/i18n-context'
import { GoalSidebarSection } from './GoalSidebarSection'
import { buildGoalView } from './goalView'

vi.mock('@tanstack/react-router', () => ({
    Link: ({ children, to, params, resetScroll: _resetScroll, ...rest }: {
        children: React.ReactNode
        to: string
        params?: { goalId?: string }
        resetScroll?: boolean
        [key: string]: unknown
    }) => (
        <a href={params?.goalId ? `/sessions/goals/${params.goalId}` : to} {...rest}>
            {children}
        </a>
    )
}))

afterEach(() => {
    cleanup()
    localStorage.clear()
})

function makeGoal(patch: Partial<TaskGoal> = {}): TaskGoal {
    return {
        id: 'g-1',
        namespace: 'default',
        workspaceUserId: 'u-1',
        title: 'Ship goal status',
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
        updatedAt: 1,
        doneAt: null,
        ...patch
    }
}

function makeTask(id: string, patch: Partial<TaskSummary> = {}): TaskSummary {
    return {
        id,
        title: id,
        column: 'ready',
        archivedAt: null,
        pullRequest: null,
        currentSessionId: null,
        ...patch
    } as unknown as TaskSummary
}

describe('GoalSidebarSection', () => {
    it('renders 3-tone StatusDot (red attention, pulsing black working, grey idle) without altering ledger shell', () => {
        const tasksById = new Map<string, TaskSummary>([
            ['lead-att', makeTask('lead-att', { column: 'review', currentSessionId: 's-att' })],
            ['lead-perm', makeTask('lead-perm', { column: 'running', currentSessionId: 's-perm' })],
            ['lead-work', makeTask('lead-work', { column: 'running', currentSessionId: 's-work' })],
            ['lead-idle', makeTask('lead-idle', { column: 'review', currentSessionId: 's-idle' })]
        ])

        const views = [
            buildGoalView(makeGoal({ id: 'g-att', title: 'Aligning reply', status: 'aligning', brief: null, briefConfirmedAt: null, leadTaskId: 'lead-att' }), tasksById, {
                leadSession: { active: true, thinking: false, pendingRequestsCount: 0, updatedAt: 500 },
                leadUnread: true
            }),
            buildGoalView(makeGoal({ id: 'g-perm', title: 'Lead approval', leadTaskId: 'lead-perm' }), tasksById, {
                leadSession: { active: true, thinking: false, pendingRequestsCount: 1, updatedAt: 500 }
            }),
            buildGoalView(makeGoal({ id: 'g-work', title: 'Thinking lead', leadTaskId: 'lead-work' }), tasksById, {
                leadSession: { active: true, thinking: true, pendingRequestsCount: 0, updatedAt: 500 }
            }),
            buildGoalView(makeGoal({ id: 'g-idle', title: 'Quiet goal', leadTaskId: 'lead-idle' }), tasksById, {
                leadSession: { active: true, thinking: false, pendingRequestsCount: 0, updatedAt: 500 },
                leadUnread: false
            })
        ]

        render(
            <I18nProvider>
                <GoalSidebarSection
                    views={views}
                    selectedGoalId="g-work"
                    renderTask={(task) => <div key={task.id}>{task.title}</div>}
                />
            </I18nProvider>
        )

        const attLink = screen.getByText('Aligning reply').closest('a') as HTMLElement
        expect(attLink.getAttribute('data-goal-state')).toBe('attention')
        expect(attLink.querySelector('span[aria-hidden="true"]')?.className).toContain('bg-[var(--app-accent)]')
        expect(attLink.textContent).toContain('Your reply')

        const permLink = screen.getByText('Lead approval').closest('a') as HTMLElement
        expect(permLink.getAttribute('data-goal-state')).toBe('attention')
        expect(permLink.querySelector('span[aria-hidden="true"]')?.className).toContain('bg-[var(--app-accent)]')
        expect(permLink.textContent).toContain('Needs approval')

        const workLink = screen.getByText('Thinking lead').closest('a') as HTMLElement
        expect(workLink.getAttribute('data-goal-state')).toBe('working')
        const workDotClass = workLink.querySelector('span[aria-hidden="true"]')?.className ?? ''
        expect(workDotClass).toContain('animate-pulse')
        expect(workDotClass).toContain('!bg-current')

        const idleLink = screen.getByText('Quiet goal').closest('a') as HTMLElement
        expect(idleLink.getAttribute('data-goal-state')).toBe('idle')
        expect(idleLink.querySelector('span[aria-hidden="true"]')?.className).toContain('bg-[var(--p-grey-3)]')
    })
})
