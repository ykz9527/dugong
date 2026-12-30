/**
 * Recovery for stale dynamic-import chunks after a deploy replaces hashed
 * files under `/assets/`.
 *
 * When a user leaves a tab open across a hub deploy and opens a lazy view
 * (`TaskDetailPanel`, Console, Settings, etc.), the old bundle asks for a
 * deleted chunk filename and receives 404. Rather than leaving the screen on a
 * dead error boundary, we activate any waiting service worker and reload once
 * per cooldown window; if the failure repeats immediately (e.g. offline), we
 * stop auto-reloading and let the fallback UI offer a manual reload button.
 */

export const CHUNK_RELOAD_STORAGE_KEY = 'dugong:chunk-reload-at'
export const CHUNK_RELOAD_COOLDOWN_MS = 15_000
export const CHUNK_RELOAD_SW_INSTALL_TIMEOUT_MS = 2_500
export const CHUNK_RELOAD_SW_ACTIVATE_TIMEOUT_MS = 2_000

const CHUNK_ERROR_PATTERNS = [
    /Failed to fetch dynamically imported module/i,
    /Importing a module script failed/i,
    /error loading dynamically imported module/i,
    /Unable to preload CSS for/i,
    /Loading(?: CSS)? chunk [\w-]+ failed/i,
    /ChunkLoadError/i,
]

export function isChunkLoadError(error: unknown): boolean {
    if (!error) return false
    const parts: string[] = []
    if (error instanceof Error) {
        if (error.name) parts.push(error.name)
        if (error.message) parts.push(error.message)
    } else if (typeof error === 'string') {
        parts.push(error)
    } else if (typeof error === 'object') {
        const record = error as { name?: unknown; message?: unknown }
        if (typeof record.name === 'string') parts.push(record.name)
        if (typeof record.message === 'string') parts.push(record.message)
    }
    if (parts.length === 0) return false
    const text = parts.join(' ')
    return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(text))
}

export interface ChunkReloadOptions {
    /** Manual user click: bypasses the automatic reload cooldown. */
    force?: boolean
    now?: () => number
    storage?: Pick<Storage, 'getItem' | 'setItem'> | null
    reloadPage?: () => void
    serviceWorker?: ServiceWorkerContainer | null
    setTimeoutFn?: typeof setTimeout
    clearTimeoutFn?: typeof clearTimeout
}

let inFlightReload: Promise<void> | null = null

export function isChunkReloadPending(): boolean {
    return inFlightReload !== null
}

/** Test-only reset for the module-level in-flight guard. */
export function resetChunkReloadPendingForTests(): void {
    inFlightReload = null
}

function getDefaultStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
    try {
        return typeof window !== 'undefined' ? window.sessionStorage : null
    } catch {
        return null
    }
}

function getDefaultServiceWorker(): ServiceWorkerContainer | null {
    try {
        return typeof navigator !== 'undefined' && 'serviceWorker' in navigator
            ? navigator.serviceWorker
            : null
    } catch {
        return null
    }
}

function tryAcquireAutoReloadSlot(
    storage: Pick<Storage, 'getItem' | 'setItem'> | null,
    nowMs: number
): boolean {
    // Refuse automatic reloads if sessionStorage is unavailable or full:
    // without a persisted timestamp we cannot guard against a reload loop.
    if (!storage) return false
    try {
        const raw = storage.getItem(CHUNK_RELOAD_STORAGE_KEY)
        if (raw !== null) {
            const lastAt = Number(raw)
            if (Number.isFinite(lastAt) && nowMs - lastAt >= 0 && nowMs - lastAt < CHUNK_RELOAD_COOLDOWN_MS) {
                return false
            }
        }
        storage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(nowMs))
        return true
    } catch {
        return false
    }
}

async function waitForInstalledWorker(
    registration: ServiceWorkerRegistration,
    setTimeoutFn: typeof setTimeout,
    clearTimeoutFn: typeof clearTimeout
): Promise<ServiceWorker | null> {
    if (registration.waiting) return registration.waiting
    const installing = registration.installing
    if (!installing) return null

    return await new Promise<ServiceWorker | null>((resolve) => {
        let settled = false
        const finish = (worker: ServiceWorker | null) => {
            if (settled) return
            settled = true
            clearTimeoutFn(timer)
            installing.removeEventListener('statechange', onStateChange)
            resolve(worker)
        }
        const onStateChange = () => {
            if (installing.state === 'installed') {
                finish(registration.waiting ?? installing)
            } else if (installing.state === 'redundant' || installing.state === 'activated') {
                finish(registration.waiting ?? null)
            }
        }
        const timer = setTimeoutFn(() => finish(registration.waiting ?? null), CHUNK_RELOAD_SW_INSTALL_TIMEOUT_MS)
        installing.addEventListener('statechange', onStateChange)
        onStateChange()
    })
}

async function activateWaitingWorkerAndReload(
    serviceWorker: ServiceWorkerContainer | null,
    reloadPage: () => void,
    setTimeoutFn: typeof setTimeout,
    clearTimeoutFn: typeof clearTimeout
): Promise<void> {
    if (!serviceWorker || typeof serviceWorker.getRegistration !== 'function') {
        reloadPage()
        return
    }

    let registration: ServiceWorkerRegistration | undefined
    try {
        registration = await serviceWorker.getRegistration()
    } catch {
        reloadPage()
        return
    }

    if (!registration) {
        reloadPage()
        return
    }

    if (!registration.waiting) {
        try {
            await registration.update()
        } catch {
            // Network or SW update check failed; fall through to direct reload.
        }
    }

    const waiting = registration.waiting
        ?? await waitForInstalledWorker(registration, setTimeoutFn, clearTimeoutFn)

    if (!waiting) {
        reloadPage()
        return
    }

    await new Promise<void>((resolve) => {
        let reloaded = false
        const doReload = () => {
            if (reloaded) return
            reloaded = true
            clearTimeoutFn(fallbackTimer)
            serviceWorker.removeEventListener('controllerchange', onControllerChange)
            reloadPage()
            resolve()
        }
        const onControllerChange = () => {
            doReload()
        }
        serviceWorker.addEventListener('controllerchange', onControllerChange)
        const fallbackTimer = setTimeoutFn(doReload, CHUNK_RELOAD_SW_ACTIVATE_TIMEOUT_MS)
        try {
            waiting.postMessage({ type: 'SKIP_WAITING' })
        } catch {
            doReload()
        }
    })
}

/**
 * Start a chunk-recovery reload. Returns `true` synchronously when a reload
 * has been accepted (or is already in flight), and `false` when throttled by
 * the cooldown guard so callers can render a manual fallback button instead.
 */
export function triggerChunkReload(options: ChunkReloadOptions = {}): {
    started: boolean
    done: Promise<void>
} {
    if (inFlightReload) {
        return { started: true, done: inFlightReload }
    }

    const force = options.force === true
    const now = options.now ?? Date.now
    const storage = options.storage !== undefined ? options.storage : getDefaultStorage()
    const reloadPage = options.reloadPage ?? (() => window.location.reload())
    const serviceWorker = options.serviceWorker !== undefined ? options.serviceWorker : getDefaultServiceWorker()
    const setTimeoutFn = options.setTimeoutFn ?? setTimeout
    const clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout

    if (!force && !tryAcquireAutoReloadSlot(storage, now())) {
        return { started: false, done: Promise.resolve() }
    }

    const run = activateWaitingWorkerAndReload(
        serviceWorker,
        reloadPage,
        setTimeoutFn,
        clearTimeoutFn
    ).finally(() => {
        if (inFlightReload === run) {
            inFlightReload = null
        }
    })

    inFlightReload = run
    return { started: true, done: run }
}

/**
 * Wraps a lazy dynamic import with deduplicated in-flight loading and a safe
 * best-effort `prefetch()` that never emits unhandled promise rejections when
 * interrupted by navigation or transient network changes.
 */
export function createChunkLoader<T>(importer: () => Promise<T>): {
    load: () => Promise<T>
    prefetch: () => void
} {
    let inFlight: Promise<T> | null = null
    let loaded = false

    const load = (): Promise<T> => {
        if (inFlight) return inFlight
        const promise = importer()
            .then((mod) => {
                loaded = true
                return mod
            })
            .catch((error) => {
                if (inFlight === promise) {
                    inFlight = null
                }
                throw error
            })
        inFlight = promise
        return promise
    }

    const prefetch = (): void => {
        if (loaded || inFlight) return
        void load().catch(() => {
            // Speculative preload is best-effort; React.lazy + RouteErrorFallback handle real render failures.
        })
    }

    return { load, prefetch }
}
