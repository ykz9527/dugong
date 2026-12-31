import { beforeAll, describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { createConfiguration, getConfiguration } from '../../configuration'
import { createPilot } from '../../pilot'
import { Store } from '../../store'
import type { SyncEvent } from '../../sync/syncEngine'
import type { CliEnv } from './cli'
import { createCliTaskProgressRoutes } from './cliTaskProgress'

beforeAll(async () => {
    const config = await createConfiguration()
    if (!config.cliApiToken) {
        config._setCliApiToken('test-cli-token', 'env', false)
    }
})

function makeApp(store: Store, pilotUsers: string[], published: SyncEvent[]) {
    const app = new Hono<CliEnv>()
    app.route('/cli', createCliTaskProgressRoutes({
        store,
        pilot: createPilot(store.workspaceUsers, pilotUsers),
        publish: (event) => published.push(event)
    }))
    return app
}

describe('CLI task progress route', () => {
    it('stores progress for any active user task, broadcasts task-updated, and rejects unattached sessions', async () => {
        const store = new Store(':memory:')
        store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/workspace/kzz'] })
        store.workspaceUsers.create({ namespace: 'default', name: 'other', paths: ['/workspace/other'] })

        const pilotSession = store.sessions.getOrCreateSession('s-pilot', { path: '/workspace/kzz/dugong' }, {}, 'default')
        const pilotTask = store.tasks.create({
            namespace: 'default',
            title: 'First card',
            prompt: 'Do work',
            workdir: '/workspace/kzz/dugong',
            spawn: { flavor: 'codex' }
        })
        store.tasks.startRun({ taskId: pilotTask.id, namespace: 'default', origin: 'user', sessionId: pilotSession.id, column: 'running' })

        const otherSession = store.sessions.getOrCreateSession('s-other', { path: '/workspace/other/demo-app' }, {}, 'default')
        const otherTask = store.tasks.create({
            namespace: 'default',
            title: 'Other card',
            prompt: 'Do work',
            workdir: '/workspace/other/demo-app',
            spawn: { flavor: 'codex' }
        })
        store.tasks.startRun({ taskId: otherTask.id, namespace: 'default', origin: 'user', sessionId: otherSession.id, column: 'running' })

        const published: SyncEvent[] = []
        const app = makeApp(store, [], published)
        const headers = {
            Authorization: `Bearer ${getConfiguration().cliApiToken}`,
            'Content-Type': 'application/json'
        }

        const okRes = await app.request('/cli/tasks/progress', {
            method: 'POST',
            headers,
            body: JSON.stringify({ sessionId: pilotSession.id, text: 'Writing unit tests', percent: 60 })
        })
        expect(okRes.status).toBe(200)
        const okBody = await okRes.json() as { progress: { text: string; percent?: number; updatedAt: number } }
        expect(okBody.progress.text).toBe('Writing unit tests')
        expect(okBody.progress.percent).toBe(60)
        expect(typeof okBody.progress.updatedAt).toBe('number')

        const stored = store.tasks.get(pilotTask.id)
        expect(stored?.progress).toEqual(okBody.progress)
        expect(published).toHaveLength(1)
        expect(published[0].type).toBe('task-updated')

        const badPercentRes = await app.request('/cli/tasks/progress', {
            method: 'POST',
            headers,
            body: JSON.stringify({ sessionId: pilotSession.id, text: 'Out of range', percent: 150 })
        })
        expect(badPercentRes.status).toBe(400)

        const unattachedRes = await app.request('/cli/tasks/progress', {
            method: 'POST',
            headers,
            body: JSON.stringify({ sessionId: 'no-such-session', text: 'Reproducing' })
        })
        expect(unattachedRes.status).toBe(404)

        // Regular member task can also report semantic progress
        const otherRes = await app.request('/cli/tasks/progress', {
            method: 'POST',
            headers,
            body: JSON.stringify({ sessionId: otherSession.id, text: 'Reproducing' })
        })
        expect(otherRes.status).toBe(200)
        expect(store.tasks.get(otherTask.id)?.progress).toMatchObject({ text: 'Reproducing' })
    })
})
