import { afterAll, describe, expect, it } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AssistantProposal, SyncEvent } from '@hapi/protocol'
import { DugongAuth } from '../../auth'
import { createConfiguration, getConfiguration, resetConfigurationForTests } from '../../configuration'
import { SSEManager } from '../../sse/sseManager'
import { Store } from '../../store'
import type { AssistantService } from '../../sync/assistantService'
import { HubEventRouter } from '../../sync/hubEventRouter'
import { ProactiveAssistantService } from '../../sync/proactiveAssistant'
import type { Session, SyncEngine } from '../../sync/syncEngine'
import { VisibilityTracker } from '../../visibility/visibilityTracker'
import { createWebApp } from '../server'

const tempDirs: string[] = []
let sharedHomeDir: string | null = null
const originalDugongHome = process.env.DUGONG_HOME
const originalDbPath = process.env.DB_PATH
const originalCliApiToken = process.env.CLI_API_TOKEN

async function setupAuthHarness(options?: {
    sendDelayMs?: number
    onCustomSend?: (text: string) => void
}) {
    if (!sharedHomeDir) {
        sharedHomeDir = mkdtempSync(join(tmpdir(), 'dugong-proposals-home-'))
        tempDirs.push(sharedHomeDir)
        process.env.DUGONG_HOME = sharedHomeDir
        delete process.env.DB_PATH
        process.env.CLI_API_TOKEN = process.env.CLI_API_TOKEN || 'test-proposals-cli-token-123456'
        await createConfiguration()
    }
    const config = getConfiguration()
    const cliApiToken = config.cliApiToken
    const dir = mkdtempSync(join(tmpdir(), 'dugong-proposals-test-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'dugong.db')
    const store = new Store(dbPath)
    const jwtSecret = randomBytes(32)
    const dugongAuth = new DugongAuth({ store, jwtSecret, baseURL: 'http://localhost:3006' })

    const adminWs = store.workspaceUsers.create({
        namespace: 'default',
        name: 'admin',
        paths: ['/workspace/admin-app']
    })
    const aliceWs = store.workspaceUsers.create({
        namespace: 'default',
        name: 'alice',
        paths: ['/workspace/demo-app']
    })
    const bobWs = store.workspaceUsers.create({
        namespace: 'default',
        name: 'bob',
        paths: ['/workspace/other-app']
    })
    await dugongAuth.initialize({ bugAdmins: ['admin'], pilotUsers: ['admin'] })

    const aliceAssistantSession: Session = {
        id: 'sess-alice-assistant',
        namespace: 'default',
        seq: 1,
        createdAt: 1000,
        updatedAt: 1000,
        active: true,
        activeAt: 1000,
        metadata: {
            path: '/workspace/demo-app',
            host: 'dev-host',
            flavor: 'claude',
            machineId: 'm-1',
            role: 'assistant',
            workspaceUserId: aliceWs.id
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null
    }
    store.assistant.setSessionId(aliceWs.id, 'default', aliceAssistantSession.id)

    const published: SyncEvent[] = []
    const syncEngine = {
        getSessionByNamespace: (id: string, ns: string) =>
            id === aliceAssistantSession.id && ns === 'default' ? aliceAssistantSession : undefined,
        getOnlineMachinesByNamespace: () => [{ id: 'm-1', namespace: 'default', active: true }]
    } as unknown as SyncEngine

    let sendCount = 0
    const assistantService = {
        findSessionId: (_ns: string, uid: string) => uid === aliceWs.id ? aliceAssistantSession.id : null,
        getMachineId: () => null,
        send: async (input: { text: string }) => {
            if (options?.sendDelayMs) {
                await new Promise((resolve) => setTimeout(resolve, options.sendDelayMs))
            }
            sendCount += 1
            options?.onCustomSend?.(input.text)
            return { type: 'success' as const, sessionId: aliceAssistantSession.id, contextSent: false }
        }
    } as unknown as AssistantService

    const router = new HubEventRouter({
        store,
        getOwnerUserId: () => '1',
        dryRunMode: true
    })
    const visibility = new VisibilityTracker()
    const sseManager = new SSEManager(0, visibility)
    const proactive = new ProactiveAssistantService({
        store,
        hubEventRouter: router,
        getAssistantService: () => assistantService,
        getSyncEngine: () => syncEngine,
        getTaskOrchestrator: () => null,
        getTaskReview: () => null,
        publish: (event) => {
            published.push(event)
            sseManager.broadcast(event)
        }
    })

    const app = await createWebApp({
        getSyncEngine: () => syncEngine,
        getTaskOrchestrator: () => null,
        getAssistantService: () => assistantService,
        getTaskReview: () => null,
        getTaskWorktree: () => null,
        getHubEventRouter: () => router,
        getProactiveAssistant: () => proactive,
        getSseManager: () => sseManager,
        getVisibilityTracker: () => visibility,
        jwtSecret,
        dugongAuth,
        store,
        vapidPublicKey: 'test-vapid',
        embeddedAssetMap: null
    })

    // Bootstrap admin & activate Alice + Bob as Better Auth members.
    const bootRes = await app.request('/api/auth/bootstrap/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            accessToken: cliApiToken,
            claimUserId: adminWs.id,
            username: 'admin',
            password: 'AdminPassword123'
        })
    })
    expect(bootRes.status).toBe(201)
    const { token: adminToken } = await bootRes.json() as { token: string }

    const loginMember = async (wsId: string, username: string) => {
        const reset = await app.request(`/api/admin/users/${wsId}/reset-password`, {
            method: 'POST',
            headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({ password: 'MemberPassword123', mustChangePassword: false })
        })
        expect(reset.status).toBe(200)
        const login = await app.request('/api/auth/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username, password: 'MemberPassword123' })
        })
        expect(login.status).toBe(200)
        return (await login.json() as { token: string }).token
    }

    const aliceToken = await loginMember(aliceWs.id, 'alice')
    const bobToken = await loginMember(bobWs.id, 'bob')

    return {
        app,
        store,
        router,
        proactive,
        cliApiToken,
        adminWs,
        aliceWs,
        bobWs,
        adminToken,
        aliceToken,
        bobToken,
        aliceAssistantSession,
        published,
        getSendCount: () => sendCount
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

describe('assistant proposals REST & CLI tool routes', () => {
    it('enforces strict Better Auth member isolation on list, approve, and reject', async () => {
        const h = await setupAuthHarness()
        try {
            const aliceProp = h.store.assistantProposals.create({
                namespace: 'default',
                workspaceUserId: h.aliceWs.id,
                kind: 'custom',
                severity: 'attention',
                title: 'Alice proposal',
                summary: 'Run alice check',
                rationale: 'Needed',
                action: { type: 'custom', instruction: 'check alice' }
            }).proposal
            const bobProp = h.store.assistantProposals.create({
                namespace: 'default',
                workspaceUserId: h.bobWs.id,
                kind: 'custom',
                severity: 'urgent',
                title: 'Bob private proposal',
                summary: 'Run bob check',
                rationale: 'Private',
                action: { type: 'custom', instruction: 'check bob' }
            }).proposal

            // Alice listing her own proposals gets only hers.
            const aliceList = await h.app.request(`/api/assistant/proposals?workspaceUser=${h.aliceWs.id}`, {
                headers: { authorization: `Bearer ${h.aliceToken}` }
            })
            expect(aliceList.status).toBe(200)
            const aliceJson = await aliceList.json() as { proposals: AssistantProposal[] }
            expect(aliceJson.proposals.map((p) => p.id)).toEqual([aliceProp.id])

            // Alice spoofing ?workspaceUser=<bob> is rejected with 403.
            const spoofList = await h.app.request(`/api/assistant/proposals?workspaceUser=${h.bobWs.id}`, {
                headers: { authorization: `Bearer ${h.aliceToken}` }
            })
            expect(spoofList.status).toBe(403)

            // Alice cannot approve or reject Bob's proposal.
            const spoofApprove = await h.app.request(`/api/assistant/proposals/${bobProp.id}/approve`, {
                method: 'POST',
                headers: { authorization: `Bearer ${h.aliceToken}` }
            })
            expect(spoofApprove.status).toBe(403)

            const spoofReject = await h.app.request(`/api/assistant/proposals/${bobProp.id}/reject`, {
                method: 'POST',
                headers: { authorization: `Bearer ${h.aliceToken}`, 'content-type': 'application/json' },
                body: JSON.stringify({ note: 'nope' })
            })
            expect(spoofReject.status).toBe(403)

            // Admin can inspect Bob's proposals.
            const adminList = await h.app.request(`/api/assistant/proposals?workspaceUser=${h.bobWs.id}&status=open`, {
                headers: { authorization: `Bearer ${h.adminToken}` }
            })
            expect(adminList.status).toBe(200)
            const adminJson = await adminList.json() as { proposals: AssistantProposal[] }
            expect(adminJson.proposals.map((p) => p.id)).toEqual([bobProp.id])
        } finally {
            h.router.stop()
            h.store.close()
        }
    })

    it('guarantees idempotent concurrent approval execution and supports reject with note', async () => {
        const h = await setupAuthHarness({ sendDelayMs: 25 })
        try {
            const prop = h.store.assistantProposals.create({
                namespace: 'default',
                workspaceUserId: h.aliceWs.id,
                kind: 'custom',
                severity: 'attention',
                title: 'Run check once',
                summary: 'Execute instruction once even on double click',
                rationale: 'Idempotency guard',
                action: { type: 'custom', instruction: 'Run once' }
            }).proposal

            // Fire two concurrent approvals simultaneously.
            const [res1, res2] = await Promise.all([
                h.app.request(`/api/assistant/proposals/${prop.id}/approve`, {
                    method: 'POST',
                    headers: { authorization: `Bearer ${h.aliceToken}` }
                }),
                h.app.request(`/api/assistant/proposals/${prop.id}/approve`, {
                    method: 'POST',
                    headers: { authorization: `Bearer ${h.aliceToken}` }
                })
            ])
            const statuses = [res1.status, res2.status].sort((a, b) => a - b)
            expect(statuses).toEqual([200, 409])
            expect(h.getSendCount()).toBe(1)

            // Reject a second proposal with a note.
            const prop2 = h.store.assistantProposals.create({
                namespace: 'default',
                workspaceUserId: h.aliceWs.id,
                kind: 'custom',
                severity: 'info',
                title: 'Optional cleanup',
                summary: 'Skip for now',
                rationale: 'Low urgency',
                action: { type: 'custom', instruction: 'Clean up' }
            }).proposal
            const rejectRes = await h.app.request(`/api/assistant/proposals/${prop2.id}/reject`, {
                method: 'POST',
                headers: { authorization: `Bearer ${h.aliceToken}`, 'content-type': 'application/json' },
                body: JSON.stringify({ note: 'Not today' })
            })
            expect(rejectRes.status).toBe(200)
            const rejectJson = await rejectRes.json() as { proposal: AssistantProposal }
            expect(rejectJson.proposal.status).toBe('rejected')
            expect(rejectJson.proposal.decisionNote).toBe('Not today')

            // Re-rejecting returns 409.
            const secondReject = await h.app.request(`/api/assistant/proposals/${prop2.id}/reject`, {
                method: 'POST',
                headers: { authorization: `Bearer ${h.aliceToken}`, 'content-type': 'application/json' },
                body: JSON.stringify({})
            })
            expect(secondReject.status).toBe(409)
        } finally {
            h.router.stop()
            h.store.close()
        }
    })

    it('creates & dedupes proposals from CLI assistant MCP tool bound to caller session and broadcasts SSE', async () => {
        const h = await setupAuthHarness()
        try {
            const createRes = await h.app.request('/cli/assistant/tools/proposals', {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${h.cliApiToken}`,
                    'content-type': 'application/json'
                },
                body: JSON.stringify({
                    sessionId: h.aliceAssistantSession.id,
                    severity: 'urgent',
                    title: 'Fix gardener findings',
                    summary: 'Open cleanup card for /workspace/demo-app',
                    rationale: '2 GUI regressions detected',
                    dedupeKey: 'gardener:demo-app:report-1',
                    action: {
                        type: 'gardener_fix',
                        workdir: '/workspace/demo-app',
                        title: 'Fix GUI regressions',
                        prompt: 'Fix the 2 failing GUI tests'
                    }
                })
            })
            expect(createRes.status).toBe(201)
            const first = await createRes.json() as { proposal: AssistantProposal; created: boolean; deduped: boolean }
            expect(first.created).toBe(true)
            expect(first.deduped).toBe(false)
            expect(first.proposal.workspaceUserId).toBe(h.aliceWs.id)
            expect(first.proposal.kind).toBe('gardener_fix')
            expect(h.published).toContainEqual({
                type: 'assistant-proposals-updated',
                namespace: 'default',
                workspaceUserId: h.aliceWs.id,
                proposalId: first.proposal.id
            })

            // Duplicate call with same dedupeKey returns 200 deduped.
            const dupRes = await h.app.request('/cli/assistant/tools/proposals', {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${h.cliApiToken}`,
                    'content-type': 'application/json'
                },
                body: JSON.stringify({
                    sessionId: h.aliceAssistantSession.id,
                    title: 'Duplicate proposal',
                    summary: 'Should dedupe',
                    rationale: 'Same report',
                    dedupeKey: 'gardener:demo-app:report-1',
                    action: {
                        type: 'gardener_fix',
                        workdir: '/workspace/demo-app',
                        title: 'Fix GUI regressions',
                        prompt: 'Fix the 2 failing GUI tests'
                    }
                })
            })
            expect(dupRes.status).toBe(200)
            const dup = await dupRes.json() as { proposal: AssistantProposal; created: boolean; deduped: boolean; dedupeReason: string }
            expect(dup.created).toBe(false)
            expect(dup.deduped).toBe(true)
            expect(dup.dedupeReason).toBe('open')
            expect(dup.proposal.id).toBe(first.proposal.id)

            // Out-of-scope workdir is refused with 403.
            const outOfScope = await h.app.request('/cli/assistant/tools/proposals', {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${h.cliApiToken}`,
                    'content-type': 'application/json'
                },
                body: JSON.stringify({
                    sessionId: h.aliceAssistantSession.id,
                    title: 'Touch Bob repo',
                    summary: 'Should be refused',
                    rationale: 'Cross-user guard',
                    action: {
                        type: 'gardener_fix',
                        workdir: '/workspace/other-app',
                        title: 'Bad',
                        prompt: 'Bad'
                    }
                })
            })
            expect(outOfScope.status).toBe(403)
        } finally {
            h.router.stop()
            h.store.close()
        }
    })
})
