import {
    assistantRepoKey,
    isOwnedByWorkspaceUser,
    type TaskDeliveredMemory
} from '@hapi/protocol'
import type { Pilot } from '../pilot'
import type { Store, StoredAssistantMemory, StoredTask } from '../store'

/**
 * dugong 2.0 F8: deliver `repo` and `task` memories to pilot task sessions.
 *
 * Personal `user`-scope memories stay private to the assistant; only notes
 * tied to the task's repository or the task itself are surfaced to the coding
 * agent (index in system prompt, body on demand via read-only `memory_read`).
 */

export const TASK_MEMORY_INDEX_MAX_ENTRIES = 30
export const TASK_MEMORY_INDEX_MAX_CHARS = 3_500

function sanitizeInline(value: string): string {
    return value.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
}

export function listTaskDeliveredMemories(
    store: Store,
    pilot: Pilot,
    task: Pick<StoredTask, 'id' | 'namespace' | 'workdir' | 'worktreePath'>
): StoredAssistantMemory[] {
    if (!pilot.includesTask(task)) return []

    const owningPilotUsers = store.workspaceUsers
        .list(task.namespace)
        .filter((user) => pilot.includesUser(user) && isOwnedByWorkspaceUser([task.workdir, task.worktreePath], user.paths))
    if (owningPilotUsers.length === 0) return []

    const repoKey = assistantRepoKey(task.workdir)
    const byKey = new Map<string, StoredAssistantMemory>()

    for (const user of owningPilotUsers) {
        const memories = store.assistant.listMemories(task.namespace, user.id)
        for (const memory of memories) {
            const matchesTask = memory.scope === 'task' && memory.scopeRef === task.id
            const matchesRepo = memory.scope === 'repo' && memory.scopeRef === repoKey
            if (!matchesTask && !matchesRepo) continue

            const key = `${memory.scope}\0${memory.name}`
            const existing = byKey.get(key)
            if (!existing || memory.updatedAt > existing.updatedAt) {
                byKey.set(key, memory)
            }
        }
    }

    const scopeOrder: Record<StoredAssistantMemory['scope'], number> = { task: 0, repo: 1, user: 2 }
    return Array.from(byKey.values())
        .sort((a, b) => {
            const orderDiff = scopeOrder[a.scope] - scopeOrder[b.scope]
            if (orderDiff !== 0) return orderDiff
            if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
            return a.name.localeCompare(b.name)
        })
        .slice(0, TASK_MEMORY_INDEX_MAX_ENTRIES)
}

/**
 * Compact multi-line memory index passed to the runner for pilot task spawns.
 * Returns null when there are no repo/task memories so zero tokens are added.
 */
export function formatTaskMemoryIndex(memories: readonly StoredAssistantMemory[]): string | null {
    if (memories.length === 0) return null

    const lines: string[] = []
    let used = 0
    for (let index = 0; index < memories.length; index += 1) {
        const memory = memories[index]
        const name = sanitizeInline(memory.name)
        const description = sanitizeInline(memory.description)
        const line = `- [${memory.scope}] ${name} — ${description}`
        const remaining = memories.length - index
        const overflowFooter = `\n… (+${remaining} more)`
        const nextLength = used + (lines.length > 0 ? 1 : 0) + line.length

        if (nextLength > TASK_MEMORY_INDEX_MAX_CHARS - overflowFooter.length && lines.length > 0) {
            lines.push(`… (+${remaining} more)`)
            break
        }
        lines.push(line)
        used = nextLength
    }

    return lines.join('\n')
}

export function buildTaskMemoryIndex(
    store: Store,
    pilot: Pilot,
    task: Pick<StoredTask, 'id' | 'namespace' | 'workdir' | 'worktreePath'>
): string | null {
    return formatTaskMemoryIndex(listTaskDeliveredMemories(store, pilot, task))
}

export function toPublicTaskDeliveredMemory(memory: StoredAssistantMemory): TaskDeliveredMemory {
    return {
        id: memory.id,
        scope: memory.scope === 'task' ? 'task' : 'repo',
        name: memory.name,
        description: memory.description,
        type: memory.type,
        updatedAt: memory.updatedAt
    }
}
