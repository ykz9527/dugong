import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import {
    GardenerDiscoverReposResponseSchema,
    GardenerListResponseSchema,
    GardenerRunResponseSchema,
    GardenerSpawnCardResponseSchema,
    type AuthUser
} from '@hapi/protocol'
import { countIo, type IoCounter } from '@hapi/protocol/testing/operationCount'
import { GardenerService } from '../../gardener/service'
import { createPilot } from '../../pilot'
import { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'
import { createGardenerRoutes } from './gardener'

let activeIo: IoCounter | null = null
const tempDirs: string[] = []
afterEach(() => {
    if (activeIo) {
        activeIo.restore()
        activeIo = null
    }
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

        // Regular workspace user is allowed by default
        expect((await app.request(`/api/gardener?workspaceUser=${regularUser.id}`)).status).toBe(200)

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

    it('discovers workspace repos, marks configured status, and enforces Better Auth member & pilot isolation', async () => {
        const workspace = mkdtempSync(join(tmpdir(), 'dugong-gardener-disc-'))
        tempDirs.push(workspace)
        const repoOne = join(workspace, 'dugong')
        const repoTwo = join(workspace, 'sidecar')
        mkdirSync(join(repoOne, '.git'), { recursive: true })
        writeFileSync(join(repoOne, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:ykz9527/dugong.git\n', 'utf8')
        mkdirSync(join(repoTwo, '.git'), { recursive: true })
        writeFileSync(join(repoTwo, '.git', 'config'), '[core]\n\tbare = false\n', 'utf8')

        const store = new Store(':memory:')
        const pilotUser = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: [workspace] })
        const otherPilot = store.workspaceUsers.create({ namespace: 'default', name: 'lee', paths: ['/home/lee'] })
        const regularUser = store.workspaceUsers.create({ namespace: 'default', name: 'guest', paths: ['/home/guest'] })
        const pilot = createPilot(store.workspaceUsers, ['kzz', 'lee'])

        let currentAuthUser: AuthUser | null = null
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            if (currentAuthUser) {
                c.set('authUser', currentAuthUser)
            }
            await next()
        })
        app.route('/api', createGardenerRoutes({ store, pilot, getService: () => null }))

        // Regular workspace user can discover own repos without pilot flag
        expect((await app.request(`/api/gardener/discover-repos?workspaceUser=${regularUser.id}`)).status).toBe(200)

        // Locked member cannot discover another pilot user's repos
        currentAuthUser = {
            id: 'auth-lee',
            username: 'lee',
            name: 'lee',
            role: 'member',
            pilot: true,
            namespace: 'default',
            workspaceUserId: otherPilot.id,
            mustChangePassword: false
        }
        expect((await app.request(`/api/gardener/discover-repos?workspaceUser=${pilotUser.id}`)).status).toBe(403)

        // Member can discover their own repos (pilotUser)
        currentAuthUser = {
            id: 'auth-kzz',
            username: 'kzz',
            name: 'kzz',
            role: 'member',
            pilot: true,
            namespace: 'default',
            workspaceUserId: pilotUser.id,
            mustChangePassword: false
        }
        const beforeRes = await app.request(`/api/gardener/discover-repos?workspaceUser=${pilotUser.id}`)
        expect(beforeRes.status).toBe(200)
        const beforeBody = GardenerDiscoverReposResponseSchema.parse(await beforeRes.json())
        expect(beforeBody.repos).toEqual([
            {
                workdir: repoOne,
                name: 'dugong',
                repoUrl: 'https://github.com/ykz9527/dugong',
                displaySlug: 'ykz9527/dugong',
                machineId: null,
                configured: false
            },
            {
                workdir: repoTwo,
                name: 'sidecar',
                repoUrl: null,
                displaySlug: null,
                machineId: null,
                configured: false
            }
        ])

        // Enable gardener for repoOne and confirm `configured` flips to true
        const createRes = await app.request('/api/gardener/configs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ workspaceUserId: pilotUser.id, workdir: repoOne })
        })
        expect(createRes.status).toBe(201)

        const afterRes = await app.request(`/api/gardener/discover-repos?workspaceUser=${pilotUser.id}`)
        expect(afterRes.status).toBe(200)
        const afterBody = GardenerDiscoverReposResponseSchema.parse(await afterRes.json())
        expect(afterBody.repos.find((r) => r.workdir === repoOne)?.configured).toBe(true)
        expect(afterBody.repos.find((r) => r.workdir === repoTwo)?.configured).toBe(false)
        store.close()
    })

    it('serves authenticated GUI regression screenshots and blocks cross-user access, path traversal, symlinks, and non-images', async () => {
        const root = mkdtempSync(join(tmpdir(), 'dugong-gardener-shot-'))
        tempDirs.push(root)
        const dataDir = join(root, 'data')
        const allowedShotDir = join(dataDir, 'gardener-gui-reports', 'cfg-1', '100', 'dugong', 'artifacts')
        mkdirSync(allowedShotDir, { recursive: true })
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
        const validShotPath = join(allowedShotDir, 'test-failed-1.png')
        writeFileSync(validShotPath, pngBytes)

        const nonImagePath = join(allowedShotDir, 'results.json')
        writeFileSync(nonImagePath, '{}', 'utf8')

        const secretPath = join(root, 'secret.png')
        writeFileSync(secretPath, pngBytes)
        const traversalSymlinkPath = join(allowedShotDir, 'escape.png')
        symlinkSync(secretPath, traversalSymlinkPath)

        const store = new Store(':memory:')
        const ownerUser = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: [root] })
        const otherPilot = store.workspaceUsers.create({ namespace: 'default', name: 'lee', paths: ['/home/lee'] })
        const nonPilot = store.workspaceUsers.create({ namespace: 'default', name: 'guest', paths: ['/home/guest'] })
        const pilot = createPilot(store.workspaceUsers, ['kzz', 'lee'])

        const cfg = store.gardener.create({
            namespace: 'default',
            workspaceUserId: ownerUser.id,
            name: 'dugong',
            workdir: root,
            spawn: { flavor: 'agy' }
        })
        const report = store.gardener.insertReport({
            configId: cfg.id,
            namespace: 'default',
            workdir: root,
            status: 'ok',
            summary: '1 finding (+1 new, -0 resolved)',
            totalFindings: 1,
            newFindings: 1,
            resolvedFindings: 0,
            checks: [{ check: 'gui_regression', status: 'issues', count: 1, detail: 'dugong: 1 failed' }],
            findings: [{
                key: 'gui_regression:dugong:M02-01.spec.ts:create-task',
                check: 'gui_regression',
                severity: 'error',
                trend: 'new',
                title: 'M02-01.spec.ts: create task',
                detail: 'Expected task row',
                count: 1,
                samples: ['M02-01.spec.ts:40'],
                screenshots: [
                    { label: 'valid', path: validShotPath },
                    { label: 'outside-direct', path: secretPath },
                    { label: 'outside-symlink', path: traversalSymlinkPath },
                    { label: 'non-image', path: nonImagePath }
                ],
                spawnedTaskId: null,
                spawnedSessionId: null
            }]
        })

        let currentAuthUser: AuthUser | null = null
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            if (currentAuthUser) c.set('authUser', currentAuthUser)
            await next()
        })
        app.route('/api', createGardenerRoutes({ store, pilot, dataDir, getService: () => null }))

        // Cross-user member denied (403)
        currentAuthUser = {
            id: 'auth-lee',
            username: 'lee',
            name: 'lee',
            role: 'member',
            pilot: true,
            namespace: 'default',
            workspaceUserId: otherPilot.id,
            mustChangePassword: false
        }
        expect((await app.request(`/api/gardener/reports/${report.id}/screenshots/0/0`)).status).toBe(403)

        // Another non-pilot member is still denied (403) by cross-user ownership isolation
        currentAuthUser = {
            id: 'auth-guest',
            username: 'guest',
            name: 'guest',
            role: 'member',
            pilot: false,
            namespace: 'default',
            workspaceUserId: nonPilot.id,
            mustChangePassword: false
        }
        expect((await app.request(`/api/gardener/reports/${report.id}/screenshots/0/0`)).status).toBe(403)

        // Owner gets valid PNG (200)
        currentAuthUser = {
            id: 'auth-kzz',
            username: 'kzz',
            name: 'kzz',
            role: 'member',
            pilot: true,
            namespace: 'default',
            workspaceUserId: ownerUser.id,
            mustChangePassword: false
        }
        const okRes = await app.request(`/api/gardener/reports/${report.id}/screenshots/0/0`)
        expect(okRes.status).toBe(200)
        expect(okRes.headers.get('content-type')).toBe('image/png')
        expect(okRes.headers.get('x-content-type-options')).toBe('nosniff')
        expect(Buffer.from(await okRes.arrayBuffer())).toEqual(pngBytes)

        // Path outside allowed report dir blocked (403)
        expect((await app.request(`/api/gardener/reports/${report.id}/screenshots/0/1`)).status).toBe(403)
        // Symlink escaping allowed report dir blocked (403)
        expect((await app.request(`/api/gardener/reports/${report.id}/screenshots/0/2`)).status).toBe(403)
        // Non-image file blocked (403)
        expect((await app.request(`/api/gardener/reports/${report.id}/screenshots/0/3`)).status).toBe(403)
        // Out of bounds index (404)
        expect((await app.request(`/api/gardener/reports/${report.id}/screenshots/0/9`)).status).toBe(404)

        store.close()
    })

    it('handles missing files, broken symlinks, directories, and missing report roots asynchronously with bounded fs I/O', async () => {
        const root = mkdtempSync(join(tmpdir(), 'dugong-gardener-shot-edge-'))
        tempDirs.push(root)
        const dataDir = join(root, 'data')
        const allowedShotDir = join(dataDir, 'gardener-gui-reports', 'cfg-1', '100')
        mkdirSync(allowedShotDir, { recursive: true })

        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
        const validShotPath = join(allowedShotDir, 'ok.png')
        writeFileSync(validShotPath, pngBytes)

        const missingPath = join(allowedShotDir, 'missing.png')
        const brokenSymlinkPath = join(allowedShotDir, 'broken.png')
        symlinkSync(join(root, 'does-not-exist.png'), brokenSymlinkPath)

        const dirNamedPng = join(allowedShotDir, 'folder.png')
        mkdirSync(dirNamedPng)

        const outsideExistingPath = join(root, 'outside.png')
        writeFileSync(outsideExistingPath, pngBytes)

        const store = new Store(':memory:')
        const ownerUser = store.workspaceUsers.create({ namespace: 'default', name: 'owner', paths: [root] })
        const pilot = createPilot(store.workspaceUsers, ['owner'])
        const cfg = store.gardener.create({
            namespace: 'default',
            workspaceUserId: ownerUser.id,
            name: 'dugong',
            workdir: root,
            spawn: { flavor: 'agy' }
        })
        const report = store.gardener.insertReport({
            configId: cfg.id,
            namespace: 'default',
            workdir: root,
            status: 'ok',
            summary: 'edge cases',
            totalFindings: 1,
            newFindings: 1,
            resolvedFindings: 0,
            checks: [{ check: 'gui_regression', status: 'issues', count: 1, detail: 'edge cases' }],
            findings: [{
                key: 'gui_regression:edge',
                check: 'gui_regression',
                severity: 'error',
                trend: 'new',
                title: 'edge',
                detail: 'edge',
                count: 1,
                samples: [],
                screenshots: [
                    { label: 'valid', path: validShotPath },
                    { label: 'missing', path: missingPath },
                    { label: 'broken-symlink', path: brokenSymlinkPath },
                    { label: 'dir-png', path: dirNamedPng },
                    { label: 'outside', path: outsideExistingPath }
                ],
                spawnedTaskId: null,
                spawnedSessionId: null
            }]
        })

        const makeApp = (appDataDir: string) => {
            const app = new Hono<WebAppEnv>()
            app.use('*', async (c, next) => {
                c.set('namespace', 'default')
                await next()
            })
            app.route('/api', createGardenerRoutes({ store, pilot, dataDir: appDataDir, getService: () => null }))
            return app
        }

        const app = makeApp(dataDir)
        activeIo = countIo()
        const before = activeIo.read()
        const validRes = await app.request(`/api/gardener/reports/${report.id}/screenshots/0/0`)
        const ioDelta = activeIo.delta(before)
        expect(validRes.status).toBe(200)
        // 2 realpath + 1 stat + 1 readFile = 4 bounded async fs operations.
        expect(ioDelta.fs).toBeLessThanOrEqual(4)

        expect((await app.request(`/api/gardener/reports/${report.id}/screenshots/0/1`)).status).toBe(404)
        expect((await app.request(`/api/gardener/reports/${report.id}/screenshots/0/2`)).status).toBe(404)
        expect((await app.request(`/api/gardener/reports/${report.id}/screenshots/0/3`)).status).toBe(404)

        // When report base directory does not exist yet, an existing outside file still yields 403.
        const emptyDataDir = join(root, 'empty-data')
        mkdirSync(emptyDataDir)
        const emptyApp = makeApp(emptyDataDir)
        expect((await emptyApp.request(`/api/gardener/reports/${report.id}/screenshots/0/4`)).status).toBe(403)
        expect((await emptyApp.request(`/api/gardener/reports/${report.id}/screenshots/0/1`)).status).toBe(404)

        store.close()
    })
})
