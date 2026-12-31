import { beforeAll, describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { assistantRepoKey } from '@hapi/protocol'
import { createConfiguration, getConfiguration } from '../../configuration'
import { createPilot } from '../../pilot'
import { Store } from '../../store'
import type { CliEnv } from './cli'
import { createCliTaskMemoryRoutes } from './cliTaskMemories'

beforeAll(async () => {
    const config = await createConfiguration()
    if (!config.cliApiToken) {
        config._setCliApiToken('test-cli-token', 'env', false)
    }
})

function makeApp(store: Store, pilotUsers: string[]) {
    const app = new Hono<CliEnv>()
    app.route('/cli', createCliTaskMemoryRoutes({
        store,
        pilot: createPilot(store.workspaceUsers, pilotUsers)
    }))
    return app
}

describe('CLI task memory read route', () => {
    it('reads only repo and task memories for the session\'s own task and isolates other users\' memories', async () => {
        const store = new Store(':memory:')
        const pilotUser = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/workspace/kzz'] })
        const otherUser = store.workspaceUsers.create({ namespace: 'default', name: 'other', paths: ['/workspace/other'] })

        const pilotSession = store.sessions.getOrCreateSession('s-pilot', { path: '/workspace/kzz/dugong' }, {}, 'default')
        const pilotTask = store.tasks.create({
            namespace: 'default',
            title: 'First card',
            prompt: 'Do work',
            workdir: '/workspace/kzz/dugong',
            spawn: { flavor: 'claude' }
        })
        store.tasks.startRun({ taskId: pilotTask.id, namespace: 'default', origin: 'user', sessionId: pilotSession.id, column: 'running' })

        const otherSession = store.sessions.getOrCreateSession('s-other', { path: '/workspace/other/demo-app' }, {}, 'default')
        const otherTask = store.tasks.create({
            namespace: 'default',
            title: 'Other card',
            prompt: 'Do work',
            workdir: '/workspace/other/demo-app',
            spawn: { flavor: 'claude' }
        })
        store.tasks.startRun({ taskId: otherTask.id, namespace: 'default', origin: 'user', sessionId: otherSession.id, column: 'running' })

        store.assistant.createMemory({
            namespace: 'default',
            workspaceUserId: pilotUser.id,
            scope: 'repo',
            scopeRef: assistantRepoKey('/workspace/kzz/dugong'),
            name: 'no-rgba',
            description: 'Use tokens',
            type: 'feedback',
            body: 'Always read web/DESIGN.md tokens.',
            author: 'human'
        })
        store.assistant.createMemory({
            namespace: 'default',
            workspaceUserId: pilotUser.id,
            scope: 'user',
            scopeRef: pilotUser.id,
            name: 'private-note',
            description: 'Personal note',
            type: 'user',
            body: 'Should never leak',
            author: 'human'
        })
        store.assistant.createMemory({
            namespace: 'default',
            workspaceUserId: otherUser.id,
            scope: 'repo',
            scopeRef: assistantRepoKey('/workspace/other/demo-app'),
            name: 'other-rule',
            description: 'Other repo note',
            type: 'feedback',
            body: 'Use placeholder paths.',
            author: 'human'
        })

        const app = makeApp(store, [])
        const headers = {
            Authorization: `Bearer ${getConfiguration().cliApiToken}`,
            'Content-Type': 'application/json'
        }

        // Valid lookup returns full body
        const okRes = await app.request('/cli/tasks/memories/read', {
            method: 'POST',
            headers,
            body: JSON.stringify({ sessionId: pilotSession.id, name: 'no-rgba' })
        })
        expect(okRes.status).toBe(200)
        const okBody = await okRes.json() as { memories: Array<{ name: string; body: string }> }
        expect(okBody.memories).toHaveLength(1)
        expect(okBody.memories[0].body).toBe('Always read web/DESIGN.md tokens.')

        // User-scoped memory cannot be read by task sessions
        const userScopeRes = await app.request('/cli/tasks/memories/read', {
            method: 'POST',
            headers,
            body: JSON.stringify({ sessionId: pilotSession.id, name: 'private-note' })
        })
        expect(userScopeRes.status).toBe(200)
        const userScopeBody = await userScopeRes.json() as { memories: unknown[] }
        expect(userScopeBody.memories).toEqual([])

        // Other member's task can read its own repo memory, never another user's repo memory
        const otherOwnRes = await app.request('/cli/tasks/memories/read', {
            method: 'POST',
            headers,
            body: JSON.stringify({ sessionId: otherSession.id, name: 'other-rule' })
        })
        expect(otherOwnRes.status).toBe(200)
        expect(((await otherOwnRes.json()) as { memories: Array<{ name: string }> }).memories.map((m) => m.name)).toEqual(['other-rule'])

        const crossRepoRes = await app.request('/cli/tasks/memories/read', {
            method: 'POST',
            headers,
            body: JSON.stringify({ sessionId: otherSession.id, name: 'no-rgba' })
        })
        expect(crossRepoRes.status).toBe(200)
        expect(((await crossRepoRes.json()) as { memories: unknown[] }).memories).toEqual([])
    })
})
