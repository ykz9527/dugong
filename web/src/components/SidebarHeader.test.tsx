import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { DUGONG_REPO_URL } from '@/components/GitHubStar'
import { I18nProvider } from '@/lib/i18n-context'
import { queryKeys } from '@/lib/query-keys'
import { SidebarFooter, SidebarHeader } from './SidebarHeader'

afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
})

function renderHeader(props: Partial<React.ComponentProps<typeof SidebarHeader>> = {}) {
    render(
        <I18nProvider>
            <SidebarHeader attentionCount={0} {...props} />
        </I18nProvider>
    )
}

function renderFooter(
    props: Partial<React.ComponentProps<typeof SidebarFooter>> = {},
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
) {
    render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <SidebarFooter
                    api={null}
                    canBrowse={false}
                    onOpenSettings={vi.fn()}
                    onOpenBrowse={vi.fn()}
                    {...props}
                />
            </I18nProvider>
        </QueryClientProvider>
    )
    return { queryClient }
}

describe('SidebarHeader', () => {
    it('offers no separate session list', () => {
        renderHeader()

        expect(screen.queryByRole('tab')).toBeNull()
        expect(screen.getByText('Tasks')).toBeTruthy()
    })

    it('badges the count of cards waiting on a human', () => {
        renderHeader({ attentionCount: 3 })

        expect(screen.getByTitle(/3/).textContent).toBe('3')
    })

    it('has no badge when nothing is waiting', () => {
        renderHeader({ attentionCount: 0 })

        expect(screen.queryByTitle(/waiting|等你/)).toBeNull()
    })

    it('keeps the sidebar actions reachable', () => {
        renderHeader({ actions: <button type="button">Console</button> })

        expect(screen.getByRole('button', { name: 'Console' })).toBeTruthy()
    })
})

describe('SidebarFooter', () => {
    it('keeps Settings on the left, hides bare Browse and Bug buttons by default, and exposes a single more trigger', () => {
        const onOpenSettings = vi.fn()

        renderFooter({
            accountName: 'Alice',
            canBrowse: true,
            onOpenSettings
        })

        const settingsButton = screen.getByRole('button', { name: 'Settings' })
        expect(settingsButton).toBeTruthy()
        expect(screen.getByText('Alice')).toBeTruthy()

        // Neither Browse nor Report a problem is laid out bare in the footer bar.
        expect(screen.queryByRole('button', { name: /Browse/i })).toBeNull()
        expect(screen.queryByRole('button', { name: /Report a problem/i })).toBeNull()
        expect(screen.queryByTestId('sidebar-footer-menu')).toBeNull()

        const moreButton = screen.getByTestId('sidebar-footer-more')
        expect(moreButton).toHaveAttribute('aria-haspopup', 'menu')
        expect(moreButton).toHaveAttribute('aria-expanded', 'false')

        fireEvent.click(settingsButton)
        expect(onOpenSettings).toHaveBeenCalledTimes(1)
    })

    it('opens the upward monochrome overflow menu with GitHub Star and live count while omitting Browse when disabled', async () => {
        const api = {
            getGithubStars: vi.fn(async () => ({ stars: 128 }))
        } as unknown as ApiClient

        renderFooter({ api, canBrowse: false })

        const moreButton = screen.getByTestId('sidebar-footer-more')
        fireEvent.click(moreButton)
        expect(moreButton).toHaveAttribute('aria-expanded', 'true')

        const menu = screen.getByTestId('sidebar-footer-menu')
        expect(menu).toHaveAttribute('role', 'menu')
        expect(menu.className).toContain('rounded-none')
        expect(menu.className).toContain('border-[var(--app-rule)]')
        expect(menu.className).toContain('bg-[var(--app-bg)]')
        expect(menu.className).toContain('pw-pop')
        expect(within(menu).queryByTestId('sidebar-footer-browse')).toBeNull()

        const starLink = within(menu).getByTestId('sidebar-footer-github-star') as HTMLAnchorElement
        expect(starLink).toHaveAttribute('href', DUGONG_REPO_URL)
        expect(starLink).toHaveAttribute('target', '_blank')
        expect(starLink).toHaveAttribute('rel', 'noopener noreferrer')
        expect(starLink).toHaveTextContent('Star on GitHub')

        await waitFor(() => {
            expect(within(starLink).getByTestId('sidebar-footer-github-star-count')).toHaveTextContent('128')
        })

        fireEvent.click(starLink)
        expect(screen.queryByTestId('sidebar-footer-menu')).toBeNull()
        expect(moreButton).toHaveAttribute('aria-expanded', 'false')
    })

    it('shows Browse files when canBrowse is true, reuses cached GitHub stars immediately, and closes on action', () => {
        const onOpenBrowse = vi.fn()
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        queryClient.setQueryData(queryKeys.githubStars, { stars: 1024 })

        renderFooter({ canBrowse: true, onOpenBrowse }, queryClient)

        const moreButton = screen.getByTestId('sidebar-footer-more')
        fireEvent.click(moreButton)

        const menu = screen.getByTestId('sidebar-footer-menu')
        expect(within(menu).getByTestId('sidebar-footer-github-star-count')).toHaveTextContent('1,024')

        const browseItem = within(menu).getByTestId('sidebar-footer-browse')
        expect(browseItem).toHaveTextContent('Browse files')
        fireEvent.click(browseItem)

        expect(onOpenBrowse).toHaveBeenCalledTimes(1)
        expect(screen.queryByTestId('sidebar-footer-menu')).toBeNull()
        expect(moreButton).toHaveAttribute('aria-expanded', 'false')
    })

    it('closes the overflow menu on outside pointerdown and Escape key', () => {
        renderFooter({ canBrowse: true })

        const moreButton = screen.getByTestId('sidebar-footer-more')
        fireEvent.click(moreButton)
        expect(screen.getByTestId('sidebar-footer-menu')).toBeTruthy()

        fireEvent.pointerDown(document.body)
        expect(screen.queryByTestId('sidebar-footer-menu')).toBeNull()

        fireEvent.click(moreButton)
        expect(screen.getByTestId('sidebar-footer-menu')).toBeTruthy()

        fireEvent.keyDown(document, { key: 'Escape' })
        expect(screen.queryByTestId('sidebar-footer-menu')).toBeNull()
        expect(moreButton).toHaveAttribute('aria-expanded', 'false')
    })
})
