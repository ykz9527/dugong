// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { CREATABLE_AGENT_FLAVORS, type TaskAutoReview, type TaskHandoff, type TaskPullRequest, type TaskSummary, type WorkspaceUser } from '@hapi/protocol'
import { ApiError, type ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider, useToast, type Toast } from '@/lib/toast-context'
import { setActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import { TaskHandoffBanner } from './TaskHandoffBanner'

function ToastRecorder(props: { onChange: (toasts: Toast[]) => void }) {
    const { toasts } = useToast()
    props.onChange(toasts)
    return null
}

afterEach(() => {
    cleanup()
    setActiveWorkspaceUserId(null)
    localStorage.removeItem('hapi-lang')
})

const PULL: TaskPullRequest = {
    url: 'https://github.com/ykz9527/dugong/pull/42',
    number: 42,
    state: 'open',
    title: 'Add handoff card',
    headBranch: 'feat/handoff',
    baseBranch: 'main',
    isDraft: false,
    mergeable: true,
    checks: 'passing',
    mergeState: 'clean',
    checkedAt: 1,
    headSha: 'aaaaaaa1111'
}

const HANDOFF_V2: TaskHandoff = {
    id: 'h-2',
    taskId: 't-1',
    version: 2,
    headSha: 'aaaaaaa1111',
    changes: ['Hub caches model lists per machine', 'Added dark-mode border token'],
    checks: [
        { text: 'Both machines list models independently', status: 'pass' },
        { text: 'Fallback for legacy CLI?', status: 'question', detail: 'Needs owner call' }
    ],
    evidence: [
        { kind: 'test', label: 'dugong-verify assertions (4/4)', passed: true }
    ],
    decision: null,
    decisionNote: null,
    decidedAt: null,
    createdAt: 200
}

const HANDOFF_V1: TaskHandoff = {
    ...HANDOFF_V2,
    id: 'h-1',
    version: 1,
    changes: ['Hub caches model lists per machine'],
    createdAt: 100
}

const REVIEW: TaskAutoReview = {
    taskId: 't-1',
    headSha: 'aaaaaaa1111',
    prNumber: 42,
    model: 'review-model',
    outcome: 'ok',
    summary: 'Looks clean overall.',
    findings: [
        { severity: 'minor', file: 'web/src/A.tsx', line: 12, title: 'Missing timeout', detail: 'Add request timeout.' }
    ],
    error: null,
    createdAt: 210
}

function makeTask(overrides: Partial<TaskSummary> = {}): TaskSummary {
    return {
        id: 't-1',
        namespace: 'default',
        title: 'Model list per machine',
        column: 'review',
        machineId: 'm-1',
        workdir: '/home/kzz/dugong',
        isolation: 'worktree',
        worktreeName: null,
        baseRef: 'main',
        branch: 'feat/handoff',
        worktreePath: null,
        spawn: { flavor: 'codex' },
        currentSessionId: 's-1',
        lastRunId: 'r-1',
        lastRunStatus: 'succeeded',
        lastError: null,
        pullRequest: PULL,
        handoffSummary: { version: 2, evidenceCount: 1, questionCount: 1, decision: null },
        autoReviewSummary: { headSha: 'aaaaaaa1111', outcome: 'ok', majors: 0, minors: 1, pending: false },
        archivedAt: null,
        createdAt: 1,
        updatedAt: 200,
        seq: 1,
        ...overrides
    }
}

function renderBanner(options: {
    pilot?: boolean
    task?: TaskSummary
    handoffs?: TaskHandoff[]
    deployAvailable?: boolean
    reviews?: TaskAutoReview[]
    overrides?: Partial<ApiClient>
} = {}) {
    const pilotUser: WorkspaceUser = {
        id: 'u-kzz',
        namespace: 'default',
        name: 'kzz',
        paths: ['/home/kzz'],
        pilot: options.pilot ?? true,
        createdAt: 1,
        updatedAt: 1
    }
    setActiveWorkspaceUserId(pilotUser.id)
    const acceptTaskHandoff = vi.fn(async () => ({
        task: makeTask({ column: 'done', archivedAt: 500 }),
        handoff: { ...HANDOFF_V2, decision: 'accepted' as const },
        autoArchived: true
    }))
    const rejectTaskHandoff = vi.fn(async () => ({ task: makeTask({ column: 'running' }), handoff: { ...HANDOFF_V2, decision: 'rejected' as const } }))
    const mergeTaskPullRequest = vi.fn(async () => ({
        task: makeTask({ column: 'done', archivedAt: 500 }),
        pullRequest: { ...PULL, state: 'merged' as const, mergeCommitSha: 'deadbeef' },
        handoff: { ...HANDOFF_V2, decision: 'merged' as const },
        deploy: { started: true, runId: 'd-1' },
        autoArchived: true
    }))
    const unarchiveTask = vi.fn(async () => ({ task: makeTask({ column: 'done', archivedAt: null }) }))
    const finishTaskWorktree = vi.fn(async () => ({ task: makeTask({ column: 'running' }), sessionId: 's-1' }))

    const api = {
        getWorkspaceUsers: vi.fn(async () => ({ workspaceUsers: [pilotUser] })),
        getTasks: vi.fn(async () => ({ tasks: [options.task ?? makeTask()], counts: { review: 1 } })),
        getTaskHandoffs: vi.fn(async () => ({
            handoffs: options.handoffs ?? [HANDOFF_V2, HANDOFF_V1],
            deployAvailable: options.deployAvailable ?? true
        })),
        getTaskAutoReviews: vi.fn(async () => ({ reviews: options.reviews ?? [REVIEW] })),
        acceptTaskHandoff,
        rejectTaskHandoff,
        mergeTaskPullRequest,
        unarchiveTask,
        finishTaskWorktree,
        ...options.overrides
    } as unknown as ApiClient

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onOpenDeploys = vi.fn()
    const onSettled = vi.fn()
    let latestToasts: Toast[] = []
    const result = render(
        <QueryClientProvider client={client}>
            <I18nProvider>
                <ToastProvider>
                    <ToastRecorder onChange={(next) => { latestToasts = next }} />
                    <TaskHandoffBanner api={api} sessionId="s-1" onOpenDeploys={onOpenDeploys} onSettled={onSettled} />
                </ToastProvider>
            </I18nProvider>
        </QueryClientProvider>
    )
    return {
        ...result,
        client,
        acceptTaskHandoff,
        rejectTaskHandoff,
        mergeTaskPullRequest,
        unarchiveTask,
        finishTaskWorktree,
        onOpenDeploys,
        onSettled,
        getToasts: () => latestToasts
    }
}

describe('TaskHandoffBanner', () => {
    it('defaults to a summary-first banner, expands details on demand, and wires binary actions + collapse', async () => {
        const { acceptTaskHandoff, rejectTaskHandoff, mergeTaskPullRequest } = renderBanner()

        await waitFor(() => expect(screen.getByTestId('task-handoff-banner')).toBeTruthy())
        await waitFor(() => expect(screen.getByText(/Another model reviewed \(review-model\): 1 minor, no major/)).toBeTruthy())

        // Default summary view shows attention (?) checks and evidence, keeping full changes & passed checks folded.
        expect(screen.getByText('Fallback for legacy CLI?')).toBeTruthy()
        expect(screen.getByText('dugong-verify assertions (4/4)')).toBeTruthy()
        expect(screen.queryByText('Hub caches model lists per machine')).toBeNull()
        expect(screen.queryByText('Added dark-mode border token')).toBeNull()

        // Expanding "Changes & details" reveals changes, passed checks, and version diff.
        fireEvent.click(screen.getByTestId('handoff-details-toggle'))
        expect(screen.getByText('Hub caches model lists per machine')).toBeTruthy()
        expect(screen.getByText('Added dark-mode border token')).toBeTruthy()
        expect(screen.getByText('Both machines list models independently')).toBeTruthy()

        // Toggle version diff against v1: hides unchanged bullet.
        fireEvent.click(screen.getByRole('button', { name: 'Diff v1' }))
        expect(screen.queryByText('Hub caches model lists per machine')).toBeNull()
        expect(screen.getByText('Added dark-mode border token')).toBeTruthy()

        // Expand auto-review findings inside the banner.
        fireEvent.click(screen.getByRole('button', { name: 'Details (1)' }))
        expect(screen.getByText('Missing timeout')).toBeTruthy()

        // Binary action bar: Merge & deploy is primary (PR passing + deployAvailable); non-archiving expert actions live in the dropdown.
        expect(screen.getByRole('button', { name: 'Merge & deploy' })).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
        fireEvent.click(screen.getByTestId('handoff-more-actions-button'))
        fireEvent.click(screen.getByRole('button', { name: 'Accept only (no merge, no archive)' }))
        await waitFor(() => expect(acceptTaskHandoff).toHaveBeenCalledWith('t-1', { autoClose: false }))

        fireEvent.click(screen.getByRole('button', { name: 'Merge & deploy' }))
        await waitFor(() => expect(mergeTaskPullRequest).toHaveBeenCalledWith('t-1', { method: 'squash', deploy: true, autoClose: true }))
        expect(screen.getByText('Merged & archived. Deploy checks started.')).toBeTruthy()

        // Reject inline form without checking "save as rule" sends feedback and offers a one-click correction bar.
        fireEvent.click(screen.getByRole('button', { name: 'Send back…' }))
        const input = screen.getByPlaceholderText('What needs to change?')
        fireEvent.change(input, { target: { value: 'Hide legacy CLI instead' } })
        fireEvent.click(screen.getByRole('button', { name: 'Send back' }))
        await waitFor(() => expect(rejectTaskHandoff).toHaveBeenCalledWith('t-1', 'Hide legacy CLI instead'))
        expect(screen.getByTestId('task-handoff-reject-correction-bar')).toBeTruthy()

        // Collapse and re-expand cleanly.
        fireEvent.click(screen.getByRole('button', { name: /Collapse/ }))
        expect(screen.queryByRole('button', { name: 'Merge & deploy' })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: /Expand/ }))
        expect(screen.getByRole('button', { name: 'Merge & deploy' })).toBeTruthy()
    })

    it('opens MarkCorrectionDialog directly when sending back with "Also save as rule / memory" checked, even after task leaves review', async () => {
        let currentTask = makeTask({ column: 'review' })
        const getTasks = vi.fn(async () => ({ tasks: [currentTask], counts: { [currentTask.column]: 1 } }))
        const rejectTaskHandoff = vi.fn(async () => {
            currentTask = makeTask({ column: 'running' })
            return { handoff: { ...HANDOFF_V2, decision: 'rejected' as const }, messageSent: true }
        })
        const suggestCorrection = vi.fn(async () => ({
            workdir: '/repo',
            suggestion: {
                target: 'memory' as const,
                reason: 'Style preference',
                title: 'Use design tokens',
                description: 'Never hardcode rgba in components',
                content: 'Never hardcode rgba colors; always use --app-* tokens.',
                source: 'fallback' as const,
                model: null
            }
        }))

        renderBanner({
            overrides: {
                getTasks: getTasks as unknown as ApiClient['getTasks'],
                rejectTaskHandoff: rejectTaskHandoff as unknown as ApiClient['rejectTaskHandoff'],
                suggestCorrection: suggestCorrection as unknown as ApiClient['suggestCorrection']
            }
        })

        await waitFor(() => expect(screen.getByTestId('task-handoff-banner')).toBeTruthy())
        fireEvent.click(screen.getByRole('button', { name: 'Send back…' }))
        fireEvent.change(screen.getByPlaceholderText('What needs to change?'), {
            target: { value: 'Never hardcode rgba colors' }
        })
        fireEvent.click(screen.getByRole('checkbox', { name: 'Also save as rule / memory' }))
        fireEvent.click(screen.getByRole('button', { name: 'Send back' }))

        await waitFor(() => expect(rejectTaskHandoff).toHaveBeenCalledWith('t-1', 'Never hardcode rgba colors'))
        await waitFor(() => expect(screen.queryByTestId('task-handoff-banner')).toBeNull())
        await waitFor(() => expect(screen.getByTestId('mark-correction-dialog')).toBeTruthy())
        expect(suggestCorrection).toHaveBeenCalledWith(expect.objectContaining({
            messageText: 'Never hardcode rgba colors',
            sessionId: 's-1'
        }))
    })

    it('never falls back to Accept & archive when PR checks are pending, and switches to Merge & deploy once CI passes', async () => {
        let currentTask = makeTask({
            pullRequest: { ...PULL, checks: 'pending', mergeState: 'clean' }
        })
        const { client, acceptTaskHandoff } = renderBanner({
            task: currentTask,
            deployAvailable: true,
            overrides: {
                getTasks: vi.fn(async () => ({ tasks: [currentTask], counts: { review: 1 } })) as unknown as ApiClient['getTasks']
            }
        })

        const primary = await waitFor(() => screen.getByTestId('handoff-primary-action') as HTMLButtonElement)
        expect(primary.textContent).toBe('CI checks running…')
        expect(primary.disabled).toBe(true)
        await waitFor(() => {
            expect(screen.getByTestId('handoff-pr-block-hint').textContent).toBe('Switches to "Merge & deploy" once CI passes')
        })
        expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
        expect(screen.getByRole('button', { name: 'Send back…' })).toBeTruthy()

        // Secondary menu keeps merge override and explicit non-merging accept (autoClose: false).
        fireEvent.click(screen.getByTestId('handoff-more-actions-button'))
        expect(screen.getByRole('button', { name: 'Merge & deploy' })).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: 'Accept only (no merge, no archive)' }))
        await waitFor(() => expect(acceptTaskHandoff).toHaveBeenCalledWith('t-1', { autoClose: false }))

        // Once CI passes, the primary button flips automatically to enabled Merge & deploy.
        currentTask = makeTask({
            pullRequest: { ...PULL, checks: 'passing', mergeState: 'clean' }
        })
        await client.invalidateQueries({ queryKey: ['tasks'] })
        await waitFor(() => {
            const updated = screen.getByTestId('handoff-primary-action') as HTMLButtonElement
            expect(updated.textContent).toBe('Merge & deploy')
            expect(updated.disabled).toBe(false)
        })
        expect(screen.queryByTestId('handoff-pr-block-hint')).toBeNull()
    })

    it('guides Send back or View PR instead of Accept when PR checks fail or have merge conflicts, keeping expert options in More actions', async () => {
        const failing = renderBanner({
            task: makeTask({
                pullRequest: { ...PULL, checks: 'failing', mergeState: 'clean' }
            }),
            overrides: {
                getTaskHandoffs: vi.fn(async () => ({ handoffs: [HANDOFF_V2], deployAvailable: false })) as unknown as ApiClient['getTaskHandoffs']
            }
        })

        await waitFor(() => expect(screen.getByTestId('handoff-pr-block-hint')).toBeTruthy())
        expect(screen.getByTestId('handoff-pr-block-hint').textContent).toBe('CI checks failed — view PR or send back')
        expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Accept & merge' })).toBeNull()
        expect(screen.getByRole('button', { name: 'Send back…' })).toBeTruthy()
        const prLink = screen.getByTestId('handoff-view-pr-link') as HTMLAnchorElement
        expect(prLink.getAttribute('href')).toBe(PULL.url)

        fireEvent.click(screen.getByTestId('handoff-more-actions-button'))
        expect(screen.getByRole('button', { name: 'Merge PR' })).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: 'Accept only (no merge, no archive)' }))
        await waitFor(() => expect(failing.acceptTaskHandoff).toHaveBeenCalledWith('t-1', { autoClose: false }))
        failing.unmount()

        const dirty = renderBanner({
            task: makeTask({
                pullRequest: { ...PULL, checks: 'passing', mergeState: 'dirty' }
            }),
            overrides: {
                getTaskHandoffs: vi.fn(async () => ({ handoffs: [HANDOFF_V2], deployAvailable: false })) as unknown as ApiClient['getTaskHandoffs']
            }
        })

        await waitFor(() => expect(screen.getByTestId('handoff-pr-block-hint')).toBeTruthy())
        expect(screen.getByTestId('handoff-pr-block-hint').textContent).toBe('PR has merge conflicts — view PR or send back')
        expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Accept & merge' })).toBeNull()
        expect(screen.getByTestId('handoff-view-pr-link')).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Send back…' })).toBeTruthy()
        dirty.unmount()

        // Draft open PR also never falls back to Accept & archive.
        renderBanner({
            task: makeTask({
                pullRequest: { ...PULL, isDraft: true, checks: 'passing', mergeState: 'clean' }
            }),
            overrides: {
                getTaskHandoffs: vi.fn(async () => ({ handoffs: [HANDOFF_V2], deployAvailable: false })) as unknown as ApiClient['getTaskHandoffs']
            }
        })

        await waitFor(() => expect(screen.getByTestId('handoff-pr-block-hint')).toBeTruthy())
        expect(screen.getByTestId('handoff-pr-block-hint').textContent).toBe('Draft PR — mark ready for review before merging')
        expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
        expect(screen.getByTestId('handoff-view-pr-link')).toBeTruthy()
    })

    it('never renders TaskHandoffBanner for a goal lead conversation (via isGoalLead flag or goals list)', async () => {
        const byFlag = renderBanner({
            task: makeTask({
                column: 'review',
                isolation: 'simple',
                workdir: '/home/user/dugong',
                isGoalLead: true,
                pullRequest: null,
                handoffSummary: null,
                autoReviewSummary: null
            }),
            handoffs: [],
            reviews: []
        })
        await new Promise((r) => setTimeout(r, 30))
        expect(byFlag.queryByTestId('task-handoff-banner')).toBeNull()
        byFlag.unmount()

        const byGoalsList = renderBanner({
            task: makeTask({
                id: 'task-lead-1',
                column: 'review',
                pullRequest: null,
                handoffSummary: null,
                autoReviewSummary: null
            }),
            handoffs: [],
            reviews: [],
            overrides: {
                getTaskGoals: vi.fn(async () => ({
                    goals: [{
                        id: 'goal-1',
                        namespace: 'default',
                        workspaceUserId: 'u-kzz',
                        title: 'Goal',
                        status: 'active',
                        pauseReason: null,
                        machineId: 'm-1',
                        workdir: '/home/user/dugong',
                        isolation: 'simple',
                        brief: null,
                        briefConfirmedAt: null,
                        pendingBrief: null,
                        grantLevel: 1,
                        leadTaskId: 'task-lead-1',
                        taskIds: [],
                        cardBudget: 12,
                        wakesToday: 0,
                        asks: [],
                        createdAt: 1,
                        updatedAt: 1,
                        doneAt: null
                    }]
                })) as unknown as ApiClient['getTaskGoals']
            }
        })
        await waitFor(() => expect(byGoalsList.queryByTestId('task-handoff-banner')).toBeNull())
    })

    it('shows the review banner and correction rule checkbox for regular members too, and stays hidden for running cards', async () => {
        const regular = renderBanner({ pilot: false })
        await waitFor(() => expect(screen.getByTestId('task-handoff-banner')).toBeTruthy())
        fireEvent.click(screen.getByRole('button', { name: 'Send back…' }))
        expect(screen.getByRole('checkbox', { name: 'Also save as rule / memory' })).toBeTruthy()
        regular.unmount()

        const running = renderBanner({ pilot: true, task: makeTask({ column: 'running' }) })
        await new Promise((r) => setTimeout(r, 30))
        expect(running.queryByTestId('task-handoff-banner')).toBeNull()
    })

    it('renders a concise binary review bar for ordinary worktree review tasks even without handoff or PR, while hiding plain conversation cards', async () => {
        const plainTask = makeTask({
            column: 'review',
            isolation: 'worktree',
            workdir: '/home/user/dugong',
            pullRequest: null,
            handoffSummary: null,
            autoReviewSummary: null
        })
        const { acceptTaskHandoff, unmount } = renderBanner({
            pilot: false,
            task: plainTask,
            handoffs: [],
            deployAvailable: false,
            reviews: []
        })

        await waitFor(() => expect(screen.getByTestId('task-handoff-banner')).toBeTruthy())
        expect(screen.getByText('Ready for review')).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Send back…' })).toBeTruthy()

        // Expert non-archiving option is tucked behind ▾.
        fireEvent.click(screen.getByTestId('handoff-more-actions-button'))
        fireEvent.click(screen.getByRole('button', { name: 'Accept only (no archive)' }))
        await waitFor(() => expect(acceptTaskHandoff).toHaveBeenCalledWith('t-1', { autoClose: false }))

        // Primary Accept triggers one-click closure (autoClose: true).
        fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
        await waitFor(() => expect(acceptTaskHandoff).toHaveBeenCalledWith('t-1', { autoClose: true }))
        unmount()

        // Conversation cards without handoff/PR/auto-review stay hidden.
        const plainConv = renderBanner({
            pilot: false,
            task: makeTask({
                column: 'review',
                isolation: 'simple',
                workdir: '/home/user/dugong',
                spawn: { flavor: CREATABLE_AGENT_FLAVORS[0], kind: 'conversation' },
                pullRequest: null,
                handoffSummary: null,
                autoReviewSummary: null
            }),
            handoffs: [],
            deployAvailable: false,
            reviews: []
        })
        await new Promise((r) => setTimeout(r, 30))
        expect(plainConv.queryByTestId('task-handoff-banner')).toBeNull()
    })

    it('renders a lightweight non-approval wrap-up bar for simple review tasks without handoff, PR, or auto-review', async () => {
        let currentTask = makeTask({
            column: 'review',
            isolation: 'simple',
            workdir: '/home/user/dugong',
            branch: null,
            pullRequest: null,
            handoffSummary: null,
            autoReviewSummary: null
        })
        const getTasks = vi.fn(async () => ({ tasks: [currentTask], counts: { [currentTask.column]: 1 } }))
        const acceptTaskHandoff = vi.fn(async (_taskId: string, body?: { autoClose?: boolean }) => {
            if (body?.autoClose === false) {
                return { task: { ...currentTask, column: 'done' as const, archivedAt: null }, handoff: null, autoArchived: false }
            }
            currentTask = { ...currentTask, column: 'done', archivedAt: 12345 }
            return { task: currentTask, handoff: null, autoArchived: true }
        })
        const unarchiveTask = vi.fn(async () => {
            currentTask = { ...currentTask, archivedAt: null }
            return { task: currentTask }
        })

        const enView = renderBanner({
            pilot: false,
            task: currentTask,
            handoffs: [],
            deployAvailable: false,
            reviews: [],
            overrides: {
                getTasks: getTasks as unknown as ApiClient['getTasks'],
                acceptTaskHandoff: acceptTaskHandoff as unknown as ApiClient['acceptTaskHandoff'],
                unarchiveTask: unarchiveTask as unknown as ApiClient['unarchiveTask']
            }
        })

        await waitFor(() => expect(screen.getByTestId('task-handoff-banner')).toBeTruthy())
        expect(screen.getByText('Done for now')).toBeTruthy()
        expect(screen.queryByText('Ready for review')).toBeNull()
        expect(screen.getByRole('button', { name: 'Finish & archive' })).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Send back…' })).toBeNull()

        // Secondary dropdown uses lightweight "Mark done only" copy and passes autoClose: false.
        fireEvent.click(screen.getByTestId('handoff-more-actions-button'))
        expect(screen.queryByRole('button', { name: 'Accept only (no archive)' })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Mark done only' }))
        await waitFor(() => expect(acceptTaskHandoff).toHaveBeenCalledWith('t-1', { autoClose: false }))

        // Primary Finish & archive triggers one-click closure (autoClose: true) and supports Undo archive.
        fireEvent.click(screen.getByRole('button', { name: 'Finish & archive' }))
        await waitFor(() => expect(acceptTaskHandoff).toHaveBeenCalledWith('t-1', { autoClose: true }))
        await waitFor(() => expect(screen.queryByTestId('task-handoff-banner')).toBeNull())
        expect(screen.getByText('Finished and archived.')).toBeTruthy()
        fireEvent.click(screen.getByTestId('task-handoff-undo-archive'))
        await waitFor(() => expect(unarchiveTask).toHaveBeenCalledWith('t-1'))
        enView.unmount()

        // Verify zh-CN copy stays free of approval wording ("待验收" / "通过" / "打回修改").
        localStorage.setItem('hapi-lang', 'zh-CN')
        currentTask = makeTask({
            column: 'review',
            isolation: 'simple',
            workdir: '/home/user/dugong',
            branch: null,
            pullRequest: null,
            handoffSummary: null,
            autoReviewSummary: null
        })
        const zhAccept = vi.fn(async () => {
            currentTask = { ...currentTask, column: 'done', archivedAt: 23456 }
            return { task: currentTask, handoff: null, autoArchived: true }
        })
        renderBanner({
            pilot: false,
            task: currentTask,
            handoffs: [],
            deployAvailable: false,
            reviews: [],
            overrides: {
                getTasks: vi.fn(async () => ({ tasks: [currentTask], counts: { [currentTask.column]: 1 } })) as unknown as ApiClient['getTasks'],
                acceptTaskHandoff: zhAccept as unknown as ApiClient['acceptTaskHandoff']
            }
        })

        await waitFor(() => expect(screen.getByTestId('task-handoff-banner')).toBeTruthy())
        expect(screen.getByText('本轮已完成')).toBeTruthy()
        expect(screen.queryByText('待验收')).toBeNull()
        expect(screen.getByRole('button', { name: '完成并归档' })).toBeTruthy()
        expect(screen.queryByRole('button', { name: '通过' })).toBeNull()
        expect(screen.queryByRole('button', { name: '打回修改' })).toBeNull()

        fireEvent.click(screen.getByTestId('handoff-more-actions-button'))
        expect(screen.getByRole('button', { name: '仅标为完成' })).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: '完成并归档' }))
        await waitFor(() => expect(zhAccept).toHaveBeenCalledWith('t-1', { autoClose: true }))
        await waitFor(() => expect(screen.getByText('已完成并归档')).toBeTruthy())
        expect(screen.getByRole('button', { name: '撤销归档' })).toBeTruthy()
    })

    it('keeps the formal review banner for simple tasks that have a submitted handoff, an open PR, or pending auto-review', async () => {
        // 1. Simple task with a formal submitted handoff (including while handoffs query is still loading).
        let resolveHandoffs!: (value: { handoffs: TaskHandoff[]; deployAvailable: boolean }) => void
        const handoffsPromise = new Promise<{ handoffs: TaskHandoff[]; deployAvailable: boolean }>((resolve) => {
            resolveHandoffs = resolve
        })
        const withHandoff = renderBanner({
            task: makeTask({
                column: 'review',
                isolation: 'simple',
                workdir: '/home/user/dugong',
                branch: null,
                pullRequest: null,
                handoffSummary: { version: 2, evidenceCount: 1, questionCount: 1, decision: null },
                autoReviewSummary: null
            }),
            reviews: [],
            overrides: {
                getTaskHandoffs: vi.fn(() => handoffsPromise) as unknown as ApiClient['getTaskHandoffs']
            }
        })
        await waitFor(() => expect(screen.getByTestId('task-handoff-banner')).toBeTruthy())
        // While handoff detail is loading, never flash lightweight copy.
        expect(screen.queryByText('Done for now')).toBeNull()
        expect(screen.queryByRole('button', { name: 'Finish & archive' })).toBeNull()

        resolveHandoffs({ handoffs: [HANDOFF_V2], deployAvailable: false })
        await waitFor(() => expect(screen.getByText(/Handoff v2/)).toBeTruthy())
        expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Send back…' })).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Finish & archive' })).toBeNull()
        withHandoff.unmount()

        // 2. Simple task with an Open PR (no handoff).
        const withOpenPr = renderBanner({
            task: makeTask({
                column: 'review',
                isolation: 'simple',
                workdir: '/home/user/dugong',
                pullRequest: PULL,
                handoffSummary: null,
                autoReviewSummary: null
            }),
            handoffs: [],
            deployAvailable: false,
            reviews: []
        })
        await waitFor(() => expect(screen.getByRole('link', { name: /PR #42/ })).toBeTruthy())
        expect(screen.getByRole('button', { name: 'Accept & merge' })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Send back…' })).toBeTruthy()
        expect(screen.queryByText('Done for now')).toBeNull()
        expect(screen.queryByRole('button', { name: 'Finish & archive' })).toBeNull()
        withOpenPr.unmount()

        // 3. Simple task with pending auto-review (no handoff, no open PR).
        renderBanner({
            task: makeTask({
                column: 'review',
                isolation: 'simple',
                workdir: '/home/user/dugong',
                pullRequest: null,
                handoffSummary: null,
                autoReviewSummary: { headSha: 'aaaaaaa1111', outcome: null, majors: 0, minors: 0, pending: true }
            }),
            handoffs: [],
            deployAvailable: false,
            reviews: []
        })
        await waitFor(() => expect(screen.getByText('Reviewing with another model…')).toBeTruthy())
        expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Send back…' })).toBeTruthy()
        expect(screen.queryByText('Done for now')).toBeNull()
        expect(screen.queryByRole('button', { name: 'Finish & archive' })).toBeNull()
    })

    it('keeps the undo-archive notice visible even after the task becomes archived, and restores on click', async () => {
        let currentTask = makeTask({
            column: 'review',
            pullRequest: null,
            handoffSummary: null,
            autoReviewSummary: null
        })
        const getTasks = vi.fn(async () => ({ tasks: [currentTask], counts: { [currentTask.column]: 1 } }))
        const acceptTaskHandoff = vi.fn(async () => {
            currentTask = makeTask({
                column: 'done',
                archivedAt: 12345,
                pullRequest: null,
                handoffSummary: null,
                autoReviewSummary: null
            })
            return { task: currentTask, handoff: null, autoArchived: true }
        })
        const unarchiveTask = vi.fn(async () => {
            currentTask = { ...currentTask, archivedAt: null }
            return { task: currentTask }
        })

        renderBanner({
            pilot: false,
            task: currentTask,
            handoffs: [],
            deployAvailable: false,
            reviews: [],
            overrides: {
                getTasks: getTasks as unknown as ApiClient['getTasks'],
                acceptTaskHandoff: acceptTaskHandoff as unknown as ApiClient['acceptTaskHandoff'],
                unarchiveTask: unarchiveTask as unknown as ApiClient['unarchiveTask']
            }
        })

        await waitFor(() => expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy())
        fireEvent.click(screen.getByRole('button', { name: 'Accept' }))

        await waitFor(() => expect(screen.queryByTestId('task-handoff-banner')).toBeNull())
        expect(screen.getByTestId('task-handoff-merge-notice')).toBeTruthy()
        expect(screen.getByText('Accepted and archived.')).toBeTruthy()

        fireEvent.click(screen.getByTestId('task-handoff-undo-archive'))
        await waitFor(() => expect(unarchiveTask).toHaveBeenCalledWith('t-1'))
        await waitFor(() => expect(screen.queryByTestId('task-handoff-merge-notice')).toBeNull())
    })

    it('shows the dirty-worktree fallback notice with Ask agent to commit and Ignore for now', async () => {
        let currentTask = makeTask({
            column: 'review',
            branch: 'feat/handoff',
            worktreePath: '/repo-wt/handoff',
            pullRequest: null,
            handoffSummary: null,
            autoReviewSummary: null
        })
        const getTasks = vi.fn(async () => ({ tasks: [currentTask], counts: { [currentTask.column]: 1 } }))
        const acceptTaskHandoff = vi.fn(async () => {
            currentTask = { ...currentTask, column: 'done', archivedAt: null }
            return {
                task: currentTask,
                handoff: null,
                autoArchived: false,
                archiveSkipped: { reason: 'dirty' as const, changedFiles: 3 }
            }
        })
        const finishTaskWorktree = vi.fn(async () => {
            currentTask = { ...currentTask, column: 'running' }
            return { task: currentTask, sessionId: 's-1' }
        })

        renderBanner({
            pilot: false,
            task: currentTask,
            handoffs: [],
            deployAvailable: false,
            reviews: [],
            overrides: {
                getTasks: getTasks as unknown as ApiClient['getTasks'],
                acceptTaskHandoff: acceptTaskHandoff as unknown as ApiClient['acceptTaskHandoff'],
                finishTaskWorktree: finishTaskWorktree as unknown as ApiClient['finishTaskWorktree']
            }
        })

        await waitFor(() => expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy())
        fireEvent.click(screen.getByRole('button', { name: 'Accept' }))

        await waitFor(() => expect(screen.getByTestId('task-handoff-merge-notice')).toBeTruthy())
        expect(screen.getByText('Marked done, but 3 uncommitted change(s) remain in the worktree — not archived.')).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Ignore for now' })).toBeTruthy()

        fireEvent.click(screen.getByTestId('task-handoff-finish-worktree'))
        await waitFor(() => expect(finishTaskWorktree).toHaveBeenCalledWith('t-1', { reason: 'dirty', branch: 'feat/handoff' }))
        await waitFor(() => expect(screen.queryByTestId('task-handoff-merge-notice')).toBeNull())
    })

    it('keeps the post-merge deploy notice visible after the task moves to done and lets the user dismiss it', async () => {
        let currentTask = makeTask({ column: 'review' })
        const getTasks = vi.fn(async () => ({ tasks: [currentTask], counts: { [currentTask.column]: 1 } }))
        const mergeTaskPullRequest = vi.fn(async () => {
            currentTask = makeTask({ column: 'done', archivedAt: 500 })
            return {
                task: currentTask,
                pullRequest: { ...PULL, state: 'merged' as const, mergeCommitSha: 'deadbeef' },
                handoff: { ...HANDOFF_V2, decision: 'merged' as const },
                deploy: { started: false, error: 'Deploy checks paused' },
                autoArchived: true
            }
        })

        const { onOpenDeploys, getToasts } = renderBanner({
            overrides: {
                getTasks: getTasks as unknown as ApiClient['getTasks'],
                mergeTaskPullRequest: mergeTaskPullRequest as unknown as ApiClient['mergeTaskPullRequest']
            }
        })

        await waitFor(() => expect(screen.getByRole('button', { name: 'Merge & deploy' })).toBeTruthy())
        fireEvent.click(screen.getByRole('button', { name: 'Merge & deploy' }))

        // Task moves out of review to done & archived, collapsing the full handoff banner into the post-merge notice bar.
        await waitFor(() => expect(screen.queryByTestId('task-handoff-banner')).toBeNull())
        expect(screen.getByTestId('task-handoff-merge-notice')).toBeTruthy()
        expect(screen.getByText('Merged & archived. Deploy not started: Deploy checks paused')).toBeTruthy()
        expect(screen.getByTestId('task-handoff-undo-archive')).toBeTruthy()
        expect(getToasts()).toEqual([
            expect.objectContaining({
                title: 'Merged — deploy not started',
                body: 'Deploy checks paused. Click to manage deploys.',
                url: '/console/deploy'
            })
        ])

        fireEvent.click(screen.getByTestId('task-handoff-open-deploys'))
        expect(onOpenDeploys).toHaveBeenCalledTimes(1)

        fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
        expect(screen.queryByTestId('task-handoff-merge-notice')).toBeNull()
    })

    it('shows a non-error queued toast and notice when deploy check is queued behind a busy deploy', async () => {
        let currentTask = makeTask({ column: 'review' })
        const getTasks = vi.fn(async () => ({ tasks: [currentTask], counts: { [currentTask.column]: 1 } }))
        const mergeTaskPullRequest = vi.fn(async () => {
            currentTask = makeTask({ column: 'done', archivedAt: 500 })
            return {
                task: currentTask,
                pullRequest: { ...PULL, state: 'merged' as const, mergeCommitSha: 'deadbeef' },
                handoff: { ...HANDOFF_V2, decision: 'merged' as const },
                deploy: { started: false, queued: true, message: 'Deploy #36 is watching; queued for auto follow-up' },
                autoArchived: true
            }
        })

        const { onSettled, getToasts } = renderBanner({
            overrides: {
                getTasks: getTasks as unknown as ApiClient['getTasks'],
                mergeTaskPullRequest: mergeTaskPullRequest as unknown as ApiClient['mergeTaskPullRequest']
            }
        })

        await waitFor(() => expect(screen.getByRole('button', { name: 'Merge & deploy' })).toBeTruthy())
        fireEvent.click(screen.getByRole('button', { name: 'Merge & deploy' }))

        await waitFor(() => expect(screen.queryByTestId('task-handoff-banner')).toBeNull())
        expect(screen.getByText('Merged & archived. Deploy #36 is watching; queued for auto follow-up')).toBeTruthy()
        expect(getToasts()).toEqual([
            expect.objectContaining({
                title: 'Merged — queued for deploy',
                body: 'Deploy #36 is watching; queued for auto follow-up. Click to view deploy progress.',
                url: '/console/deploy'
            })
        ])
        expect(onSettled).toHaveBeenCalledTimes(1)
    })

    it('collapses a conversation card handoff banner into the post-merge notice bar while staying in review', async () => {
        let currentTask = makeTask({
            column: 'review',
            spawn: { flavor: 'codex', kind: 'conversation' }
        })
        const getTasks = vi.fn(async () => ({ tasks: [currentTask], counts: { [currentTask.column]: 1 } }))
        const mergeTaskPullRequest = vi.fn(async () => {
            currentTask = makeTask({
                column: 'review',
                spawn: { flavor: 'codex', kind: 'conversation' },
                pullRequest: { ...PULL, state: 'merged' as const, mergeCommitSha: 'deadbeef' },
                handoffSummary: { version: 2, evidenceCount: 1, questionCount: 0, decision: 'merged' }
            })
            return {
                task: currentTask,
                pullRequest: { ...PULL, state: 'merged' as const, mergeCommitSha: 'deadbeef' },
                handoff: { ...HANDOFF_V2, decision: 'merged' as const },
                deploy: null,
                autoArchived: false
            }
        })
        const moveTask = vi.fn(async () => ({ task: { ...currentTask, column: 'done' as const } }))

        renderBanner({
            deployAvailable: false,
            task: currentTask,
            overrides: {
                getTasks: getTasks as unknown as ApiClient['getTasks'],
                mergeTaskPullRequest: mergeTaskPullRequest as unknown as ApiClient['mergeTaskPullRequest'],
                moveTask: moveTask as unknown as ApiClient['moveTask']
            }
        })

        await waitFor(() => expect(screen.getByRole('button', { name: 'Accept & merge' })).toBeTruthy())
        fireEvent.click(screen.getByRole('button', { name: 'Accept & merge' }))

        // Conversation stays in `review` with settled PR/handoff -> full banner collapses to the slim notice with Mark done.
        await waitFor(() => expect(screen.queryByTestId('task-handoff-banner')).toBeNull())
        expect(screen.getByTestId('task-handoff-merge-notice')).toBeTruthy()
        expect(screen.getByText('PR merged. Returned to Review to continue working.')).toBeTruthy()

        fireEvent.click(screen.getByTestId('task-handoff-mark-done'))
        await waitFor(() => expect(moveTask).toHaveBeenCalledWith('t-1', 'done'))
    })

    it('clears the previous screenshot blob URL when a refreshed handoff asset fails to load', async () => {
        const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:shot-v1')
        const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
        try {
            const shotV1: TaskHandoff = {
                ...HANDOFF_V2,
                id: 'h-shot-1',
                evidence: [{
                    kind: 'screenshot',
                    label: 'desktop.png',
                    summary: '/sessions',
                    assetId: 'asset-1',
                    mimeType: 'image/png',
                    url: null,
                    passed: true
                }]
            }
            const shotV2: TaskHandoff = {
                ...shotV1,
                id: 'h-shot-2',
                version: 3,
                evidence: [{
                    ...shotV1.evidence[0],
                    label: 'desktop-v2.png',
                    assetId: 'asset-2'
                }]
            }
            let currentHandoffs: TaskHandoff[] = [shotV1]
            const fetchTaskHandoffAsset = vi.fn(async (_taskId: string, handoffId: string) => {
                if (handoffId === 'h-shot-1') return new Blob(['png'], { type: 'image/png' })
                throw new Error('asset missing')
            })
            const { client } = renderBanner({
                reviews: [],
                overrides: {
                    getTaskHandoffs: vi.fn(async () => ({ handoffs: currentHandoffs, deployAvailable: false })) as unknown as ApiClient['getTaskHandoffs'],
                    fetchTaskHandoffAsset: fetchTaskHandoffAsset as unknown as ApiClient['fetchTaskHandoffAsset']
                }
            })

            await waitFor(() => expect(screen.getByAltText('desktop.png').getAttribute('src')).toBe('blob:shot-v1'))

            currentHandoffs = [shotV2]
            await client.invalidateQueries({ queryKey: ['tasks'] })

            await waitFor(() => expect(screen.getByText('desktop-v2.png')).toBeTruthy())
            expect(screen.queryByRole('img')).toBeNull()
            expect(revokeObjectURL).toHaveBeenCalledWith('blob:shot-v1')
        } finally {
            createObjectURL.mockRestore()
            revokeObjectURL.mockRestore()
        }
    })

    it('does not re-show a rejected handoff when the task returns to review without a new version, and reappears when a new version is submitted', async () => {
        const rejectedV4: TaskHandoff = {
            ...HANDOFF_V2,
            id: 'h-4',
            version: 4,
            changes: ['Old experimental run'],
            checks: [{ text: 'Proceed with rerun?', status: 'question' }],
            decision: 'rejected',
            decisionNote: '后续再说',
            decidedAt: 300
        }
        const pendingV5: TaskHandoff = {
            ...HANDOFF_V2,
            id: 'h-5',
            version: 5,
            changes: ['Old experimental run', 'Updated rerun parameters'],
            checks: [{ text: 'Metrics verified', status: 'pass' }],
            decision: null,
            decisionNote: null,
            decidedAt: null,
            createdAt: 400
        }
        let currentTask = makeTask({
            column: 'review',
            spawn: { flavor: 'codex', kind: 'conversation' },
            pullRequest: null,
            autoReviewSummary: null,
            handoffSummary: { version: 4, evidenceCount: 1, questionCount: 1, decision: 'rejected' }
        })
        let currentHandoffs: TaskHandoff[] = [rejectedV4]

        const { client } = renderBanner({
            task: currentTask,
            reviews: [],
            overrides: {
                getTasks: vi.fn(async () => ({ tasks: [currentTask], counts: { review: 1 } })) as unknown as ApiClient['getTasks'],
                getTaskHandoffs: vi.fn(async () => ({ handoffs: currentHandoffs, deployAvailable: false })) as unknown as ApiClient['getTaskHandoffs']
            }
        })

        // Rejected v4 stays hidden when the conversation card returns to review without a newer handoff.
        await new Promise((r) => setTimeout(r, 30))
        expect(screen.queryByTestId('task-handoff-banner')).toBeNull()
        expect(screen.queryByText('Proceed with rerun?')).toBeNull()
        expect(screen.queryByRole('button', { name: 'Send back…' })).toBeNull()

        // Once the agent submits v5 (decision: null), the banner reappears and still diffs against rejected v4.
        currentTask = makeTask({
            column: 'review',
            spawn: { flavor: 'codex', kind: 'conversation' },
            pullRequest: null,
            autoReviewSummary: null,
            handoffSummary: { version: 5, evidenceCount: 1, questionCount: 0, decision: null }
        })
        currentHandoffs = [pendingV5, rejectedV4]
        await client.invalidateQueries({ queryKey: ['tasks'] })

        await waitFor(() => expect(screen.getByTestId('task-handoff-banner')).toBeTruthy())
        expect(screen.getByText(/v5/)).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Send back…' })).toBeTruthy()
        fireEvent.click(screen.getByTestId('handoff-details-toggle'))
        fireEvent.click(screen.getByRole('button', { name: 'Diff v4' }))
        expect(screen.queryByText('Old experimental run')).toBeNull()
        expect(screen.getByText('Updated rerun parameters')).toBeTruthy()
    })

    it('hides rejected handoff details and accept/reject buttons on an open PR while keeping PR merge available', async () => {
        const rejectedV2: TaskHandoff = {
            ...HANDOFF_V2,
            decision: 'rejected',
            decisionNote: 'Need fixes',
            decidedAt: 250
        }
        renderBanner({
            deployAvailable: false,
            task: makeTask({
                column: 'review',
                pullRequest: PULL,
                handoffSummary: { version: 2, evidenceCount: 1, questionCount: 1, decision: 'rejected' }
            }),
            handoffs: [rejectedV2]
        })

        await waitFor(() => expect(screen.getByTestId('task-handoff-banner')).toBeTruthy())
        expect(screen.getByRole('link', { name: /PR #42/ })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Merge PR' })).toBeTruthy()
        expect(screen.queryByText('Fallback for legacy CLI?')).toBeNull()
        expect(screen.queryByText('dugong-verify assertions (4/4)')).toBeNull()
        expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Accept & merge' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Send back…' })).toBeNull()
    })

    it('refreshes task queries and collapses a stale banner when reject returns 409 handoff_already_decided', async () => {
        let currentTask = makeTask({
            column: 'review',
            pullRequest: null,
            autoReviewSummary: null,
            handoffSummary: { version: 2, evidenceCount: 1, questionCount: 1, decision: null }
        })
        const rejectTaskHandoff = vi.fn(async () => {
            currentTask = makeTask({
                column: 'review',
                pullRequest: null,
                autoReviewSummary: null,
                handoffSummary: { version: 2, evidenceCount: 1, questionCount: 1, decision: 'rejected' }
            })
            throw new ApiError(
                'HTTP 409 Conflict',
                409,
                'handoff_already_decided',
                JSON.stringify({ error: 'Handoff v2 has already been rejected', code: 'handoff_already_decided' })
            )
        })

        renderBanner({
            task: currentTask,
            reviews: [],
            overrides: {
                getTasks: vi.fn(async () => ({ tasks: [currentTask], counts: { review: 1 } })) as unknown as ApiClient['getTasks'],
                rejectTaskHandoff: rejectTaskHandoff as unknown as ApiClient['rejectTaskHandoff']
            }
        })

        await waitFor(() => expect(screen.getByRole('button', { name: 'Send back…' })).toBeTruthy())
        fireEvent.click(screen.getByRole('button', { name: 'Send back…' }))
        fireEvent.change(screen.getByPlaceholderText('What needs to change?'), { target: { value: 'Again' } })
        fireEvent.click(screen.getByRole('button', { name: 'Send back' }))

        await waitFor(() => expect(screen.queryByTestId('task-handoff-banner')).toBeNull())
    })

    it('hides a superseded handoff when returning to review without v2, and reappears once v2 is submitted', async () => {
        const supersededV1: TaskHandoff = {
            ...HANDOFF_V1,
            id: 'h-sup-1',
            version: 1,
            changes: ['V1 12-slide deck'],
            checks: [{ text: 'Pick layout A or B?', status: 'question' }],
            decision: 'superseded',
            decisionNote: null,
            decidedAt: 250
        }
        const pendingV2: TaskHandoff = {
            ...HANDOFF_V2,
            id: 'h-sup-2',
            version: 2,
            changes: ['V1 12-slide deck', 'V2 two-tone sample slides'],
            checks: [{ text: 'Sample layout aligned', status: 'pass' }],
            decision: null,
            decisionNote: null,
            decidedAt: null,
            createdAt: 400
        }
        let currentTask = makeTask({
            column: 'review',
            spawn: { flavor: 'claude', kind: 'conversation' },
            pullRequest: null,
            autoReviewSummary: null,
            handoffSummary: { version: 1, evidenceCount: 1, questionCount: 1, decision: 'superseded' }
        })
        let currentHandoffs: TaskHandoff[] = [supersededV1]

        const { client } = renderBanner({
            task: currentTask,
            reviews: [],
            overrides: {
                getTasks: vi.fn(async () => ({ tasks: [currentTask], counts: { review: 1 } })) as unknown as ApiClient['getTasks'],
                getTaskHandoffs: vi.fn(async () => ({ handoffs: currentHandoffs, deployAvailable: false })) as unknown as ApiClient['getTaskHandoffs']
            }
        })

        // Superseded v1 stays hidden when returning to review without v2.
        await new Promise((r) => setTimeout(r, 30))
        expect(screen.queryByTestId('task-handoff-banner')).toBeNull()
        expect(screen.queryByText('Pick layout A or B?')).toBeNull()
        expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Send back…' })).toBeNull()

        // Once v2 is submitted, the banner reappears with v2 and can diff against superseded v1.
        currentTask = makeTask({
            column: 'review',
            spawn: { flavor: 'claude', kind: 'conversation' },
            pullRequest: null,
            autoReviewSummary: null,
            handoffSummary: { version: 2, evidenceCount: 1, questionCount: 0, decision: null }
        })
        currentHandoffs = [pendingV2, supersededV1]
        await client.invalidateQueries({ queryKey: ['tasks'] })

        await waitFor(() => expect(screen.getByTestId('task-handoff-banner')).toBeTruthy())
        expect(screen.getByText(/v2/)).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy()
        fireEvent.click(screen.getByTestId('handoff-details-toggle'))
        fireEvent.click(screen.getByRole('button', { name: 'Diff v1' }))
        expect(screen.queryByText('V1 12-slide deck')).toBeNull()
        expect(screen.getByText('V2 two-tone sample slides')).toBeTruthy()
    })

    it('keeps open PR merge and pending auto-review visible when the latest handoff is superseded, without stale v1 details or accept/reject buttons', async () => {
        const supersededV2: TaskHandoff = {
            ...HANDOFF_V2,
            decision: 'superseded',
            decidedAt: 260
        }

        // Open PR case
        const withPr = renderBanner({
            deployAvailable: false,
            task: makeTask({
                column: 'review',
                pullRequest: PULL,
                handoffSummary: { version: 2, evidenceCount: 1, questionCount: 1, decision: 'superseded' }
            }),
            handoffs: [supersededV2]
        })
        await waitFor(() => expect(screen.getByTestId('task-handoff-banner')).toBeTruthy())
        expect(screen.getByRole('link', { name: /PR #42/ })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Merge PR' })).toBeTruthy()
        expect(screen.queryByText('Fallback for legacy CLI?')).toBeNull()
        expect(screen.queryByText('dugong-verify assertions (4/4)')).toBeNull()
        expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Accept & merge' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Send back…' })).toBeNull()
        withPr.unmount()

        // Pending auto-review without open PR
        renderBanner({
            deployAvailable: false,
            task: makeTask({
                column: 'review',
                pullRequest: null,
                autoReviewSummary: { headSha: 'aaaaaaa1111', outcome: null, majors: 0, minors: 0, pending: true },
                handoffSummary: { version: 2, evidenceCount: 1, questionCount: 1, decision: 'superseded' }
            }),
            handoffs: [supersededV2],
            reviews: []
        })
        await waitFor(() => expect(screen.getByTestId('task-handoff-banner')).toBeTruthy())
        expect(screen.queryByText('Fallback for legacy CLI?')).toBeNull()
        expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Send back…' })).toBeNull()
    })

    it('refreshes and collapses a stale banner when Accept returns 409 handoff_already_decided (superseded)', async () => {
        let currentTask = makeTask({
            column: 'review',
            pullRequest: null,
            autoReviewSummary: null,
            handoffSummary: { version: 1, evidenceCount: 1, questionCount: 1, decision: null }
        })
        const acceptTaskHandoff = vi.fn(async () => {
            currentTask = makeTask({
                column: 'review',
                pullRequest: null,
                autoReviewSummary: null,
                handoffSummary: { version: 1, evidenceCount: 1, questionCount: 1, decision: 'superseded' }
            })
            throw new ApiError(
                'HTTP 409 Conflict',
                409,
                'handoff_already_decided',
                JSON.stringify({
                    error: 'Handoff v1 has been superseded by newer conversation',
                    code: 'handoff_already_decided',
                    decision: 'superseded',
                    version: 1
                })
            )
        })

        renderBanner({
            task: currentTask,
            handoffs: [{ ...HANDOFF_V1, decision: null }],
            reviews: [],
            overrides: {
                getTasks: vi.fn(async () => ({ tasks: [currentTask], counts: { review: 1 } })) as unknown as ApiClient['getTasks'],
                acceptTaskHandoff: acceptTaskHandoff as unknown as ApiClient['acceptTaskHandoff']
            }
        })

        await waitFor(() => expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy())
        fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
        await waitFor(() => expect(screen.queryByTestId('task-handoff-banner')).toBeNull())
    })

    it('renders single-line auto-saved repo memory feedback after /handoff/reject with one-click Undo and Promote to rule', async () => {
        let currentTask = makeTask({
            workdir: '/workspace/demo-app',
            spawn: { flavor: CREATABLE_AGENT_FLAVORS[0] }
        })
        const getTasks = vi.fn(async () => ({ tasks: [currentTask], counts: { [currentTask.column]: 1 } }))
        const rejectTaskHandoff = vi.fn(async () => {
            currentTask = makeTask({
                column: 'running',
                workdir: '/workspace/demo-app',
                spawn: { flavor: CREATABLE_AGENT_FLAVORS[0] }
            })
            return {
                task: currentTask,
                handoff: { ...HANDOFF_V2, decision: 'rejected' as const },
                autoSavedMemory: {
                    id: 'mem-auto-1',
                    name: 'Always attach narrow viewport screenshot',
                    description: 'Always attach a 390px viewport screenshot before submit_handoff.',
                    scope: 'repo' as const
                }
            }
        })
        const deleteAssistantMemory = vi.fn(async () => {})
        const suggestCorrection = vi.fn(async () => ({
            workdir: '/workspace/demo-app',
            suggestion: {
                target: 'memory' as const,
                reason: 'Repo convention',
                title: 'Attach 390px screenshot',
                description: 'Attach narrow screenshot before handoff.',
                content: 'Always attach a 390px viewport screenshot before submit_handoff.',
                source: 'model' as const,
                model: 'fast-model'
            }
        }))
        const applyCorrection = vi.fn(async (payload) => ({
            target: payload.target as 'rule',
            started: true,
            task: makeTask({ id: 't-rule-1', column: 'running', title: payload.title, spawn: { flavor: CREATABLE_AGENT_FLAVORS[0] } })
        }))

        renderBanner({
            task: currentTask,
            overrides: {
                getTasks: getTasks as unknown as ApiClient['getTasks'],
                rejectTaskHandoff: rejectTaskHandoff as unknown as ApiClient['rejectTaskHandoff'],
                deleteAssistantMemory: deleteAssistantMemory as unknown as ApiClient['deleteAssistantMemory'],
                suggestCorrection: suggestCorrection as unknown as ApiClient['suggestCorrection'],
                applyCorrection: applyCorrection as unknown as ApiClient['applyCorrection']
            }
        })

        await waitFor(() => expect(screen.getByTestId('task-handoff-banner')).toBeTruthy())
        fireEvent.click(screen.getByRole('button', { name: 'Send back…' }))
        fireEvent.change(screen.getByPlaceholderText('What needs to change?'), {
            target: { value: 'Always attach a 390px viewport screenshot before submit_handoff.' }
        })
        fireEvent.click(screen.getByRole('button', { name: 'Send back' }))

        await waitFor(() => expect(screen.getByTestId('task-handoff-reject-correction-bar')).toBeTruthy())
        expect(screen.getByText('Saved to repo memory')).toBeTruthy()
        expect(screen.getByTestId('handoff-auto-memory-undo')).toBeTruthy()
        expect(screen.getByTestId('handoff-auto-memory-promote')).toBeTruthy()

        // Click Undo -> immediately deletes auto-saved memory.
        fireEvent.click(screen.getByTestId('handoff-auto-memory-undo'))
        await waitFor(() => expect(deleteAssistantMemory).toHaveBeenCalledWith('mem-auto-1'))
        await waitFor(() => expect(screen.getByText('Memory removed.')).toBeTruthy())

        // Click Promote to rule -> opens MarkCorrectionDialog pre-selected to rule tier (not memory).
        fireEvent.click(screen.getByRole('button', { name: 'Promote to rule' }))
        await waitFor(() => expect(screen.getByTestId('mark-correction-dialog')).toBeTruthy())
        await waitFor(() => expect(screen.getByRole('button', { name: 'Save & open PR' })).toBeTruthy())
        fireEvent.click(screen.getByRole('button', { name: 'Save & open PR' }))
        await waitFor(() => expect(applyCorrection).toHaveBeenCalledWith(expect.objectContaining({
            target: 'rule',
            start: true
        })))
    })

    it('renders compact PR diffBreakdown in zh-CN/en and omits zero categories', async () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        const view = renderBanner({
            task: makeTask({
                pullRequest: {
                    ...PULL,
                    diffBreakdown: {
                        total: { added: 610, removed: 15, files: 3 },
                        source: { added: 30, removed: 5, files: 1 },
                        tests: { added: 80, removed: 10, files: 1 },
                        generated: { added: 500, removed: 0, files: 1 }
                    }
                }
            })
        })

        await waitFor(() => expect(screen.getByTestId('diff-breakdown')).toBeTruthy())
        expect(screen.getByTestId('diff-breakdown').textContent).toBe('源码 +30/-5 · 测试 +80/-10 · 生成 +500')

        view.unmount()
        localStorage.removeItem('hapi-lang')
        renderBanner({
            task: makeTask({
                pullRequest: {
                    ...PULL,
                    diffBreakdown: {
                        total: { added: 18, removed: 4, files: 1 },
                        source: { added: 18, removed: 4, files: 1 },
                        tests: { added: 0, removed: 0, files: 0 },
                        generated: { added: 0, removed: 0, files: 0 }
                    }
                }
            })
        })

        await waitFor(() => expect(screen.getByTestId('diff-breakdown')).toBeTruthy())
        expect(screen.getByTestId('diff-breakdown').textContent).toBe('Source +18/-4')
    })

    it('surfaces un-PR worktree commits bar even after deliverableSettled and opens PR on click', async () => {
        let currentTask = makeTask({
            isolation: 'worktree',
            column: 'review',
            branch: 'feat/new-commits',
            pullRequest: null,
            autoReviewSummary: null,
            // Deliverable was settled in an earlier round; new commits arrived afterwards.
            handoffSummary: { version: 2, evidenceCount: 1, questionCount: 0, decision: 'accepted' }
        })
        const getTasks = vi.fn(async () => ({ tasks: [currentTask], counts: { review: 1 } }))
        const getTaskWorktreeCommits = vi.fn(async () => ({
            hasCommitsAhead: true,
            aheadCount: 3,
            branch: 'feat/new-commits',
            baseRef: 'main',
            dirty: true
        }))
        const openTaskPullRequest = vi.fn(async () => {
            currentTask = { ...currentTask, pullRequest: PULL }
            return { task: currentTask as never, pullRequest: PULL }
        })

        renderBanner({
            task: currentTask,
            handoffs: [{ ...HANDOFF_V2, decision: 'accepted' }],
            reviews: [],
            overrides: {
                getTasks: getTasks as unknown as ApiClient['getTasks'],
                getTaskWorktreeCommits: getTaskWorktreeCommits as unknown as ApiClient['getTaskWorktreeCommits'],
                openTaskPullRequest: openTaskPullRequest as unknown as ApiClient['openTaskPullRequest']
            }
        })

        const bar = await screen.findByTestId('task-handoff-unpr-commits-bar')
        expect(bar.textContent).toContain('feat/new-commits')
        expect(bar.textContent).toContain('3 new commit(s) in worktree not yet in a PR')
        expect(screen.getByTestId('task-handoff-unpr-dirty-hint')).toBeTruthy()

        fireEvent.click(screen.getByTestId('task-handoff-open-pr-button'))
        await waitFor(() => expect(openTaskPullRequest).toHaveBeenCalledWith('t-1'))
        await waitFor(() => expect(screen.getByTestId('task-handoff-open-pr-notice').textContent).toContain('Opened PR #42'))
        // Transitions automatically into the open PR review banner once task updates.
        await waitFor(() => expect(screen.queryByTestId('task-handoff-unpr-commits-bar')).toBeNull())
        await waitFor(() => expect(screen.getByTestId('task-handoff-banner')).toBeTruthy())
    })

    it('shows readable error when opening PR from un-PR commits bar fails and degrades silently on worktree-commits failure', async () => {
        const settledTask = makeTask({
            isolation: 'worktree',
            column: 'review',
            branch: 'feat/err',
            pullRequest: null,
            autoReviewSummary: null,
            handoffSummary: { version: 1, evidenceCount: 0, questionCount: 0, decision: 'superseded' }
        })
        const openTaskPullRequest = vi.fn(async () => {
            throw new Error('Missing GitHub token for github.com')
        })

        const first = renderBanner({
            task: settledTask,
            handoffs: [{ ...HANDOFF_V1, decision: 'superseded' }],
            reviews: [],
            overrides: {
                getTaskWorktreeCommits: vi.fn(async () => ({
                    hasCommitsAhead: true,
                    aheadCount: 1,
                    branch: 'feat/err',
                    baseRef: 'main',
                    dirty: false
                })) as unknown as ApiClient['getTaskWorktreeCommits'],
                openTaskPullRequest: openTaskPullRequest as unknown as ApiClient['openTaskPullRequest']
            }
        })

        await screen.findByTestId('task-handoff-unpr-commits-bar')
        expect(screen.queryByTestId('task-handoff-unpr-dirty-hint')).toBeNull()
        fireEvent.click(screen.getByTestId('task-handoff-open-pr-button'))
        await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Missing GitHub token'))
        first.unmount()

        // Silent degradation when worktree-commits endpoint fails (e.g. older hub / offline runner).
        const failingProbe = vi.fn(async () => {
            throw new Error('HTTP 404 Not Found')
        })
        renderBanner({
            task: settledTask,
            handoffs: [{ ...HANDOFF_V1, decision: 'superseded' }],
            reviews: [],
            overrides: {
                getTaskWorktreeCommits: failingProbe as unknown as ApiClient['getTaskWorktreeCommits']
            }
        })

        await waitFor(() => expect(failingProbe).toHaveBeenCalledWith('t-1'))
        expect(screen.queryByTestId('task-handoff-unpr-commits-bar')).toBeNull()
        expect(screen.queryByRole('alert')).toBeNull()
    })
})
