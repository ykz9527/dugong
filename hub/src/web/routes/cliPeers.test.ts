import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { createConfiguration, getConfiguration, resetConfigurationForTests } from '../../configuration'
import { DugongAuth } from '../../auth'
import { createPilot } from '../../pilot'
import { SSEManager } from '../../sse/sseManager'
import { Store } from '../../store'
import type { Session, SyncEngine } from '../../sync/syncEngine'
import { VisibilityTracker } from '../../visibility/visibilityTracker'
import { createWebApp } from '../server'
import { CLI_CALLER_SESSION_HEADER } from './cliPeers'

const tempDirs: string[] = []
let sharedHomeDir: string | null = null
const originalDugongHome = process.env.DUGONG_HOME
const originalDbPath = process.env.DB_PATH
const originalCliApiToken = process.env.CLI_API_TOKEN

type SessionTestOverrides = Omit<Partial<Session>, 'metadata'> & {
    namespace?: string
    metadata?: Record<string, unknown> | null
}

function makeSession(
    id: string,
    overrides: SessionTestOverrides = {}
): Session {
    const now = Date.now()
    const { metadata, ...rest } = overrides
    return {
        id,
        namespace: overrides.namespace ?? 'default',
        seq: 1,
        createdAt: now - 10_000,
        updatedAt: overrides.updatedAt ?? now,
        active: overrides.active ?? true,
        activeAt: overrides.activeAt ?? now,
        thinking: overrides.thinking ?? false,
        thinkingAt: 0,
        metadata: metadata === undefined
            ? { path: '/home/kzz/app', host: 'h' }
            : metadata === null
                ? null
                : { host: 'h', ...metadata },
        metadataVersion: 1,
        agentState: overrides.agentState ?? null,
        agentStateVersion: 1,
        todos: [],
        todosUpdatedAt: 0,
        pinned: false,
        globalPinned: false,
        ...rest
    } as unknown as Session
}

async function setupHarness() {
    if (!sharedHomeDir) {
        sharedHomeDir = mkdtempSync(join(tmpdir(), 'dugong-cli-peers-home-'))
        tempDirs.push(sharedHomeDir)
        process.env.DUGONG_HOME = sharedHomeDir
        delete process.env.DB_PATH
        process.env.CLI_API_TOKEN = process.env.CLI_API_TOKEN || 'test-shared-cli-token-123456'
        await createConfiguration()
    }
    const config = getConfiguration()
    const cliApiToken = config.cliApiToken
    const dir = mkdtempSync(join(tmpdir(), 'dugong-cli-peers-test-'))
    tempDirs.push(dir)
    const store = new Store(join(dir, 'dugong.db'))
    const jwtSecret = randomBytes(32)
    const dugongAuth = new DugongAuth({ store, jwtSecret, baseURL: 'http://localhost:3006' })

    const kzzWs = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
    const leeWs = store.workspaceUsers.create({ namespace: 'default', name: 'lee', paths: ['/home/lee'] })
    const bobWs = store.workspaceUsers.create({ namespace: 'default', name: 'bob', paths: ['/home/bob'] })
    await dugongAuth.initialize({ bugAdmins: ['kzz'], pilotUsers: ['kzz'] })

    const sessions = new Map<string, Session>()
    const resumedIds: string[] = []
    const sentMessages: Array<{ sessionId: string; text?: string }> = []
    const messagesBySession = new Map<string, Array<{ id: string; createdAt: number; content: unknown }>>()

    const addSession = (session: Session) => {
        sessions.set(session.id, session)
        return session
    }

    const fakeEngine = {
        getSessionsByNamespace: (ns: string) =>
            Array.from(sessions.values()).filter((s) => s.namespace === ns),
        getSessionByNamespace: (id: string, ns: string) => {
            const s = sessions.get(id)
            return s && s.namespace === ns ? s : undefined
        },
        resolveSessionAccess: (id: string, ns: string) => {
            const s = sessions.get(id)
            if (!s) return { ok: false as const, reason: 'not-found' as const }
            if (s.namespace !== ns) return { ok: false as const, reason: 'access-denied' as const }
            return { ok: true as const, sessionId: s.id, session: s }
        },
        getMessagesPage: (sessionId: string, opts: { limit?: number }) => {
            const rows = messagesBySession.get(sessionId) ?? []
            return {
                messages: rows.slice(0, opts.limit ?? 50),
                page: { hasMore: false }
            }
        },
        resumeSession: async (sessionId: string, namespace: string) => {
            const s = sessions.get(sessionId)
            if (!s) return { type: 'error' as const, code: 'session_not_found' as const, message: 'Session not found' }
            if (s.namespace !== namespace) return { type: 'error' as const, code: 'access_denied' as const, message: 'Access denied' }
            resumedIds.push(sessionId)
            s.active = true
            return { type: 'success' as const, sessionId }
        },
        sendMessage: async (sessionId: string, payload: { text?: string }) => {
            sentMessages.push({ sessionId, text: payload.text })
        }
    } as unknown as SyncEngine

    const visibility = new VisibilityTracker()
    const sseManager = new SSEManager(0, visibility)
    const pilot = createPilot(store.workspaceUsers, ['kzz'], (userId) => dugongAuth.isPilotUser(userId))

    const app = await createWebApp({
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

    // Activate Better Auth password login for `default` namespace (kzz = admin, lee/bob = migrated members)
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
    const adminAuth = await bootRes.json() as { token: string }
    expect(dugongAuth.hasActivatedUsers('default')).toBe(true)
    expect(dugongAuth.hasActivatedUsers('team-b')).toBe(false)

    // Seed sessions across admin, members, assistants, impostor, unclaimed dir, and another namespace
    addSession(makeSession('kzz-sess-1', {
        updatedAt: 500,
        active: true,
        metadata: { name: 'Kzz Secret', path: '/home/kzz/secret', flavor: 'claude', hapiMcpUrl: 'http://127.0.0.1:4101/mcp' }
    }))
    addSession(makeSession('kzz-sess-2', {
        updatedAt: 400,
        active: false,
        metadata: { name: 'Kzz Archived Work', path: '/home/kzz/other', flavor: 'codex' }
    }))
    addSession(makeSession('kzz-assistant', {
        updatedAt: 450,
        active: true,
        metadata: { name: 'Kzz Assistant', path: '/home/hub/.dugong/assistant/kzz', role: 'assistant', workspaceUserId: kzzWs.id }
    }))
    store.assistant.setSessionId(kzzWs.id, 'default', 'kzz-assistant')

    addSession(makeSession('lee-sess-1', {
        updatedAt: 300,
        active: true,
        metadata: { name: 'Lee Active', path: '/home/lee/proj-a', flavor: 'codex', hapiMcpUrl: 'http://127.0.0.1:4102/mcp' }
    }))
    addSession(makeSession('lee-sess-2', {
        updatedAt: 250,
        active: false,
        metadata: { name: 'Lee Dormant', path: '/home/lee/proj-b', flavor: 'claude' }
    }))
    addSession(makeSession('lee-assistant', {
        updatedAt: 280,
        active: true,
        metadata: { name: 'Lee Assistant', path: '/home/hub/.dugong/assistant/lee', role: 'assistant', workspaceUserId: leeWs.id }
    }))
    store.assistant.setSessionId(leeWs.id, 'default', 'lee-assistant')

    addSession(makeSession('bob-sess-1', {
        updatedAt: 200,
        active: true,
        metadata: { name: 'Bob Private', path: '/home/bob/private', flavor: 'claude' }
    }))
    addSession(makeSession('impostor-assistant', {
        updatedAt: 180,
        active: true,
        metadata: { name: 'Fake Assistant', path: '/home/lee/fake', role: 'assistant', workspaceUserId: kzzWs.id }
    }))
    addSession(makeSession('unclaimed-sess', {
        updatedAt: 150,
        active: true,
        metadata: { name: 'Unclaimed', path: '/tmp/unclaimed', flavor: 'claude', hapiMcpUrl: 'http://127.0.0.1:4109/mcp' }
    }))
    addSession(makeSession('team-b-sess-1', {
        namespace: 'team-b',
        updatedAt: 600,
        active: true,
        metadata: { name: 'Team B Session', path: '/home/teamb/app', flavor: 'claude' }
    }))

    messagesBySession.set('kzz-sess-1', [
        { id: 'm-k1', createdAt: 100, content: { role: 'user', content: { text: 'kzz confidential prompt' } } }
    ])
    messagesBySession.set('lee-sess-1', [
        { id: 'm-l1', createdAt: 100, content: { role: 'user', content: { text: 'lee own prompt' } } }
    ])
    messagesBySession.set('lee-sess-2', [
        { id: 'm-l2', createdAt: 100, content: { role: 'user', content: { text: 'lee second session' } } }
    ])
    messagesBySession.set('bob-sess-1', [
        { id: 'm-b1', createdAt: 100, content: { role: 'user', content: { text: 'bob secret' } } }
    ])
    messagesBySession.set('team-b-sess-1', [
        { id: 'm-tb1', createdAt: 100, content: { role: 'user', content: { text: 'team b msg' } } }
    ])

    const cliHeaders = (token = cliApiToken, callerSessionId?: string): Record<string, string> => ({
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(callerSessionId ? { [CLI_CALLER_SESSION_HEADER]: callerSessionId } : {})
    })

    return {
        app,
        store,
        dugongAuth,
        cliApiToken,
        adminToken: adminAuth.token,
        kzzWs,
        leeWs,
        bobWs,
        addSession,
        resumedIds,
        sentMessages,
        cliHeaders
    }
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
        rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
})

describe('CLI peer routes under Better Auth password login', () => {
    it('keeps POST /api/auth { accessToken } blocked with 403 password_auth_required while /cli/peers requires valid CLI_API_TOKEN', async () => {
        const { app, store, cliApiToken } = await setupHarness()

        const legacyWebAuth = await app.request('/api/auth', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ accessToken: cliApiToken })
        })
        expect(legacyWebAuth.status).toBe(403)
        expect(await legacyWebAuth.json()).toMatchObject({ code: 'password_auth_required' })

        expect((await app.request('/cli/peers/sessions')).status).toBe(401)
        expect((await app.request('/cli/peers/sessions', {
            headers: { authorization: 'Bearer wrong-token' }
        })).status).toBe(401)

        store.close()
    })

    it('allows host CLI operator calls (no caller session header) across default namespace but blocks cross-namespace access', async () => {
        const { app, store, cliApiToken, cliHeaders, resumedIds, sentMessages } = await setupHarness()

        const listRes = await app.request('/cli/peers/sessions?order=updatedAt', {
            headers: cliHeaders()
        })
        expect(listRes.status).toBe(200)
        const listJson = await listRes.json() as { sessions: Array<{ id: string }> }
        const listedIds = listJson.sessions.map((s) => s.id)
        expect(listedIds).toContain('kzz-sess-1')
        expect(listedIds).toContain('lee-sess-1')
        expect(listedIds).toContain('bob-sess-1')
        // Assistants and other namespaces are never listed
        expect(listedIds).not.toContain('kzz-assistant')
        expect(listedIds).not.toContain('lee-assistant')
        expect(listedIds).not.toContain('team-b-sess-1')

        // Detail GET returns metadata including hapiMcpUrl (used by doctorInlineMedia / dugong-display-image)
        const detailRes = await app.request('/cli/peers/sessions/kzz-sess-1', {
            headers: cliHeaders()
        })
        expect(detailRes.status).toBe(200)
        const detailJson = await detailRes.json() as { session: { metadata?: { hapiMcpUrl?: string } } }
        expect(detailJson.session.metadata?.hapiMcpUrl).toBe('http://127.0.0.1:4101/mcp')

        // Inspect messages, resume dormant session, and send message
        const msgRes = await app.request('/cli/peers/sessions/lee-sess-1/messages?limit=10', {
            headers: cliHeaders()
        })
        expect(msgRes.status).toBe(200)
        expect((await msgRes.json() as { messages: Array<{ id: string }> }).messages.map((m) => m.id)).toEqual(['m-l1'])

        const resumeRes = await app.request('/cli/peers/sessions/lee-sess-2/resume', {
            method: 'POST',
            headers: cliHeaders(),
            body: '{}'
        })
        expect(resumeRes.status).toBe(200)
        expect(resumedIds).toEqual(['lee-sess-2'])

        const sendRes = await app.request('/cli/peers/sessions/lee-sess-2/messages', {
            method: 'POST',
            headers: cliHeaders(),
            body: JSON.stringify({ text: 'hello from CLI' })
        })
        expect(sendRes.status).toBe(200)
        expect(sentMessages).toEqual([{ sessionId: 'lee-sess-2', text: 'hello from CLI' }])

        // Cannot access another namespace session with default token
        expect((await app.request('/cli/peers/sessions/team-b-sess-1', { headers: cliHeaders() })).status).toBe(403)
        expect((await app.request('/cli/peers/sessions/team-b-sess-1/messages', { headers: cliHeaders() })).status).toBe(403)

        // Token scoped to `team-b` (no activated users) works for team-b and is blocked from `default`
        const teamBList = await app.request('/cli/peers/sessions', {
            headers: cliHeaders(`${cliApiToken}:team-b`, 'team-b-sess-1')
        })
        expect(teamBList.status).toBe(200)
        expect((await teamBList.json() as { sessions: Array<{ id: string }> }).sessions.map((s) => s.id)).toEqual(['team-b-sess-1'])
        expect((await app.request('/cli/peers/sessions/kzz-sess-1', {
            headers: cliHeaders(`${cliApiToken}:team-b`)
        })).status).toBe(403)

        store.close()
    })

    it('strictly isolates regular member sessions and member personal assistants from other users', async () => {
        const { app, store, cliApiToken, cliHeaders, resumedIds, sentMessages } = await setupHarness()

        for (const callerId of ['lee-sess-1', 'lee-assistant']) {
            // list_peers only sees lee's own sessions
            const listRes = await app.request('/cli/peers/sessions?order=updatedAt', {
                headers: cliHeaders(cliApiToken, callerId)
            })
            expect(listRes.status).toBe(200)
            const ids = (await listRes.json() as { sessions: Array<{ id: string }> }).sessions.map((s) => s.id)
            expect(ids).toEqual(['lee-sess-1', 'lee-sess-2'])

            // Can inspect & read messages of lee's own session
            expect((await app.request('/cli/peers/sessions/lee-sess-2', {
                headers: cliHeaders(cliApiToken, callerId)
            })).status).toBe(200)
            expect((await app.request('/cli/peers/sessions/lee-sess-2/messages?limit=5', {
                headers: cliHeaders(cliApiToken, callerId)
            })).status).toBe(200)

            // Cannot inspect, read messages, resume, or ping admin's or another member's sessions
            for (const forbiddenId of ['kzz-sess-1', 'kzz-sess-2', 'bob-sess-1', 'kzz-assistant']) {
                expect((await app.request(`/cli/peers/sessions/${forbiddenId}`, {
                    headers: cliHeaders(cliApiToken, callerId)
                })).status).toBe(403)
                expect((await app.request(`/cli/peers/sessions/${forbiddenId}/messages`, {
                    headers: cliHeaders(cliApiToken, callerId)
                })).status).toBe(403)
                expect((await app.request(`/cli/peers/sessions/${forbiddenId}/resume`, {
                    method: 'POST',
                    headers: cliHeaders(cliApiToken, callerId),
                    body: '{}'
                })).status).toBe(403)
                expect((await app.request(`/cli/peers/sessions/${forbiddenId}/messages`, {
                    method: 'POST',
                    headers: cliHeaders(cliApiToken, callerId),
                    body: JSON.stringify({ text: 'sneaky ping' })
                })).status).toBe(403)
            }
        }

        // Member assistant can resume & ping lee's own dormant session
        const resumeOwn = await app.request('/cli/peers/sessions/lee-sess-2/resume', {
            method: 'POST',
            headers: cliHeaders(cliApiToken, 'lee-assistant'),
            body: '{}'
        })
        expect(resumeOwn.status).toBe(200)
        const pingOwn = await app.request('/cli/peers/sessions/lee-sess-2/messages', {
            method: 'POST',
            headers: cliHeaders(cliApiToken, 'lee-assistant'),
            body: JSON.stringify({ text: 'continue please' })
        })
        expect(pingOwn.status).toBe(200)
        expect(resumedIds).toEqual(['lee-sess-2'])
        expect(sentMessages).toEqual([{ sessionId: 'lee-sess-2', text: 'continue please' }])

        store.close()
    })

    it('preserves full namespace access for admin sessions and admin personal assistant', async () => {
        const { app, store, cliApiToken, cliHeaders } = await setupHarness()

        for (const adminCaller of ['kzz-sess-1', 'kzz-assistant']) {
            const listRes = await app.request('/cli/peers/sessions?order=updatedAt', {
                headers: cliHeaders(cliApiToken, adminCaller)
            })
            expect(listRes.status).toBe(200)
            const ids = (await listRes.json() as { sessions: Array<{ id: string }> }).sessions.map((s) => s.id)
            expect(ids).toContain('kzz-sess-1')
            expect(ids).toContain('lee-sess-1')
            expect(ids).toContain('bob-sess-1')
            expect(ids).not.toContain('team-b-sess-1')

            // Admin can inspect and message member sessions in the same namespace
            expect((await app.request('/cli/peers/sessions/lee-sess-1/messages', {
                headers: cliHeaders(cliApiToken, adminCaller)
            })).status).toBe(200)
            expect((await app.request('/cli/peers/sessions/lee-sess-1/messages', {
                method: 'POST',
                headers: cliHeaders(cliApiToken, adminCaller),
                body: JSON.stringify({ text: 'admin check-in' })
            })).status).toBe(200)

            // Admin is still isolated from other namespaces
            expect((await app.request('/cli/peers/sessions/team-b-sess-1', {
                headers: cliHeaders(cliApiToken, adminCaller)
            })).status).toBe(403)
        }

        store.close()
    })

    it('blocks impostor assistant sessions, unknown caller ids, banned users, and shared-dir admin escalation', async () => {
        const { app, store, cliApiToken, adminToken, leeWs, addSession, cliHeaders } = await setupHarness()

        // 1. Impostor session claiming admin assistant metadata is rejected
        expect((await app.request('/cli/peers/sessions', {
            headers: cliHeaders(cliApiToken, 'impostor-assistant')
        })).status).toBe(403)

        // 2. Non-existent or cross-namespace caller session id fails closed with 403
        expect((await app.request('/cli/peers/sessions', {
            headers: cliHeaders(cliApiToken, 'does-not-exist')
        })).status).toBe(403)
        expect((await app.request('/cli/peers/sessions', {
            headers: cliHeaders(cliApiToken, 'team-b-sess-1')
        })).status).toBe(403)

        // 3. Unclaimed directory session fails closed: sees no peers, cannot read others, may self-read metadata
        const unclaimedList = await app.request('/cli/peers/sessions', {
            headers: cliHeaders(cliApiToken, 'unclaimed-sess')
        })
        expect(unclaimedList.status).toBe(200)
        expect((await unclaimedList.json() as { sessions: unknown[] }).sessions).toEqual([])
        expect((await app.request('/cli/peers/sessions/kzz-sess-1', {
            headers: cliHeaders(cliApiToken, 'unclaimed-sess')
        })).status).toBe(403)
        expect((await app.request('/cli/peers/sessions/unclaimed-sess', {
            headers: cliHeaders(cliApiToken, 'unclaimed-sess')
        })).status).toBe(200)

        // 4. Overlapping directory with admin (PR #118 scheme B) cannot escalate to admin visibility
        store.workspaceUsers.update(leeWs.id, 'default', { paths: ['/home/lee', '/home/kzz/shared'] })
        addSession(makeSession('shared-dir-sess', {
            updatedAt: 350,
            active: true,
            metadata: { name: 'Shared Dir Session', path: '/home/kzz/shared/app', flavor: 'codex' }
        }))
        const sharedList = await app.request('/cli/peers/sessions', {
            headers: cliHeaders(cliApiToken, 'shared-dir-sess')
        })
        expect(sharedList.status).toBe(200)
        const sharedIds = (await sharedList.json() as { sessions: Array<{ id: string }> }).sessions.map((s) => s.id)
        expect(sharedIds).not.toContain('kzz-sess-1')
        expect(sharedIds).not.toContain('bob-sess-1')
        expect(sharedIds).toContain('shared-dir-sess')
        expect((await app.request('/cli/peers/sessions/kzz-sess-1', {
            headers: cliHeaders(cliApiToken, 'shared-dir-sess')
        })).status).toBe(403)

        // 5. Member's worktree task session (whose path sits outside member root, linked via task.workdir) is visible to lee, not bob
        const leeTask = store.tasks.create({
            namespace: 'default',
            title: 'Lee worktree task',
            prompt: 'work',
            workdir: '/home/lee/proj-a',
            spawn: { flavor: 'codex' }
        })
        store.sessions.getOrCreateSession('lee-wt-sess', { path: '/var/worktrees/lee-wt-1' }, {}, 'default', undefined, undefined, undefined, 'lee-wt-sess')
        store.tasks.startRun({ taskId: leeTask.id, namespace: 'default', origin: 'manual', sessionId: 'lee-wt-sess' })
        addSession(makeSession('lee-wt-sess', {
            updatedAt: 320,
            active: true,
            metadata: { name: 'Lee WT', path: '/var/worktrees/lee-wt-1', flavor: 'codex' }
        }))
        expect((await app.request('/cli/peers/sessions/lee-wt-sess', {
            headers: cliHeaders(cliApiToken, 'lee-assistant')
        })).status).toBe(200)
        expect((await app.request('/cli/peers/sessions/lee-wt-sess', {
            headers: cliHeaders(cliApiToken, 'bob-sess-1')
        })).status).toBe(403)

        // 6. Banned member's session and assistant are rejected with 403
        const banRes = await app.request(`/api/admin/users/${leeWs.id}`, {
            method: 'PATCH',
            headers: {
                authorization: `Bearer ${adminToken}`,
                'content-type': 'application/json'
            },
            body: JSON.stringify({ banned: true })
        })
        expect(banRes.status).toBe(200)
        expect((await app.request('/cli/peers/sessions', {
            headers: cliHeaders(cliApiToken, 'lee-sess-1')
        })).status).toBe(403)
        expect((await app.request('/cli/peers/sessions', {
            headers: cliHeaders(cliApiToken, 'lee-assistant')
        })).status).toBe(403)

        store.close()
    })

    it('rejects inactive message sends and archived task resumes/messages with 409', async () => {
        const { app, store, cliHeaders } = await setupHarness()

        // Inactive session cannot accept direct message before resume
        const inactiveSend = await app.request('/cli/peers/sessions/lee-sess-2/messages', {
            method: 'POST',
            headers: cliHeaders(),
            body: JSON.stringify({ text: 'too early' })
        })
        expect(inactiveSend.status).toBe(409)
        expect(await inactiveSend.json()).toMatchObject({ code: 'session_inactive' })

        // Archived task session rejects resume and message send with 409 task_archived
        const task = store.tasks.create({
            namespace: 'default',
            title: 'Archived work',
            prompt: 'done',
            workdir: '/home/lee/proj-a',
            spawn: { flavor: 'claude' }
        })
        store.sessions.getOrCreateSession('lee-sess-1', { path: '/home/lee/proj-a' }, {}, 'default', undefined, undefined, undefined, 'lee-sess-1')
        store.tasks.startRun({ taskId: task.id, namespace: 'default', origin: 'manual', sessionId: 'lee-sess-1' })
        store.tasks.archive(task.id, 'default')

        const archivedResume = await app.request('/cli/peers/sessions/lee-sess-1/resume', {
            method: 'POST',
            headers: cliHeaders(),
            body: '{}'
        })
        expect(archivedResume.status).toBe(409)
        expect(await archivedResume.json()).toMatchObject({ code: 'task_archived' })

        const archivedSend = await app.request('/cli/peers/sessions/lee-sess-1/messages', {
            method: 'POST',
            headers: cliHeaders(),
            body: JSON.stringify({ text: 'hello' })
        })
        expect(archivedSend.status).toBe(409)
        expect(await archivedSend.json()).toMatchObject({ code: 'task_archived' })

        store.close()
    })
})
