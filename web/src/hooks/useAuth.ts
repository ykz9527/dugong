import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AuthUser } from '@hapi/protocol'
import { ApiClient, ApiError } from '@/api/client'
import type { AuthResponse } from '@/types/api'

export type AuthSource =
    | { type: 'session'; token: string; user?: AuthUser }
    | { type: 'telegram'; initData: string }
    | { type: 'accessToken'; token: string }

function toAuthUser(raw: AuthResponse['user'] | null | undefined): AuthUser | null {
    if (!raw || typeof raw.id !== 'string' || !raw.role || !raw.workspaceUserId) {
        return null
    }
    return {
        id: raw.id,
        username: raw.username ?? raw.name ?? raw.id,
        name: raw.name ?? raw.firstName ?? raw.username ?? raw.id,
        role: raw.role,
        pilot: raw.pilot === true,
        namespace: raw.namespace ?? 'default',
        workspaceUserId: raw.workspaceUserId,
        mustChangePassword: raw.mustChangePassword === true
    }
}

function decodeJwtExpMs(token: string): number | null {
    const parts = token.split('.')
    if (parts.length < 2) return null

    const payloadBase64Url = parts[1] ?? ''
    const payloadBase64 = payloadBase64Url
        .replace(/-/g, '+')
        .replace(/_/g, '/')
        .padEnd(Math.ceil(payloadBase64Url.length / 4) * 4, '=')

    try {
        const decoded = globalThis.atob(payloadBase64)
        const payload = JSON.parse(decoded) as { exp?: unknown }
        if (typeof payload.exp !== 'number') return null
        return payload.exp * 1000
    } catch {
        return null
    }
}

function isNotBoundError(error: unknown): boolean {
    return error instanceof ApiError && error.status === 401 && error.code === 'not_bound'
}

function isPasswordAuthRequiredError(error: unknown): boolean {
    return error instanceof ApiError && error.status === 403 && error.code === 'password_auth_required'
}

const ACCESS_TOKEN_PREFIX = 'hapi_access_token::'
const SESSION_PREFIX = 'dugong_session::'
const SESSION_REUSE_MIN_TTL_MS = 5 * 60_000

type CachedSession = { source: string; token: string; user: AuthResponse['user'] }

function sourceFingerprint(source: AuthSource): string | null {
    if (source.type !== 'accessToken') return null
    let hash = 0x811c9dc5
    for (let i = 0; i < source.token.length; i += 1) {
        hash = Math.imul(hash ^ source.token.charCodeAt(i), 0x01000193)
    }
    return (hash >>> 0).toString(36)
}

function readCachedSession(baseUrl: string, source: AuthSource): CachedSession | null {
    const fingerprint = sourceFingerprint(source)
    if (!fingerprint) return null
    try {
        const cached = JSON.parse(localStorage.getItem(`${SESSION_PREFIX}${baseUrl}`) ?? 'null') as CachedSession | null
        if (!cached || cached.source !== fingerprint || typeof cached.token !== 'string') return null
        const expMs = decodeJwtExpMs(cached.token)
        if (!expMs || expMs - Date.now() < SESSION_REUSE_MIN_TTL_MS) return null
        return cached
    } catch {
        return null
    }
}

export function clearCachedSession(baseUrl: string): void {
    try {
        localStorage.removeItem(`${SESSION_PREFIX}${baseUrl}`)
    } catch {
        // Ignore storage errors
    }
}

function writeCachedSession(baseUrl: string, source: AuthSource, auth: AuthResponse | null): void {
    const fingerprint = sourceFingerprint(source)
    if (!fingerprint) return
    try {
        if (auth) {
            const cached: CachedSession = { source: fingerprint, token: auth.token, user: auth.user }
            localStorage.setItem(`${SESSION_PREFIX}${baseUrl}`, JSON.stringify(cached))
        } else {
            localStorage.removeItem(`${SESSION_PREFIX}${baseUrl}`)
        }
    } catch {
        // Ignore storage errors
    }
}

function rememberAccessToken(baseUrl: string, accessToken: string): void {
    try {
        localStorage.setItem(`${ACCESS_TOKEN_PREFIX}${baseUrl}`, accessToken)
    } catch {
        // Ignore storage errors
    }
}

export function useAuth(
    authSource: AuthSource | null,
    baseUrl: string,
    options?: {
        onSessionInvalid?: () => void
        onAuthUserUpdated?: (user: AuthUser) => void
    }
): {
    token: string | null
    user: AuthResponse['user'] | null
    authUser: AuthUser | null
    api: ApiClient | null
    isLoading: boolean
    error: string | null
    needsBinding: boolean
    bind: (credentials: string | { username: string; password: string }) => Promise<void>
    updateAuthUser: (user: AuthUser) => void
} {
    const [token, setToken] = useState<string | null>(null)
    const [user, setUser] = useState<AuthResponse['user'] | null>(null)
    const [authUser, setAuthUser] = useState<AuthUser | null>(null)
    const [isLoading, setIsLoading] = useState<boolean>(false)
    const [error, setError] = useState<string | null>(null)
    const [needsBinding, setNeedsBinding] = useState<boolean>(false)
    const refreshPromiseRef = useRef<Promise<string | null> | null>(null)
    const tokenRef = useRef<string | null>(null)
    const lastRefreshAttemptRef = useRef<number>(0)
    const onSessionInvalidRef = useRef(options?.onSessionInvalid)
    onSessionInvalidRef.current = options?.onSessionInvalid
    const onAuthUserUpdatedRef = useRef(options?.onAuthUserUpdated)
    onAuthUserUpdatedRef.current = options?.onAuthUserUpdated

    const authSourceRef = useRef(authSource)
    authSourceRef.current = authSource
    tokenRef.current = token

    const updateAuthUser = useCallback((next: AuthUser) => {
        setAuthUser(next)
        setUser({
            id: next.id,
            username: next.username,
            name: next.name,
            firstName: next.name,
            role: next.role,
            pilot: next.pilot,
            namespace: next.namespace,
            workspaceUserId: next.workspaceUserId,
            mustChangePassword: next.mustChangePassword
        })
        onAuthUserUpdatedRef.current?.(next)
    }, [])

    const refreshAuth = useCallback(async (refreshOptions?: {
        minTtlMs?: number
        hardFail?: boolean
        force?: boolean
    }): Promise<string | null> => {
        const currentSource = authSourceRef.current
        const currentToken = tokenRef.current
        if (!currentSource) {
            return null
        }

        // Better Auth bearer session: revalidate against `/api/auth/me` on 401/force.
        if (currentSource.type === 'session') {
            if (!refreshOptions?.force) {
                return currentToken
            }
            try {
                const client = new ApiClient(currentSource.token, { baseUrl })
                const { user: fresh } = await client.getAuthMe()
                updateAuthUser(fresh)
                return currentSource.token
            } catch (err) {
                if (err instanceof ApiError && err.status === 401) {
                    tokenRef.current = null
                    setToken(null)
                    setUser(null)
                    setAuthUser(null)
                    setError('Session expired. Please sign in again.')
                    onSessionInvalidRef.current?.()
                }
                return null
            }
        }

        const expMs = currentToken ? decodeJwtExpMs(currentToken) : null
        const minTtlMs = refreshOptions?.minTtlMs ?? 0
        const now = Date.now()
        const ttlMs = expMs ? expMs - now : null
        const needsRefreshForTtl = ttlMs !== null && ttlMs <= minTtlMs
        if (!refreshOptions?.force && ttlMs !== null && ttlMs > minTtlMs) {
            return currentToken
        }
        if (!refreshOptions?.force && !needsRefreshForTtl && now - lastRefreshAttemptRef.current < 15_000) {
            return currentToken
        }
        if (refreshPromiseRef.current) {
            return await refreshPromiseRef.current
        }

        const run = async () => {
            lastRefreshAttemptRef.current = now

            try {
                const client = new ApiClient('', { baseUrl })
                const payload = currentSource.type === 'telegram'
                    ? { initData: currentSource.initData }
                    : { accessToken: currentSource.token }
                const auth = await client.authenticate(payload)
                writeCachedSession(baseUrl, currentSource, auth)
                tokenRef.current = auth.token
                setToken(auth.token)
                setUser(auth.user)
                setAuthUser(toAuthUser(auth.user))
                setError(null)
                setNeedsBinding(false)
                return auth.token
            } catch (err) {
                if (currentSource.type === 'telegram' && isNotBoundError(err)) {
                    tokenRef.current = null
                    setToken(null)
                    setUser(null)
                    setAuthUser(null)
                    setError(null)
                    setNeedsBinding(true)
                    return null
                }
                if (isPasswordAuthRequiredError(err)) {
                    writeCachedSession(baseUrl, currentSource, null)
                    tokenRef.current = null
                    setToken(null)
                    setUser(null)
                    setAuthUser(null)
                    setError(null)
                    onSessionInvalidRef.current?.()
                    return null
                }
                const isExpired = expMs ? Date.now() >= expMs : false
                if (refreshOptions?.hardFail || isExpired) {
                    writeCachedSession(baseUrl, currentSource, null)
                    tokenRef.current = null
                    setToken(null)
                    setUser(null)
                    setAuthUser(null)
                    const msg = currentSource.type === 'telegram'
                        ? 'Session expired. Reopen the Mini App from Telegram.'
                        : 'Session expired. Please login again.'
                    setError(msg)
                }
                return null
            }
        }

        const refreshPromise = run()
        refreshPromiseRef.current = refreshPromise

        try {
            return await refreshPromise
        } finally {
            if (refreshPromiseRef.current === refreshPromise) {
                refreshPromiseRef.current = null
            }
        }
    }, [baseUrl, updateAuthUser])

    const bind = useCallback(async (credentials: string | { username: string; password: string }) => {
        const currentSource = authSourceRef.current
        if (!currentSource || currentSource.type !== 'telegram') {
            setError('Binding is only supported in Telegram.')
            return
        }

        setIsLoading(true)
        setError(null)
        try {
            const client = new ApiClient('', { baseUrl })
            const payload = typeof credentials === 'string'
                ? { initData: currentSource.initData, accessToken: credentials }
                : { initData: currentSource.initData, username: credentials.username, password: credentials.password }
            const auth = await client.bind(payload)
            tokenRef.current = auth.token
            setToken(auth.token)
            setUser(auth.user)
            setAuthUser(toAuthUser(auth.user))
            setNeedsBinding(false)
            if (typeof credentials === 'string') {
                rememberAccessToken(baseUrl, credentials)
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Binding failed')
            throw err
        } finally {
            setIsLoading(false)
        }
    }, [baseUrl])

    const hasToken = token !== null
    const api = useMemo(() => (
        hasToken
            ? new ApiClient(tokenRef.current ?? '', {
                baseUrl,
                getToken: () => tokenRef.current,
                onUnauthorized: () => refreshAuth({ force: true })
            })
            : null
    ), [baseUrl, refreshAuth, hasToken])

    useEffect(() => {
        tokenRef.current = null
        refreshPromiseRef.current = null
        lastRefreshAttemptRef.current = 0
        setToken(null)
        setUser(null)
        setAuthUser(null)
        setError(null)
        setNeedsBinding(false)
    }, [baseUrl])

    useEffect(() => {
        let isCancelled = false

        async function run() {
            if (!authSource) {
                tokenRef.current = null
                setToken(null)
                setUser(null)
                setAuthUser(null)
                setNeedsBinding(false)
                return
            }

            // Personal Better Auth session token: verify & sync live user profile
            if (authSource.type === 'session') {
                if (authSource.user) {
                    tokenRef.current = authSource.token
                    setToken(authSource.token)
                    updateAuthUser(authSource.user)
                    setError(null)
                    setNeedsBinding(false)
                } else {
                    setIsLoading(true)
                }
                try {
                    const client = new ApiClient(authSource.token, { baseUrl })
                    const { user: fresh } = await client.getAuthMe()
                    if (isCancelled) return
                    tokenRef.current = authSource.token
                    setToken(authSource.token)
                    updateAuthUser(fresh)
                    setError(null)
                    setNeedsBinding(false)
                } catch (err) {
                    if (isCancelled) return
                    if (err instanceof ApiError && err.status === 401) {
                        tokenRef.current = null
                        setToken(null)
                        setUser(null)
                        setAuthUser(null)
                        setError(null)
                        onSessionInvalidRef.current?.()
                    } else if (!authSource.user) {
                        setError(err instanceof Error ? err.message : 'Auth failed')
                    }
                } finally {
                    if (!isCancelled) {
                        setIsLoading(false)
                    }
                }
                return
            }

            const cached = readCachedSession(baseUrl, authSource)
            if (cached) {
                tokenRef.current = cached.token
                setToken(cached.token)
                setUser(cached.user)
                setAuthUser(toAuthUser(cached.user))
                setError(null)
                setNeedsBinding(false)
                return
            }

            setIsLoading(true)
            setError(null)
            setNeedsBinding(false)
            try {
                const client = new ApiClient('', { baseUrl })
                const payload = authSource.type === 'telegram'
                    ? { initData: authSource.initData }
                    : { accessToken: authSource.token }
                const auth = await client.authenticate(payload)
                if (isCancelled) return
                writeCachedSession(baseUrl, authSource, auth)
                tokenRef.current = auth.token
                setToken(auth.token)
                setUser(auth.user)
                setAuthUser(toAuthUser(auth.user))
                setNeedsBinding(false)
            } catch (e) {
                if (isCancelled) return
                if (authSource.type === 'telegram' && isNotBoundError(e)) {
                    setToken(null)
                    setUser(null)
                    setAuthUser(null)
                    setError(null)
                    setNeedsBinding(true)
                    return
                }
                if (isPasswordAuthRequiredError(e)) {
                    setToken(null)
                    setUser(null)
                    setAuthUser(null)
                    setError(null)
                    onSessionInvalidRef.current?.()
                    return
                }
                setNeedsBinding(false)
                setError(e instanceof Error ? e.message : 'Auth failed')
            } finally {
                if (!isCancelled) {
                    setIsLoading(false)
                }
            }
        }

        run()

        return () => {
            isCancelled = true
        }
    }, [authSource, baseUrl, updateAuthUser])

    useEffect(() => {
        if (!token || !authSource || authSource.type === 'session') {
            return
        }

        const expMs = decodeJwtExpMs(token)
        if (!expMs) {
            return
        }

        let isCancelled = false
        let timeout: ReturnType<typeof setTimeout> | null = null

        const schedule = (delayMs: number) => {
            if (timeout) {
                clearTimeout(timeout)
            }
            timeout = setTimeout(() => void refresh(), Math.max(0, delayMs))
        }

        const refresh = async () => {
            if (isCancelled) return
            const refreshed = await refreshAuth({ force: true })
            if (isCancelled) return
            if (!refreshed && Date.now() < expMs) {
                schedule(15_000)
            }
        }

        schedule(expMs - 60_000 - Date.now())

        return () => {
            isCancelled = true
            if (timeout) {
                clearTimeout(timeout)
            }
        }
    }, [authSource, refreshAuth, token])

    useEffect(() => {
        if (!authSource || authSource.type === 'session') {
            return
        }

        const handleActive = () => {
            void refreshAuth({ minTtlMs: 60_000 })
        }

        const handleVisibilityChange = () => {
            if (document.visibilityState === 'visible') {
                handleActive()
            }
        }

        window.addEventListener('focus', handleActive)
        document.addEventListener('visibilitychange', handleVisibilityChange)

        return () => {
            window.removeEventListener('focus', handleActive)
            document.removeEventListener('visibilitychange', handleVisibilityChange)
        }
    }, [authSource, refreshAuth])

    return { token, user, authUser, api, isLoading, error, needsBinding, bind, updateAuthUser }
}
