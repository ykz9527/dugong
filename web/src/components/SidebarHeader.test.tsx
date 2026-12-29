import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { SidebarFooter, SidebarHeader } from './SidebarHeader'

afterEach(() => {
    cleanup()
})

function renderHeader(props: Partial<React.ComponentProps<typeof SidebarHeader>> = {}) {
    render(
        <I18nProvider>
            <SidebarHeader attentionCount={0} {...props} />
        </I18nProvider>
    )
}

function renderFooter(props: Partial<React.ComponentProps<typeof SidebarFooter>> = {}) {
    render(
        <I18nProvider>
            <SidebarFooter
                canBrowse={false}
                onOpenSettings={vi.fn()}
                onOpenBrowse={vi.fn()}
                onOpenBugReport={vi.fn()}
                {...props}
            />
        </I18nProvider>
    )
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
    it('houses Settings and Problem feedback while hiding Browse when disabled', () => {
        const onOpenSettings = vi.fn()
        const onOpenBugReport = vi.fn()

        renderFooter({
            accountName: 'Alice',
            canBrowse: false,
            onOpenSettings,
            onOpenBugReport
        })

        const settingsButton = screen.getByRole('button', { name: 'Settings' })
        expect(settingsButton).toBeTruthy()
        expect(screen.getByText('Alice')).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Browse' })).toBeNull()

        fireEvent.click(settingsButton)
        expect(onOpenSettings).toHaveBeenCalledTimes(1)

        fireEvent.click(screen.getByRole('button', { name: 'Report a problem' }))
        expect(onOpenBugReport).toHaveBeenCalledTimes(1)
    })

    it('shows the compact Browse action when workspace browsing is enabled', () => {
        const onOpenBrowse = vi.fn()

        renderFooter({ canBrowse: true, onOpenBrowse })

        const browseButton = screen.getByRole('button', { name: 'Browse' })
        fireEvent.click(browseButton)
        expect(onOpenBrowse).toHaveBeenCalledTimes(1)
    })
})
