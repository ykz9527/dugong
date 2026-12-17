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
    it('stores progress for a pilot task, broadcasts task-updated, and rejects non-pilot or unattached sessions', async () => {
        const store = new Store(':memory:')
        store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        store.workspaceUsers.create({ namespace: 'default', name: 'other', paths: ['/home/other'] })

        const pilotSession = store.sessions.getOrCreateSession('s-pilot', { path: '/home/kzz/dugong' }, {}, 'default')
        const pilotTask = store.tasks.create({
            namespace: 'default',
            title: 'Pilot card',
            prompt: 'Do work',
            workdir: '/home/kzz/dugong',
            spawn: { flavor: 'codex' }
        })
        store.tasks.startRun({ taskId: pilotTask.id, namespace: 'default', origin: 'user', sessionId: pilotSession.id, column: 'running' })

        const otherSession = store.sessions.getOrCreateSession('s-other', { path: '/home/other/app' }, {}, 'default')
        const otherTask = store.tasks.create({
            namespace: 'default',
            title: 'Other card',
            prompt: 'Do work',
            workdir: '/home/other/app',
            spawn: { flavor: 'codex' }
        })
        store.tasks.startRun({ taskId: otherTask.id, namespace: 'default', origin: 'user', sessionId: otherSession.id, column: 'running' })

        const published: SyncEvent[] = []
        const app = makeApp(store, ['kzz'], published)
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

        const nonPilotRes = await app.request('/cli/tasks/progress', {
            method: 'POST',
            headers,
            body: JSON.stringify({ sessionId: otherSession.id, text: 'Reproducing' })
        })
        expect(nonPilotRes.status).toBe(403)
    })
})
