// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { TaskGoal, TaskSummary } from '@hapi/protocol'
import { buildGoalView } from '@/components/Goals/goalView'
import { I18nProvider } from '@/lib/i18n-context'
import { DispatchGoals } from './DispatchGoals'

afterEach(() => {
    cleanup()
    localStorage.clear()
})

function makeGoal(patch: Partial<TaskGoal> = {}): TaskGoal {
    return {
        id: 'g-1',
        namespace: 'default',
        workspaceUserId: 'u-1',
        title: 'Demo Goal',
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

describe('DispatchGoals', () => {
    it('shares unified StatusDot states, lead approval/reply labels, and header summary counts', () => {
        const onOpenGoal = vi.fn()
        const tasksById = new Map<string, TaskSummary>([
            ['l-perm', makeTask('l-perm', { column: 'running', currentSessionId: 's-perm' })],
            ['l-reply', makeTask('l-reply', { column: 'review', currentSessionId: 's-reply' })],
            ['l-work', makeTask('l-work', { column: 'running', currentSessionId: 's-work' })],
            ['l-idle', makeTask('l-idle', { column: 'review', currentSessionId: 's-idle' })]
        ])

        const views = [
            buildGoalView(makeGoal({ id: 'g-perm', title: 'Approval goal', leadTaskId: 'l-perm' }), tasksById, {
                leadSession: { active: true, thinking: false, pendingRequestsCount: 2, updatedAt: 500 }
            }),
            buildGoalView(makeGoal({ id: 'g-reply', title: 'Reply goal', status: 'aligning', brief: null, briefConfirmedAt: null, leadTaskId: 'l-reply' }), tasksById, {
                leadSession: { active: true, thinking: false, pendingRequestsCount: 0, updatedAt: 500 },
                leadUnread: true
            }),
            buildGoalView(makeGoal({ id: 'g-work', title: 'Running goal', leadTaskId: 'l-work' }), tasksById, {
                leadSession: { active: true, thinking: true, pendingRequestsCount: 0, updatedAt: 500 }
            }),
            buildGoalView(makeGoal({ id: 'g-idle', title: 'Idle goal', leadTaskId: 'l-idle' }), tasksById, {
                leadSession: { active: true, thinking: false, pendingRequestsCount: 0, updatedAt: 500 },
                leadUnread: false
            })
        ]

        render(
            <I18nProvider>
                <DispatchGoals
                    views={views}
                    busy={false}
                    error={null}
                    onAction={vi.fn()}
                    onOpenGoal={onOpenGoal}
                />
            </I18nProvider>
        )

        const section = screen.getByTestId('dispatch-goals-section')
        expect(section.textContent).toContain('2 needs you')
        expect(section.textContent).toContain('1 active')

        const permRow = section.querySelector('[data-goal-row="g-perm"]') as HTMLElement
        expect(permRow.getAttribute('data-goal-state')).toBe('attention')
        expect(permRow.querySelector('span[aria-hidden="true"]')?.className).toContain('bg-[var(--app-accent)]')
        expect(permRow.textContent).toContain('2 pending approval')

        const replyRow = section.querySelector('[data-goal-row="g-reply"]') as HTMLElement
        expect(replyRow.getAttribute('data-goal-state')).toBe('attention')
        expect(replyRow.textContent).toContain('Your reply')

        const workRow = section.querySelector('[data-goal-row="g-work"]') as HTMLElement
        expect(workRow.getAttribute('data-goal-state')).toBe('working')
        expect(workRow.querySelector('span[aria-hidden="true"]')?.className).toContain('animate-pulse')

        const idleRow = section.querySelector('[data-goal-row="g-idle"]') as HTMLElement
        expect(idleRow.getAttribute('data-goal-state')).toBe('idle')
        expect(idleRow.querySelector('span[aria-hidden="true"]')?.className).toContain('bg-[var(--p-grey-3)]')

        fireEvent.click(screen.getByText('Approval goal'))
        expect(onOpenGoal).toHaveBeenCalledWith('g-perm')
    })
})
