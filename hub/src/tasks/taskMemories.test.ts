import { describe, expect, it } from 'bun:test'
import { assistantRepoKey } from '@hapi/protocol'
import { createPilot } from '../pilot'
import { Store } from '../store'
import {
    buildTaskMemoryIndex,
    formatTaskMemoryIndex,
    listTaskDeliveredMemories,
    TASK_MEMORY_INDEX_MAX_CHARS
} from './taskMemories'

describe('task memory delivery (F8)', () => {
    it('delivers only repo and task memories for pilot tasks, excluding user scope and other repos', () => {
        const store = new Store(':memory:')
        const pilotUser = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const otherUser = store.workspaceUsers.create({ namespace: 'default', name: 'bob', paths: ['/home/bob'] })
        const pilot = createPilot(store.workspaceUsers, ['kzz'])

        const task = store.tasks.create({
            namespace: 'default',
            title: 'Fix styles',
            prompt: 'Fix styles',
            workdir: '/home/kzz/dugong',
            spawn: { flavor: 'claude' }
        })
        const otherTask = store.tasks.create({
            namespace: 'default',
            title: 'Other repo task',
            prompt: 'Other',
            workdir: '/home/kzz/other-repo',
            spawn: { flavor: 'claude' }
        })
        const nonPilotTask = store.tasks.create({
            namespace: 'default',
            title: 'Bob task',
            prompt: 'Bob',
            workdir: '/home/bob/app',
            spawn: { flavor: 'claude' }
        })

        // User-scoped memory: must NOT leak into task sessions
        store.assistant.createMemory({
            namespace: 'default',
            workspaceUserId: pilotUser.id,
            scope: 'user',
            scopeRef: pilotUser.id,
            name: 'personal-pref',
            description: 'Do not notify after 10pm',
            type: 'user',
            body: 'Private preference',
            author: 'human'
        })
        // Repo-scoped memory for this repo: MUST be delivered
        store.assistant.createMemory({
            namespace: 'default',
            workspaceUserId: pilotUser.id,
            scope: 'repo',
            scopeRef: assistantRepoKey('/home/kzz/dugong'),
            name: 'no-rgba',
            description: 'Never hardcode rgba colors in web components',
            type: 'feedback',
            body: 'Always use --app-* tokens from web/DESIGN.md.',
            author: 'human'
        })
        // Task-scoped memory for this task: MUST be delivered (and sorted before repo)
        store.assistant.createMemory({
            namespace: 'default',
            workspaceUserId: pilotUser.id,
            scope: 'task',
            scopeRef: task.id,
            name: 'deploy-hold',
            description: 'Wait for sign-off before restarting 37.1',
            type: 'project',
            body: 'Keep 37.1 untouched until confirmed.',
            author: 'human'
        })
        // Repo memory for another repo: must NOT be delivered
        store.assistant.createMemory({
            namespace: 'default',
            workspaceUserId: pilotUser.id,
            scope: 'repo',
            scopeRef: assistantRepoKey('/home/kzz/other-repo'),
            name: 'other-repo-rule',
            description: 'Unrelated repo rule',
            type: 'reference',
            body: 'Only for other-repo',
            author: 'human'
        })
        // Non-pilot user's repo memory: must NOT be delivered
        store.assistant.createMemory({
            namespace: 'default',
            workspaceUserId: otherUser.id,
            scope: 'repo',
            scopeRef: assistantRepoKey('/home/bob/app'),
            name: 'bob-rule',
            description: 'Bob only',
            type: 'feedback',
            body: 'Bob body',
            author: 'human'
        })

        const delivered = listTaskDeliveredMemories(store, pilot, task)
        expect(delivered.map((m) => [m.scope, m.name])).toEqual([
            ['task', 'deploy-hold'],
            ['repo', 'no-rgba']
        ])

        const index = buildTaskMemoryIndex(store, pilot, task)
        expect(index).toContain('- [task] deploy-hold — Wait for sign-off before restarting 37.1')
        expect(index).toContain('- [repo] no-rgba — Never hardcode rgba colors in web components')
        expect(index).not.toContain('personal-pref')
        expect(index).not.toContain('other-repo-rule')

        expect(listTaskDeliveredMemories(store, pilot, otherTask).map((m) => m.name)).toEqual(['other-repo-rule'])
        // Regular member's task receives only its own owner's repo memory, never another user's memories
        expect(listTaskDeliveredMemories(store, pilot, nonPilotTask).map((m) => m.name)).toEqual(['bob-rule'])
        expect(buildTaskMemoryIndex(store, pilot, nonPilotTask)).toContain('- [repo] bob-rule — Bob only')
        expect(buildTaskMemoryIndex(store, pilot, nonPilotTask)).not.toContain('no-rgba')
    })

    it('bounds long indices cleanly and sanitizes newlines', () => {
        const store = new Store(':memory:')
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const memories = Array.from({ length: 25 }, (_, i) => store.assistant.createMemory({
            namespace: 'default',
            workspaceUserId: user.id,
            scope: 'repo',
            scopeRef: assistantRepoKey('/home/kzz/dugong'),
            name: `rule-${i}`,
            description: `Line ${i}\nwith newline ${'x'.repeat(180)}`,
            type: 'feedback',
            body: 'body',
            author: 'human'
        }))

        const formatted = formatTaskMemoryIndex(memories)!
        expect(formatted.length).toBeLessThanOrEqual(TASK_MEMORY_INDEX_MAX_CHARS)
        expect(formatted).toContain('… (+')
        expect(formatted).not.toContain('Line 0\nwith')
    })
})
