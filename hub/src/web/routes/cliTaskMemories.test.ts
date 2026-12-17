import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { assistantRepoKey } from '@hapi/protocol'
import { createPilot } from '../../pilot'
import { Store } from '../../store'
import type { CliEnv } from './cli'
import { createCliTaskMemoryRoutes } from './cliTaskMemories'

function makeApp(store: Store, pilotUsers: string[]) {
    const app = new Hono<CliEnv>()
    app.route('/cli', createCliTaskMemoryRoutes({
        store,
        pilot: createPilot(store.workspaceUsers, pilotUsers)
    }))
    return app
}

describe('CLI task memory read route', () => {
    it('reads only repo and task memories for the session\'s own pilot task', async () => {
        const prevToken = process.env.CLI_API_TOKEN
        process.env.CLI_API_TOKEN = 'test-cli-token'
        try {
            const store = new Store(':memory:')
            const pilotUser = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
            store.workspaceUsers.create({ namespace: 'default', name: 'other', paths: ['/home/other'] })

            const pilotSession = store.sessions.getOrCreateSession('s-pilot', { path: '/home/kzz/dugong' }, {}, 'default')
            const pilotTask = store.tasks.create({
                namespace: 'default',
                title: 'Pilot card',
                prompt: 'Do work',
                workdir: '/home/kzz/dugong',
                spawn: { flavor: 'claude' }
            })
            store.tasks.startRun({ taskId: pilotTask.id, namespace: 'default', origin: 'user', sessionId: pilotSession.id, column: 'running' })

            const otherSession = store.sessions.getOrCreateSession('s-other', { path: '/home/other/app' }, {}, 'default')
            const otherTask = store.tasks.create({
                namespace: 'default',
                title: 'Other card',
                prompt: 'Do work',
                workdir: '/home/other/app',
                spawn: { flavor: 'claude' }
            })
            store.tasks.startRun({ taskId: otherTask.id, namespace: 'default', origin: 'user', sessionId: otherSession.id, column: 'running' })

            store.assistant.createMemory({
                namespace: 'default',
                workspaceUserId: pilotUser.id,
                scope: 'repo',
                scopeRef: assistantRepoKey('/home/kzz/dugong'),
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

            const app = makeApp(store, ['kzz'])
            const headers = {
                Authorization: 'Bearer test-cli-token',
                'Content-Type': 'application/json'
            }

            // Valid pilot lookup returns full body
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

            // Non-pilot task gets 403
            const nonPilotRes = await app.request('/cli/tasks/memories/read', {
                method: 'POST',
                headers,
                body: JSON.stringify({ sessionId: otherSession.id, name: 'no-rgba' })
            })
            expect(nonPilotRes.status).toBe(403)
        } finally {
            if (prevToken === undefined) delete process.env.CLI_API_TOKEN
            else process.env.CLI_API_TOKEN = prevToken
        }
    })
})
