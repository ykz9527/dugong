import { beforeEach, describe, expect, it, vi } from 'vitest'

describe('unsent sends', () => {
    beforeEach(() => {
        sessionStorage.clear()
        vi.resetModules()
    })

    it('hands the text back after a reload, once, but not to the page that is still sending it', async () => {
        const before = await import('./unsent-sends')
        before.markUnsent('s1', 'local-1', 'hello hub')
        // Same page (switching sessions remounts the composer): still in flight.
        expect(before.takeUnsentText('s1')).toBe('')

        vi.resetModules()
        const afterReload = await import('./unsent-sends')
        expect(afterReload.takeUnsentText('s1')).toBe('hello hub')
        expect(afterReload.takeUnsentText('s1')).toBe('')
    })

    it('keeps the text when the request dies with the page', async () => {
        const { markUnsent, clearUnsent } = await import('./unsent-sends')
        markUnsent('s1', 'local-1', 'hello hub')
        window.dispatchEvent(new Event('pagehide'))
        clearUnsent('s1', 'local-1')
        vi.resetModules()
        const afterReload = await import('./unsent-sends')
        expect(afterReload.takeUnsentText('s1')).toBe('hello hub')
    })

    it('forgets a send once its request settles', async () => {
        const { markUnsent, clearUnsent } = await import('./unsent-sends')
        markUnsent('s1', 'local-1', 'hello hub')
        clearUnsent('s1', 'local-1')
        vi.resetModules()
        const afterReload = await import('./unsent-sends')
        expect(afterReload.takeUnsentText('s1')).toBe('')
    })
})
