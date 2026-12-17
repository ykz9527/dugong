// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { TaskAutoReview, TaskHandoff, TaskPullRequest, TaskSummary, WorkspaceUser } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { setActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import { TaskHandoffBanner } from './TaskHandoffBanner'

afterEach(() => {
    cleanup()
    setActiveWorkspaceUserId(null)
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
    const acceptTaskHandoff = vi.fn(async () => ({ task: makeTask({ column: 'done' }), handoff: { ...HANDOFF_V2, decision: 'accepted' as const } }))
    const rejectTaskHandoff = vi.fn(async () => ({ task: makeTask({ column: 'running' }), handoff: { ...HANDOFF_V2, decision: 'rejected' as const } }))
    const mergeTaskPullRequest = vi.fn(async () => ({
        task: makeTask({ column: 'done' }),
        pullRequest: { ...PULL, state: 'merged' as const, mergeCommitSha: 'deadbeef' },
        handoff: { ...HANDOFF_V2, decision: 'merged' as const },
        deploy: { started: true, runId: 'd-1' }
    }))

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
        ...options.overrides
    } as unknown as ApiClient

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const result = render(
        <QueryClientProvider client={client}>
            <I18nProvider>
                <TaskHandoffBanner api={api} sessionId="s-1" />
            </I18nProvider>
        </QueryClientProvider>
    )
    return { ...result, acceptTaskHandoff, rejectTaskHandoff, mergeTaskPullRequest }
}

describe('TaskHandoffBanner', () => {
    it('renders changes, checks, evidence, auto-review details, version diff, collapse, and actions for pilot review cards', async () => {
        const { acceptTaskHandoff, rejectTaskHandoff, mergeTaskPullRequest } = renderBanner()

        await waitFor(() => expect(screen.getByTestId('task-handoff-banner')).toBeTruthy())
        await waitFor(() => expect(screen.getByText('Hub caches model lists per machine')).toBeTruthy())
        await waitFor(() => expect(screen.getByText(/Another model reviewed \(review-model\): 1 minor, no major/)).toBeTruthy())
        expect(screen.getByText('Added dark-mode border token')).toBeTruthy()
        expect(screen.getByText('Fallback for legacy CLI?')).toBeTruthy()
        expect(screen.getByText('dugong-verify assertions (4/4)')).toBeTruthy()

        // Toggle version diff against v1: hides unchanged bullet.
        fireEvent.click(screen.getByRole('button', { name: 'Diff v1' }))
        expect(screen.queryByText('Hub caches model lists per machine')).toBeNull()
        expect(screen.getByText('Added dark-mode border token')).toBeTruthy()

        // Expand auto-review findings inside the banner.
        fireEvent.click(screen.getByRole('button', { name: 'Details (1)' }))
        expect(screen.getByText('Missing timeout')).toBeTruthy()

        // Reject inline form sends feedback.
        fireEvent.click(screen.getByRole('button', { name: 'Send back…' }))
        const input = screen.getByPlaceholderText('What needs to change?')
        fireEvent.change(input, { target: { value: 'Hide legacy CLI instead' } })
        fireEvent.click(screen.getByRole('button', { name: 'Send back' }))
        await waitFor(() => expect(rejectTaskHandoff).toHaveBeenCalledWith('t-1', 'Hide legacy CLI instead'))

        // Accept and Merge & deploy wire through to API.
        fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
        await waitFor(() => expect(acceptTaskHandoff).toHaveBeenCalledWith('t-1'))

        fireEvent.click(screen.getByRole('button', { name: 'Merge & deploy' }))
        await waitFor(() => expect(mergeTaskPullRequest).toHaveBeenCalledWith('t-1', { method: 'squash', deploy: true }))
        expect(screen.getByText('Merged. Deploy checks started.')).toBeTruthy()

        // Collapse and re-expand cleanly.
        fireEvent.click(screen.getByRole('button', { name: /Collapse/ }))
        expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: /Expand/ }))
        expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy()
    })

    it('stays hidden for non-pilot users and running cards', async () => {
        const nonPilot = renderBanner({ pilot: false })
        await new Promise((r) => setTimeout(r, 30))
        expect(nonPilot.queryByTestId('task-handoff-banner')).toBeNull()
        nonPilot.unmount()

        const running = renderBanner({ pilot: true, task: makeTask({ column: 'running' }) })
        await new Promise((r) => setTimeout(r, 30))
        expect(running.queryByTestId('task-handoff-banner')).toBeNull()
    })
})
