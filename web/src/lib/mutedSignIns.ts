import { useEffect, useMemo, useRef } from 'react'
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import {
    USAGE_MUTED_SIGN_IN_KEY_REGEX,
    USAGE_MUTED_SIGN_IN_MAX_KEYS,
    type UsageMutedSignInsResponse,
    type UsageQuotasResponse
} from '@hapi/protocol/apiTypes'
import { queryKeys } from '@/lib/query-keys'

/**
 * Legacy per-browser storage key kept only for one-time migration to the hub.
 * Server-persisted `mutedSignIns` (from `GET /api/usage/quotas`) is the single
 * source of truth across browsers, devices, and Weixin alerts.
 */
export const LEGACY_MUTED_SIGN_INS_STORAGE_KEY = 'dugong.console.mutedSignIns'

export type UsageMutedSignInsApi = {
    setUsageSignInsMuted?: (keys: readonly string[], muted: boolean) => Promise<UsageMutedSignInsResponse>
}

export function signInKey(machineId: string, agent: string): string {
    return `${machineId}:${agent}`
}

export function toMutedSignInsSet(mutedSignIns: readonly string[] | undefined): ReadonlySet<string> {
    return new Set(mutedSignIns ?? [])
}

export function applyMutedSignInsPatch(
    current: readonly string[],
    keys: readonly string[],
    muted: boolean
): string[] {
    const next = new Set(current)
    for (const key of keys) {
        const trimmed = key.trim()
        if (!trimmed) continue
        if (muted) next.add(trimmed)
        else next.delete(trimmed)
    }
    return [...next].sort().slice(0, USAGE_MUTED_SIGN_IN_MAX_KEYS)
}

function getLegacyStorageRaw(): string | null {
    try {
        return typeof localStorage === 'undefined'
            ? null
            : localStorage.getItem(LEGACY_MUTED_SIGN_INS_STORAGE_KEY)
    } catch {
        return null
    }
}

export function readLegacyLocalMutedSignIns(): string[] {
    const raw = getLegacyStorageRaw()
    if (!raw) return []
    const unique = new Set<string>()
    for (const part of raw.split('\n')) {
        const trimmed = part.trim()
        if (!trimmed || !USAGE_MUTED_SIGN_IN_KEY_REGEX.test(trimmed)) continue
        unique.add(trimmed)
    }
    return [...unique].sort().slice(0, USAGE_MUTED_SIGN_IN_MAX_KEYS)
}

export function clearLegacyLocalMutedSignIns(): void {
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.removeItem(LEGACY_MUTED_SIGN_INS_STORAGE_KEY)
        }
    } catch {
        // Ignore storage restrictions (e.g. private browsing).
    }
}

let inflightLegacyMigration: Promise<boolean> | null = null

/**
 * Migrate any legacy localStorage mutes to the hub once for an admin user,
 * then clear the old browser key. Skips keys already muted on the server or
 * whose account is already healthy (`status === 'ok'`).
 */
export async function migrateLegacyMutedSignIns(options: {
    api: UsageMutedSignInsApi | null
    queryClient: QueryClient
    quotas: UsageQuotasResponse | undefined
}): Promise<boolean> {
    if (!options.quotas || !options.api?.setUsageSignInsMuted) {
        return false
    }
    const raw = getLegacyStorageRaw()
    if (raw === null) {
        return false
    }
    const legacyKeys = readLegacyLocalMutedSignIns()
    if (legacyKeys.length === 0) {
        clearLegacyLocalMutedSignIns()
        return false
    }

    const healthyKeys = new Set<string>()
    for (const machine of options.quotas.machines) {
        if (!machine.supported || machine.error) continue
        for (const account of machine.accounts) {
            const hasLowBucket = account.buckets.some((bucket) => bucket.remainingPercent <= 5)
            if (account.status === 'ok' && !account.spendControlReached && !hasLowBucket) {
                healthyKeys.add(signInKey(machine.machineId, account.agent))
            }
        }
    }
    const serverMuted = new Set(options.quotas.mutedSignIns ?? [])
    const keysToSync = legacyKeys.filter((key) => !serverMuted.has(key) && !healthyKeys.has(key))
    if (keysToSync.length === 0) {
        clearLegacyLocalMutedSignIns()
        return false
    }

    if (inflightLegacyMigration) {
        return await inflightLegacyMigration
    }

    const setMuted = options.api.setUsageSignInsMuted
    const promise = (async () => {
        try {
            const response = await setMuted(keysToSync, true)
            options.queryClient.setQueryData<UsageQuotasResponse | undefined>(queryKeys.usageQuotas, (previous) => (
                previous ? { ...previous, mutedSignIns: response.mutedSignIns } : previous
            ))
            clearLegacyLocalMutedSignIns()
            return true
        } catch {
            return false
        }
    })().finally(() => {
        if (inflightLegacyMigration === promise) {
            inflightLegacyMigration = null
        }
    })

    inflightLegacyMigration = promise
    return await promise
}

export function useMutedSignIns(mutedSignIns: readonly string[] | undefined): ReadonlySet<string> {
    return useMemo(() => toMutedSignInsSet(mutedSignIns), [mutedSignIns])
}

export function useLegacyMutedSignInsMigration(options: {
    api: UsageMutedSignInsApi | null
    enabled: boolean
    quotas: UsageQuotasResponse | undefined
}): void {
    const queryClient = useQueryClient()
    const { api, enabled, quotas } = options
    useEffect(() => {
        if (!enabled || !quotas || !api?.setUsageSignInsMuted) return
        void migrateLegacyMutedSignIns({ api, queryClient, quotas })
    }, [api, enabled, queryClient, quotas])
}

export function useSetUsageSignInsMuted(api: UsageMutedSignInsApi | null) {
    const queryClient = useQueryClient()
    const latestSeqRef = useRef(0)

    return useMutation({
        mutationFn: async (input: { keys: readonly string[]; muted: boolean }) => {
            if (!api?.setUsageSignInsMuted) {
                throw new Error('API unavailable')
            }
            return await api.setUsageSignInsMuted(input.keys, input.muted)
        },
        onMutate: async (input) => {
            const seq = ++latestSeqRef.current
            await queryClient.cancelQueries({ queryKey: queryKeys.usageQuotas })
            const previous = queryClient.getQueryData<UsageQuotasResponse>(queryKeys.usageQuotas)
            if (previous) {
                queryClient.setQueryData<UsageQuotasResponse>(queryKeys.usageQuotas, {
                    ...previous,
                    mutedSignIns: applyMutedSignInsPatch(previous.mutedSignIns ?? [], input.keys, input.muted)
                })
            }
            return { previous, seq }
        },
        onSuccess: (data, _input, context) => {
            if (context && context.seq !== latestSeqRef.current) return
            queryClient.setQueryData<UsageQuotasResponse | undefined>(queryKeys.usageQuotas, (previous) => (
                previous ? { ...previous, mutedSignIns: data.mutedSignIns } : previous
            ))
        },
        onError: (_error, _input, context) => {
            if (context && context.seq !== latestSeqRef.current) return
            if (context?.previous) {
                queryClient.setQueryData(queryKeys.usageQuotas, context.previous)
            }
        }
    })
}
