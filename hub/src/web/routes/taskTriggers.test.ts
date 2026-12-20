import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import {
    TaskTriggerListResponseSchema,
    TaskTriggerPollResponseSchema
} from '@hapi/protocol'
import { createPilot } from '../../pilot'
import { Store } from '../../store'
import { TaskTriggerService } from '../../sync/taskTriggerService'
import type { WebAppEnv } from '../middleware/auth'
import { createTaskTriggerRoutes } from './taskTriggers'

function buildHarness(namespace = 'default') {
    const store = new Store(':memory:')
    const pilotUser = store.workspaceUsers.create({ namespace, name: 'kzz', paths: ['/home/kzz'] })
    const regularUser = store.workspaceUsers.create({ namespace, name: 'other', paths: ['/home/other'] })
    const pilot = createPilot(store.workspaceUsers, ['kzz'])
    const tokens = { 'github.com': 'ghp_tok' }

    const service = new TaskTriggerService({
        store,
        pilot,
        readTokens: async () => tokens,
        pickDefaultMachineId: () => 'box-1',
        startTask: async () => ({ outcome: 'task-not-found' }),
        onTaskChanged: () => {},
        listLabeledIssues: async () => ({
            outcome: 'ok',
            value: [
                {
                    number: 7,
                    title: 'Fix flaky build',
                    body: 'Happens on linux.',
                    url: 'https://github.com/ykz9527/dugong/issues/7',
                    author: 'kzz',
                    labels: ['dugong'],
                    createdAt: Date.now() - 5000,
                    updatedAt: Date.now() - 2000
                }
            ]
        }),
        log: () => {}
    })

    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', namespace)
        await next()
    })
    app.route('/api', createTaskTriggerRoutes({
        store,
        pilot,
        readTokens: async () => tokens,
        getService: () => service
    }))

    return { app, store, pilotUser, regularUser }
}

describe('task trigger routes', () => {
    it('blocks non-pilot users and non-default namespaces', async () => {
        const { app, regularUser } = buildHarness()
        const nonPilot = await app.request(`/api/triggers?workspaceUser=${regularUser.id}`)
        expect(nonPilot.status).toBe(403)

        const otherNs = buildHarness('team-b')
        const blockedNs = await otherNs.app.request(`/api/triggers?workspaceUser=${otherNs.pilotUser.id}`)
        expect(blockedNs.status).toBe(403)
    })

    it('validates workdir ownership and repo URL, then creates, polls, toggles, and deletes a trigger', async () => {
        const { app, pilotUser } = buildHarness()

        const badDir = await app.request('/api/triggers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: pilotUser.id,
                kind: 'github_issue_label',
                repoUrl: 'ykz9527/dugong',
                workdir: '/home/other/secret'
            })
        })
        expect(badDir.status).toBe(400)

        const createRes = await app.request('/api/triggers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: pilotUser.id,
                kind: 'github_issue_label',
                repoUrl: 'ykz9527/dugong',
                label: 'dugong',
                workdir: '/home/kzz/dugong'
            })
        })
        expect(createRes.status).toBe(201)
        const { trigger } = await createRes.json() as { trigger: { id: string; name: string; repoUrl: string } }
        expect(trigger.repoUrl).toBe('https://github.com/ykz9527/dugong')
        expect(trigger.name).toBe('ykz9527/dugong · #dugong')

        const pollRes = await app.request(`/api/triggers/${trigger.id}/poll`, { method: 'POST' })
        expect(pollRes.status).toBe(200)
        const polled = TaskTriggerPollResponseSchema.parse(await pollRes.json())
        expect(polled.createdCount).toBe(1)
        expect(polled.events[0].eventKey).toBe('issue:7')

        const listRes = await app.request(`/api/triggers?workspaceUser=${pilotUser.id}`)
        expect(listRes.status).toBe(200)
        const listed = TaskTriggerListResponseSchema.parse(await listRes.json())
        expect(listed.hasGithubToken).toBe(true)
        expect(listed.triggers).toHaveLength(1)
        expect(listed.recentEvents).toHaveLength(1)

        const patchRes = await app.request(`/api/triggers/${trigger.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: false, autoStart: true })
        })
        expect(patchRes.status).toBe(200)
        const patched = await patchRes.json() as { trigger: { enabled: boolean; autoStart: boolean } }
        expect(patched.trigger).toMatchObject({ enabled: false, autoStart: true })

        const delRes = await app.request(`/api/triggers/${trigger.id}`, { method: 'DELETE' })
        expect(delRes.status).toBe(200)
    })
})
