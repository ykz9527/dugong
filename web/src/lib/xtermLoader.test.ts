import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('xtermLoader', () => {
    beforeEach(() => {
        vi.resetModules()
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('deduplicates concurrent calls and caches the resolved xterm modules', async () => {
        class FakeTerminal {}
        class FakeFitAddon {}
        class FakeWebLinksAddon {}

        let xtermLoads = 0
        let fitLoads = 0
        let webLinksLoads = 0
        let cssLoads = 0

        vi.doMock('@xterm/xterm', () => {
            xtermLoads += 1
            return { Terminal: FakeTerminal }
        })
        vi.doMock('@xterm/addon-fit', () => {
            fitLoads += 1
            return { FitAddon: FakeFitAddon }
        })
        vi.doMock('@xterm/addon-web-links', () => {
            webLinksLoads += 1
            return { WebLinksAddon: FakeWebLinksAddon }
        })
        vi.doMock('@xterm/xterm/css/xterm.css', () => {
            cssLoads += 1
            return {}
        })

        const { loadXterm, resetXtermLoaderForTests } = await import('./xtermLoader')
        resetXtermLoaderForTests()

        const firstPromise = loadXterm()
        const secondPromise = loadXterm()
        expect(firstPromise).toBe(secondPromise)

        const [first, second] = await Promise.all([firstPromise, secondPromise])
        expect(first).toEqual({
            Terminal: FakeTerminal,
            FitAddon: FakeFitAddon,
            WebLinksAddon: FakeWebLinksAddon
        })
        expect(second).toBe(first)

        const thirdPromise = loadXterm()
        expect(thirdPromise).toBe(firstPromise)
        await thirdPromise

        expect(xtermLoads).toBe(1)
        expect(fitLoads).toBe(1)
        expect(webLinksLoads).toBe(1)
        expect(cssLoads).toBe(1)
    })

    it('clears the cached promise after a rejection so retries can succeed', async () => {
        class FakeTerminal {}
        class FakeFitAddon {}
        class FakeWebLinksAddon {}

        let attempt = 0
        vi.doMock('@xterm/xterm', async () => {
            attempt += 1
            if (attempt === 1) {
                throw new Error('chunk fetch failed')
            }
            return { Terminal: FakeTerminal }
        })
        vi.doMock('@xterm/addon-fit', () => ({ FitAddon: FakeFitAddon }))
        vi.doMock('@xterm/addon-web-links', () => ({ WebLinksAddon: FakeWebLinksAddon }))
        vi.doMock('@xterm/xterm/css/xterm.css', () => ({}))

        const { loadXterm, resetXtermLoaderForTests } = await import('./xtermLoader')
        resetXtermLoaderForTests()

        const failedPromise = loadXterm()
        await expect(failedPromise).rejects.toThrow()

        const retryPromise = loadXterm()
        expect(retryPromise).not.toBe(failedPromise)
        const loaded = await retryPromise
        expect(loaded.Terminal).toBe(FakeTerminal)
        expect(loaded.FitAddon).toBe(FakeFitAddon)
        expect(loaded.WebLinksAddon).toBe(FakeWebLinksAddon)
        expect(attempt).toBe(2)
    })
})
