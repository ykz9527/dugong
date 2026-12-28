import { createElement, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UsageQuotasResponse } from '@hapi/protocol/apiTypes'
import { queryKeys } from '@/lib/query-keys'
import {
    LEGACY_MUTED_SIGN_INS_STORAGE_KEY,
    applyMutedSignInsPatch,
    clearLegacyLocalMutedSignIns,
    migrateLegacyMutedSignIns,
    readLegacyLocalMutedSignIns,
    signInKey,
    useSetUsageSignInsMuted
} from './mutedSignIns'

afterEach(() => {
    localStorage.removeItem(LEGACY_MUTED_SIGN_INS_STORAGE_KEY)
})

function makeQuotas(overrides: Partial<UsageQuotasResponse> = {}): UsageQuotasResponse {
    return {
        machines: [
            {
                machineId: 'm1',
                machineName: 'Dev Box',
                supported: true,
                fetchedAt: 100,
                accounts: [
                    { agent: 'claude', available: true, status: 'unauthenticated', buckets: [], updatedAt: 100 },
                    { agent: 'codex', available: true, status: 'ok', buckets: [], updatedAt: 100 }
                ]
            }
        ],
        mutedSignIns: [],
        updatedAt: 100,
        ...overrides
    }
}

describe('mutedSignIns helpers', () => {
    it('formats keys, applies patches deterministically, and parses legacy storage safely', () => {
        expect(signInKey('m1', 'claude')).toBe('m1:claude')
        expect(applyMutedSignInsPatch(['m2:codex'], ['m1:claude', 'm2:codex'], true)).toEqual(['m1:claude', 'm2:codex'])
        expect(applyMutedSignInsPatch(['m1:claude', 'm2:codex'], ['m1:claude'], false)).toEqual(['m2:codex'])

        localStorage.setItem(LEGACY_MUTED_SIGN_INS_STORAGE_KEY, 'm2:codex\ninvalid key\nm1:claude\nm1:claude')
        expect(readLegacyLocalMutedSignIns()).toEqual(['m1:claude', 'm2:codex'])
        clearLegacyLocalMutedSignIns()
        expect(readLegacyLocalMutedSignIns()).toEqual([])
    })

    it('migrates legacy localStorage keys to server once, skips already-ok accounts, and clears old key', async () => {
        localStorage.setItem(LEGACY_MUTED_SIGN_INS_STORAGE_KEY, 'm1:claude\nm1:codex\nm2:agy')
        const queryClient = new QueryClient()
        const quotas = makeQuotas({ mutedSignIns: [] })
        queryClient.setQueryData(queryKeys.usageQuotas, quotas)
        const setUsageSignInsMuted = vi.fn().mockResolvedValue({ mutedSignIns: ['m1:claude', 'm2:agy'] })

        const migrated = await migrateLegacyMutedSignIns({
            api: { setUsageSignInsMuted },
            queryClient,
            quotas
        })

        expect(migrated).toBe(true)
        // m1:codex is already status === 'ok', so only m1:claude and m2:agy are synced.
        expect(setUsageSignInsMuted).toHaveBeenCalledWith(['m1:claude', 'm2:agy'], true)
        expect(queryClient.getQueryData<UsageQuotasResponse>(queryKeys.usageQuotas)?.mutedSignIns).toEqual([
            'm1:claude',
            'm2:agy'
        ])
        expect(localStorage.getItem(LEGACY_MUTED_SIGN_INS_STORAGE_KEY)).toBeNull()
    })

    it('clears legacy storage without a PUT call when server already has the keys or accounts recovered', async () => {
        localStorage.setItem(LEGACY_MUTED_SIGN_INS_STORAGE_KEY, 'm1:claude\nm1:codex')
        const queryClient = new QueryClient()
        const quotas = makeQuotas({ mutedSignIns: ['m1:claude'] })
        queryClient.setQueryData(queryKeys.usageQuotas, quotas)
        const setUsageSignInsMuted = vi.fn()

        const migrated = await migrateLegacyMutedSignIns({
            api: { setUsageSignInsMuted },
            queryClient,
            quotas
        })

        expect(migrated).toBe(false)
        expect(setUsageSignInsMuted).not.toHaveBeenCalled()
        expect(localStorage.getItem(LEGACY_MUTED_SIGN_INS_STORAGE_KEY)).toBeNull()
    })

    it('preserves legacy storage when server migration fails so a later load can retry', async () => {
        localStorage.setItem(LEGACY_MUTED_SIGN_INS_STORAGE_KEY, 'm1:claude')
        const queryClient = new QueryClient()
        const quotas = makeQuotas()
        const setUsageSignInsMuted = vi.fn().mockRejectedValue(new Error('network down'))

        const migrated = await migrateLegacyMutedSignIns({
            api: { setUsageSignInsMuted },
            queryClient,
            quotas
        })

        expect(migrated).toBe(false)
        expect(localStorage.getItem(LEGACY_MUTED_SIGN_INS_STORAGE_KEY)).toBe('m1:claude')
    })

    it('optimistically updates usageQuotas cache on mutate and rolls back on failure', async () => {
        const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        queryClient.setQueryData(queryKeys.usageQuotas, makeQuotas({ mutedSignIns: [] }))

        let resolveFirst!: (value: { mutedSignIns: string[] }) => void
        const setUsageSignInsMuted = vi.fn()
            .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
            .mockRejectedValueOnce(new Error('forbidden'))

        const wrapper = ({ children }: { children: ReactNode }) => (
            createElement(QueryClientProvider, { client: queryClient }, children)
        )
        const { result } = renderHook(() => useSetUsageSignInsMuted({ setUsageSignInsMuted }), { wrapper })

        act(() => {
            result.current.mutate({ keys: ['m1:claude'], muted: true })
        })

        await waitFor(() => {
            expect(queryClient.getQueryData<UsageQuotasResponse>(queryKeys.usageQuotas)?.mutedSignIns).toEqual(['m1:claude'])
        })

        await act(async () => {
            resolveFirst({ mutedSignIns: ['m1:claude', 'm2:agy'] })
        })
        await waitFor(() => {
            expect(queryClient.getQueryData<UsageQuotasResponse>(queryKeys.usageQuotas)?.mutedSignIns).toEqual([
                'm1:claude',
                'm2:agy'
            ])
        })

        act(() => {
            result.current.mutate({ keys: ['m1:claude'], muted: false })
        })
        await waitFor(() => {
            expect(result.current.isError).toBe(true)
        })
        expect(queryClient.getQueryData<UsageQuotasResponse>(queryKeys.usageQuotas)?.mutedSignIns).toEqual([
            'm1:claude',
            'm2:agy'
        ])
    })
})
