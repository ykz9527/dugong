import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    CHUNK_RELOAD_COOLDOWN_MS,
    CHUNK_RELOAD_STORAGE_KEY,
    CHUNK_RELOAD_SW_ACTIVATE_TIMEOUT_MS,
    createChunkLoader,
    isChunkLoadError,
    resetChunkReloadPendingForTests,
    triggerChunkReload,
} from './chunkReload'

function createMemoryStorage() {
    const data = new Map<string, string>()
    return {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => {
            data.set(key, value)
        },
        data,
    }
}

function createMockServiceWorker(registration: ServiceWorkerRegistration | undefined) {
    const listeners = new Map<string, Set<EventListener>>()
    const container = {
        getRegistration: vi.fn().mockResolvedValue(registration),
        addEventListener: (type: string, listener: EventListener) => {
            const set = listeners.get(type) ?? new Set<EventListener>()
            set.add(listener)
            listeners.set(type, set)
        },
        removeEventListener: (type: string, listener: EventListener) => {
            listeners.get(type)?.delete(listener)
        },
    } as unknown as ServiceWorkerContainer

    const emit = (type: string) => {
        for (const listener of listeners.get(type) ?? []) {
            listener(new Event(type))
        }
    }

    return { container, emit }
}

afterEach(() => {
    resetChunkReloadPendingForTests()
    vi.useRealTimers()
})

describe('isChunkLoadError', () => {
    it('recognizes stale dynamic-import and preload failures across browsers', () => {
        expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: https://app.local/assets/TaskDetailPanel-old.js'))).toBe(true)
        expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true)
        expect(isChunkLoadError(new TypeError('error loading dynamically imported module: /assets/x.js'))).toBe(true)
        expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/x.css'))).toBe(true)
        expect(isChunkLoadError(Object.assign(new Error('Loading chunk 42 failed'), { name: 'ChunkLoadError' }))).toBe(true)
    })

    it('ignores ordinary runtime errors', () => {
        expect(isChunkLoadError(new TypeError("Cannot read properties of null (reading 'id')"))).toBe(false)
        expect(isChunkLoadError(new Error('Network error'))).toBe(false)
        expect(isChunkLoadError(null)).toBe(false)
        expect(isChunkLoadError(undefined)).toBe(false)
    })
})

describe('triggerChunkReload', () => {
    it('reloads once and suppresses repeat automatic reloads inside the cooldown window', async () => {
        const storage = createMemoryStorage()
        const reloadPage = vi.fn()
        let nowMs = 100_000

        const first = triggerChunkReload({
            storage,
            now: () => nowMs,
            reloadPage,
            serviceWorker: null,
        })
        expect(first.started).toBe(true)
        await first.done
        expect(reloadPage).toHaveBeenCalledTimes(1)
        expect(storage.data.get(CHUNK_RELOAD_STORAGE_KEY)).toBe('100000')

        // Inside cooldown: refused so offline/broken deploys cannot loop.
        nowMs += CHUNK_RELOAD_COOLDOWN_MS - 1
        const second = triggerChunkReload({
            storage,
            now: () => nowMs,
            reloadPage,
            serviceWorker: null,
        })
        expect(second.started).toBe(false)
        await second.done
        expect(reloadPage).toHaveBeenCalledTimes(1)

        // Past cooldown: allowed again.
        nowMs += 2
        const third = triggerChunkReload({
            storage,
            now: () => nowMs,
            reloadPage,
            serviceWorker: null,
        })
        expect(third.started).toBe(true)
        await third.done
        expect(reloadPage).toHaveBeenCalledTimes(2)
    })

    it('refuses automatic reload when sessionStorage throws QuotaExceededError, but still allows forced manual reload', async () => {
        const brokenStorage = {
            getItem: () => null,
            setItem: () => {
                throw new DOMException('Quota exceeded', 'QuotaExceededError')
            },
        }
        const reloadPage = vi.fn()

        const auto = triggerChunkReload({
            storage: brokenStorage,
            reloadPage,
            serviceWorker: null,
        })
        expect(auto.started).toBe(false)
        await auto.done
        expect(reloadPage).not.toHaveBeenCalled()

        const manual = triggerChunkReload({
            force: true,
            storage: brokenStorage,
            reloadPage,
            serviceWorker: null,
        })
        expect(manual.started).toBe(true)
        await manual.done
        expect(reloadPage).toHaveBeenCalledTimes(1)
    })

    it('activates a waiting service worker with SKIP_WAITING before reloading', async () => {
        const storage = createMemoryStorage()
        const reloadPage = vi.fn()
        const postMessage = vi.fn()
        const waiting = { postMessage } as unknown as ServiceWorker
        const registration = {
            waiting,
            installing: null,
            update: vi.fn().mockResolvedValue(undefined),
        } as unknown as ServiceWorkerRegistration
        const sw = createMockServiceWorker(registration)

        postMessage.mockImplementation(() => {
            sw.emit('controllerchange')
        })

        const result = triggerChunkReload({
            storage,
            reloadPage,
            serviceWorker: sw.container,
        })
        expect(result.started).toBe(true)
        await result.done

        expect(postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' })
        expect(reloadPage).toHaveBeenCalledTimes(1)
    })

    it('checks for a service worker update, waits for installing -> installed, and activates it', async () => {
        const storage = createMemoryStorage()
        const reloadPage = vi.fn()
        const postMessage = vi.fn()
        const stateListeners = new Set<EventListener>()
        const installing = {
            state: 'installing',
            postMessage,
            addEventListener: (type: string, listener: EventListener) => {
                if (type === 'statechange') stateListeners.add(listener)
            },
            removeEventListener: (type: string, listener: EventListener) => {
                if (type === 'statechange') stateListeners.delete(listener)
            },
        } as unknown as ServiceWorker
        const registration = {
            waiting: null as ServiceWorker | null,
            installing: null as ServiceWorker | null,
            update: vi.fn().mockImplementation(async () => {
                registration.installing = installing
                queueMicrotask(() => {
                    Object.assign(installing, { state: 'installed' })
                    registration.waiting = installing
                    for (const listener of stateListeners) {
                        listener(new Event('statechange'))
                    }
                })
            }),
        }
        const sw = createMockServiceWorker(registration as unknown as ServiceWorkerRegistration)

        postMessage.mockImplementation(() => {
            sw.emit('controllerchange')
        })

        const result = triggerChunkReload({
            storage,
            reloadPage,
            serviceWorker: sw.container,
        })
        await result.done

        expect(registration.update).toHaveBeenCalledTimes(1)
        expect(postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' })
        expect(reloadPage).toHaveBeenCalledTimes(1)
    })

    it('falls back to reloading if controllerchange never fires', async () => {
        vi.useFakeTimers()
        const storage = createMemoryStorage()
        const reloadPage = vi.fn()
        const waiting = { postMessage: vi.fn() } as unknown as ServiceWorker
        const registration = {
            waiting,
            installing: null,
            update: vi.fn().mockResolvedValue(undefined),
        } as unknown as ServiceWorkerRegistration
        const sw = createMockServiceWorker(registration)

        const result = triggerChunkReload({
            storage,
            reloadPage,
            serviceWorker: sw.container,
        })
        await vi.advanceTimersByTimeAsync(CHUNK_RELOAD_SW_ACTIVATE_TIMEOUT_MS)
        await result.done

        expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' })
        expect(reloadPage).toHaveBeenCalledTimes(1)
    })
})

describe('createChunkLoader', () => {
    it('deduplicates concurrent prefetches and skips after loaded', async () => {
        let resolveImport!: (value: { ok: true }) => void
        const importer = vi.fn(() => new Promise<{ ok: true }>((resolve) => {
            resolveImport = resolve
        }))
        const loader = createChunkLoader(importer)

        loader.prefetch()
        loader.prefetch()
        const p = loader.load()
        expect(importer).toHaveBeenCalledTimes(1)

        resolveImport({ ok: true })
        await expect(p).resolves.toEqual({ ok: true })

        loader.prefetch()
        await expect(loader.load()).resolves.toEqual({ ok: true })
        expect(importer).toHaveBeenCalledTimes(1)
    })

    it('swallows speculative prefetch rejections and retries cleanly on next load', async () => {
        let rejectFirst!: (reason: unknown) => void
        const importer = vi.fn<() => Promise<{ ok: true }>>()
            .mockImplementationOnce(() => new Promise((_resolve, reject) => {
                rejectFirst = reject
            }))
            .mockResolvedValueOnce({ ok: true })

        const unhandled: unknown[] = []
        const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
        process.on('unhandledRejection', onUnhandled)
        try {
            const loader = createChunkLoader(importer)
            loader.prefetch()
            loader.prefetch()
            rejectFirst(new TypeError('Failed to fetch dynamically imported module'))
            await new Promise((r) => setTimeout(r, 10))
            expect(unhandled).toEqual([])

            await expect(loader.load()).resolves.toEqual({ ok: true })
            expect(importer).toHaveBeenCalledTimes(2)
        } finally {
            process.off('unhandledRejection', onUnhandled)
        }
    })

    it('still surfaces rejections to explicit load() callers', async () => {
        const err = new TypeError('Failed to fetch dynamically imported module')
        const importer = vi.fn().mockRejectedValueOnce(err).mockResolvedValueOnce({ ok: true })
        const loader = createChunkLoader(importer)

        await expect(loader.load()).rejects.toThrow(err.message)
        await expect(loader.load()).resolves.toEqual({ ok: true })
        expect(importer).toHaveBeenCalledTimes(2)
    })
})
