import { createContext, useContext, type ReactNode } from 'react'
import type { AuthUser } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'

function decodeJwtNamespace(token: string): string | null {
    try {
        const payload = token.split('.')[1]
        if (!payload) return null
        const base64 = payload.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(payload.length / 4) * 4, '=')
        const decoded = JSON.parse(atob(base64)) as { ns?: unknown }
        return typeof decoded.ns === 'string' ? decoded.ns : null
    } catch {
        return null
    }
}

export type AppContextValue = {
    api: ApiClient
    token: string
    baseUrl: string
    titleSuggestionAvailable?: boolean
    authUser?: AuthUser | null
    isAdmin?: boolean
    logout?: () => Promise<void>
    updateAuthUser?: (user: AuthUser) => void
    openUserManagement?: () => void
    openAccountSettings?: () => void
}

export type ResolvedAppContextValue = AppContextValue & {
    authUser: AuthUser | null
    isAdmin: boolean
    namespace: string
    logout: () => Promise<void>
    updateAuthUser: (user: AuthUser) => void
    openUserManagement?: () => void
    openAccountSettings?: () => void
}

const AppContext = createContext<AppContextValue | null>(null)

export function AppContextProvider(props: {
    value: AppContextValue
    children: ReactNode
}) {
    return (
        <AppContext.Provider value={props.value}>
            {props.children}
        </AppContext.Provider>
    )
}

function resolveAppContext(context: AppContextValue): ResolvedAppContextValue {
    const authUser = context.authUser ?? null
    const namespace = authUser?.namespace ?? decodeJwtNamespace(context.token) ?? 'default'
    const isAdmin = context.isAdmin ?? (authUser ? authUser.role === 'admin' : namespace === 'default')
    return {
        ...context,
        authUser,
        isAdmin,
        namespace,
        logout: context.logout ?? (async () => {}),
        updateAuthUser: context.updateAuthUser ?? (() => {})
    }
}

export function useOptionalAppContext(): ResolvedAppContextValue | null {
    const context = useContext(AppContext)
    return context ? resolveAppContext(context) : null
}

export function useAppContext(): ResolvedAppContextValue {
    const context = useContext(AppContext)
    if (!context) {
        throw new Error('AppContext is not available')
    }
    return resolveAppContext(context)
}
