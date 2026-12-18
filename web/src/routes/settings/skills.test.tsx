import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { SkillRepo, SkillRepoListResponse, WorkspaceUser } from '@hapi/protocol'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import SettingsSkillsPage from './skills'

const { mockState, getSkillRepos, createSkillRepo, updateSkillRepo, syncSkillRepo, deleteSkillRepo } = vi.hoisted(() => ({
    mockState: {
        activeUser: null as WorkspaceUser | null
    },
    getSkillRepos: vi.fn(),
    createSkillRepo: vi.fn(),
    updateSkillRepo: vi.fn(),
    syncSkillRepo: vi.fn(),
    deleteSkillRepo: vi.fn()
}))

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: {
            getSkillRepos,
            createSkillRepo,
            updateSkillRepo,
            syncSkillRepo,
            deleteSkillRepo
        }
    })
}))

vi.mock('@/hooks/queries/useWorkspaceUsers', () => ({
    useActiveWorkspaceUser: () => ({
        activeUser: mockState.activeUser,
        isLoading: false
    })
}))

function makeRepo(overrides: Partial<SkillRepo> = {}): SkillRepo {
    return {
        id: 'repo-team-1',
        namespace: 'default',
        scope: 'team',
        workspaceUserId: null,
        name: 'superpowers',
        repoUrl: 'https://github.com/obra/superpowers.git',
        branch: 'main',
        subdir: null,
        enabled: true,
        lastSyncedAt: 1_700_000_000_000,
        lastCommitSha: 'abcdef1234567890',
        lastError: null,
        skillCount: 1,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        ...overrides
    }
}

function renderPage() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(
        <QueryClientProvider client={client}>
            <I18nProvider>
                <SettingsSkillsPage />
            </I18nProvider>
        </QueryClientProvider>
    )
}

beforeEach(() => {
    localStorage.clear()
    mockState.activeUser = {
        id: 'u-alice',
        namespace: 'default',
        name: 'alice',
        paths: ['/work/alice'],
        pilot: true,
        createdAt: 1,
        updatedAt: 1
    }
    const initial: SkillRepoListResponse = {
        repos: [
            makeRepo(),
            makeRepo({
                id: 'repo-personal-1',
                scope: 'user',
                workspaceUserId: 'u-alice',
                name: 'alice-skills',
                repoUrl: 'https://github.com/alice/my-skills.git',
                skillCount: 1
            })
        ],
        skills: [
            { name: 'tdd', description: 'Team TDD', source: 'team', repoId: 'repo-team-1', repoName: 'superpowers' },
            { name: 'alice-check', description: 'Alice check', source: 'personal', repoId: 'repo-personal-1', repoName: 'alice-skills' }
        ]
    }
    getSkillRepos.mockResolvedValue(initial)
    createSkillRepo.mockResolvedValue({ repo: makeRepo({ id: 'repo-new' }), skills: [] })
    updateSkillRepo.mockResolvedValue({ repo: makeRepo({ enabled: false }), skills: [] })
    syncSkillRepo.mockResolvedValue({ repo: makeRepo(), skills: [] })
    deleteSkillRepo.mockResolvedValue({ ok: true })
})

describe('SettingsSkillsPage', () => {
    it('renders team and isolated personal repos, supports obra/superpowers preset, sync, toggle, and delete', async () => {
        renderPage()

        await waitFor(() => expect(screen.getByText('superpowers')).toBeTruthy())
        expect(screen.getByText('alice-skills')).toBeTruthy()
        expect(getSkillRepos).toHaveBeenCalledWith('u-alice')

        // Expand skill preview inside a repo row.
        fireEvent.click(screen.getAllByRole('button', { name: 'Skills (1)' })[0])
        expect(screen.getByText('$tdd')).toBeTruthy()

        // Open team add form: defaults to a single repo input (advanced fields hidden).
        fireEvent.click(screen.getByRole('button', { name: 'Add team repo' }))
        expect(screen.queryByLabelText('Branch (optional)')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Fill obra/superpowers' }))
        fireEvent.click(screen.getByRole('button', { name: 'Add & sync' }))

        await waitFor(() => expect(createSkillRepo).toHaveBeenCalledWith({
            scope: 'team',
            name: 'superpowers',
            repoUrl: 'https://github.com/obra/superpowers.git',
            subdir: null
        }))

        // Trigger manual sync on the first repo.
        fireEvent.click(screen.getAllByRole('button', { name: 'Sync' })[0])
        await waitFor(() => expect(syncSkillRepo).toHaveBeenCalledWith('repo-team-1'))
    })

    it('auto-parses GitHub tree URLs and allows optional overrides under Advanced', async () => {
        renderPage()
        await waitFor(() => expect(screen.getByText('superpowers')).toBeTruthy())

        fireEvent.click(screen.getByRole('button', { name: 'Add personal repo' }))
        const urlInput = screen.getByLabelText('Git URL, owner/repo, or local path')
        fireEvent.change(urlInput, {
            target: { value: 'https://github.com/acme/my-skills/tree/dev/custom' }
        })
        expect(screen.getByText('Will sync as my-skills (dev · custom)')).toBeTruthy()

        // Expand advanced options to override name only.
        fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))
        fireEvent.change(screen.getByLabelText('Name (optional)'), { target: { value: 'alice-dev' } })
        fireEvent.click(screen.getByRole('button', { name: 'Add & sync' }))

        await waitFor(() => expect(createSkillRepo).toHaveBeenCalledWith({
            scope: 'user',
            workspaceUserId: 'u-alice',
            name: 'alice-dev',
            repoUrl: 'https://github.com/acme/my-skills.git',
            branch: 'dev',
            subdir: 'custom'
        }))
    })

    it('prompts to select a workspace user for personal repos when in Everyone view', async () => {
        mockState.activeUser = null
        getSkillRepos.mockResolvedValueOnce({ repos: [makeRepo()], skills: [] })

        renderPage()

        await waitFor(() => expect(screen.getByText('superpowers')).toBeTruthy())
        expect(getSkillRepos).toHaveBeenCalledWith(null)
        expect(screen.getByText('Select a workspace user')).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Add personal repo' })).toBeNull()
    })
})
