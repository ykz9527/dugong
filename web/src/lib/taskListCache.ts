import { TaskSummarySchema } from '@hapi/protocol'
import type { TaskListResponse } from '@hapi/protocol/apiTypes'
import { z } from 'zod'

/**
 * The last task list per filter, kept across page loads so opening the app
 * shows the cards at once and refreshes them in the background, instead of
 * "Loading tasks" for a round trip (seconds through the relay on a phone).
 */
const PREFIX = 'dugong.taskList.v1::'
/** Older than this, a stored list is more confusing than a loading line. */
const MAX_AGE_MS = 7 * 24 * 60 * 60_000

const StoredTaskListSchema = z.object({
    savedAt: z.number(),
    data: z.object({
        tasks: z.array(TaskSummarySchema),
        counts: z.record(z.string(), z.number())
    })
})

function storageKey(scope: string, filterKey: string): string {
    return `${PREFIX}${scope}::${filterKey}`
}

export function readStoredTaskList(scope: string, filterKey: string, now: number = Date.now()): TaskListResponse | undefined {
    try {
        const raw = localStorage.getItem(storageKey(scope, filterKey))
        if (!raw) return undefined
        const parsed = StoredTaskListSchema.safeParse(JSON.parse(raw))
        if (!parsed.success || now - parsed.data.savedAt > MAX_AGE_MS) return undefined
        return parsed.data.data
    } catch {
        return undefined
    }
}

export function writeStoredTaskList(scope: string, filterKey: string, data: TaskListResponse, now: number = Date.now()): void {
    try {
        localStorage.setItem(storageKey(scope, filterKey), JSON.stringify({ savedAt: now, data }))
    } catch {
        // Full quota or private mode: the list just loads the slow way.
    }
}

/** Logout: forget every stored list. */
export function clearStoredTaskLists(): void {
    try {
        for (let i = localStorage.length - 1; i >= 0; i -= 1) {
            const key = localStorage.key(i)
            if (key?.startsWith(PREFIX)) localStorage.removeItem(key)
        }
    } catch {
        // Ignore storage errors.
    }
}
