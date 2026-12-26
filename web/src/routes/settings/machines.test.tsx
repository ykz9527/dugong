import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import type { Machine } from '@/types/api'
import SettingsMachinesPage from '@/routes/settings/machines'

vi.mock('@tanstack/react-router', () => ({
    Link: ({ children, to, params, ...rest }: { children: React.ReactNode; to: string; params?: { sessionId?: string } }) => (
        <a href={params?.sessionId ? `/sessions/${params.sessionId}` : to} {...rest}>{children}</a>
    )
}))

const renameMachineMock = vi.fn()
const getMachineWorktreesMock = vi.fn()
const cleanupMachineWorktreesMock = vi.fn()
const finishTaskWorktreeMock = vi.fn()
const archiveTaskMock = vi.fn()
const getGitStatusMock = vi.fn()
const machinesMock = vi.fn()

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: {
            renameMachine: renameMachineMock,
            getMachineWorktrees: getMachineWorktreesMock,
            cleanupMachineWorktrees: cleanupMachineWorktreesMock,
            finishTaskWorktree: finishTaskWorktreeMock,
            archiveTask: archiveTaskMock,
            getGitStatus: getGitStatusMock,
        }
    }),
}))

vi.mock('@/hooks/queries/useMachines', () => ({
    useMachines: () => ({ machines: machinesMock(), isLoading: false, error: null, refetch: vi.fn() }),
}))

function makeMachine(overrides?: Partial<Machine>): Machine {
    return {
        id: 'machine-1',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: true,
        activeAt: 1,
        metadata: {
            host: 'workstation.local',
            platform: 'linux',
            happyCliVersion: '1.0.0',
        },
        ...overrides,
    } as Machine
}

function renderPage() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <SettingsMachinesPage />
            </I18nProvider>
        </QueryClientProvider>,
    )
}

function startEditing(name: string) {
    fireEvent.click(screen.getByRole('button', { name: `Rename ${name}` }))
    return screen.getByRole('textbox')
}

describe('SettingsMachinesPage', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        renameMachineMock.mockResolvedValue(undefined)
        getMachineWorktreesMock.mockResolvedValue({ summaries: [], retainDays: 7 })
        cleanupMachineWorktreesMock.mockResolvedValue({
            result: { scanned: 2, removed: 1, prunedMissing: 0, skippedDirty: 1, skippedUnmerged: 0, skippedOther: 0, errors: 0 },
            summary: { machineId: 'machine-1', totalWorktrees: 3, reclaimableCount: 1, autoReclaimableCount: 0 }
        })
        machinesMock.mockReturnValue([makeMachine()])
    })

    afterEach(() => {
        cleanup()
    })

    it('falls back to the hostname and always shows host and platform', () => {
        renderPage()

        expect(screen.getByRole('button', { name: 'Rename workstation.local' })).toBeTruthy()
        expect(screen.getByText('workstation.local · linux')).toBeTruthy()
    })

    it('shows the custom name while keeping the hostname visible', () => {
        machinesMock.mockReturnValue([makeMachine({
            metadata: { host: 'workstation.local', platform: 'linux', happyCliVersion: '1.0.0', displayName: 'Workstation' },
        } as Partial<Machine>)])

        renderPage()

        expect(screen.getByRole('button', { name: 'Rename Workstation' })).toBeTruthy()
        expect(screen.getByText('workstation.local · linux')).toBeTruthy()
    })

    it('seeds the input with the current custom name, not the hostname', () => {
        machinesMock.mockReturnValue([makeMachine({
            metadata: { host: 'workstation.local', platform: 'linux', happyCliVersion: '1.0.0', displayName: 'Workstation' },
        } as Partial<Machine>)])
        renderPage()

        expect((startEditing('Workstation') as HTMLInputElement).value).toBe('Workstation')
    })

    it('leaves the input empty when no custom name is set', () => {
        renderPage()

        expect((startEditing('workstation.local') as HTMLInputElement).value).toBe('')
    })

    it('saves a trimmed name on Enter', async () => {
        renderPage()
        const input = startEditing('workstation.local')

        fireEvent.change(input, { target: { value: '  Workstation  ' } })
        fireEvent.keyDown(input, { key: 'Enter' })

        await waitFor(() => expect(renameMachineMock).toHaveBeenCalledWith('machine-1', 'Workstation'))
    })

    it('saves on blur', async () => {
        renderPage()
        const input = startEditing('workstation.local')

        fireEvent.change(input, { target: { value: 'Workstation' } })
        fireEvent.blur(input)

        await waitFor(() => expect(renameMachineMock).toHaveBeenCalledWith('machine-1', 'Workstation'))
    })

    it('submits once when Enter is followed by a blur', async () => {
        // Disabling a focused control forces it to blur, so a real browser fires
        // blur right after Enter starts the save. jsdom does not reproduce that,
        // so the sequence is driven explicitly here.
        renderPage()
        const input = startEditing('workstation.local')

        fireEvent.change(input, { target: { value: 'Workstation' } })
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.blur(input)

        await waitFor(() => expect(renameMachineMock).toHaveBeenCalled())
        expect(renameMachineMock).toHaveBeenCalledTimes(1)
    })

    it('clears the name with an empty string', async () => {
        machinesMock.mockReturnValue([makeMachine({
            metadata: { host: 'workstation.local', platform: 'linux', happyCliVersion: '1.0.0', displayName: 'Workstation' },
        } as Partial<Machine>)])
        renderPage()
        const input = startEditing('Workstation')

        fireEvent.change(input, { target: { value: '   ' } })
        fireEvent.keyDown(input, { key: 'Enter' })

        await waitFor(() => expect(renameMachineMock).toHaveBeenCalledWith('machine-1', ''))
    })

    it('does not call the API when the name is unchanged', async () => {
        renderPage()
        const input = startEditing('workstation.local')

        fireEvent.keyDown(input, { key: 'Enter' })

        await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
        expect(renameMachineMock).not.toHaveBeenCalled()
    })

    it('cancels on Escape without calling the API', async () => {
        renderPage()
        const input = startEditing('workstation.local')

        fireEvent.change(input, { target: { value: 'Workstation' } })
        fireEvent.keyDown(input, { key: 'Escape' })

        await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
        expect(renameMachineMock).not.toHaveBeenCalled()
    })

    it('surfaces an error and keeps the editor open when the save fails', async () => {
        renameMachineMock.mockRejectedValue(new Error('HTTP 409'))
        renderPage()
        const input = startEditing('workstation.local')

        fireEvent.change(input, { target: { value: 'Workstation' } })
        fireEvent.keyDown(input, { key: 'Enter' })

        await waitFor(() => expect(screen.getByText('Could not rename this machine.')).toBeTruthy())
        expect(screen.getByRole('textbox')).toBeTruthy()
    })

    it('renders an empty state when no machines are online', () => {
        machinesMock.mockReturnValue([])
        renderPage()

        expect(screen.getByText('No machines online.')).toBeTruthy()
    })

    it('shows disk headroom, low-disk alert, worktree counts, and triggers safe worktree cleanup', async () => {
        const GIB = 1024 * 1024 * 1024
        machinesMock.mockReturnValue([makeMachine({
            health: {
                collectedAt: 1,
                diskFreeBytes: 6.5 * GIB,
                diskTotalBytes: 600 * GIB,
                diskMinFreeBytes: 10 * GIB,
                diskPath: '/home'
            }
        } as Partial<Machine>)])
        getMachineWorktreesMock.mockResolvedValue({
            summaries: [{ machineId: 'machine-1', totalWorktrees: 4, reclaimableCount: 2, autoReclaimableCount: 1 }],
            retainDays: 7
        })

        renderPage()

        expect(screen.getByText(/6\.5 GB free of 600 GB · below 10\.0 GB worktree floor/)).toBeTruthy()
        expect(await screen.findByText('4 worktrees · 2 reclaimable')).toBeTruthy()

        // Archive-after-cleanup is enabled by default.
        const archiveCheckbox = screen.getByLabelText('Archive tasks after cleanup') as HTMLInputElement
        expect(archiveCheckbox.checked).toBe(true)

        cleanupMachineWorktreesMock.mockResolvedValueOnce({
            result: { scanned: 2, removed: 1, prunedMissing: 0, archived: 1, skippedDirty: 1, skippedUnmerged: 0, skippedOther: 0, errors: 0 },
            summary: { machineId: 'machine-1', totalWorktrees: 3, reclaimableCount: 1, autoReclaimableCount: 0 }
        })
        fireEvent.click(screen.getByRole('button', { name: 'Clean up & archive' }))
        await waitFor(() => expect(cleanupMachineWorktreesMock).toHaveBeenCalledWith('machine-1', { includeRecent: true, archive: true }))
        expect(await screen.findByText('Removed 1 and archived 1 task(s), kept 1 (dirty or unmerged).')).toBeTruthy()

        // Unchecking reverts to worktree-only cleanup without archive: true.
        fireEvent.click(archiveCheckbox)
        expect(archiveCheckbox.checked).toBe(false)
        fireEvent.click(screen.getByRole('button', { name: 'Clean up worktrees' }))
        await waitFor(() => expect(cleanupMachineWorktreesMock).toHaveBeenLastCalledWith('machine-1', { includeRecent: true }))
    })

    it('lists skipped dirty/unmerged worktrees and lets the user confirm forced removal of selected items', async () => {
        getMachineWorktreesMock.mockResolvedValue({
            summaries: [{ machineId: 'machine-1', totalWorktrees: 4, reclaimableCount: 2, autoReclaimableCount: 2 }],
            retainDays: 7
        })
        cleanupMachineWorktreesMock
            .mockResolvedValueOnce({
                result: {
                    scanned: 2,
                    removed: 0,
                    prunedMissing: 0,
                    skippedDirty: 1,
                    skippedUnmerged: 1,
                    skippedOther: 0,
                    errors: 0,
                    skippedItems: [
                        { taskId: 't-dirty', title: 'Old dirty task', branch: 'dugong-dirty', worktreePath: '/srv/repo-worktrees/dirty', reason: 'dirty', changedFiles: 3 },
                        { taskId: 't-unmerged', title: 'Old squash-merged task', branch: 'dugong-merged', worktreePath: '/srv/repo-worktrees/merged', reason: 'unmerged' }
                    ]
                },
                summary: { machineId: 'machine-1', totalWorktrees: 4, reclaimableCount: 2, autoReclaimableCount: 2 }
            })
            .mockResolvedValueOnce({
                result: {
                    scanned: 1,
                    removed: 1,
                    prunedMissing: 0,
                    skippedDirty: 0,
                    skippedUnmerged: 0,
                    skippedOther: 0,
                    errors: 0,
                    skippedItems: []
                },
                summary: { machineId: 'machine-1', totalWorktrees: 3, reclaimableCount: 1, autoReclaimableCount: 1 }
            })

        renderPage()
        fireEvent.click(await screen.findByRole('button', { name: 'Clean up & archive' }))

        expect(await screen.findByText('Old dirty task')).toBeTruthy()
        expect(screen.getByText('3 uncommitted file(s)')).toBeTruthy()
        expect(screen.getByText('Old squash-merged task')).toBeTruthy()
        expect(screen.getByText('Branch unmerged')).toBeTruthy()

        // Discard & archive batch button stays disabled until at least one skipped worktree is selected.
        expect((screen.getByRole('button', { name: 'Discard & archive (0)' }) as HTMLButtonElement).disabled).toBe(true)

        fireEvent.click(screen.getByLabelText('Old squash-merged task'))
        fireEvent.click(screen.getByRole('button', { name: 'Discard & archive (1)' }))
        fireEvent.click(screen.getByRole('button', { name: 'Confirm discard & archive (1)' }))

        await waitFor(() => expect(cleanupMachineWorktreesMock).toHaveBeenLastCalledWith('machine-1', {
            includeRecent: true,
            taskIds: ['t-unmerged'],
            force: true,
            archive: true
        }))
        await waitFor(() => expect(screen.queryByText('Old squash-merged task')).toBeNull())
        expect(screen.getByText('Old dirty task')).toBeTruthy()
    })

    it('supports stale filtering, one-click commit & push, and archive-only from overflow menu', async () => {
        const now = Date.now()
        const staleAt = now - 10 * 24 * 60 * 60 * 1000
        finishTaskWorktreeMock.mockResolvedValue({ task: {}, sessionId: 'sess-dirty' })
        archiveTaskMock.mockResolvedValue({ task: {} })
        getMachineWorktreesMock.mockResolvedValue({
            summaries: [{ machineId: 'machine-1', totalWorktrees: 3, reclaimableCount: 2, autoReclaimableCount: 1 }],
            retainDays: 7
        })
        cleanupMachineWorktreesMock.mockResolvedValueOnce({
            result: {
                scanned: 2,
                removed: 0,
                prunedMissing: 0,
                skippedDirty: 1,
                skippedUnmerged: 1,
                skippedOther: 0,
                errors: 0,
                skippedItems: [
                    { taskId: 't-stale', title: 'Stale dirty task', branch: 'dugong-stale', worktreePath: '/srv/repo-worktrees/stale', reason: 'dirty', changedFiles: 5, sessionId: 'sess-dirty', updatedAt: staleAt, archived: false },
                    { taskId: 't-fresh', title: 'Fresh unmerged task', branch: 'dugong-fresh', worktreePath: '/srv/repo-worktrees/fresh', reason: 'unmerged', sessionId: 'sess-fresh', updatedAt: now - 60_000, archived: false }
                ]
            },
            summary: { machineId: 'machine-1', totalWorktrees: 3, reclaimableCount: 2, autoReclaimableCount: 1 }
        })

        renderPage()
        fireEvent.click(await screen.findByRole('button', { name: 'Clean up & archive' }))
        await screen.findByText('Stale dirty task')

        // One-click select stale filters to stale items and selects them.
        fireEvent.click(screen.getByRole('button', { name: 'Select all stale (1)' }))
        expect(screen.queryByText('Fresh unmerged task')).toBeNull()
        expect((screen.getByLabelText('Stale dirty task') as HTMLInputElement).checked).toBe(true)

        // Overflow menu -> Archive only (keep directory) passes stopRun: true so idle lingering runs settle cleanly.
        fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
        fireEvent.click(screen.getByRole('button', { name: 'Archive only (keep directory)' }))
        await waitFor(() => expect(archiveTaskMock).toHaveBeenCalledWith('t-stale', { keepWorktree: true, force: true, stopRun: true }))

        // Row primary button -> Commit & push.
        fireEvent.click(screen.getByRole('button', { name: 'Commit & push' }))
        await waitFor(() => expect(finishTaskWorktreeMock).toHaveBeenCalledWith('t-stale', { reason: 'dirty' }))
        expect(await screen.findByText('Agent started committing & pushing')).toBeTruthy()
    })

    it('distinguishes a merged PR from another unmerged checked-out branch, shows detached HEAD, and handles already-merged finish-worktree responses', async () => {
        finishTaskWorktreeMock.mockRejectedValueOnce(Object.assign(new Error('HTTP 409'), { code: 'worktree_already_merged' }))
        getMachineWorktreesMock.mockResolvedValue({
            summaries: [{ machineId: 'machine-1', totalWorktrees: 3, reclaimableCount: 2, autoReclaimableCount: 0 }],
            retainDays: 7
        })
        cleanupMachineWorktreesMock.mockResolvedValueOnce({
            result: {
                scanned: 2,
                removed: 0,
                prunedMissing: 0,
                skippedDirty: 0,
                skippedUnmerged: 2,
                skippedOther: 0,
                errors: 0,
                skippedItems: [
                    {
                        taskId: 't-other-branch',
                        title: 'Switched branch card',
                        branch: 'feat/wip-extra',
                        headSha: 'abcdef1234567',
                        mergedPull: { number: 17, headBranch: 'result-split' },
                        worktreePath: '/srv/repo-worktrees/1222-b220',
                        reason: 'unmerged'
                    },
                    {
                        taskId: 't-detached',
                        title: 'Detached card',
                        branch: null,
                        detached: true,
                        headSha: '9876543210abc',
                        worktreePath: '/srv/repo-worktrees/1222-det',
                        reason: 'unmerged'
                    }
                ]
            },
            summary: { machineId: 'machine-1', totalWorktrees: 3, reclaimableCount: 2, autoReclaimableCount: 0 }
        })

        renderPage()
        fireEvent.click(await screen.findByRole('button', { name: 'Clean up & archive' }))

        expect(await screen.findByText('Switched branch card')).toBeTruthy()
        expect(screen.getByText('Other branch unmerged')).toBeTruthy()
        expect(screen.getByText('PR #17 (result-split) merged; checked-out branch feat/wip-extra has unmerged commits')).toBeTruthy()
        expect(screen.getByText(/feat\/wip-extra · …\/repo-worktrees\/1222-b220/)).toBeTruthy()

        expect(screen.getByText('Detached card')).toBeTruthy()
        expect(screen.getByText('Detached HEAD unmerged')).toBeTruthy()
        expect(screen.getByText(/Detached HEAD \(9876543\) · …\/repo-worktrees\/1222-det/)).toBeTruthy()

        // Clicking Push & open PR when backend reports worktree_already_merged shows an informative notice instead of a generic failure.
        const pushButtons = screen.getAllByRole('button', { name: 'Push & open PR' })
        fireEvent.click(pushButtons[0])
        expect(await screen.findByText('Worktree is clean and already merged; run cleanup again to remove it.')).toBeTruthy()
        expect(screen.queryByText('Could not clean up worktrees.')).toBeNull()
    })
})
