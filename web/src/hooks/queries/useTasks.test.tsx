import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskSummary } from '@hapi/protocol'
import type { TaskListResponse } from '@hapi/protocol/apiTypes'
import type { ApiClient } from '@/api/client'
import { clearStoredTaskLists, readStoredTaskList, writeStoredTaskList } from '@/lib/taskListCache'
import { useTasks } from './useTasks'

function summary(id: string, title: string): TaskSummary {
    return {
        id,
        namespace: 'default',
        title,
        column: 'running',
        machineId: null,
        workdir: '/repo',
        isolation: 'simple',
        worktreeName: null,
        baseRef: null,
        branch: null,
        worktreePath: null,
        spawn: { flavor: 'claude' },
        currentSessionId: null,
        lastRunId: null,
        lastRunStatus: null,
        lastError: null,
        pullRequest: null,
        archivedAt: null,
        createdAt: 1,
        updatedAt: 1,
        seq: 0
    } as TaskSummary
}

function list(...tasks: TaskSummary[]): TaskListResponse {
    return { tasks, counts: { running: tasks.length } }
}

const KEY = 'all:any:archived:everyone'

function setup(getTasks: () => Promise<TaskListResponse>, scope = 'hub::default') {
    const api = { getTasks: vi.fn(getTasks), cacheScope: () => scope } as unknown as ApiClient
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 5_000 } } })
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    return { api, ...renderHook(() => useTasks(api, { includeArchived: true }), { wrapper }) }
}

describe('useTasks stored list', () => {
    beforeEach(() => localStorage.clear())
    afterEach(() => localStorage.clear())

    it('shows the last list at once and swaps in the fresh one', async () => {
        writeStoredTaskList('hub::default', KEY, list(summary('a', 'Old title')))
        let resolve: (value: TaskListResponse) => void = () => {}
        const { api, result } = setup(() => new Promise((r) => { resolve = r }))

        // No loading line: the stored cards are there before the hub answers.
        expect(result.current.isLoading).toBe(false)
        expect(result.current.tasks.map((t) => t.title)).toEqual(['Old title'])
        expect(api.getTasks).toHaveBeenCalledTimes(1)

        resolve(list(summary('a', 'New title'), summary('b', 'Another')))
        await waitFor(() => expect(result.current.tasks.map((t) => t.title)).toEqual(['New title', 'Another']))
        expect(readStoredTaskList('hub::default', KEY)?.tasks).toHaveLength(2)
    })

    it('keeps namespaces apart and loads normally with nothing stored', () => {
        writeStoredTaskList('hub::other', KEY, list(summary('x', 'Someone else')))
        const { result } = setup(() => new Promise(() => {}))
        expect(result.current.isLoading).toBe(true)
        expect(result.current.tasks).toEqual([])
    })

    it('ignores a stored list that is too old or malformed, and logout clears them', () => {
        writeStoredTaskList('hub::default', KEY, list(summary('a', 'Stale')), Date.now() - 8 * 24 * 60 * 60_000)
        expect(readStoredTaskList('hub::default', KEY)).toBeUndefined()
        localStorage.setItem(`dugong.taskList.v1::hub::default::${KEY}`, '{"savedAt":1,"data":{"tasks":[{"id":1}]}}')
        expect(readStoredTaskList('hub::default', KEY)).toBeUndefined()

        writeStoredTaskList('hub::default', KEY, list(summary('a', 'Fresh')))
        clearStoredTaskLists()
        expect(readStoredTaskList('hub::default', KEY)).toBeUndefined()
    })
})
