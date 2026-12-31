import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/lib/i18n-context'
import { encodeBase64 } from '@/lib/utils'
import FilesPage from './files'

const mocks = vi.hoisted(() => ({
    navigate: vi.fn(),
    fileSearch: vi.fn(),
    gitStatus: null as null | {
        branch: string
        totalStaged: number
        totalUnstaged: number
        stagedFiles: Array<{
            fileName: string
            filePath: string
            fullPath: string
            status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted'
            isStaged: boolean
            linesAdded: number
            linesRemoved: number
        }>
        unstagedFiles: Array<{
            fileName: string
            filePath: string
            fullPath: string
            status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted'
            isStaged: boolean
            linesAdded: number
            linesRemoved: number
        }>
    },
    transferComposerDraftThenNavigate: vi.fn(async (
        _source: string,
        _target: string,
        navigate: () => void | Promise<void>,
    ) => {
        await navigate()
    }),
    sessionHeaderProps: null as null | {
        onSessionReopened?: (newSessionId: string) => void | Promise<void>
    },
    search: {} as {
        tab?: 'changes' | 'directories'
        query?: string
    },
}))

vi.mock('@tanstack/react-router', () => ({
    useNavigate: () => mocks.navigate,
    useParams: () => ({ sessionId: 'session-1' }),
    useSearch: () => mocks.search,
}))

vi.mock('@/lib/composer-draft-transfer', () => ({
    transferComposerDraftThenNavigate: mocks.transferComposerDraftThenNavigate,
}))

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({ api: {} }),
}))

vi.mock('@/hooks/useAppGoBack', () => ({
    useAppGoBack: () => vi.fn(),
}))

vi.mock('@/hooks/queries/useSession', () => ({
    useSession: () => ({
        session: {
            id: 'session-1',
            metadata: { path: '/workspace/project' },
        },
    }),
}))

vi.mock('@/hooks/queries/useGitStatusFiles', () => ({
    useGitStatusFiles: () => ({
        status: mocks.gitStatus,
        error: null,
        isLoading: false,
        refetch: vi.fn(),
    }),
}))

vi.mock('@/hooks/queries/useSessionFileSearch', () => ({
    useSessionFileSearch: (...args: unknown[]) => {
        mocks.fileSearch(...args)
        return {
            files: [{
                fileName: '感言.ts',
                filePath: 'src',
                fullPath: 'src/感言.ts',
                fileType: 'file' as const,
            }],
            error: null,
            isLoading: false,
            refetch: vi.fn(),
        }
    },
}))

vi.mock('@/components/SessionHeader', () => ({
    SessionHeader: (props: { onSessionReopened?: (newSessionId: string) => void | Promise<void> }) => {
        mocks.sessionHeaderProps = props
        return null
    },
}))

vi.mock('@/components/SessionFiles/DirectoryTree', () => ({
    DirectoryTree: (props: { onOpenFile: (path: string) => void }) => (
        <div data-testid="directory-tree">
            <button type="button" onClick={() => props.onOpenFile('src/index.ts')}>
                index.ts
            </button>
        </div>
    ),
}))

function createQueryClient() {
    return new QueryClient({
        defaultOptions: {
            queries: { retry: false },
        },
    })
}

function renderFilesPage(queryClient = createQueryClient()) {
    return render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <FilesPage />
            </I18nProvider>
        </QueryClientProvider>
    )
}

describe('FilesPage tabs and default directory view', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mocks.search = {}
        mocks.gitStatus = null
        window.localStorage.clear()
        window.sessionStorage.clear()
    })

    it('places Directories before Changes and defaults to Directories when search.tab is omitted', () => {
        renderFilesPage()

        const tabs = screen.getAllByRole('tab')
        expect(tabs).toHaveLength(2)
        expect(tabs[0]).toHaveTextContent('Directories')
        expect(tabs[0]).toHaveAttribute('aria-selected', 'true')
        expect(tabs[1]).toHaveTextContent('Changes')
        expect(tabs[1]).toHaveAttribute('aria-selected', 'false')

        expect(screen.getByTestId('directory-tree')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Sort files' })).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'index.ts' }))
        expect(mocks.navigate).toHaveBeenCalledWith({
            to: '/sessions/$sessionId/file',
            params: { sessionId: 'session-1' },
            search: {
                path: encodeBase64('src/index.ts'),
            },
            resetScroll: false,
        })
    })

    it('writes tab=changes when switching to Changes and omits tab when returning to Directories', () => {
        renderFilesPage()

        const [directoriesTab, changesTab] = screen.getAllByRole('tab')
        fireEvent.click(changesTab)

        expect(changesTab).toHaveAttribute('aria-selected', 'true')
        expect(directoriesTab).toHaveAttribute('aria-selected', 'false')
        expect(screen.queryByTestId('directory-tree')).not.toBeInTheDocument()
        expect(mocks.navigate).toHaveBeenLastCalledWith({
            to: '/sessions/$sessionId/files',
            params: { sessionId: 'session-1' },
            search: { tab: 'changes' },
            replace: true,
            resetScroll: false,
        })

        fireEvent.click(directoriesTab)

        expect(directoriesTab).toHaveAttribute('aria-selected', 'true')
        expect(changesTab).toHaveAttribute('aria-selected', 'false')
        expect(screen.getByTestId('directory-tree')).toBeInTheDocument()
        expect(mocks.navigate).toHaveBeenLastCalledWith({
            to: '/sessions/$sessionId/files',
            params: { sessionId: 'session-1' },
            search: {},
            replace: true,
            resetScroll: false,
        })
    })

    it('opens Changes directly when search.tab is explicitly changes and preserves it when opening a diff', () => {
        mocks.search = { tab: 'changes' }
        mocks.gitStatus = {
            branch: 'main',
            totalStaged: 0,
            totalUnstaged: 1,
            stagedFiles: [],
            unstagedFiles: [{
                fileName: 'app.ts',
                filePath: 'src',
                fullPath: 'src/app.ts',
                status: 'modified',
                isStaged: false,
                linesAdded: 3,
                linesRemoved: 1,
            }],
        }

        renderFilesPage()

        const [directoriesTab, changesTab] = screen.getAllByRole('tab')
        expect(directoriesTab).toHaveAttribute('aria-selected', 'false')
        expect(changesTab).toHaveAttribute('aria-selected', 'true')
        expect(screen.queryByTestId('directory-tree')).not.toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: /app\.ts/ }))
        expect(mocks.navigate).toHaveBeenCalledWith({
            to: '/sessions/$sessionId/file',
            params: { sessionId: 'session-1' },
            search: {
                path: encodeBase64('src/app.ts'),
                staged: false,
                tab: 'changes',
            },
            resetScroll: false,
        })
    })

    it('renders compact source/tests/generated diff breakdown on Changes tab and omits zero buckets', () => {
        mocks.search = { tab: 'changes' }
        mocks.gitStatus = {
            branch: 'feat/breakdown',
            totalStaged: 2,
            totalUnstaged: 2,
            stagedFiles: [
                {
                    fileName: 'app.ts',
                    filePath: 'src',
                    fullPath: 'src/app.ts',
                    status: 'modified',
                    isStaged: true,
                    linesAdded: 20,
                    linesRemoved: 3,
                },
                {
                    fileName: 'bun.lock',
                    filePath: '',
                    fullPath: 'bun.lock',
                    status: 'modified',
                    isStaged: true,
                    linesAdded: 500,
                    linesRemoved: 0,
                }
            ],
            unstagedFiles: [
                {
                    fileName: 'app.ts',
                    filePath: 'src',
                    fullPath: 'src/app.ts',
                    status: 'modified',
                    isStaged: false,
                    linesAdded: 10,
                    linesRemoved: 2,
                },
                {
                    fileName: 'app.test.ts',
                    filePath: 'src',
                    fullPath: 'src/app.test.ts',
                    status: 'modified',
                    isStaged: false,
                    linesAdded: 80,
                    linesRemoved: 10,
                }
            ],
        }

        const view = renderFilesPage()
        expect(screen.getByTestId('diff-breakdown')).toHaveTextContent('Source +30/-5 · Tests +80/-10 · Generated +500')

        // Source-only changes omit Tests and Generated.
        mocks.gitStatus = {
            branch: 'feat/source-only',
            totalStaged: 0,
            totalUnstaged: 1,
            stagedFiles: [],
            unstagedFiles: [{
                fileName: 'app.ts',
                filePath: 'src',
                fullPath: 'src/app.ts',
                status: 'modified',
                isStaged: false,
                linesAdded: 12,
                linesRemoved: 4,
            }],
        }
        view.unmount()
        renderFilesPage()
        expect(screen.getByTestId('diff-breakdown')).toHaveTextContent('Source +12/-4')
        expect(screen.getByTestId('diff-breakdown').textContent).not.toContain('Tests')
        expect(screen.getByTestId('diff-breakdown').textContent).not.toContain('Generated')
    })

    it('syncs active tab when route search.tab updates', () => {
        const queryClient = createQueryClient()
        const view = renderFilesPage(queryClient)

        expect(screen.getAllByRole('tab')[0]).toHaveAttribute('aria-selected', 'true')

        mocks.search = { tab: 'changes' }
        view.rerender(
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <FilesPage />
                </I18nProvider>
            </QueryClientProvider>
        )

        const [directoriesTab, changesTab] = screen.getAllByRole('tab')
        expect(directoriesTab).toHaveAttribute('aria-selected', 'false')
        expect(changesTab).toHaveAttribute('aria-selected', 'true')
    })
})

describe('FilesPage search navigation', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mocks.search = { query: '感' }
        mocks.gitStatus = null
        window.localStorage.clear()
        window.sessionStorage.clear()
    })

    it('restores the route query and omits default tab through file navigation on Directories', () => {
        renderFilesPage()

        const input = screen.getByRole('textbox')
        expect(input).toHaveValue('感')
        const sortButton = screen.getByRole('button', { name: 'Sort files' })
        const refreshButton = screen.getByRole('button', { name: 'Refresh filesystem view' })
        expect(sortButton.parentElement?.parentElement).toBe(input.parentElement)
        expect(input.parentElement?.nextElementSibling).toBe(refreshButton)
        expect(sortButton).toHaveClass('w-10', 'self-stretch')
        expect(refreshButton).toHaveClass('h-9', 'w-9')
        expect(mocks.fileSearch).toHaveBeenCalledWith(
            expect.anything(),
            'session-1',
            '感',
            { enabled: true },
        )

        fireEvent.click(screen.getByRole('button', { name: /感言\.ts/ }))
        expect(mocks.navigate).toHaveBeenCalledWith({
            to: '/sessions/$sessionId/file',
            params: { sessionId: 'session-1' },
            search: {
                path: encodeBase64('src/感言.ts'),
                query: '感',
            },
            resetScroll: false,
        })

        fireEvent.change(input, { target: { value: '言' } })
        expect(mocks.navigate).toHaveBeenLastCalledWith({
            to: '/sessions/$sessionId/files',
            params: { sessionId: 'session-1' },
            search: {
                query: '言',
            },
            replace: true,
            resetScroll: false,
        })

        fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
        expect(mocks.navigate).toHaveBeenLastCalledWith({
            to: '/sessions/$sessionId/files',
            params: { sessionId: 'session-1' },
            search: {},
            replace: true,
            resetScroll: false,
        })
    })

    it('preserves tab=changes when searching, opening a result, and clearing search on Changes', () => {
        mocks.search = { tab: 'changes', query: '感' }
        renderFilesPage()

        const input = screen.getByRole('textbox')
        fireEvent.click(screen.getByRole('button', { name: /感言\.ts/ }))
        expect(mocks.navigate).toHaveBeenCalledWith({
            to: '/sessions/$sessionId/file',
            params: { sessionId: 'session-1' },
            search: {
                path: encodeBase64('src/感言.ts'),
                tab: 'changes',
                query: '感',
            },
            resetScroll: false,
        })

        fireEvent.change(input, { target: { value: '言' } })
        expect(mocks.navigate).toHaveBeenLastCalledWith({
            to: '/sessions/$sessionId/files',
            params: { sessionId: 'session-1' },
            search: {
                tab: 'changes',
                query: '言',
            },
            replace: true,
            resetScroll: false,
        })

        fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
        expect(mocks.navigate).toHaveBeenLastCalledWith({
            to: '/sessions/$sessionId/files',
            params: { sessionId: 'session-1' },
            search: { tab: 'changes' },
            replace: true,
            resetScroll: false,
        })
    })
})

describe('FilesPage reopen draft transfer', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mocks.sessionHeaderProps = null
        mocks.search = {}
        mocks.gitStatus = null
        window.localStorage.clear()
        window.sessionStorage.clear()
    })

    it('transfers the composer draft before navigating to a reopened files route', async () => {
        renderFilesPage()
        expect(mocks.sessionHeaderProps?.onSessionReopened).toEqual(expect.any(Function))

        await mocks.sessionHeaderProps!.onSessionReopened!('session-reopened')

        expect(mocks.transferComposerDraftThenNavigate).toHaveBeenCalledWith(
            'session-1',
            'session-reopened',
            expect.any(Function),
        )
        expect(mocks.navigate).toHaveBeenCalledWith({
            to: '/sessions/$sessionId/files',
            params: { sessionId: 'session-reopened' },
            replace: true,
            resetScroll: false,
        })
    })

    it('preserves the directory scroll position across route remounts', () => {
        const firstRender = renderFilesPage()
        const firstScrollRegion = document.querySelector('[data-hapi-session-files-scroll="true"]') as HTMLElement
        firstScrollRegion.scrollTop = 87
        firstRender.unmount()

        renderFilesPage()
        const secondScrollRegion = document.querySelector('[data-hapi-session-files-scroll="true"]') as HTMLElement
        expect(secondScrollRegion.scrollTop).toBe(87)
    })
})
