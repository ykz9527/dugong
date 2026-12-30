import { describe, expect, it, vi } from 'vitest'
import { prefetchSessionChat } from './SessionView'

describe('prefetchSessionChat', () => {
    it('swallows transient chunk-load rejections without emitting unhandledRejection', async () => {
        const unhandled: unknown[] = []
        const onUnhandled = (reason: unknown) => {
            unhandled.push(reason)
        }
        process.on('unhandledRejection', onUnhandled)
        try {
            const failingLoader = vi.fn().mockRejectedValue(
                new TypeError('Failed to fetch dynamically imported module: /src/components/SessionChat.tsx')
            )
            prefetchSessionChat(failingLoader)
            await new Promise((resolve) => setTimeout(resolve, 10))
            expect(failingLoader).toHaveBeenCalledTimes(1)
            expect(unhandled).toEqual([])
        } finally {
            process.off('unhandledRejection', onUnhandled)
        }
    })
})
