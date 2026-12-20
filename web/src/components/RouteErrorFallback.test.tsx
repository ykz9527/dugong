import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import * as chunkReload from '@/lib/chunkReload'
import { RouteErrorFallback } from './RouteErrorFallback'

afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    chunkReload.resetChunkReloadPendingForTests()
})

function renderFallback(error: unknown, reset = vi.fn()) {
    return render(
        <I18nProvider>
            <RouteErrorFallback error={error as Error} reset={reset} />
        </I18nProvider>
    )
}

describe('RouteErrorFallback', () => {
    it('auto-reloads and renders calm updating state on stale lazy-chunk failures', () => {
        const triggerSpy = vi.spyOn(chunkReload, 'triggerChunkReload').mockReturnValue({
            started: true,
            done: Promise.resolve(),
        })

        renderFallback(new TypeError('Failed to fetch dynamically imported module: /assets/TaskDetailPanel-old.js'))

        expect(triggerSpy).toHaveBeenCalledTimes(1)
        expect(triggerSpy).toHaveBeenCalledWith()
        expect(screen.getByRole('alert').textContent).toContain('Loading the latest version')
        expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    })

    it('offers a forced manual reload when automatic chunk reload is throttled', () => {
        const triggerSpy = vi.spyOn(chunkReload, 'triggerChunkReload')
            .mockReturnValueOnce({ started: false, done: Promise.resolve() })
            .mockReturnValueOnce({ started: true, done: Promise.resolve() })

        renderFallback(new TypeError('Failed to fetch dynamically imported module: /assets/TaskDetailPanel-old.js'))

        expect(screen.getByText('Page assets are out of date')).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()

        fireEvent.click(screen.getByRole('button', { name: 'Reload page' }))
        expect(triggerSpy).toHaveBeenLastCalledWith({ force: true })
    })

    it('never auto-reloads on ordinary runtime errors and supports retry + details', () => {
        const triggerSpy = vi.spyOn(chunkReload, 'triggerChunkReload')
        const reset = vi.fn()

        renderFallback(new Error('Boom in render'), reset)

        expect(triggerSpy).not.toHaveBeenCalled()
        expect(screen.getByText('This view ran into an error')).toBeTruthy()
        expect(screen.getByText(/Boom in render/)).toBeTruthy()

        fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
        expect(reset).toHaveBeenCalledTimes(1)
    })
})
