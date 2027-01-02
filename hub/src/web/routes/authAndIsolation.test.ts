import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { SignJWT } from 'jose'
import { createConfiguration, getConfiguration, resetConfigurationForTests } from '../../configuration'
import { DugongAuth } from '../../auth'
import { createPilot } from '../../pilot'
import { SSEManager } from '../../sse/sseManager'
import { Store } from '../../store'
import { VisibilityTracker } from '../../visibility/visibilityTracker'
import { isSessionVisibleToUser } from '../middleware/authz'
import { createWebApp } from '../server'

const tempDirs: string[] = []
let sharedHomeDir: string | null = null
const originalDugongHome = process.env.DUGONG_HOME
const originalDbPath = process.env.DB_PATH
const originalCliApiToken = process.env.CLI_API_TOKEN

async function setupHarness() {
    if (!sharedHomeDir) {
        sharedHomeDir = mkdtempSync(join(tmpdir(), 'dugong-auth-routes-home-'))
        tempDirs.push(sharedHomeDir)
        process.env.DUGONG_HOME = sharedHomeDir
        delete process.env.DB_PATH
        process.env.CLI_API_TOKEN = process.env.CLI_API_TOKEN || 'test-shared-cli-token-123456'
        await createConfiguration()
    }
    const config = getConfiguration()
    expect(config.dbPath).toBe(join(sharedHomeDir, 'dugong.db'))
    const cliApiToken = config.cliApiToken
    const dir = mkdtempSync(join(tmpdir(), 'dugong-auth-routes-test-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'dugong.db')
    // Ensure config.dbPath exists in this test's isolated temp home for `/api/storage/sqlite` stat check
    const ensureDb = new Store(config.dbPath)
    ensureDb.close()

    const store = new Store(dbPath)
    const jwtSecret = randomBytes(32)
    const dugongAuth = new DugongAuth({ store, jwtSecret, baseURL: 'http://localhost:3006' })

    const kzzWs = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
    const leeWs = store.workspaceUsers.create({ namespace: 'default', name: 'lee', paths: ['/home/lee'] })
    await dugongAuth.initialize({ bugAdmins: ['kzz'], pilotUsers: ['kzz'] })

    const pilot = createPilot(store.workspaceUsers, ['kzz'], (userId) => dugongAuth.isPilotUser(userId))
    const visibility = new VisibilityTracker()
    const sseManager = new SSEManager(0, visibility)

    const app = await createWebApp({
        getSyncEngine: () => null,
        getTaskOrchestrator: () => null,
        getTaskReview: () => null,
        getTaskWorktree: () => null,
        getSseManager: () => sseManager,
        getVisibilityTracker: () => visibility,
        jwtSecret,
        dugongAuth,
        store,
        vapidPublicKey: 'test-vapid',
        embeddedAssetMap: null,
        pilot
    })

    // Activate kzz as admin via bootstrap
    const bootRes = await app.request('/api/auth/bootstrap/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            accessToken: cliApiToken,
            claimUserId: kzzWs.id,
            username: 'kzz',
            password: 'AdminPassword123'
        })
    })
    expect(bootRes.status).toBe(201)
    const adminAuth = await bootRes.json() as { token: string; user: { id: string; role: string } }

    // Admin sets initial password for migrated member `lee`
    const resetRes = await app.request(`/api/admin/users/${leeWs.id}/reset-password`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${adminAuth.token}`
        },
        body: JSON.stringify({ password: 'MemberPassword123', mustChangePassword: false })
    })
    expect(resetRes.status).toBe(200)

    const memberLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'lee', password: 'MemberPassword123' })
    })
    expect(memberLogin.status).toBe(200)
    const memberAuth = await memberLogin.json() as { token: string; user: { id: string; role: string } }

    return { app, store, jwtSecret, dugongAuth, sseManager, kzzWs, leeWs, cliApiToken, adminToken: adminAuth.token, memberToken: memberAuth.token }
}

afterAll(() => {
    if (originalDugongHome === undefined) delete process.env.DUGONG_HOME
    else process.env.DUGONG_HOME = originalDugongHome
    if (originalDbPath === undefined) delete process.env.DB_PATH
    else process.env.DB_PATH = originalDbPath
    if (originalCliApiToken === undefined) delete process.env.CLI_API_TOKEN
    else process.env.CLI_API_TOKEN = originalCliApiToken
    resetConfigurationForTests()
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('Auth routes, admin RBAC, and strict member isolation', () => {
    it('blocks legacy CLI_API_TOKEN login and HS256 JWTs per-namespace once password auth is active', async () => {
        const { app, jwtSecret, store, dugongAuth, cliApiToken, kzzWs } = await setupHarness()

        const statusRes = await app.request('/api/auth/status')
        expect(statusRes.status).toBe(200)
        expect((await statusRes.json() as { mode: string }).mode).toBe('password')
        expect(dugongAuth.hasActivatedUsers('default')).toBe(true)
        expect(dugongAuth.hasActivatedUsers('team-b')).toBe(false)

        // Shared token web login is rejected in the activated namespace (`default`)
        const legacyLogin = await app.request('/api/auth', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ accessToken: cliApiToken })
        })
        expect(legacyLogin.status).toBe(403)

        // Legacy HS256 JWT is rejected by middleware for the activated namespace (`default`)
        const forgedJwt = await new SignJWT({ uid: 1, ns: 'default' })
            .setProtectedHeader({ alg: 'HS256' })
            .setIssuedAt()
            .setExpirationTime('1h')
            .sign(jwtSecret)
        const protectedRes = await app.request('/api/tasks', {
            headers: { authorization: `Bearer ${forgedJwt}` }
        })
        expect(protectedRes.status).toBe(401)

        // Other namespaces without activated password accounts remain unaffected
        const tenantLogin = await app.request('/api/auth', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ accessToken: `${cliApiToken}:team-b` })
        })
        expect(tenantLogin.status).toBe(200)
        const tenantPayload = await tenantLogin.json() as { token: string }
        const tenantTasksRes = await app.request('/api/tasks', {
            headers: { authorization: `Bearer ${tenantPayload.token}` }
        })
        expect(tenantTasksRes.status).toBe(200)

        // Admins are still strictly confined to their own namespace for session visibility
        const adminUser = dugongAuth.getUserById(kzzWs.id)!
        expect(isSessionVisibleToUser(
            { id: 's-other-ns', namespace: 'team-b', active: true, metadata: null } as unknown as import('../../sync/syncEngine').Session,
            adminUser,
            store
        )).toBe(false)

        store.close()
    })

    it('restricts admin-only endpoints to admin role and rejects members with 403', async () => {
        const { app, store, adminToken, memberToken } = await setupHarness()

        const adminOnlyChecks: Array<{ method: string; path: string; body?: unknown }> = [
            { method: 'GET', path: '/api/admin/users' },
            { method: 'GET', path: '/api/git-host/tokens' },
            { method: 'GET', path: '/api/storage/sqlite' },
            { method: 'GET', path: '/api/usage/summary' },
            { method: 'GET', path: '/api/usage/quotas' },
            { method: 'PUT', path: '/api/usage/muted-sign-ins', body: { keys: ['machine-1:claude'], muted: true } },
            { method: 'GET', path: '/api/voice/transcription/credentials' },
            { method: 'PUT', path: '/api/hub-settings', body: { sessionSummaryInChat: true } },
            { method: 'GET', path: '/api/machines/worktrees' },
            { method: 'GET', path: '/api/bug-reports/deploys' }
        ]

        for (const check of adminOnlyChecks) {
            const memberRes = await app.request(check.path, {
                method: check.method,
                headers: {
                    authorization: `Bearer ${memberToken}`,
                    ...(check.body ? { 'content-type': 'application/json' } : {})
                },
                ...(check.body ? { body: JSON.stringify(check.body) } : {})
            })
            expect(memberRes.status).toBe(403)

            const adminRes = await app.request(check.path, {
                method: check.method,
                headers: {
                    authorization: `Bearer ${adminToken}`,
                    ...(check.body ? { 'content-type': 'application/json' } : {})
                },
                ...(check.body ? { body: JSON.stringify(check.body) } : {})
            })
            expect(adminRes.status).toBe(200)
        }

        store.close()
    })

    it('strictly isolates workspace users, tasks, assistant memories, push targets, and bug reports for members', async () => {
        const { app, store, sseManager, kzzWs, leeWs, adminToken, memberToken } = await setupHarness()

        // Seed kzz & lee tasks and assistant memories
        const kzzTask = store.tasks.create({
            namespace: 'default',
            title: 'Kzz private task',
            prompt: 'do kzz work',
            workdir: '/home/kzz/secret-repo',
            spawn: { flavor: 'codex' }
        })
        const leeTask = store.tasks.create({
            namespace: 'default',
            title: 'Lee task',
            prompt: 'do lee work',
            workdir: '/home/lee/my-repo',
            spawn: { flavor: 'codex' }
        })
        const kzzMem = store.assistant.createMemory({
            namespace: 'default',
            workspaceUserId: kzzWs.id,
            scope: 'user',
            scopeRef: kzzWs.id,
            name: 'kzz-note',
            description: 'private',
            type: 'user',
            body: 'secret memory',
            author: 'human',
            source: null
        })

        // 1. GET /api/workspace-users returns only self for member, all for admin
        const memberWsRes = await app.request('/api/workspace-users', {
            headers: { authorization: `Bearer ${memberToken}` }
        })
        const memberWsJson = await memberWsRes.json() as { workspaceUsers: Array<{ id: string }> }
        expect(memberWsJson.workspaceUsers.map((u) => u.id)).toEqual([leeWs.id])

        const adminWsRes = await app.request('/api/workspace-users', {
            headers: { authorization: `Bearer ${adminToken}` }
        })
        const adminWsJson = await adminWsRes.json() as { workspaceUsers: Array<{ id: string }> }
        expect(adminWsJson.workspaceUsers.map((u) => u.id).sort()).toEqual([kzzWs.id, leeWs.id].sort())

        // 2. Spoofed ?workspaceUser=<kzz> on GET /api/tasks still returns only lee's tasks
        const memberTasksRes = await app.request(`/api/tasks?workspaceUser=${kzzWs.id}`, {
            headers: { authorization: `Bearer ${memberToken}` }
        })
        const memberTasksJson = await memberTasksRes.json() as { tasks: Array<{ id: string }> }
        expect(memberTasksJson.tasks.map((t) => t.id)).toEqual([leeTask.id])

        // 3. Direct access to kzz's task is 403; creating a task in kzz's workdir is 403
        const kzzTaskRes = await app.request(`/api/tasks/${kzzTask.id}`, {
            headers: { authorization: `Bearer ${memberToken}` }
        })
        expect(kzzTaskRes.status).toBe(403)

        const badCreateRes = await app.request('/api/tasks', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({
                title: 'sneaky',
                prompt: 'sneaky',
                workdir: '/home/kzz/other',
                spawn: { flavor: 'codex' }
            })
        })
        expect(badCreateRes.status).toBe(403)

        // 4. Member cannot read or modify kzz's assistant memories
        const kzzMemListRes = await app.request(`/api/assistant/memories?workspaceUser=${kzzWs.id}`, {
            headers: { authorization: `Bearer ${memberToken}` }
        })
        expect(kzzMemListRes.status).toBe(403)

        const kzzMemPatchRes = await app.request(`/api/assistant/memories/${kzzMem.id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({ body: 'hijacked' })
        })
        expect(kzzMemPatchRes.status).toBe(403)

        // 4b. Non-pilot member can access own goals/gardener/trust/triggers, while cross-member access stays 403
        for (const ownPath of [
            `/api/goals?workspaceUser=${leeWs.id}`,
            `/api/gardener?workspaceUser=${leeWs.id}`,
            `/api/trust/summary?workspaceUser=${leeWs.id}`,
            `/api/triggers?workspaceUser=${leeWs.id}`
        ]) {
            const ownRes = await app.request(ownPath, { headers: { authorization: `Bearer ${memberToken}` } })
            expect(ownRes.status).toBe(200)
        }
        for (const foreignPath of [
            `/api/goals?workspaceUser=${kzzWs.id}`,
            `/api/gardener?workspaceUser=${kzzWs.id}`,
            `/api/trust/summary?workspaceUser=${kzzWs.id}`,
            `/api/triggers?workspaceUser=${kzzWs.id}`
        ]) {
            const foreignRes = await app.request(foreignPath, { headers: { authorization: `Bearer ${memberToken}` } })
            expect(foreignRes.status).toBe(403)
        }

        // 5. Push subscription cannot spoof kzz's workspaceUserId
        const pushRes = await app.request('/api/push/subscribe', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({
                endpoint: 'https://push.example/lee-device',
                keys: { p256dh: 'p256', auth: 'auth' },
                workspaceUserId: kzzWs.id
            })
        })
        expect(pushRes.status).toBe(200)
        const subs = store.push.getPushSubscriptionsByNamespace('default')
        expect(subs[0]?.workspaceUserId).toBe(leeWs.id)

        // 6. SSE isolation: member receives own assistant event, NOT kzz's, and disconnects on revoke
        const receivedByLee: Array<{ type: string }> = []
        let leeClosed = false
        sseManager.subscribe({
            id: 'lee-sub',
            namespace: 'default',
            all: true,
            authUserId: leeWs.id,
            workspaceUserId: leeWs.id,
            canReceiveEvent: (event) => !('workspaceUserId' in event) || event.workspaceUserId === leeWs.id,
            send: (event) => { receivedByLee.push({ type: event.type }) },
            sendHeartbeat: () => {},
            close: () => { leeClosed = true }
        })
        sseManager.broadcast({ type: 'assistant-memory-updated', namespace: 'default', workspaceUserId: kzzWs.id, memoryId: 'm1' })
        sseManager.broadcast({ type: 'assistant-memory-updated', namespace: 'default', workspaceUserId: leeWs.id, memoryId: 'm2' })
        expect(receivedByLee).toHaveLength(1)

        // 7. Revoking member sessions invalidates token and closes SSE stream immediately
        const revokeRes = await app.request(`/api/admin/users/${leeWs.id}/revoke-sessions`, {
            method: 'POST',
            headers: { authorization: `Bearer ${adminToken}` }
        })
        expect(revokeRes.status).toBe(200)
        expect(leeClosed).toBe(true)
        const afterRevoke = await app.request('/api/auth/me', {
            headers: { authorization: `Bearer ${memberToken}` }
        })
        expect(afterRevoke.status).toBe(401)

        store.close()
    })

    it('allows members to freely edit their own multiple workspace paths while blocking rename and cross-user changes', async () => {
        const { app, store, kzzWs, leeWs, memberToken } = await setupHarness()

        const expTask = store.tasks.create({
            namespace: 'default',
            title: 'Experiment task',
            prompt: 'run exp',
            workdir: '/data/exp/proj',
            spawn: { flavor: 'codex' }
        })

        // Initially outside lee's bound directories -> 403
        const beforeRes = await app.request(`/api/tasks/${expTask.id}`, {
            headers: { authorization: `Bearer ${memberToken}` }
        })
        expect(beforeRes.status).toBe(403)

        // Member updates own paths to multiple directories (including overlapping/shared paths, no mutual exclusion)
        const patchOwnRes = await app.request(`/api/workspace-users/${leeWs.id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({ paths: ['/home/lee', '/home/kzz/shared', '/data/exp'] })
        })
        expect(patchOwnRes.status).toBe(200)
        const patchOwnJson = await patchOwnRes.json() as { workspaceUser: { id: string; paths: string[] } }
        expect(patchOwnJson.workspaceUser.id).toBe(leeWs.id)
        expect(patchOwnJson.workspaceUser.paths).toEqual(['/home/lee', '/home/kzz/shared', '/data/exp'])

        // Member can now access tasks under the newly bound directory
        const afterAddRes = await app.request(`/api/tasks/${expTask.id}`, {
            headers: { authorization: `Bearer ${memberToken}` }
        })
        expect(afterAddRes.status).toBe(200)

        // Member still cannot rename self, edit other users, create, or delete workspace users
        const renameSelfRes = await app.request(`/api/workspace-users/${leeWs.id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({ name: 'lee-renamed' })
        })
        expect(renameSelfRes.status).toBe(403)

        const editOtherRes = await app.request(`/api/workspace-users/${kzzWs.id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({ paths: ['/tmp'] })
        })
        expect(editOtherRes.status).toBe(403)

        const createRes = await app.request('/api/workspace-users', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({ name: 'newbie', paths: ['/tmp/newbie'] })
        })
        expect(createRes.status).toBe(403)

        const deleteRes = await app.request(`/api/workspace-users/${leeWs.id}`, {
            method: 'DELETE',
            headers: { authorization: `Bearer ${memberToken}` }
        })
        expect(deleteRes.status).toBe(403)

        // Member still cannot bind filesystem root, traversal segments, blanks, or relative paths
        for (const badPath of ['/', '/home/..', '/a/b/../..', '/home/lee/../kzz', '', '   ', 'relative/dir']) {
            const badPathRes = await app.request(`/api/workspace-users/${leeWs.id}`, {
                method: 'PATCH',
                headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
                body: JSON.stringify({ paths: [badPath] })
            })
            expect(badPathRes.status).toBe(400)
        }

        // Member can remove the extra directory again, revoking task visibility
        const removePathRes = await app.request(`/api/workspace-users/${leeWs.id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({ paths: ['/home/lee'] })
        })
        expect(removePathRes.status).toBe(200)

        const afterRemoveRes = await app.request(`/api/tasks/${expTask.id}`, {
            headers: { authorization: `Bearer ${memberToken}` }
        })
        expect(afterRemoveRes.status).toBe(403)

        store.close()
    })

    it('bounds member machine directory listing to workspaceRoots and fails closed to assigned paths when workspaceRoots is empty', async () => {
        const { store, jwtSecret, dugongAuth, sseManager, cliApiToken, memberToken } = await setupHarness()
        const visibility = new VisibilityTracker()
        const pilot = createPilot(store.workspaceUsers, ['kzz'], (userId) => dugongAuth.isPilotUser(userId))

        const machinesById = new Map<string, {
            id: string
            namespace: string
            active: boolean
            activeAt: number
            metadata: { workspaceRoots?: string[] } | null
        }>([
            ['m-fenced', { id: 'm-fenced', namespace: 'default', active: true, activeAt: Date.now(), metadata: { workspaceRoots: ['/srv/work'] } }],
            ['m-empty', { id: 'm-empty', namespace: 'default', active: true, activeAt: Date.now(), metadata: { workspaceRoots: [] } }]
        ])

        const fakeEngine = {
            getMachine: (id: string) => machinesById.get(id) ?? null,
            listMachineDirectory: async (_id: string, path: string) => ({ success: true, path, entries: [] })
        } as unknown as import('../../sync/syncEngine').SyncEngine

        const appWithMachines = await createWebApp({
            getSyncEngine: () => fakeEngine,
            getTaskOrchestrator: () => null,
            getTaskReview: () => null,
            getTaskWorktree: () => null,
            getSseManager: () => sseManager,
            getVisibilityTracker: () => visibility,
            jwtSecret,
            dugongAuth,
            store,
            vapidPublicKey: 'test-vapid',
            embeddedAssetMap: null,
            pilot
        })
        expect(cliApiToken.length).toBeGreaterThan(0)

        // Machine with workspaceRoots: member can browse inside workspaceRoots, blocked outside
        const fencedOk = await appWithMachines.request('/api/machines/m-fenced/list-directory', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({ path: '/srv/work/project' })
        })
        expect(fencedOk.status).toBe(200)

        const fencedDenied = await appWithMachines.request('/api/machines/m-fenced/list-directory', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({ path: '/etc' })
        })
        expect(fencedDenied.status).toBe(403)

        // Machine with empty workspaceRoots: fails closed to member's own assigned paths
        const emptyOwnOk = await appWithMachines.request('/api/machines/m-empty/list-directory', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({ path: '/home/lee/sub' })
        })
        expect(emptyOwnOk.status).toBe(200)

        const emptySysDenied = await appWithMachines.request('/api/machines/m-empty/list-directory', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({ path: '/etc' })
        })
        expect(emptySysDenied.status).toBe(403)

        const emptyOtherDenied = await appWithMachines.request('/api/machines/m-empty/list-directory', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({ path: '/home/kzz' })
        })
        expect(emptyOtherDenied.status).toBe(403)

        // When all registered machines declare workspaceRoots, member self-bind is bounded by those roots
        const fencedOnlyEngine = {
            getMachine: (id: string) => (id === 'm-fenced' ? machinesById.get('m-fenced') ?? null : null),
            getMachinesByNamespace: () => [machinesById.get('m-fenced')!],
            listMachineDirectory: async (_id: string, path: string) => ({ success: true, path, entries: [] })
        } as unknown as import('../../sync/syncEngine').SyncEngine

        const appFencedOnly = await createWebApp({
            getSyncEngine: () => fencedOnlyEngine,
            getTaskOrchestrator: () => null,
            getTaskReview: () => null,
            getTaskWorktree: () => null,
            getSseManager: () => sseManager,
            getVisibilityTracker: () => visibility,
            jwtSecret,
            dugongAuth,
            store,
            vapidPublicKey: 'test-vapid',
            embeddedAssetMap: null,
            pilot
        })

        const leeId = store.workspaceUsers.list('default').find((u) => u.name === 'lee')!.id
        // Keeping existing path + adding path inside machine workspaceRoots succeeds
        const insideFenceRes = await appFencedOnly.request(`/api/workspace-users/${leeId}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({ paths: ['/home/lee', '/srv/work/exp'] })
        })
        expect(insideFenceRes.status).toBe(200)

        // Adding a path outside configured machine workspaceRoots (e.g. /etc) is rejected with 403
        const outsideFenceRes = await appFencedOnly.request(`/api/workspace-users/${leeId}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({ paths: ['/home/lee', '/etc'] })
        })
        expect(outsideFenceRes.status).toBe(403)

        store.close()
    })

    it('enforces member isolation and publishes SSE sync events on workspace-user preferences', async () => {
        const { app, store, sseManager, kzzWs, leeWs, adminToken, memberToken } = await setupHarness()
        const otherNsUser = store.workspaceUsers.create({ namespace: 'team-b', name: 'outsider', paths: ['/home/out'] })

        const adminReceived: string[] = []
        const memberReceived: string[] = []
        const kzzSub = sseManager.subscribe({
            id: 'sub-kzz',
            namespace: 'default',
            all: true,
            workspaceUserId: kzzWs.id,
            send: (event) => {
                if (event.type === 'workspace-user-preferences-updated') {
                    adminReceived.push(event.workspaceUserId)
                }
            },
            sendHeartbeat: () => {}
        })
        const leeSub = sseManager.subscribe({
            id: 'sub-lee',
            namespace: 'default',
            all: true,
            workspaceUserId: leeWs.id,
            canReceiveEvent: (event) =>
                !('workspaceUserId' in event && typeof event.workspaceUserId === 'string')
                || event.workspaceUserId === leeWs.id,
            send: (event) => {
                if (event.type === 'workspace-user-preferences-updated') {
                    memberReceived.push(event.workspaceUserId)
                }
            },
            sendHeartbeat: () => {}
        })

        // Member reads & updates own preferences -> 200
        const memberGetEmpty = await app.request(`/api/workspace-users/${leeWs.id}/preferences`, {
            headers: { authorization: `Bearer ${memberToken}` }
        })
        expect(memberGetEmpty.status).toBe(200)
        expect(await memberGetEmpty.json()).toEqual({
            workspaceUserId: leeWs.id,
            preferences: {},
            updatedAt: 0
        })

        const memberPatchOwn = await app.request(`/api/workspace-users/${leeWs.id}/preferences`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({
                lastWorkdir: '/home/lee/project-a',
                lastFlavor: 'codex',
                lastMachineId: null
            })
        })
        expect(memberPatchOwn.status).toBe(200)
        const memberPatchBody = await memberPatchOwn.json() as {
            workspaceUserId: string
            preferences: Record<string, unknown>
            updatedAt: number
        }
        expect(memberPatchBody.workspaceUserId).toBe(leeWs.id)
        expect(memberPatchBody.preferences).toEqual({
            lastWorkdir: '/home/lee/project-a',
            recentWorkdirs: ['/home/lee/project-a'],
            lastFlavor: 'codex',
            lastMachineId: null
        })
        expect(memberPatchBody.updatedAt).toBeGreaterThan(0)

        // Member cannot read or write another user's preferences -> 403
        const memberReadAdmin = await app.request(`/api/workspace-users/${kzzWs.id}/preferences`, {
            headers: { authorization: `Bearer ${memberToken}` }
        })
        expect(memberReadAdmin.status).toBe(403)

        const memberPatchAdmin = await app.request(`/api/workspace-users/${kzzWs.id}/preferences`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${memberToken}` },
            body: JSON.stringify({ lastWorkdir: '/home/kzz/hijack' })
        })
        expect(memberPatchAdmin.status).toBe(403)

        // Admin can read & update own and same-namespace member preferences -> 200
        const adminReadLee = await app.request(`/api/workspace-users/${leeWs.id}/preferences`, {
            headers: { authorization: `Bearer ${adminToken}` }
        })
        expect(adminReadLee.status).toBe(200)
        expect((await adminReadLee.json() as { preferences: { lastWorkdir: string } }).preferences.lastWorkdir)
            .toBe('/home/lee/project-a')

        const adminPatchSelf = await app.request(`/api/workspace-users/${kzzWs.id}/preferences`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
            body: JSON.stringify({ lastWorkdir: '/home/kzz/dugong', lastGoalFlavor: 'agy', lastGoalModel: 'gemini-4-neon-xhigh' })
        })
        expect(adminPatchSelf.status).toBe(200)

        // Admin cannot access a user in another namespace -> 404
        const adminReadOtherNs = await app.request(`/api/workspace-users/${otherNsUser.id}/preferences`, {
            headers: { authorization: `Bearer ${adminToken}` }
        })
        expect(adminReadOtherNs.status).toBe(404)

        // SSE: admin saw both default-namespace preference updates; member only saw own update.
        expect(adminReceived).toEqual([leeWs.id, kzzWs.id])
        expect(memberReceived).toEqual([leeWs.id])

        sseManager.unsubscribe(kzzSub.id)
        sseManager.unsubscribe(leeSub.id)
        store.close()
    })
})
