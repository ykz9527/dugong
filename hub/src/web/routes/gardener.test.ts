import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import {
    GardenerListResponseSchema,
    GardenerRunResponseSchema,
    GardenerSpawnCardResponseSchema
} from '@hapi/protocol'
import { GardenerService } from '../../gardener/service'
import { createPilot } from '../../pilot'
import { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'
import { createGardenerRoutes } from './gardener'

const tempDirs: string[] = []
afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
})

describe('gardener routes', () => {
    it('enforces pilot scope and workdir ownership, then creates, scans, spawns a cleanup card, and deletes', async () => {
        const root = mkdtempSync(join(tmpdir(), 'dugong-gardener-routes-'))
        tempDirs.push(root)
        writeFileSync(join(root, 'README.md'), 'Broken [link](nope.md)\n', 'utf8')

        const store = new Store(':memory:')
        const pilotUser = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: [root] })
        const regularUser = store.workspaceUsers.create({ namespace: 'default', name: 'other', paths: ['/home/other'] })
        const pilot = createPilot(store.workspaceUsers, ['kzz'])
        const service = new GardenerService({
            store,
            pilot,
            pickDefaultMachineId: () => 'box-1',
            onTaskChanged: () => {}
        })

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createGardenerRoutes({ store, pilot, getService: () => service }))

        expect((await app.request(`/api/gardener?workspaceUser=${regularUser.id}`)).status).toBe(403)

        const outsideRes = await app.request('/api/gardener/configs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ workspaceUserId: pilotUser.id, workdir: '/home/other/repo' })
        })
        expect(outsideRes.status).toBe(400)

        const createRes = await app.request('/api/gardener/configs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ workspaceUserId: pilotUser.id, workdir: root, cadenceDays: 7 })
        })
        expect(createRes.status).toBe(201)
        const { config } = await createRes.json() as { config: { id: string } }

        const runRes = await app.request(`/api/gardener/configs/${config.id}/run`, { method: 'POST' })
        expect(runRes.status).toBe(200)
        const runBody = GardenerRunResponseSchema.parse(await runRes.json())
        expect(runBody.report.totalFindings).toBe(1)

        const spawnRes = await app.request(`/api/gardener/reports/${runBody.report.id}/spawn-card`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ findingKey: 'docs:broken-links' })
        })
        expect(spawnRes.status).toBe(201)
        const spawnBody = GardenerSpawnCardResponseSchema.parse(await spawnRes.json())
        expect(spawnBody.task.column).toBe('backlog')
        expect(spawnBody.report.findings[0].spawnedTaskId).toBe(spawnBody.task.id)

        const listRes = await app.request(`/api/gardener?workspaceUser=${pilotUser.id}`)
        expect(listRes.status).toBe(200)
        const listed = GardenerListResponseSchema.parse(await listRes.json())
        expect(listed.configs).toHaveLength(1)
        expect(listed.reports).toHaveLength(1)

        const delRes = await app.request(`/api/gardener/configs/${config.id}`, { method: 'DELETE' })
        expect(delRes.status).toBe(200)
        store.close()
    })
})
