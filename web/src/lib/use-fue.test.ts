import { createElement, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthUser, WorkspaceUser, WorkspaceUserPreferences, WorkspaceUserPreferencesResponse } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { setActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import { queryKeys } from '@/lib/query-keys'
import {
    MAX_ACKNOWLEDGED_FUES,
    mergeAcknowledgedFues,
    resetFue,
    resetFueSyncStateForTests,
    useFue,
    useFuePreferencesSync
} from './use-fue'

const FEATURE = 'test-feature'
const STORAGE_KEY = `hapi.fue.v1.${FEATURE}`

describe('useFue', () => {
    beforeEach(() => {
        localStorage.clear()
        resetFueSyncStateForTests()
        setActiveWorkspaceUserId(null)
        vi.useFakeTimers()
    })

    afterEach(() => {
        resetFueSyncStateForTests()
        setActiveWorkspaceUserId(null)
        vi.useRealTimers()
    })

    it('starts unseen for new features', () => {
        const { result } = renderHook(() => useFue(FEATURE))
        expect(result.current.status).toBe('unseen')
    })

    it('reads acknowledged state from localStorage on mount', () => {
        localStorage.setItem(STORAGE_KEY, '1')
        const { result } = renderHook(() => useFue(FEATURE))
        expect(result.current.status).toBe('acknowledged')
    })

    it('engage() flips status to engaging once', () => {
        const { result } = renderHook(() => useFue(FEATURE))
        act(() => {
            result.current.engage()
        })
        expect(result.current.status).toBe('engaging')
        // Re-engage is a no-op (does not flip back).
        act(() => {
            result.current.engage()
        })
        expect(result.current.status).toBe('engaging')
    })

    it('does NOT auto-acknowledge — engaging persists until dismiss is called', () => {
        const { result } = renderHook(() => useFue(FEATURE))
        act(() => {
            result.current.engage()
        })
        // Advance the clock far past any plausible timeout.
        act(() => {
            vi.advanceTimersByTime(60_000)
        })
        expect(result.current.status).toBe('engaging')
        expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })

    it('dismiss() acknowledges and persists', () => {
        const { result } = renderHook(() => useFue(FEATURE))
        act(() => {
            result.current.engage()
        })
        act(() => {
            result.current.dismiss()
        })
        expect(result.current.status).toBe('acknowledged')
        expect(localStorage.getItem(STORAGE_KEY)).toBe('1')
    })

    it('dismiss() also works directly from unseen (caller may skip the engaging step)', () => {
        const { result } = renderHook(() => useFue(FEATURE))
        act(() => {
            result.current.dismiss()
        })
        expect(result.current.status).toBe('acknowledged')
        expect(localStorage.getItem(STORAGE_KEY)).toBe('1')
    })

    it('engage() is a no-op once acknowledged', () => {
        localStorage.setItem(STORAGE_KEY, '1')
        const { result } = renderHook(() => useFue(FEATURE))
        act(() => {
            result.current.engage()
        })
        expect(result.current.status).toBe('acknowledged')
    })

    it('resetFue() clears storage so the badge re-appears', () => {
        localStorage.setItem(STORAGE_KEY, '1')
        resetFue(FEATURE)
        expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
        const { result } = renderHook(() => useFue(FEATURE))
        expect(result.current.status).toBe('unseen')
    })

    it('switches state when featureId changes', () => {
        localStorage.setItem('hapi.fue.v1.feature-a', '1')
        const { result, rerender } = renderHook(
            ({ id }: { id: string }) => useFue(id),
            { initialProps: { id: 'feature-a' } }
        )
        expect(result.current.status).toBe('acknowledged')
        rerender({ id: 'feature-b' })
        expect(result.current.status).toBe('unseen')
    })

    it('deduplicates, validates, and caps acknowledged FUE ids at 200', () => {
        const many = Array.from({ length: MAX_ACKNOWLEDGED_FUES + 15 }, (_, index) => `fue-${index}`)
        const merged = mergeAcknowledgedFues(['', '  ', 'x'.repeat(121)], many, ['fue-5', 'newest-fue'])
        expect(merged).toHaveLength(MAX_ACKNOWLEDGED_FUES)
        expect(merged[merged.length - 1]).toBe('newest-fue')
        expect(new Set(merged).size).toBe(MAX_ACKNOWLEDGED_FUES)
    })
})

describe('useFuePreferencesSync', () => {
    const alice: WorkspaceUser = {
        id: 'u-alice',
        namespace: 'default',
        name: 'alice',
        paths: ['/work/alice'],
        pilot: true,
        createdAt: 1,
        updatedAt: 1
    }

    const aliceAuth: AuthUser = {
        id: 'auth-alice',
        username: 'alice',
        name: 'alice',
        role: 'member',
        pilot: true,
        namespace: 'default',
        workspaceUserId: 'u-alice',
        mustChangePassword: false
    }

    function makePreferencesApi(initialPreferences: WorkspaceUserPreferences = {}) {
        let current: WorkspaceUserPreferences = { ...initialPreferences }
        const getWorkspaceUsers = vi.fn(async () => ({ workspaceUsers: [alice] }))
        const getWorkspaceUserPreferences = vi.fn(async (id: string): Promise<WorkspaceUserPreferencesResponse> => ({
            workspaceUserId: id,
            preferences: { ...current },
            updatedAt: Date.now()
        }))
        const updateWorkspaceUserPreferences = vi.fn(async (id: string, patch: WorkspaceUserPreferences): Promise<WorkspaceUserPreferencesResponse> => {
            current = { ...current, ...patch }
            return {
                workspaceUserId: id,
                preferences: { ...current },
                updatedAt: Date.now()
            }
        })
        return {
            api: {
                getWorkspaceUsers,
                getWorkspaceUserPreferences,
                updateWorkspaceUserPreferences
            } as unknown as ApiClient,
            getWorkspaceUserPreferences,
            updateWorkspaceUserPreferences
        }
    }

    function makeWrapper(queryClient: QueryClient) {
        return ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)
    }

    beforeEach(() => {
        localStorage.clear()
        resetFueSyncStateForTests()
        setActiveWorkspaceUserId('u-alice')
    })

    afterEach(() => {
        resetFueSyncStateForTests()
        setActiveWorkspaceUserId(null)
    })

    it('suppresses FUE badges on a fresh device when server preferences already acknowledge them', async () => {
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        const { api, updateWorkspaceUserPreferences } = makePreferencesApi({
            acknowledgedFues: ['task-assistant', 'scratchlist-toggle']
        })

        const { result } = renderHook(
            () => {
                useFuePreferencesSync(api, aliceAuth)
                return {
                    assistant: useFue('task-assistant'),
                    mentions: useFue('rich-composer-mentions')
                }
            },
            { wrapper: makeWrapper(queryClient) }
        )

        await waitFor(() => {
            expect(result.current.assistant.status).toBe('acknowledged')
        })
        expect(result.current.mentions.status).toBe('unseen')
        expect(localStorage.getItem('hapi.fue.v1.task-assistant')).toBe('1')
        expect(localStorage.getItem('hapi.fue.v1.scratchlist-toggle')).toBe('1')
        // Already in sync with server — no redundant write.
        expect(updateWorkspaceUserPreferences).not.toHaveBeenCalled()
    })

    it('backfills local acknowledgements on initial sync and persists subsequent dismissals without clobbering', async () => {
        localStorage.setItem('hapi.fue.v1.scratchlist-toggle', '1')
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        const { api, updateWorkspaceUserPreferences } = makePreferencesApi({
            acknowledgedFues: ['task-assistant']
        })

        const { result } = renderHook(
            () => {
                useFuePreferencesSync(api, aliceAuth)
                return {
                    assistant: useFue('task-assistant'),
                    correction: useFue('mark-correction'),
                    correctionSibling: useFue('mark-correction')
                }
            },
            { wrapper: makeWrapper(queryClient) }
        )

        // Initial bidirectional sync merges local scratchlist-toggle into server list.
        await waitFor(() => {
            expect(updateWorkspaceUserPreferences).toHaveBeenCalledWith('u-alice', {
                acknowledgedFues: ['task-assistant', 'scratchlist-toggle']
            })
        })
        expect(result.current.assistant.status).toBe('acknowledged')

        // Local dismiss writes localStorage, updates sibling hooks, and merges into server list.
        act(() => {
            result.current.correction.dismiss()
        })

        expect(result.current.correction.status).toBe('acknowledged')
        expect(result.current.correctionSibling.status).toBe('acknowledged')
        expect(localStorage.getItem('hapi.fue.v1.mark-correction')).toBe('1')
        await waitFor(() => {
            expect(updateWorkspaceUserPreferences).toHaveBeenLastCalledWith('u-alice', {
                acknowledgedFues: ['task-assistant', 'scratchlist-toggle', 'mark-correction']
            })
        })
    })

    it('reacts to cross-device SSE preference refreshes and closes engaging callouts', async () => {
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        const { api, getWorkspaceUserPreferences } = makePreferencesApi({
            acknowledgedFues: []
        })

        const { result } = renderHook(
            () => {
                useFuePreferencesSync(api, aliceAuth)
                return useFue('weixin-assistant-channel')
            },
            { wrapper: makeWrapper(queryClient) }
        )

        await waitFor(() => expect(getWorkspaceUserPreferences).toHaveBeenCalled())
        act(() => {
            result.current.engage()
        })
        expect(result.current.status).toBe('engaging')

        // Another device dismisses the feature and SSE invalidates the preferences query.
        getWorkspaceUserPreferences.mockResolvedValueOnce({
            workspaceUserId: 'u-alice',
            preferences: { acknowledgedFues: ['weixin-assistant-channel'] },
            updatedAt: Date.now()
        })
        await act(async () => {
            await queryClient.invalidateQueries({ queryKey: queryKeys.workspaceUserPreferences('u-alice') })
        })

        await waitFor(() => {
            expect(result.current.status).toBe('acknowledged')
        })
    })

    it('stays silent when unauthenticated or when server preference sync fails', async () => {
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        const { result: unauth } = renderHook(
            () => {
                useFuePreferencesSync(null, null)
                return useFue('scratchlist-toggle')
            },
            { wrapper: makeWrapper(queryClient) }
        )

        act(() => {
            unauth.current.dismiss()
        })
        expect(unauth.current.status).toBe('acknowledged')
        expect(localStorage.getItem('hapi.fue.v1.scratchlist-toggle')).toBe('1')

        // Failing server PATCH still keeps local dismissal intact without throwing.
        localStorage.clear()
        resetFueSyncStateForTests()
        const { api, updateWorkspaceUserPreferences } = makePreferencesApi({ acknowledgedFues: [] })
        updateWorkspaceUserPreferences.mockRejectedValue(new Error('Network offline'))

        const { result: offline } = renderHook(
            () => {
                useFuePreferencesSync(api, aliceAuth)
                return useFue('mark-correction')
            },
            { wrapper: makeWrapper(queryClient) }
        )

        await waitFor(() => expect(api.getWorkspaceUserPreferences).toHaveBeenCalled())
        act(() => {
            offline.current.dismiss()
        })
        expect(offline.current.status).toBe('acknowledged')
        expect(localStorage.getItem('hapi.fue.v1.mark-correction')).toBe('1')
        await waitFor(() => expect(updateWorkspaceUserPreferences).toHaveBeenCalled())
    })
})
