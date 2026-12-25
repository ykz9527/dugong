import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AuthUser } from '@hapi/protocol'
import { clearStoredTaskLists } from '@/lib/taskListCache'
import { getTelegramWebApp, isTelegramEnvironment } from './useTelegram'
import { clearCachedSession, type AuthSource } from './useAuth'

const ACCESS_TOKEN_PREFIX = 'hapi_access_token::'
const AUTH_SESSION_PREFIX = 'dugong_auth_session::'

type StoredAuthSession = {
    token: string
    user?: AuthUser
}

function getTelegramInitData(): string | null {
    const tg = getTelegramWebApp()
    if (tg?.initData) {
        return tg.initData
    }

    // Fallback: check URL parameters (for testing or alternative flows)
    const query = new URLSearchParams(window.location.search)
    const tgWebAppData = query.get('tgWebAppData')
    if (tgWebAppData) {
        return tgWebAppData
    }

    const initData = query.get('initData')
    return initData || null
}

function getTokenFromUrlParams(): string | null {
    if (typeof window === 'undefined') return null
    const query = new URLSearchParams(window.location.search)
    return query.get('token')
}

function getActivationTokenFromUrlParams(): string | null {
    if (typeof window === 'undefined') return null
    const query = new URLSearchParams(window.location.search)
    const raw = query.get('activate')?.trim()
    return raw ? raw : null
}

function getAccessTokenKey(baseUrl: string): string {
    return `${ACCESS_TOKEN_PREFIX}${baseUrl}`
}

function getAuthSessionKey(baseUrl: string): string {
    return `${AUTH_SESSION_PREFIX}${baseUrl}`
}

function getStoredAccessToken(key: string): string | null {
    try {
        return localStorage.getItem(key)
    } catch {
        return null
    }
}

function storeAccessToken(key: string, token: string): void {
    try {
        localStorage.setItem(key, token)
    } catch {
        // Ignore storage errors
    }
}

function clearStoredAccessToken(key: string): void {
    try {
        localStorage.removeItem(key)
    } catch {
        // Ignore storage errors
    }
}

function getStoredAuthSession(key: string): StoredAuthSession | null {
    try {
        const raw = localStorage.getItem(key)
        if (!raw) return null
        const parsed = JSON.parse(raw) as StoredAuthSession | null
        if (!parsed || typeof parsed.token !== 'string' || !parsed.token) return null
        return parsed
    } catch {
        return null
    }
}

function storeAuthSession(key: string, session: StoredAuthSession): void {
    try {
        localStorage.setItem(key, JSON.stringify(session))
    } catch {
        // Ignore storage errors
    }
}

function clearStoredAuthSession(key: string): void {
    try {
        localStorage.removeItem(key)
    } catch {
        // Ignore storage errors
    }
}

export function useAuthSource(baseUrl: string): {
    authSource: AuthSource | null
    isLoading: boolean
    isTelegram: boolean
    activationToken: string | null
    setSessionAuth: (token: string, user?: AuthUser) => void
    updateStoredSessionUser: (user: AuthUser) => void
    setAccessToken: (token: string) => void
    clearAuth: () => void
    clearActivationToken: () => void
} {
    const [authSource, setAuthSource] = useState<AuthSource | null>(null)
    const [isLoading, setIsLoading] = useState(true)
    const [isTelegram, setIsTelegram] = useState(false)
    const [activationToken, setActivationToken] = useState<string | null>(() => getActivationTokenFromUrlParams())
    const retryCountRef = useRef(0)
    const accessTokenKey = useMemo(() => getAccessTokenKey(baseUrl), [baseUrl])
    const authSessionKey = useMemo(() => getAuthSessionKey(baseUrl), [baseUrl])

    // Initialize auth source on mount, with retry for delayed Telegram initData
    useEffect(() => {
        retryCountRef.current = 0
        setAuthSource(null)
        setIsTelegram(false)
        setIsLoading(true)

        // An activation link explicitly takes precedence so the recipient sets their password cleanly.
        const urlActivate = getActivationTokenFromUrlParams()
        if (urlActivate) {
            setActivationToken(urlActivate)
            setIsLoading(false)
            return
        }

        const telegramInitData = getTelegramInitData()
        if (telegramInitData) {
            setAuthSource({ type: 'telegram', initData: telegramInitData })
            setIsTelegram(true)
            setIsLoading(false)
            return
        }

        // Personal Better Auth session token takes priority over legacy access tokens.
        const storedSession = getStoredAuthSession(authSessionKey)
        if (storedSession) {
            setAuthSource({ type: 'session', token: storedSession.token, user: storedSession.user })
            setIsLoading(false)
            return
        }

        // Legacy URL token parameter (pre-setup / local dev)
        const urlToken = getTokenFromUrlParams()
        if (urlToken) {
            storeAccessToken(accessTokenKey, urlToken)
            setAuthSource({ type: 'accessToken', token: urlToken })
            setIsLoading(false)
            return
        }

        // Legacy stored access token fallback (pre-setup only; auto-cleared if hub requires password auth)
        const storedToken = getStoredAccessToken(accessTokenKey)
        if (storedToken) {
            setAuthSource({ type: 'accessToken', token: storedToken })
            setIsLoading(false)
            return
        }

        if (!isTelegramEnvironment()) {
            setIsLoading(false)
            return
        }

        const maxRetries = 20
        const retryInterval = 250

        const interval = setInterval(() => {
            retryCountRef.current += 1
            const initData = getTelegramInitData()

            if (initData) {
                setAuthSource({ type: 'telegram', initData })
                setIsTelegram(true)
                setIsLoading(false)
                clearInterval(interval)
            } else if (retryCountRef.current >= maxRetries) {
                setIsLoading(false)
                clearInterval(interval)
            }
        }, retryInterval)

        return () => {
            clearInterval(interval)
        }
    }, [accessTokenKey, authSessionKey])

    const setSessionAuth = useCallback((token: string, user?: AuthUser) => {
        clearStoredAccessToken(accessTokenKey)
        clearCachedSession(baseUrl)
        storeAuthSession(authSessionKey, { token, user })
        setActivationToken(null)
        setAuthSource({ type: 'session', token, user })
    }, [accessTokenKey, authSessionKey, baseUrl])

    const updateStoredSessionUser = useCallback((user: AuthUser) => {
        const current = getStoredAuthSession(authSessionKey)
        if (!current) return
        storeAuthSession(authSessionKey, { token: current.token, user })
    }, [authSessionKey])

    const setAccessToken = useCallback((token: string) => {
        storeAccessToken(accessTokenKey, token)
        setAuthSource({ type: 'accessToken', token })
    }, [accessTokenKey])

    const clearAuth = useCallback(() => {
        clearStoredAccessToken(accessTokenKey)
        clearStoredAuthSession(authSessionKey)
        clearCachedSession(baseUrl)
        clearStoredTaskLists()
        setAuthSource(null)
    }, [accessTokenKey, authSessionKey, baseUrl])

    const clearActivationToken = useCallback(() => {
        setActivationToken(null)
    }, [])

    return {
        authSource,
        isLoading,
        isTelegram,
        activationToken,
        setSessionAuth,
        updateStoredSessionUser,
        setAccessToken,
        clearAuth,
        clearActivationToken
    }
}
