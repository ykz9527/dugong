import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import type { Session, SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { Store } from '../../store'
import { createSessionsRoutes } from './sessions'
import { SideQuestionFailedError } from '../../sync/rpcGateway'

function createSession(overrides?: Partial<Session>): Session {
    const baseMetadata = {
        path: '/tmp/project',
        host: 'localhost',
        flavor: 'codex' as const
    }
    const base: Session = {
        id: 'session-1',
        namespace: 'default',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: true,
        activeAt: 1,
        metadata: baseMetadata,
        metadataVersion: 1,
        agentState: {
            controlledByUser: false,
            requests: {},
            completedRequests: {}
        },
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 1,
        model: 'gpt-5.4',
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        permissionMode: 'default',
        collaborationMode: 'default'
    }

    return {
        ...base,
        ...overrides,
        metadata: overrides?.metadata === undefined
            ? base.metadata
            : overrides.metadata === null
                ? null
                : {
                    ...baseMetadata,
                    ...overrides.metadata
                },
        agentState: overrides?.agentState === undefined ? base.agentState : overrides.agentState
    }
}

type ReopenResultMock =
    | { type: 'success'; sessionId: string; resumed: boolean; cursorSessionProtocol?: 'acp' | 'stream-json' }
    | { type: 'error'; message: string; code: string }
    | { type: 'incomplete'; message: string; missing: [string, ...string[]] }

function createApp(session: Session, opts?: {
    resumeSession?: (sessionId: string, namespace: string, resumeOpts?: { permissionMode?: string }) => Promise<{ type: string; sessionId?: string; message?: string; code?: string }>
    reopenSession?: (sessionId: string, namespace: string) => Promise<ReopenResultMock>
    listSlashCommands?: SyncEngine['listSlashCommands']
    getSessionExport?: (sessionId: string, session: Session, options?: { force?: boolean }) => unknown
    sessionExists?: boolean
    archiveSession?: (sessionId: string) => Promise<void>
    getCursorChatStoreStatus?: SyncEngine['getCursorChatStoreStatus']
    listCodexModelsForSession?: SyncEngine['listCodexModelsForSession']
    forkConversation?: SyncEngine['forkConversation']
    handoffSession?: SyncEngine['handoffSession']
    rewindConversation?: SyncEngine['rewindConversation']
    askSideQuestion?: SyncEngine['askSideQuestion']
    suggestSessionTitle?: SyncEngine['suggestSessionTitle']
    updateSessionSummary?: SyncEngine['updateSessionSummary']
    setSessionPinned?: (sessionId: string, pinned: boolean) => void
    setSessionPinMode?: (sessionId: string, mode: 'none' | 'project' | 'global') => void
}) {
    const applySessionConfigCalls: Array<[string, Record<string, unknown>]> = []
    const applySessionConfig = async (sessionId: string, config: Record<string, unknown>) => {
        applySessionConfigCalls.push([sessionId, config])
    }
    const listOpencodeModelsForSession = async () => ({
        success: true,
        availableModels: [
            { modelId: 'ollama/exaone:4.5-33b-q8', name: 'Ollama (SER8)/EXAONE 4.5 33B Q8' },
            { modelId: 'mlx/qwen3:0.6b', name: 'MLX/Qwen3 0.6B' }
        ],
        currentModelId: 'ollama/exaone:4.5-33b-q8'
    })
    const listOpencodeReasoningEffortOptionsForSession = async () => ({
        success: true,
        options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' }
        ],
        currentValue: 'low'
    })
    const listCursorModelsForSession = async () => ({
        success: true,
        availableModels: [
            { modelId: 'composer-2.5', name: 'Composer 2.5' },
            { modelId: 'gpt-5.5-high-fast', name: 'GPT-5.5 High Fast' }
        ],
        currentModelId: 'composer-2.5'
    })
    const listGrokModelsForSession = async () => ({
        success: true,
        availableModels: [
            {
                modelId: 'grok-4.5',
                name: 'Grok 4.5',
                reasoningEfforts: [{ value: 'low', name: 'Low' }]
            }
        ],
        currentModelId: 'grok-4.5'
    })
    const listGrokReasoningEffortOptionsForSession = async () => ({
        success: true,
        options: [{ value: 'low', name: 'Low' }],
        currentValue: 'low'
    })
    const resumeSession = opts?.resumeSession ?? (async (sessionId: string) => ({ type: 'success', sessionId }))
    const reopenSession = opts?.reopenSession ?? (async (sessionId: string) => ({
        type: 'success' as const,
        sessionId,
        resumed: true
    }))
    const sessionExists = opts?.sessionExists !== false
    const archiveSessionMock = opts?.archiveSession ?? (async () => {})
    const engine = {
        resolveSessionAccess: () => sessionExists
            ? { ok: true, sessionId: session.id, session }
            : { ok: false, reason: 'not-found' },
        applySessionConfig,
        listCursorModelsForSession,
        listCodexModelsForSession: opts?.listCodexModelsForSession ?? (async () => ({
            success: true,
            models: []
        })),
        listOpencodeModelsForSession,
        listOpencodeReasoningEffortOptionsForSession,
        listGrokModelsForSession,
        listGrokReasoningEffortOptionsForSession,
        resumeSession,
        reopenSession,
        getCursorChatStoreStatus: opts?.getCursorChatStoreStatus ?? (async () => ({
            type: 'success' as const,
            status: { onDisk: true, store: 'acp' as const }
        })),
        archiveSession: archiveSessionMock,
        setSessionPinned: opts?.setSessionPinned ?? (() => {}),
        setSessionPinMode: opts?.setSessionPinMode ?? (() => {}),
        getSessionExport: opts?.getSessionExport ?? (() => ({
            type: 'success',
            payload: {
                schemaVersion: 2,
                exportedAt: 1_762_000_000_000,
                session,
                messages: [],
                scratchlist: []
            }
        })),
        listSlashCommands: opts?.listSlashCommands ?? (async () => ({
            success: true,
            commands: []
        })),
        forkConversation: opts?.forkConversation ?? (async () => ({ type: 'success', sessionId: 'child-1' })),
        handoffSession: opts?.handoffSession ?? (async () => ({
            type: 'success',
            sessionId: 'handoff-1',
            title: 'Session → Claude',
            includedMessages: 4,
            totalMessages: 4,
            truncated: false
        })),
        rewindConversation: opts?.rewindConversation ?? (async () => ({ type: 'success' })),
        askSideQuestion: opts?.askSideQuestion ?? (async () => ({ answer: 'ok' })),
        suggestSessionTitle: opts?.suggestSessionTitle ?? (async () => 'Generated title'),
        updateSessionSummary: opts?.updateSessionSummary ?? (async () => {})
    } as Partial<SyncEngine>

    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', 'default')
        await next()
    })
    app.route('/api', createSessionsRoutes(() => engine as SyncEngine, new Store(':memory:')))

    return { app, applySessionConfigCalls }
}

describe('sessions routes', () => {
    it('generates a title suggestion without changing session metadata', async () => {
        const suggest = async (sessionId: string) => {
            expect(sessionId).toBe('session-1')
            return 'Generated title'
        }
        const { app } = createApp(createSession(), { suggestSessionTitle: suggest })

        const response = await app.request('/api/sessions/session-1/title-suggestion', { method: 'POST' })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ title: 'Generated title' })
    })

    it('writes generated titles through the summary metadata endpoint', async () => {
        const updates: Array<[string, string]> = []
        const { app } = createApp(createSession(), {
            updateSessionSummary: async (sessionId, text) => {
                updates.push([sessionId, text])
            }
        })

        const response = await app.request('/api/sessions/session-1/summary', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: '  Generated title  ' })
        })

        expect(response.status).toBe(200)
        expect(updates).toEqual([['session-1', 'Generated title']])
    })

    it('rejects an empty summary', async () => {
        const { app } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/summary', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: '   ' })
        })

        expect(response.status).toBe(400)
    })

    it('updates the persisted pin mode', async () => {
        const calls: Array<[string, 'none' | 'project' | 'global']> = []
        const { app } = createApp(createSession(), {
            setSessionPinMode: (sessionId, mode) => calls.push([sessionId, mode])
        })

        const response = await app.request('/api/sessions/session-1/pin', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'global' })
        })

        expect(response.status).toBe(200)
        expect(calls).toEqual([['session-1', 'global']])
    })

    it('rejects an invalid pin body', async () => {
        const { app } = createApp(createSession())
        const response = await app.request('/api/sessions/session-1/pin', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'yes' })
        })

        expect(response.status).toBe(400)
    })

    it('uses session-scoped Codex model discovery for the fallback endpoint', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'codex',
                machineId: 'machine-1'
            }
        })
        const captured: string[] = []
        const { app } = createApp(session, {
            listCodexModelsForSession: async (sessionId) => {
                captured.push(sessionId)
                return {
                    success: true,
                    models: [{ id: 'gpt-5.5', displayName: 'GPT-5.5', isDefault: true }]
                }
            }
        })

        const response = await app.request('/api/sessions/session-1/codex-models')

        expect(response.status).toBe(200)
        expect(captured).toEqual(['session-1'])
        expect(await response.json()).toEqual({
            success: true,
            models: [{ id: 'gpt-5.5', displayName: 'GPT-5.5', isDefault: true }]
        })
    })

    it('returns the machine-scoped Cursor chat store status', async () => {
        const session = createSession({
            active: false,
            metadata: {
                path: '/tmp/project',
                host: 'cursor-host',
                flavor: 'cursor',
                cursorSessionId: 'cursor-thread-1'
            }
        })
        const { app } = createApp(session, {
            getCursorChatStoreStatus: async () => ({
                type: 'success',
                status: { onDisk: false, store: null }
            })
        })

        const response = await app.request('/api/sessions/session-1/cursor-chat-store')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ onDisk: false, store: null })
    })

    it('exports an empty session conversation payload', async () => {
        const session = createSession()
        const { app } = createApp(session)

        const response = await app.request('/api/sessions/session-1/export')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            schemaVersion: 2,
            exportedAt: 1_762_000_000_000,
            session,
            messages: [],
            scratchlist: []
        })
    })

    it('exports visible messages in chronological order', async () => {
        const session = createSession()
        const messages = [
            {
                id: 'msg-1',
                seq: 1,
                localId: null,
                content: { role: 'user', content: 'Hello' },
                createdAt: 1000,
                invokedAt: 1001,
                scheduledAt: null
            },
            {
                id: 'msg-2',
                seq: 2,
                localId: null,
                content: { role: 'agent', content: 'Hi there' },
                createdAt: 1002,
                invokedAt: 1002,
                scheduledAt: null
            }
        ]
        const { app } = createApp(session, {
            getSessionExport: () => ({
                type: 'success',
                payload: {
                    schemaVersion: 2,
                    exportedAt: 1_762_000_000_000,
                    session,
                    messages,
                    scratchlist: []
                }
            })
        })

        const response = await app.request('/api/sessions/session-1/export')

        expect(response.status).toBe(200)
        const body = await response.json() as { messages: Array<{ id: string }> }
        expect(body.messages.map((message) => message.id)).toEqual(['msg-1', 'msg-2'])
    })

    it('returns a structured warning instead of rejecting an export above the message threshold', async () => {
        const session = createSession()
        const warning = {
            type: 'warning' as const,
            count: 20_001,
            limit: 20_000,
            estimatedBytes: 12_345_678
        }
        const { app } = createApp(session, {
            getSessionExport: () => warning
        })

        const response = await app.request('/api/sessions/session-1/export')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual(warning)
    })

    it('passes an explicit force confirmation through for the complete export', async () => {
        const session = createSession()
        let receivedOptions: { force?: boolean } | undefined
        const payload = {
            schemaVersion: 2 as const,
            exportedAt: 1_762_000_000_000,
            session,
            messages: [],
            scratchlist: []
        }
        const { app } = createApp(session, {
            getSessionExport: (_sessionId, _session, options) => {
                receivedOptions = options
                return { type: 'success', payload }
            }
        })

        const response = await app.request('/api/sessions/session-1/export?force=true')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual(payload)
        expect(receivedOptions).toEqual({ force: true })
    })

    it('returns structured 413 details for exports over the resource limit', async () => {
        const session = createSession()
        const { app } = createApp(session, {
            getSessionExport: () => ({
                type: 'too-large',
                count: 20_001,
                estimatedBytes: 104_857_601,
                maxBytes: 104_857_600
            })
        })

        const response = await app.request('/api/sessions/session-1/export?force=true')

        expect(response.status).toBe(413)
        expect(await response.json()).toEqual({
            type: 'too-large',
            error: 'Session export exceeds the resource limit',
            code: 'session_export_too_large',
            count: 20_001,
            estimatedBytes: 104_857_601,
            maxBytes: 104_857_600
        })
    })

    it('rejects collaboration mode changes for local Codex sessions', async () => {
        const session = createSession({
            agentState: {
                controlledByUser: true,
                requests: {},
                completedRequests: {}
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/collaboration-mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'plan' })
        })

        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'Collaboration mode can only be changed for remote Codex sessions'
        })
        expect(applySessionConfigCalls).toEqual([])
    })

    it('rejects collaboration mode changes for non-Codex sessions', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude'
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/collaboration-mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'plan' })
        })

        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({
            error: 'Collaboration mode is only supported for Codex sessions'
        })
        expect(applySessionConfigCalls).toEqual([])
    })

    it('applies collaboration mode changes for remote Codex sessions', async () => {
        const { app, applySessionConfigCalls } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/collaboration-mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'plan' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { collaborationMode: 'plan' }]
        ])
    })

    it('rejects model reasoning effort changes for unsupported sessions', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude'
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model-reasoning-effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ modelReasoningEffort: 'high' })
        })

        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({
            error: 'Model reasoning effort is only supported for Codex and OpenCode sessions'
        })
        expect(applySessionConfigCalls).toEqual([])
    })

    it('rejects model reasoning effort changes for local Codex sessions', async () => {
        const session = createSession({
            agentState: {
                controlledByUser: true,
                requests: {},
                completedRequests: {}
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model-reasoning-effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ modelReasoningEffort: 'high' })
        })

        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'Model reasoning effort can only be changed for remote sessions'
        })
        expect(applySessionConfigCalls).toEqual([])
    })

    it('applies model reasoning effort changes for remote Codex sessions', async () => {
        const { app, applySessionConfigCalls } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/model-reasoning-effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ modelReasoningEffort: 'xhigh' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { modelReasoningEffort: 'xhigh' }]
        ])
    })



    it('applies model reasoning effort changes for remote OpenCode sessions', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'opencode'
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model-reasoning-effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ modelReasoningEffort: 'high' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { modelReasoningEffort: 'high' }]
        ])
    })

    it('applies fast service tier changes for remote Codex sessions', async () => {
        const { app, applySessionConfigCalls } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/service-tier', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ serviceTier: 'fast' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { serviceTier: 'fast' }]
        ])
    })

    it('persists an explicit Standard service tier (distinct from untouched)', async () => {
        const { app, applySessionConfigCalls } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/service-tier', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ serviceTier: 'standard' })
        })

        expect(response.status).toBe(200)
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { serviceTier: 'standard' }]
        ])
    })

    it('rejects unsupported service tier values', async () => {
        const { app, applySessionConfigCalls } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/service-tier', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ serviceTier: 'turbo' })
        })

        expect(response.status).toBe(400)
        expect(applySessionConfigCalls).toEqual([])
    })

    it('rejects service tier changes for local Codex sessions', async () => {
        const { app, applySessionConfigCalls } = createApp(
            createSession({
                agentState: {
                    controlledByUser: true,
                    requests: {},
                    completedRequests: {}
                }
            })
        )

        const response = await app.request('/api/sessions/session-1/service-tier', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ serviceTier: 'fast' })
        })

        expect(response.status).toBe(409)
        expect(applySessionConfigCalls).toEqual([])
    })

    it('applies model changes for remote Codex sessions', async () => {
        const { app, applySessionConfigCalls } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'gpt-5.5' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { model: 'gpt-5.5' }]
        ])
    })

    it('rejects model changes for local Codex sessions', async () => {
        const session = createSession({
            agentState: {
                controlledByUser: true,
                requests: {},
                completedRequests: {}
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'gpt-5.5' })
        })

        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'Model selection can only be changed for remote Codex sessions'
        })
        expect(applySessionConfigCalls).toEqual([])
    })

    it('applies model changes for OpenCode sessions', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'opencode'
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'ollama/exaone:4.5-33b-q8' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { model: 'ollama/exaone:4.5-33b-q8' }]
        ])
    })

    it('applies model changes for Gemini sessions (regression: opencode addition does not break Gemini)', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'gemini'
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'gemini-2.5-pro' })
        })

        expect(response.status).toBe(200)
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { model: 'gemini-2.5-pro' }]
        ])
    })

    it('applies model changes for Cursor sessions', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor'
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'sonnet' })
        })

        expect(response.status).toBe(200)
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { model: 'sonnet' }]
        ])
    })

    it('rejects model changes for local Cursor sessions', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor'
            },
            agentState: {
                controlledByUser: true,
                requests: {},
                completedRequests: {}
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'composer-2.5[fast=true]' })
        })

        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'Model selection can only be changed for remote Cursor sessions'
        })
        expect(applySessionConfigCalls).toEqual([])
    })

    it('applies model changes for remote Grok sessions', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'grok' }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'grok-4.5' })
        })

        expect(response.status).toBe(200)
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { model: 'grok-4.5' }]
        ])
    })

    it('rejects model changes for local Grok sessions', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'grok' },
            agentState: { controlledByUser: true, requests: {}, completedRequests: {} }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'grok-4.5' })
        })

        expect(response.status).toBe(409)
        expect(applySessionConfigCalls).toEqual([])
    })

    it('rejects effort changes for non-Claude sessions', async () => {
        const { app, applySessionConfigCalls } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ effort: 'high' })
        })

        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({
            error: 'Effort selection is not supported for this session type'
        })
        expect(applySessionConfigCalls).toEqual([])
    })

    it('applies effort changes for Claude sessions', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude'
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ effort: 'max' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { effort: 'max' }]
        ])
    })

    it('applies effort changes for remote Grok sessions and rejects local control', async () => {
        const remote = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'grok' }
        })
        const remoteApp = createApp(remote)
        const remoteResponse = await remoteApp.app.request('/api/sessions/session-1/effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ effort: 'low' })
        })
        expect(remoteResponse.status).toBe(200)
        expect(remoteApp.applySessionConfigCalls).toEqual([
            ['session-1', { effort: 'low' }]
        ])

        const local = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'grok' },
            agentState: { controlledByUser: true, requests: {}, completedRequests: {} }
        })
        const localApp = createApp(local)
        const localResponse = await localApp.app.request('/api/sessions/session-1/effort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ effort: 'low' })
        })
        expect(localResponse.status).toBe(409)
        expect(localApp.applySessionConfigCalls).toEqual([])
    })

    it('returns OpenCode reasoning effort options for active OpenCode sessions', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'opencode' }
        })
        const { app } = createApp(session)

        const response = await app.request('/api/sessions/session-1/opencode-reasoning-effort-options')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' }
            ],
            currentValue: 'low'
        })
    })

    it('returns Grok model and effort catalogs for active Grok sessions', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'grok' }
        })
        const { app } = createApp(session)

        const modelsResponse = await app.request('/api/sessions/session-1/grok-models')
        expect(modelsResponse.status).toBe(200)
        expect(await modelsResponse.json()).toMatchObject({
            success: true,
            currentModelId: 'grok-4.5'
        })

        const effortResponse = await app.request('/api/sessions/session-1/grok-reasoning-effort-options')
        expect(effortResponse.status).toBe(200)
        expect(await effortResponse.json()).toEqual({
            success: true,
            options: [{ value: 'low', name: 'Low' }],
            currentValue: 'low'
        })
    })

    it('rejects opencode-reasoning-effort-options for non-OpenCode sessions', async () => {
        const { app } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/opencode-reasoning-effort-options')

        expect(response.status).toBe(400)
    })

    it('returns OpenCode models for active OpenCode sessions', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'opencode' }
        })
        const { app } = createApp(session)

        const response = await app.request('/api/sessions/session-1/opencode-models')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            availableModels: [
                { modelId: 'ollama/exaone:4.5-33b-q8', name: 'Ollama (SER8)/EXAONE 4.5 33B Q8' },
                { modelId: 'mlx/qwen3:0.6b', name: 'MLX/Qwen3 0.6B' }
            ],
            currentModelId: 'ollama/exaone:4.5-33b-q8'
        })
    })

    it('returns Cursor models for active Cursor sessions', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'cursor' }
        })
        const { app } = createApp(session)

        const response = await app.request('/api/sessions/session-1/cursor-models')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            availableModels: [
                { modelId: 'composer-2.5', name: 'Composer 2.5' },
                { modelId: 'gpt-5.5-high-fast', name: 'GPT-5.5 High Fast' }
            ],
            currentModelId: 'composer-2.5'
        })
    })

    it('rejects cursor-models for non-Cursor sessions', async () => {
        const { app } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/cursor-models')

        expect(response.status).toBe(400)
    })

    it('rejects opencode-models for non-OpenCode sessions', async () => {
        const { app } = createApp(createSession())

        const response = await app.request('/api/sessions/session-1/opencode-models')

        expect(response.status).toBe(400)
    })

    it('rejects OpenCode plan mode changes for local sessions', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'opencode' },
            agentState: {
                controlledByUser: true,
                requests: {},
                completedRequests: {}
            }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/permission-mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'plan' })
        })

        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'OpenCode plan mode is only supported for remote sessions'
        })
        expect(applySessionConfigCalls).toEqual([])
    })

    it('applies OpenCode plan mode changes for remote sessions', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'opencode' }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/permission-mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'plan' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { permissionMode: 'plan' }]
        ])
    })

    it('applies permission mode changes for inactive sessions', async () => {
        const session = createSession({
            active: false,
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'claude' }
        })
        const { app, applySessionConfigCalls } = createApp(session)

        const response = await app.request('/api/sessions/session-1/permission-mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'bypassPermissions' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(applySessionConfigCalls).toEqual([
            ['session-1', { permissionMode: 'bypassPermissions' }]
        ])
    })

    it('rejects unsupported permission mode for flavor via resume body', async () => {
        const session = createSession({
            active: false,
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'codex' }
        })
        const { app } = createApp(session)

        const response = await app.request('/api/sessions/session-1/resume', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ permissionMode: 'bypassPermissions' })
        })

        expect(response.status).toBe(400)
    })

    it('passes permissionMode from resume body to resumeSession', async () => {
        const session = createSession({
            active: false,
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'claude' }
        })
        let capturedResumeOpts: { permissionMode?: string } | undefined
        const { app } = createApp(session, {
            resumeSession: async (sessionId, _namespace, resumeOpts) => {
                capturedResumeOpts = resumeOpts
                return { type: 'success', sessionId }
            }
        })

        const response = await app.request('/api/sessions/session-1/resume', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ permissionMode: 'bypassPermissions' })
        })

        expect(response.status).toBe(200)
        expect(capturedResumeOpts).toEqual({ permissionMode: 'bypassPermissions' })
    })

    it('returns 409 when resume token is unavailable', async () => {
        const session = createSession({
            active: false,
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'cursor' }
        })
        const { app } = createApp(session, {
            resumeSession: async () => ({
                type: 'error',
                message: 'Resume session ID unavailable. Start a new session in this directory, or retry after the agent has initialized.',
                code: 'resume_unavailable'
            })
        })

        const response = await app.request('/api/sessions/session-1/resume', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })

        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'Resume session ID unavailable. Start a new session in this directory, or retry after the agent has initialized.',
            code: 'resume_unavailable'
        })
    })

    it('falls back to metadata slash commands when RPC listing fails', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                slashCommands: ['help', 'memory', 'status']
            }
        })
        const { app } = createApp(session, {
            listSlashCommands: async () => {
                throw new Error('RPC unavailable')
            }
        })

        const response = await app.request('/api/sessions/session-1/slash-commands')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            commands: [
                { name: 'help', source: 'builtin' },
                { name: 'memory', source: 'builtin' },
                { name: 'status', source: 'builtin' }
            ]
        })
    })

    it('reopens an archived session and reports resumed=true', async () => {
        const session = createSession({
            active: false,
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor',
                cursorSessionId: 'cursor-thread-1',
                cursorSessionProtocol: 'acp',
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'User terminated'
            }
        })
        const reopenCalls: Array<[string, string]> = []
        const { app } = createApp(session, {
            reopenSession: async (sessionId, namespace) => {
                reopenCalls.push([sessionId, namespace])
                return { type: 'success', sessionId, resumed: true, cursorSessionProtocol: 'acp' }
            }
        })

        const response = await app.request('/api/sessions/session-1/reopen', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            ok: true,
            sessionId: 'session-1',
            resumed: true,
            cursorSessionProtocol: 'acp'
        })
        expect(reopenCalls).toEqual([['session-1', 'default']])
    })

    it('reopens a running session as an idempotent no-op (resumed=false)', async () => {
        const session = createSession({ active: true })
        const { app } = createApp(session, {
            reopenSession: async (sessionId) => ({ type: 'success', sessionId, resumed: false })
        })

        const response = await app.request('/api/sessions/session-1/reopen', { method: 'POST' })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            ok: true,
            sessionId: 'session-1',
            resumed: false
        })
    })

    it('returns 422 when a cursor archive is missing cursorSessionId', async () => {
        const session = createSession({
            active: false,
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor',
                lifecycleState: 'archived'
            }
        })
        const { app } = createApp(session, {
            reopenSession: async () => ({
                type: 'incomplete',
                message: 'Cursor session id is missing from metadata; reopen requires the original cursor chat id',
                missing: ['cursorSessionId']
            })
        })

        const response = await app.request('/api/sessions/session-1/reopen', { method: 'POST' })

        expect(response.status).toBe(422)
        expect(await response.json()).toEqual({
            error: 'Cursor session id is missing from metadata; reopen requires the original cursor chat id',
            missing: ['cursorSessionId']
        })
    })

    it('returns 404 when reopening a non-existent session', async () => {
        const session = createSession()
        const { app } = createApp(session, { sessionExists: false })

        const response = await app.request('/api/sessions/missing-id/reopen', { method: 'POST' })

        expect(response.status).toBe(404)
        expect(await response.json()).toEqual({ error: 'Session not found' })
    })

    it('maps engine resume_unavailable into a 409', async () => {
        const session = createSession({ active: false })
        const { app } = createApp(session, {
            reopenSession: async () => ({
                type: 'error',
                message: 'Resume session ID unavailable',
                code: 'resume_unavailable'
            })
        })

        const response = await app.request('/api/sessions/session-1/reopen', { method: 'POST' })

        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'Resume session ID unavailable',
            code: 'resume_unavailable'
        })
    })

    it('maps engine no_machine_online into a 503', async () => {
        const session = createSession({ active: false })
        const { app } = createApp(session, {
            reopenSession: async () => ({
                type: 'error',
                message: 'No machine online',
                code: 'no_machine_online'
            })
        })

        const response = await app.request('/api/sessions/session-1/reopen', { method: 'POST' })

        expect(response.status).toBe(503)
        expect((await response.json() as { code: string }).code).toBe('no_machine_online')
    })

    it('merges RPC and metadata slash commands without hiding built-ins', async () => {
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                slashCommands: ['help', 'memory']
            }
        })
        const { app } = createApp(session, {
            listSlashCommands: async () => ({
                success: true,
                commands: [
                    { name: 'clear', source: 'builtin' },
                    { name: 'project-only', source: 'project', content: 'Project prompt' }
                ]
            })
        })

        const response = await app.request('/api/sessions/session-1/slash-commands')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            commands: [
                { name: 'help', source: 'builtin' },
                { name: 'memory', source: 'builtin' },
                { name: 'clear', source: 'builtin' },
                { name: 'project-only', source: 'project', content: 'Project prompt' }
            ]
        })
    })

    // tiann/hapi#916: archive endpoint must be idempotent for already-archived
    // rows and for split-brain rows whose CLI is gone but the in-memory `active`
    // flag has not been reconciled to false yet.
    describe('POST /sessions/:id/archive (tiann/hapi#916)', () => {
        it('returns 2xx and calls archiveSession for an active session', async () => {
            const calls: string[] = []
            const session = createSession({ active: true })
            const { app } = createApp(session, {
                archiveSession: async (sessionId: string) => { calls.push(sessionId) }
            })

            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })

            expect(response.status).toBe(200)
            expect(await response.json()).toEqual({ ok: true })
            expect(calls).toEqual(['session-1'])
        })

        it('archives an active session with stale archived lifecycle metadata', async () => {
            const calls: string[] = []
            const session = createSession({
                active: true,
                metadata: {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'codex',
                    lifecycleState: 'archived'
                }
            })
            const { app } = createApp(session, {
                archiveSession: async (sessionId: string) => { calls.push(sessionId) }
            })

            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })

            expect(response.status).toBe(200)
            expect(calls).toEqual(['session-1'])
            expect(await response.json()).toEqual({ ok: true })
        })

        it('returns 2xx and skips archiveSession when the row is already archived (idempotent)', async () => {
            let called = false
            const session = createSession({
                active: false,
                metadata: {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'codex',
                    lifecycleState: 'archived',
                    archivedBy: 'cli',
                    archiveReason: 'User terminated'
                }
            })
            const { app } = createApp(session, {
                archiveSession: async () => { called = true }
            })

            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })

            expect(response.status).toBe(200)
            expect(await response.json()).toEqual({ ok: true, alreadyArchived: true })
            expect(called).toBe(false)
        })

        it('returns 2xx when the active session\'s CLI is gone — engine.archiveSession swallows the missing-RPC error', async () => {
            // Pre-fix this returned 500 because rpcGateway.killSession threw
            // 'RPC handler not registered'. Post-fix the engine narrows on
            // RpcTargetMissingError and still flips lifecycle to archived.
            const session = createSession({ active: true })
            const { app } = createApp(session, {
                archiveSession: async () => {
                    // Simulates the post-fix behavior: engine catches the
                    // RpcTargetMissingError, calls markSessionArchivedFromHub,
                    // and returns normally.
                }
            })

            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })

            expect(response.status).toBe(200)
            expect(await response.json()).toEqual({ ok: true })
        })

        it('still surfaces a 5xx for non-RPC errors (e.g. DB write failure)', async () => {
            const session = createSession({ active: true })
            const { app } = createApp(session, {
                archiveSession: async () => {
                    throw new Error('DB write failed')
                }
            })

            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })
            expect(response.status).toBe(500)
        })

        it('returns 404 when the session id is unknown', async () => {
            const session = createSession()
            const { app } = createApp(session, { sessionExists: false })

            const response = await app.request('/api/sessions/missing-id/archive', { method: 'POST' })

            expect(response.status).toBe(404)
            expect(await response.json()).toEqual({ error: 'Session not found' })
        })

        it('returns 409 for an inactive non-archived row whose lifecycle is not running', async () => {
            let called = false
            const session = createSession({ active: false })
            const { app } = createApp(session, {
                archiveSession: async () => { called = true }
            })

            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })

            expect(response.status).toBe(409)
            expect(await response.json()).toEqual({ error: 'Session is inactive' })
            expect(called).toBe(false)
        })

        it('returns 2xx for an inactive split-brain row still marked lifecycleState=running', async () => {
            const calls: string[] = []
            const session = createSession({
                active: false,
                metadata: {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'codex',
                    lifecycleState: 'running'
                }
            })
            const { app } = createApp(session, {
                archiveSession: async (sessionId: string) => { calls.push(sessionId) }
            })

            const response = await app.request('/api/sessions/session-1/archive', { method: 'POST' })

            expect(response.status).toBe(200)
            expect(await response.json()).toEqual({ ok: true })
            expect(calls).toEqual(['session-1'])
        })
    })

    it('forks via POST /sessions/:id/fork and returns the child session id', async () => {
        const calls: Array<{ sessionId: string; namespace: string; messageLocalId?: string }> = []
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'codex',
                capabilities: { conversationHistory: { forkCurrent: true } }
            }
        })
        const { app } = createApp(session, {
            forkConversation: async (sessionId, namespace, messageLocalId) => {
                calls.push({ sessionId, namespace, messageLocalId })
                return { type: 'success', sessionId: 'forked-child' }
            }
        })

        const response = await app.request('/api/sessions/session-1/fork', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ sessionId: 'forked-child' })
        expect(calls).toEqual([{ sessionId: 'session-1', namespace: 'default', messageLocalId: undefined }])
    })

    it('hands off an inactive session to another agent via POST /sessions/:id/handoff', async () => {
        const calls: Array<{ sessionId: string; namespace: string; body: unknown }> = []
        const session = createSession({
            active: false,
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'codex' }
        })
        const { app } = createApp(session, {
            handoffSession: async (sessionId, namespace, input) => {
                calls.push({ sessionId, namespace, body: input })
                return {
                    type: 'success',
                    sessionId: 'handoff-child',
                    title: 'Project → Antigravity',
                    includedMessages: 12,
                    totalMessages: 15,
                    truncated: true
                }
            }
        })

        const response = await app.request('/api/sessions/session-1/handoff', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                agent: 'agy',
                permissionMode: 'always-proceed',
                instruction: 'Continue the refactor'
            })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            sessionId: 'handoff-child',
            includedMessages: 12,
            totalMessages: 15,
            truncated: true
        })
        expect(calls).toEqual([{
            sessionId: 'session-1',
            namespace: 'default',
            body: {
                agent: 'agy',
                permissionMode: 'always-proceed',
                instruction: 'Continue the refactor'
            }
        }])
    })

    it('maps handoff errors to HTTP statuses on POST /sessions/:id/handoff', async () => {
        const { app } = createApp(createSession(), {
            handoffSession: async () => ({
                type: 'error',
                code: 'no_machine_online',
                message: 'No online machine available for this session'
            })
        })

        const invalidRes = await app.request('/api/sessions/session-1/handoff', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })
        expect(invalidRes.status).toBe(400)

        const offlineRes = await app.request('/api/sessions/session-1/handoff', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent: 'claude' })
        })
        expect(offlineRes.status).toBe(503)
        expect(await offlineRes.json()).toEqual({
            error: 'No online machine available for this session',
            code: 'no_machine_online'
        })
    })

    it('passes the no-answer code of a failed /btw on to the web', async () => {
        const session = createSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'claude' }
        })
        const { app } = createApp(session, {
            askSideQuestion: async () => {
                throw new SideQuestionFailedError('Claude returned no answer (error_max_turns, tool_use)', 'side_question_no_answer')
            }
        })

        const response = await app.request('/api/sessions/session-1/btw', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ question: 'How far along?' })
        })

        expect(response.status).toBe(502)
        expect(await response.json()).toEqual({
            error: 'Claude returned no answer (error_max_turns, tool_use)',
            code: 'side_question_no_answer'
        })
    })

    it('rewinds via POST /sessions/:id/rewind', async () => {
        const calls: Array<{ sessionId: string; messageLocalId: string }> = []
        const session = createSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'codex',
                capabilities: { conversationHistory: { rewindToMessage: true } }
            }
        })
        const { app } = createApp(session, {
            rewindConversation: async (sessionId, _namespace, messageLocalId) => {
                calls.push({ sessionId, messageLocalId })
                return { type: 'success' }
            }
        })

        const response = await app.request('/api/sessions/session-1/rewind', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ messageLocalId: 'local-2' })
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ success: true })
        expect(calls).toEqual([{ sessionId: 'session-1', messageLocalId: 'local-2' }])
    })

    it('rejects rewind without messageLocalId', async () => {
        const { app } = createApp(createSession())
        const response = await app.request('/api/sessions/session-1/rewind', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })
        expect(response.status).toBe(400)
    })

    it('honors optional limit on GET /sessions after sort', async () => {
        const sessions = [
            createSession({ id: 'older-active', active: true, updatedAt: 10 }),
            createSession({ id: 'newer-active', active: true, updatedAt: 20 }),
            createSession({ id: 'inactive', active: false, updatedAt: 30 })
        ]
        const scheduledIds: string[][] = []
        const engine = {
            getSessionsByNamespace: () => sessions,
            getFutureScheduledMessageCounts: (ids: string[]) => {
                scheduledIds.push(ids)
                return new Map(ids.map((id) => [id, 0]))
            },
            getNextScheduledAtBySessionIds: (_ids: string[]) => new Map<string, number>(),
            resolveSessionAccess: () => ({ ok: false, reason: 'not-found' as const })
        } as unknown as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine, new Store(':memory:')))

        const limited = await app.request('/api/sessions?limit=2')
        expect(limited.status).toBe(200)
        const limitedBody = await limited.json() as { sessions: Array<{ id: string }> }
        expect(limitedBody.sessions.map((s) => s.id)).toEqual(['newer-active', 'older-active'])
        expect(scheduledIds.at(-1)).toEqual(['newer-active', 'older-active'])

        const unlimited = await app.request('/api/sessions')
        expect(unlimited.status).toBe(200)
        const unlimitedBody = await unlimited.json() as { sessions: Array<{ id: string }> }
        expect(unlimitedBody.sessions).toHaveLength(3)
    })

    it('order=updatedAt truncates newest-first including inactive peers', async () => {
        const sessions = [
            createSession({ id: 'old-active', active: true, updatedAt: 10 }),
            createSession({ id: 'new-inactive', active: false, updatedAt: 50 }),
            createSession({ id: 'mid-active', active: true, updatedAt: 20 })
        ]
        const engine = {
            getSessionsByNamespace: () => sessions,
            getFutureScheduledMessageCounts: (ids: string[]) => new Map(ids.map((id) => [id, 0])),
            getNextScheduledAtBySessionIds: (_ids: string[]) => new Map<string, number>(),
            resolveSessionAccess: () => ({ ok: false, reason: 'not-found' as const })
        } as unknown as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine, new Store(':memory:')))

        const response = await app.request('/api/sessions?limit=1&order=updatedAt')
        expect(response.status).toBe(200)
        const body = await response.json() as { sessions: Array<{ id: string }> }
        expect(body.sessions.map((s) => s.id)).toEqual(['new-inactive'])
    })

    it('exposes archivedTaskId on GET and rejects reopen/resume/rewind/btw/upload for archived task sessions', async () => {
        const store = new Store(':memory:')
        store.sessions.getOrCreateSession('sess-arch', { path: '/repo', host: 'm1' }, null, 'default', undefined, undefined, undefined, 'sess-arch')
        const task = store.tasks.create({
            namespace: 'default',
            title: 'Archived work',
            prompt: 'p',
            workdir: '/repo',
            machineId: 'm1',
            column: 'done',
            spawn: { flavor: 'claude' }
        })
        const started = store.tasks.startRun({
            taskId: task.id,
            namespace: 'default',
            origin: 'user',
            sessionId: 'sess-arch',
            column: 'done'
        })
        if (started.outcome === 'started') {
            store.tasks.finishRun(started.run.id, { status: 'succeeded', column: 'done' })
        }
        store.tasks.archive(task.id, 'default')

        const session = createSession({ id: 'sess-arch', active: true, metadata: { path: '/repo', host: 'm1', flavor: 'claude' } })
        let reopenCalls = 0
        let resumeCalls = 0
        const engine = {
            resolveSessionAccess: () => ({ ok: true as const, sessionId: 'sess-arch', session }),
            reopenSession: async () => { reopenCalls += 1; return { type: 'success' as const, sessionId: 'sess-arch', resumed: true } },
            resumeSession: async () => { resumeCalls += 1; return { type: 'success' as const, sessionId: 'sess-arch' } },
            rewindConversation: async () => ({ type: 'success' as const }),
            askSideQuestion: async () => ({ answer: 'ok' }),
            uploadFile: async () => ({ success: true })
        } as unknown as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine, store))

        const getRes = await app.request('/api/sessions/sess-arch')
        expect(getRes.status).toBe(200)
        expect(await getRes.json()).toMatchObject({ archivedTaskId: task.id })

        const reopenRes = await app.request('/api/sessions/sess-arch/reopen', { method: 'POST' })
        expect(reopenRes.status).toBe(409)
        expect(await reopenRes.json()).toMatchObject({ code: 'task_archived', taskId: task.id })
        expect(reopenCalls).toBe(0)

        const resumeRes = await app.request('/api/sessions/sess-arch/resume', { method: 'POST' })
        expect(resumeRes.status).toBe(409)
        expect(await resumeRes.json()).toMatchObject({ code: 'task_archived', taskId: task.id })
        expect(resumeCalls).toBe(0)

        const rewindRes = await app.request('/api/sessions/sess-arch/rewind', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ messageLocalId: 'm1' })
        })
        expect(rewindRes.status).toBe(409)
        expect(await rewindRes.json()).toMatchObject({ code: 'task_archived' })

        const btwRes = await app.request('/api/sessions/sess-arch/btw', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ question: 'hi' })
        })
        expect(btwRes.status).toBe(409)
        expect(await btwRes.json()).toMatchObject({ code: 'task_archived' })

        // Unarchiving lifts the lock immediately.
        store.tasks.unarchive(task.id, 'default')
        const getUnarchived = await app.request('/api/sessions/sess-arch')
        expect(getUnarchived.status).toBe(200)
        expect((await getUnarchived.json() as { archivedTaskId?: string }).archivedTaskId).toBeUndefined()

        const reopenAfter = await app.request('/api/sessions/sess-arch/reopen', { method: 'POST' })
        expect(reopenAfter.status).toBe(200)
        expect(reopenCalls).toBe(1)
    })

    it('exposes usage-limit-continue and queue pause/resume endpoints', async () => {
        let usageLimitContinue: { resetsAt: number; rateLimitType: string | null } | null = {
            resetsAt: 1_770_000_300_000,
            rateLimitType: 'five_hour'
        }
        let queuePause: { reason: 'failed' | 'stopped' | 'restarted'; pausedAt: number; pausedAtSeq: number | null } | null = {
            reason: 'failed',
            pausedAt: 1_770_000_000_000,
            pausedAtSeq: 12
        }
        const session = {
            id: 'sess-self-heal',
            namespace: 'default',
            seq: 1,
            createdAt: 1,
            updatedAt: 1,
            active: true,
            activeAt: 1,
            metadata: { path: '/workspace/demo', host: 'h' },
            metadataVersion: 1,
            agentState: null,
            agentStateVersion: 1,
            thinking: false,
            thinkingAt: 0,
            usageLimitContinue,
            queuePause
        } as unknown as Session

        const engine = {
            resolveSessionAccess: () => ({ ok: true as const, sessionId: 'sess-self-heal', session }),
            getUsageLimitContinueState: () => usageLimitContinue,
            cancelUsageLimitContinue: () => {
                const had = usageLimitContinue !== null
                usageLimitContinue = null
                return had
            },
            getQueuePauseState: () => queuePause,
            resumeQueuedMessages: () => {
                const had = queuePause !== null
                queuePause = null
                return { resumed: had, releasedCount: had ? 2 : 0 }
            }
        } as unknown as Partial<SyncEngine>

        const store = new Store(':memory:')
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine, store))

        try {
            const getLimitRes = await app.request('/api/sessions/sess-self-heal/usage-limit-continue')
            expect(getLimitRes.status).toBe(200)
            expect(await getLimitRes.json()).toEqual({
                usageLimitContinue: { resetsAt: 1_770_000_300_000, rateLimitType: 'five_hour' }
            })

            const delLimitRes = await app.request('/api/sessions/sess-self-heal/usage-limit-continue', { method: 'DELETE' })
            expect(delLimitRes.status).toBe(200)
            expect(await delLimitRes.json()).toEqual({ ok: true, cancelled: true })

            const getPauseRes = await app.request('/api/sessions/sess-self-heal/queue/pause')
            expect(getPauseRes.status).toBe(200)
            expect(await getPauseRes.json()).toEqual({
                queuePause: { reason: 'failed', pausedAt: 1_770_000_000_000, pausedAtSeq: 12 }
            })

            const resumeRes = await app.request('/api/sessions/sess-self-heal/queue/resume', { method: 'POST' })
            expect(resumeRes.status).toBe(200)
            expect(await resumeRes.json()).toEqual({ ok: true, resumed: true, releasedCount: 2 })
        } finally {
            store.close()
        }
    })

})
