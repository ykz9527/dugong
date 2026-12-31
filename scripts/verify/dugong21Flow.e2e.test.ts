import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    CREATABLE_AGENT_FLAVORS,
    HUB_DOMAIN_EVENT,
    type AssistantMemory,
    type AssistantProposal,
    type BatchMergeTasksResponse,
    type TaskQueuePulseResponse,
    type WorkGraphEvent,
    type WorktreeCommitsResponse
} from '@hapi/protocol'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { CURRENT_MACHINE_CAPABILITIES } from '@hapi/protocol/runnerCapabilities'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { io, type Socket } from 'socket.io-client'
import { Store } from '../../hub/src/store'
import { resolveBrowserExecutable } from './browser'
import { FORBIDDEN_ONLINE_PORTS } from './isolation'
import { startVerifyEnvironment, stopVerifyEnvironment } from './lifecycle'
import { isPidAlive } from './processControl'
import type { VerifyState } from './types'

const DEMO_REPO = '/workspace/demo-repo'
const DEMO_GOAL_REPO = '/workspace/demo-goal'
const MACHINE_ID = 'demo-runner-21'
const DEMO_FLAVOR = CREATABLE_AGENT_FLAVORS[1] ?? CREATABLE_AGENT_FLAVORS[0]
const MODEL_PROBE_RPC_METHODS = Object.values(RPC_METHODS).filter((method) =>
    /^list.*(Models|ReasoningEffortOptions)/i.test(method)
)
const DESKTOP = { width: 1440, height: 900 }
const MOBILE = { width: 390, height: 844 }

const tempRoot = mkdtempSync(join(tmpdir(), 'dg-21-flow-e2e-'))
const stateDir = join(tempRoot, 'state')
const evidenceDir = join(tempRoot, 'evidence')

type SessionAttachOptions = {
    thinking: boolean
    agentState?: {
        controlledByUser?: boolean
        requests?: Record<string, { tool: string; arguments: unknown; createdAt?: number }>
        completedRequests?: Record<string, { tool: string; arguments: unknown; status: string; decision?: string }>
    }
    agentStateVersion?: number
    worktreeGit?: {
        aheadCount: number
        dirty: boolean
    }
}

type PermissionDecisionLog = {
    sessionId: string
    requestId: string
    approved: boolean
}

type MockRunnerHandle = {
    attachSession: (sessionId: string, options: SessionAttachOptions) => Promise<void>
    emitAssistantMessage: (sessionId: string, text: string) => void
    detachSession: (sessionId: string) => void
    permissionDecisions: PermissionDecisionLog[]
    close: () => void
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<{ status: number; data: T }> {
    const res = await fetch(url, init)
    const text = await res.text()
    let data: unknown = null
    try {
        data = text ? JSON.parse(text) : null
    } catch {
        data = { raw: text }
    }
    return { status: res.status, data: data as T }
}

function userEnvelope(text: string) {
    return {
        role: 'user',
        content: { type: 'text', text },
        meta: { sentFrom: 'webapp' }
    }
}

function assistantEnvelope(text: string, uuid: string) {
    return {
        role: 'agent',
        content: {
            type: 'output',
            data: {
                type: 'assistant',
                uuid,
                message: {
                    role: 'assistant',
                    model: 'demo-model',
                    content: [{ type: 'text', text }]
                }
            }
        },
        meta: { sentFrom: 'verify-seed' }
    }
}

function attachSessionToTask(
    dbPath: string,
    taskId: string,
    sessionId: string,
    column: string,
    options?: {
        activeSession?: boolean
        branch?: string | null
        worktreePath?: string | null
        baseRef?: string | null
        lastError?: string | null
        updatedAt?: number
    }
): void {
    const db = new Database(dbPath)
    db.exec('PRAGMA busy_timeout = 5000;')
    const now = options?.updatedAt ?? Date.now()
    const activeSession = options?.activeSession ?? false
    try {
        db.prepare(`
            UPDATE tasks
            SET current_session_id = ?,
                column_id = ?,
                last_run_status = ?,
                branch = COALESCE(?, branch),
                worktree_path = COALESCE(?, worktree_path),
                base_ref = COALESCE(?, base_ref),
                last_error = COALESCE(?, last_error),
                updated_at = ?
            WHERE id = ?
        `).run(
            sessionId,
            column,
            column === 'running' ? 'running' : column === 'blocked' ? 'failed' : 'succeeded',
            options?.branch ?? null,
            options?.worktreePath ?? null,
            options?.baseRef ?? null,
            options?.lastError ?? null,
            now,
            taskId
        )
        db.prepare(`
            UPDATE sessions
            SET task_id = ?, active = ?, active_at = ?, updated_at = ?
            WHERE id = ?
        `).run(taskId, activeSession ? 1 : 0, now, now, sessionId)
        db.prepare('UPDATE messages SET invoked_at = created_at WHERE session_id = ? AND invoked_at IS NULL')
            .run(sessionId)
    } finally {
        db.close()
    }
}

function updateTaskTimestampsAndError(
    dbPath: string,
    taskId: string,
    patch: { updatedAt?: number; lastError?: string | null; branch?: string | null; worktreePath?: string | null; baseRef?: string | null }
): void {
    const db = new Database(dbPath)
    db.exec('PRAGMA busy_timeout = 5000;')
    try {
        if (patch.updatedAt !== undefined) {
            db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(patch.updatedAt, taskId)
        }
        if (patch.lastError !== undefined) {
            db.prepare('UPDATE tasks SET last_error = ? WHERE id = ?').run(patch.lastError, taskId)
        }
        if (patch.branch !== undefined) {
            db.prepare('UPDATE tasks SET branch = ? WHERE id = ?').run(patch.branch, taskId)
        }
        if (patch.worktreePath !== undefined) {
            db.prepare('UPDATE tasks SET worktree_path = ? WHERE id = ?').run(patch.worktreePath, taskId)
        }
        if (patch.baseRef !== undefined) {
            db.prepare('UPDATE tasks SET base_ref = ? WHERE id = ?').run(patch.baseRef, taskId)
        }
    } finally {
        db.close()
    }
}

async function startMockRunner(hubUrl: string, cliToken: string): Promise<MockRunnerHandle> {
    const machineRes = await apiJson<{ machine?: { id: string } }>(`${hubUrl}/cli/machines`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${cliToken}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            id: MACHINE_ID,
            metadata: {
                host: 'demo-workstation',
                platform: 'linux',
                happyCliVersion: '0.30.0',
                homeDir: '/workspace',
                workspaceRoots: [DEMO_REPO, DEMO_GOAL_REPO],
                displayName: 'Demo Runner 2.1',
                capabilities: [...CURRENT_MACHINE_CAPABILITIES]
            },
            runnerState: {
                status: 'running',
                pid: process.pid,
                startedAt: Date.now()
            }
        })
    })
    if (machineRes.status !== 200) {
        throw new Error(`Mock machine registration failed: ${machineRes.status}`)
    }

    const permissionDecisions: PermissionDecisionLog[] = []
    const sessionSockets = new Map<string, {
        socket: Socket
        timer: ReturnType<typeof setInterval>
        thinking: boolean
        agentState: {
            controlledByUser?: boolean
            requests: Record<string, { tool: string; arguments: unknown; createdAt?: number }>
            completedRequests: Record<string, { tool: string; arguments: unknown; status: string; decision?: string }>
        }
        agentStateVersion: number
        worktreeGit?: { aheadCount: number; dirty: boolean }
    }>()

    const pushAgentStateUpdate = async (sessionId: string): Promise<void> => {
        const entry = sessionSockets.get(sessionId)
        if (!entry) return
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const ack = await new Promise<{ result: string; version?: number }>((resolveAck) => {
                entry.socket.emit(
                    'update-state',
                    {
                        sid: sessionId,
                        expectedVersion: entry.agentStateVersion,
                        agentState: entry.agentState
                    },
                    (resp: { result: string; version?: number }) => resolveAck(resp)
                )
            })
            if (ack.result === 'success' && typeof ack.version === 'number') {
                entry.agentStateVersion = ack.version
                return
            }
            if (ack.result === 'version-mismatch' && typeof ack.version === 'number') {
                entry.agentStateVersion = ack.version
                continue
            }
            return
        }
    }

    const attachSession = async (sessionId: string, options: SessionAttachOptions): Promise<void> => {
        const existing = sessionSockets.get(sessionId)
        if (existing) {
            existing.thinking = options.thinking
            if (options.worktreeGit !== undefined) existing.worktreeGit = options.worktreeGit
            if (options.agentState) {
                existing.agentState = {
                    controlledByUser: options.agentState.controlledByUser ?? false,
                    requests: { ...(options.agentState.requests ?? {}) },
                    completedRequests: { ...(options.agentState.completedRequests ?? {}) }
                }
            }
            existing.socket.emit('session-alive', {
                sid: sessionId,
                time: Date.now(),
                thinking: options.thinking,
                mode: 'remote'
            })
            return
        }

        const sSocket = io(`${hubUrl}/cli`, {
            transports: ['websocket'],
            path: '/socket.io/',
            auth: {
                token: cliToken,
                clientType: 'session-scoped',
                sessionId
            }
        })
        await new Promise<void>((resolveReady, rejectReady) => {
            const timeout = setTimeout(() => rejectReady(new Error(`Session socket timeout: ${sessionId}`)), 10_000)
            sSocket.once('connect', () => {
                clearTimeout(timeout)
                resolveReady()
            })
            sSocket.once('connect_error', (err) => {
                clearTimeout(timeout)
                rejectReady(err)
            })
        })

        const stateEntry = {
            socket: sSocket,
            timer: null as unknown as ReturnType<typeof setInterval>,
            thinking: options.thinking,
            agentState: {
                controlledByUser: options.agentState?.controlledByUser ?? false,
                requests: { ...(options.agentState?.requests ?? {}) },
                completedRequests: { ...(options.agentState?.completedRequests ?? {}) }
            },
            agentStateVersion: options.agentStateVersion ?? 0,
            worktreeGit: options.worktreeGit
        }

        sSocket.emit('rpc-register', { method: `${sessionId}:${RPC_METHODS.Abort}` })
        sSocket.emit('rpc-register', { method: `${sessionId}:${RPC_METHODS.KillSession}` })
        sSocket.emit('rpc-register', { method: `${sessionId}:${RPC_METHODS.Permission}` })
        sSocket.emit('rpc-register', { method: `${sessionId}:${RPC_METHODS.Bash}` })
        for (const method of MODEL_PROBE_RPC_METHODS) {
            sSocket.emit('rpc-register', { method: `${sessionId}:${method}` })
        }

        sSocket.on('rpc-request', (req: { method: string; params: string }, cb: (resp: string) => void) => {
            let parsedParams: Record<string, unknown> = {}
            try {
                parsedParams = req.params ? JSON.parse(req.params) as Record<string, unknown> : {}
            } catch {
                parsedParams = {}
            }

            if (req.method === `${sessionId}:${RPC_METHODS.Permission}`) {
                const requestId = typeof parsedParams.id === 'string' ? parsedParams.id : ''
                const approved = parsedParams.approved === true
                permissionDecisions.push({ sessionId, requestId, approved })
                const existingReq = stateEntry.agentState.requests[requestId]
                if (existingReq) {
                    delete stateEntry.agentState.requests[requestId]
                    stateEntry.agentState.completedRequests[requestId] = {
                        tool: existingReq.tool,
                        arguments: existingReq.arguments,
                        status: approved ? 'approved' : 'denied',
                        decision: approved ? 'approved' : 'denied'
                    }
                }
                void pushAgentStateUpdate(sessionId).finally(() => {
                    cb(JSON.stringify({ ok: true }))
                })
                return
            }

            if (req.method === `${sessionId}:${RPC_METHODS.Bash}`) {
                const command = typeof parsedParams.command === 'string' ? parsedParams.command : ''
                const gitCfg = stateEntry.worktreeGit
                if (gitCfg && /git\s+.*status\s+--porcelain/i.test(command)) {
                    cb(JSON.stringify({
                        success: true,
                        stdout: gitCfg.dirty ? ' M src/demo.ts\n' : '',
                        stderr: '',
                        exitCode: 0
                    }))
                    return
                }
                if (gitCfg && /git\s+.*rev-list\s+--count/i.test(command)) {
                    cb(JSON.stringify({
                        success: true,
                        stdout: `${gitCfg.aheadCount}\n`,
                        stderr: '',
                        exitCode: 0
                    }))
                    return
                }
                cb(JSON.stringify({ success: true, stdout: '', stderr: '', exitCode: 0 }))
                return
            }

            if (/ReasoningEffortOptions/i.test(req.method)) {
                cb(JSON.stringify({ success: true, options: [], currentValue: null }))
                return
            }
            if (/list.*Models/i.test(req.method)) {
                cb(JSON.stringify({ success: true, models: [], availableModels: [] }))
                return
            }
            cb(JSON.stringify({ ok: true }))
        })

        const emitAlive = () => {
            sSocket.emit('session-alive', {
                sid: sessionId,
                time: Date.now(),
                thinking: stateEntry.thinking,
                mode: 'remote'
            })
        }
        emitAlive()
        stateEntry.timer = setInterval(emitAlive, 5_000)
        sessionSockets.set(sessionId, stateEntry)
    }

    const emitAssistantMessage = (sessionId: string, text: string): void => {
        const entry = sessionSockets.get(sessionId)
        if (!entry) {
            throw new Error(`Session not attached to mock runner: ${sessionId}`)
        }
        entry.thinking = true
        entry.socket.emit('session-alive', {
            sid: sessionId,
            time: Date.now(),
            thinking: true,
            mode: 'remote'
        })
        entry.socket.emit('message', {
            sid: sessionId,
            message: userEnvelope('同步最新目标进展')
        })
        entry.socket.emit('message', {
            sid: sessionId,
            message: assistantEnvelope(text, randomUUID())
        })
        entry.thinking = false
        entry.socket.emit('session-alive', {
            sid: sessionId,
            time: Date.now(),
            thinking: false,
            mode: 'remote'
        })
    }

    const detachSession = (sessionId: string): void => {
        const entry = sessionSockets.get(sessionId)
        if (!entry) return
        clearInterval(entry.timer)
        entry.socket.emit('session-end', { sid: sessionId, time: Date.now() })
        entry.socket.disconnect()
        sessionSockets.delete(sessionId)
    }

    const machineSocket = io(`${hubUrl}/cli`, {
        transports: ['websocket'],
        path: '/socket.io/',
        auth: {
            token: cliToken,
            clientType: 'machine-scoped',
            machineId: MACHINE_ID
        }
    })
    await new Promise<void>((resolveConnect, rejectConnect) => {
        const timeout = setTimeout(() => rejectConnect(new Error('Mock runner socket timeout')), 10_000)
        machineSocket.once('connect', () => {
            clearTimeout(timeout)
            resolveConnect()
        })
        machineSocket.once('connect_error', (err) => {
            clearTimeout(timeout)
            rejectConnect(err)
        })
    })

    machineSocket.emit('rpc-register', { method: `${MACHINE_ID}:path-exists` })
    machineSocket.emit('rpc-register', { method: `${MACHINE_ID}:spawn-happy-session` })
    machineSocket.emit('rpc-register', { method: `${MACHINE_ID}:stop-session` })
    machineSocket.emit('rpc-register', { method: `${MACHINE_ID}:list-directory` })
    for (const method of MODEL_PROBE_RPC_METHODS) {
        machineSocket.emit('rpc-register', { method: `${MACHINE_ID}:${method}` })
    }
    machineSocket.emit('machine-alive', { machineId: MACHINE_ID, time: Date.now() })
    const aliveTimer = setInterval(() => {
        machineSocket.emit('machine-alive', { machineId: MACHINE_ID, time: Date.now() })
    }, 8_000)

    machineSocket.on('rpc-request', async (req: { method: string; params: string }, cb: (resp: string) => void) => {
        try {
            const params = req.params ? JSON.parse(req.params) as Record<string, unknown> : {}
            if (req.method === `${MACHINE_ID}:path-exists`) {
                const paths = Array.isArray(params.paths) ? params.paths.filter((p): p is string => typeof p === 'string') : []
                const exists: Record<string, boolean> = {}
                for (const p of paths) {
                    exists[p] = p === DEMO_REPO || p === `${DEMO_REPO}/.git` || p === DEMO_GOAL_REPO || p === `${DEMO_GOAL_REPO}/.git`
                }
                cb(JSON.stringify({ exists }))
                return
            }
            if (req.method === `${MACHINE_ID}:list-directory`) {
                cb(JSON.stringify({ success: true, entries: [] }))
                return
            }
            if (req.method === `${MACHINE_ID}:stop-session`) {
                const sid = typeof params.sessionId === 'string' ? params.sessionId : ''
                if (sid) detachSession(sid)
                cb(JSON.stringify({ status: 'stopped' }))
                return
            }
            if (req.method === `${MACHINE_ID}:spawn-happy-session`) {
                const directory = typeof params.directory === 'string' ? params.directory : DEMO_REPO
                const agent = typeof params.agent === 'string' ? params.agent : DEMO_FLAVOR
                const createRes = await apiJson<{ session?: { id: string } }>(`${hubUrl}/cli/sessions`, {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${cliToken}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        tag: `mock-spawn-${randomUUID()}`,
                        metadata: {
                            path: directory,
                            host: 'demo-workstation',
                            machineId: MACHINE_ID,
                            flavor: agent,
                            version: '0.30.0',
                            name: 'Spawned Session'
                        },
                        agentState: {
                            controlledByUser: false,
                            requests: {},
                            completedRequests: {}
                        }
                    })
                })
                const sessionId = createRes.data?.session?.id
                if (!sessionId) {
                    cb(JSON.stringify({ type: 'error', errorMessage: `Failed to spawn session: ${createRes.status}` }))
                    return
                }
                await attachSession(sessionId, { thinking: false })
                cb(JSON.stringify({ type: 'success', sessionId }))
                return
            }
            if (/ReasoningEffortOptions/i.test(req.method)) {
                cb(JSON.stringify({ success: true, options: [], currentValue: null }))
                return
            }
            if (/list.*Models/i.test(req.method)) {
                cb(JSON.stringify({ success: true, models: [], availableModels: [] }))
                return
            }
            cb(JSON.stringify({ error: `Unhandled RPC: ${req.method}` }))
        } catch (error) {
            cb(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
        }
    })

    return {
        attachSession,
        emitAssistantMessage,
        detachSession,
        permissionDecisions,
        close: () => {
            clearInterval(aliveTimer)
            for (const sid of Array.from(sessionSockets.keys())) {
                detachSession(sid)
            }
            machineSocket.disconnect()
        }
    }
}

type AuthedSession = {
    context: BrowserContext
    page: Page
    pageErrors: string[]
    consoleErrors: string[]
    serverErrors: string[]
    gotoReady: (url: string, readySelector: string | string[]) => Promise<void>
}

async function createAuthedSession(
    browser: Browser,
    webUrl: string,
    initialAuth: { token: string; user: Record<string, unknown> },
    viewport: { width: number; height: number }
): Promise<AuthedSession> {
    const context = await browser.newContext({
        viewport,
        locale: 'zh-CN',
        serviceWorkers: 'block'
    })
    const webOrigin = new URL(webUrl).origin
    await context.addInitScript(
        ({ origin, sessionPayload }: { origin: string; sessionPayload: string }) => {
            if (!localStorage.getItem('hapi-lang')) {
                localStorage.setItem('hapi-lang', 'zh-CN')
            }
            if (!localStorage.getItem(`dugong_auth_session::${origin}`)) {
                localStorage.setItem(`dugong_auth_session::${origin}`, sessionPayload)
            }
        },
        { origin: webOrigin, sessionPayload: JSON.stringify(initialAuth) }
    )
    const page = await context.newPage()
    const pageErrors: string[] = []
    const consoleErrors: string[] = []
    const serverErrors: string[] = []
    let retryingNavigation = false
    let navigating = false

    page.on('response', (res) => {
        if (res.status() >= 500) {
            serverErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`)
        }
    })
    page.on('pageerror', (err) => {
        const text = err.stack || err.message || String(err)
        if (retryingNavigation && /Failed to fetch dynamically imported module/i.test(text)) {
            return
        }
        pageErrors.push(text)
    })
    page.on('console', (msg) => {
        if (msg.type() !== 'error') return
        const text = msg.text()
        if (
            /ERR_NETWORK_CHANGED/i.test(text)
            || /(Failed to update visibility|Could not detect voice backend|Failed to reconcile queued state after SSE connect): TypeError: Failed to fetch/i.test(text)
            || (navigating && /TypeError: Failed to fetch/i.test(text))
            || (retryingNavigation && /Failed to load resource|Outdated Optimize Dep|dynamically imported module/i.test(text))
        ) {
            return
        }
        consoleErrors.push(text)
    })

    const gotoReady = async (url: string, readySelector: string | string[]): Promise<void> => {
        const selectors = Array.isArray(readySelector) ? readySelector : [readySelector]
        for (let attempt = 0; attempt < 3; attempt += 1) {
            retryingNavigation = attempt < 2
            navigating = true
            try {
                await page.goto(url, { waitUntil: 'domcontentloaded' })
                navigating = false
                const timeout = attempt === 0 ? 12_000 : 20_000
                await Promise.all(
                    selectors.map((selector) => page.locator(selector).first().waitFor({
                        state: 'visible',
                        timeout
                    }))
                )
                return
            } catch (error) {
                if (attempt < 2) continue
                throw error
            } finally {
                navigating = false
                retryingNavigation = false
            }
        }
    }

    return { context, page, pageErrors, consoleErrors, serverErrors, gotoReady }
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
    const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
    }))
    expect(
        metrics.scrollWidth,
        `Horizontal overflow on ${label}: scrollWidth=${metrics.scrollWidth}, innerWidth=${metrics.innerWidth}`
    ).toBeLessThanOrEqual(metrics.innerWidth + 2)
}

afterAll(async () => {
    await stopVerifyEnvironment({ stateDir }).catch(() => {})
    rmSync(tempRoot, { recursive: true, force: true })
})

describe('dugong 2.1 full-stack E2E regression (desktop 1440px & mobile 390px)', () => {
    it('covers non-pilot default access, event bus + proactive proposals, stateful goals, concurrency queue + /console zero-drill-down + un-PRd worktree bar, gardener silent watch + correction memory undo, and strict dual-viewport gates', async () => {
        const browserExec = await resolveBrowserExecutable()
        expect(browserExec.path).toBeTruthy()

        let state: VerifyState | null = null
        let runner: MockRunnerHandle | null = null
        let browser: Browser | null = null
        let trackedHubPid: number | null = null
        let trackedWebPid: number | null = null

        try {
            const started = await startVerifyEnvironment({
                stateDir,
                evidenceDir,
                instance: 'dugong-21-flow',
                mode: 'dev',
                pilotUsers: [],
                withBrowser: false,
                timeoutMs: 45_000
            })
            state = started.state
            trackedHubPid = state.hub.pid
            trackedWebPid = state.web.pid

            expect(FORBIDDEN_ONLINE_PORTS.has(state.hub.port)).toBe(false)
            expect(FORBIDDEN_ONLINE_PORTS.has(state.web.port)).toBe(false)

            const hubUrl = state.hub.url
            const webUrl = state.web.url
            const cliToken = state.hub.token

            runner = await startMockRunner(hubUrl, cliToken)

            // ── 1. Bootstrap admin + regular non-pilot member (pilot = false) ─────────────
            const bootRes = await apiJson<{ token: string }>(`${hubUrl}/api/auth/bootstrap/complete`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    accessToken: cliToken,
                    username: 'admin',
                    name: 'Admin',
                    password: 'AdminPassword123!'
                })
            })
            expect(bootRes.status).toBe(201)
            const adminToken = bootRes.data.token

            const memberCreate = await apiJson<{ user: { id: string; pilot: boolean }; activationToken: string }>(
                `${hubUrl}/api/admin/users`,
                {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${adminToken}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        username: 'member21',
                        name: '普通成员',
                        role: 'member',
                        pilot: false,
                        paths: [DEMO_REPO, DEMO_GOAL_REPO]
                    })
                }
            )
            expect(memberCreate.status).toBe(201)
            expect(memberCreate.data.user.pilot).toBe(false)
            const memberUserId = memberCreate.data.user.id

            const memberAct = await apiJson<{ token: string; user: Record<string, unknown> }>(
                `${hubUrl}/api/auth/activate`,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        token: memberCreate.data.activationToken,
                        password: 'MemberPassword123!'
                    })
                }
            )
            expect(memberAct.status).toBe(200)
            const memberAuth = memberAct.data
            expect(memberAuth.user.role).toBe('member')

            const memberHeaders = {
                Authorization: `Bearer ${memberAuth.token}`,
                'Content-Type': 'application/json'
            }

            // Default-on API access for regular non-pilot member (zero pilot gating)
            expect((await apiJson(`${hubUrl}/api/goals?workspaceUser=${memberUserId}`, { headers: memberHeaders })).status).toBe(200)
            expect((await apiJson(`${hubUrl}/api/gardener?workspaceUser=${memberUserId}`, { headers: memberHeaders })).status).toBe(200)
            expect((await apiJson(`${hubUrl}/api/assistant/proposals?workspaceUser=${memberUserId}`, { headers: memberHeaders })).status).toBe(200)
            expect((await apiJson(`${hubUrl}/api/tasks/queue`, { headers: memberHeaders })).status).toBe(200)
            expect((await apiJson(`${hubUrl}/api/trust/summary?workspaceUser=${memberUserId}`, { headers: memberHeaders })).status).toBe(200)

            // Verify non-pilot member can create a real goal via POST /api/goals
            const createdGoalRes = await apiJson<{ goal: { id: string; title: string; leadTaskId: string } }>(`${hubUrl}/api/goals`, {
                method: 'POST',
                headers: memberHeaders,
                body: JSON.stringify({
                    workspaceUserId: memberUserId,
                    title: '普通成员目标创建校验',
                    text: '验证非试点成员默认可直接创建目标',
                    workdir: DEMO_GOAL_REPO,
                    machineId: MACHINE_ID,
                    isolation: 'worktree',
                    spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
                })
            })
            expect(createdGoalRes.status).toBe(201)
            expect(createdGoalRes.data.goal.id).toBeTruthy()
            // Clean up the probe goal through the real Hub API so spawned runs/sessions stop cleanly
            const deleteProbeGoalRes = await apiJson(
                `${hubUrl}/api/tasks/${createdGoalRes.data.goal.leadTaskId}?stopRun=true&force=true&worktree=keep`,
                {
                    method: 'DELETE',
                    headers: memberHeaders
                }
            )
            expect(deleteProbeGoalRes.status).toBe(200)

            // Helper to create CLI sessions directly on the live Hub (so SessionCache knows them)
            const createCliSession = async (input: {
                tag: string
                name: string
                path: string
                worktreeBranch?: string
                worktreePath?: string
                agentState?: {
                    controlledByUser?: boolean
                    requests?: Record<string, { tool: string; arguments: unknown; createdAt?: number }>
                    completedRequests?: Record<string, { tool: string; arguments: unknown; status: string; decision?: string }>
                }
            }) => {
                const res = await apiJson<{ session: { id: string; agentStateVersion?: number } }>(`${hubUrl}/cli/sessions`, {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${cliToken}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        tag: input.tag,
                        model: 'demo-model',
                        metadata: {
                            path: input.path,
                            host: 'demo-workstation',
                            machineId: MACHINE_ID,
                            version: '0.30.0',
                            flavor: DEMO_FLAVOR,
                            name: input.name,
                            ...(input.worktreeBranch ? {
                                worktree: {
                                    isWorktree: true,
                                    name: input.worktreeBranch,
                                    branch: input.worktreeBranch,
                                    basePath: input.path,
                                    worktreePath: input.worktreePath ?? `${input.path}-wt`
                                }
                            } : {})
                        },
                        agentState: input.agentState ?? {
                            controlledByUser: false,
                            requests: {},
                            completedRequests: {}
                        }
                    })
                })
                expect(res.status).toBe(200)
                return {
                    id: res.data.session.id,
                    agentStateVersion: res.data.session.agentStateVersion ?? 0
                }
            }

            // ── 2. Event ingestion & work_graph_events persistence + dedupe ───────────────
            const ownerIdRaw = JSON.parse(readFileSync(join(state.hub.homeDir, 'owner-id.json'), 'utf8')) as { ownerId: number }
            const ownerIdStr = String(ownerIdRaw.ownerId)
            expect(ownerIdRaw.ownerId).toBeGreaterThan(0)

            const stalledEventBody = {
                source_kind: 'service',
                source_ref: 'hub-event-router',
                event_type: HUB_DOMAIN_EVENT.TASK_STALLED,
                summary: '静默任务超过阈值未产生新输出',
                payload_json: {
                    taskId: 'demo-stalled-task',
                    sessionId: 'demo-stalled-session',
                    workdir: DEMO_REPO,
                    title: '长耗时数据迁移',
                    silentMinutes: 75
                },
                tags: [`user:${memberUserId}`, `repo:${DEMO_REPO}`],
                idempotency_key: 'e2e:stalled:demo-1',
                dedupe_key: 'task.stalled:demo-stalled-task',
                severity: 'attention',
                principal: {
                    kind: 'service',
                    id: 'hub-event-router',
                    on_behalf_of: ownerIdStr
                }
            }
            const ev1 = await apiJson<{ event: WorkGraphEvent; inserted: boolean }>(`${hubUrl}/api/work-graph/events`, {
                method: 'POST',
                headers: memberHeaders,
                body: JSON.stringify(stalledEventBody)
            })
            expect(ev1.status).toBe(201)
            expect(ev1.data.inserted).toBe(true)

            // Re-sending with identical idempotency_key must dedupe (200, inserted: false, same id)
            const ev1Dup = await apiJson<{ event: WorkGraphEvent; inserted: boolean }>(`${hubUrl}/api/work-graph/events`, {
                method: 'POST',
                headers: memberHeaders,
                body: JSON.stringify(stalledEventBody)
            })
            expect(ev1Dup.status).toBe(200)
            expect(ev1Dup.data.inserted).toBe(false)
            expect(ev1Dup.data.event.id).toBe(ev1.data.event.id)

            // Ingest a gardener.new_findings event as well
            const evGardener = await apiJson<{ event: WorkGraphEvent; inserted: boolean }>(`${hubUrl}/api/work-graph/events`, {
                method: 'POST',
                headers: memberHeaders,
                body: JSON.stringify({
                    source_kind: 'service',
                    source_ref: 'gardener',
                    event_type: HUB_DOMAIN_EVENT.GARDENER_NEW_FINDINGS,
                    summary: '园丁巡检发现 1 项待整理卫生项',
                    payload_json: {
                        configId: 'gardener-cfg-1',
                        reportId: 'gardener-rep-1',
                        workdir: DEMO_REPO,
                        totalFindings: 1,
                        newFindings: 1,
                        guiRegressionCount: 0
                    },
                    tags: [`user:${memberUserId}`, `repo:${DEMO_REPO}`],
                    idempotency_key: 'e2e:gardener:demo-1',
                    dedupe_key: 'gardener.new_findings:demo-repo',
                    severity: 'attention',
                    principal: {
                        kind: 'service',
                        id: 'hub-event-router',
                        on_behalf_of: ownerIdStr
                    }
                })
            })
            expect(evGardener.status).toBe(201)
            expect(evGardener.data.inserted).toBe(true)

            // ── Seed deterministic dugong 2.1 state (proposals, goals, 4 running slots, inbox, un-PRd worktree, gardener) ──
            const now = Date.now()
            const store = new Store(state.hub.dbPath)

            // 2b. Two open proactive proposals (1 for reject, 1 for approve -> execute)
            const rejectProposal = store.assistantProposals.create({
                namespace: 'default',
                workspaceUserId: memberUserId,
                kind: 'codify_correction',
                severity: 'attention',
                title: '忽略临时构建缓存告警',
                summary: '将构建缓存提示沉淀为仓库记忆（用于验证驳回闭环）',
                rationale: '近期日志中出现多次低优先级缓存提示',
                action: {
                    type: 'codify_correction',
                    target: 'memory',
                    workdir: DEMO_REPO,
                    title: '忽略临时构建缓存告警',
                    description: '低优先级缓存告警无需打断',
                    content: '测试驳回路径用，不应被写入记忆。'
                },
                dedupeKey: 'e2e:proposal-reject-1',
                sourceTrigger: 'event:gardener.new_findings'
            }).proposal

            const approveProposal = store.assistantProposals.create({
                namespace: 'default',
                workspaceUserId: memberUserId,
                kind: 'codify_correction',
                severity: 'urgent',
                title: '公开仓测试仅使用虚拟路径',
                summary: '将「禁止在测试中使用宿主机用户目录路径」沉淀为仓库记忆',
                rationale: '最近验收中多次强调公开仓测试路径合规',
                action: {
                    type: 'codify_correction',
                    target: 'memory',
                    workdir: DEMO_REPO,
                    title: '公开仓测试仅使用虚拟路径',
                    description: '公开仓测试路径隔离规范',
                    content: '公开仓测试文件一律使用 /workspace/ 虚拟路径，严禁出现宿主机真实用户目录字面量。'
                },
                dedupeKey: 'e2e:proposal-approve-1',
                sourceTrigger: 'event:task.handoff_rejected'
            }).proposal

            // 3. Goals:
            // - Goal 1: confirm (待确认方案 -> attention) + child card in `review` (must NOT double-count!)
            const goalConfirmLeadSession = await createCliSession({
                tag: 'e2e21-goal-confirm',
                name: '多机队列改造',
                path: DEMO_GOAL_REPO
            })
            const goalConfirmLeadTask = store.tasks.create({
                namespace: 'default',
                title: '多机队列改造',
                prompt: '推进多机并发队列改造',
                workdir: DEMO_GOAL_REPO,
                machineId: MACHINE_ID,
                column: 'review',
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            attachSessionToTask(state.hub.dbPath, goalConfirmLeadTask.id, goalConfirmLeadSession.id, 'review', { activeSession: true })
            await runner.attachSession(goalConfirmLeadSession.id, { thinking: false })
            const confirmGoal = store.taskGoals.create({
                namespace: 'default',
                workspaceUserId: memberUserId,
                title: '多机队列改造',
                machineId: MACHINE_ID,
                workdir: DEMO_GOAL_REPO,
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' },
                leadTaskId: goalConfirmLeadTask.id
            })
            store.taskGoals.setBrief(confirmGoal.id, {
                goal: '实现并发槽位排队与自动滚出',
                accept: '控制台脉搏条与队列取消端到端通过',
                dont: '不新增复杂模式开关'
            })
            // Child card under confirmGoal in `review` column: must NOT be double-counted in console badge / pulse decisions
            const goalChildReviewSession = await createCliSession({
                tag: 'e2e21-goal-child-review',
                name: '子卡：补齐槽位统计',
                path: DEMO_GOAL_REPO
            })
            const goalChildReviewTask = store.tasks.create({
                namespace: 'default',
                title: '子卡：补齐槽位统计',
                prompt: '统计各机器并发槽位',
                workdir: DEMO_GOAL_REPO,
                machineId: MACHINE_ID,
                column: 'review',
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            attachSessionToTask(state.hub.dbPath, goalChildReviewTask.id, goalChildReviewSession.id, 'review', { activeSession: false })
            store.taskGoals.addCard(confirmGoal.id, goalChildReviewTask.id)

            // - Goal 2: active + open ask (待答复/待审批 -> attention)
            const goalAskLeadSession = await createCliSession({
                tag: 'e2e21-goal-ask',
                name: '灰度发布审批',
                path: DEMO_GOAL_REPO
            })
            const goalAskLeadTask = store.tasks.create({
                namespace: 'default',
                title: '灰度发布审批',
                prompt: '推进本周灰度发布',
                workdir: DEMO_GOAL_REPO,
                machineId: MACHINE_ID,
                column: 'review',
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            attachSessionToTask(state.hub.dbPath, goalAskLeadTask.id, goalAskLeadSession.id, 'review', { activeSession: true })
            await runner.attachSession(goalAskLeadSession.id, { thinking: false })
            const askGoal = store.taskGoals.create({
                namespace: 'default',
                workspaceUserId: memberUserId,
                title: '灰度发布审批',
                machineId: MACHINE_ID,
                workdir: DEMO_GOAL_REPO,
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' },
                leadTaskId: goalAskLeadTask.id
            })
            store.taskGoals.setBrief(askGoal.id, {
                goal: '完成 2.1 灰度放量',
                accept: '全链路零报错',
                dont: '不跳过回归测试'
            })
            store.taskGoals.confirmBrief(askGoal.id, 2)
            store.taskGoals.transition(askGoal.id, ['aligning'], 'active')
            store.taskGoals.addAsk(askGoal.id, {
                kind: 'ask',
                title: '确认今晚是否开启灰度放量',
                detail: '预发回归已全部通过，是否按计划放量 20%？'
            })

            // - Goal 3: active + running child card (initially working -> receives live lead reply -> attention -> open goal page clears unread back to working!)
            const goalUnreadLeadSession = await createCliSession({
                tag: 'e2e21-goal-unread',
                name: '端到端回归守护',
                path: DEMO_GOAL_REPO
            })
            store.messages.addMessage(goalUnreadLeadSession.id, userEnvelope('汇报当前回归进度'), 'gu-u1')
            store.messages.addMessage(goalUnreadLeadSession.id, assistantEnvelope('正在并行跑桌面与手机回归。', 'gu-a1'), 'gu-a1')
            const goalUnreadLeadTask = store.tasks.create({
                namespace: 'default',
                title: '端到端回归守护',
                prompt: '持续守护端到端回归',
                workdir: DEMO_GOAL_REPO,
                machineId: MACHINE_ID,
                column: 'review',
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            attachSessionToTask(state.hub.dbPath, goalUnreadLeadTask.id, goalUnreadLeadSession.id, 'review', { activeSession: true })
            await runner.attachSession(goalUnreadLeadSession.id, { thinking: false })
            const unreadGoal = store.taskGoals.create({
                namespace: 'default',
                workspaceUserId: memberUserId,
                title: '端到端回归守护',
                machineId: MACHINE_ID,
                workdir: DEMO_GOAL_REPO,
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' },
                leadTaskId: goalUnreadLeadTask.id
            })
            store.taskGoals.setBrief(unreadGoal.id, {
                goal: '保持主干全链路回归常绿',
                accept: '桌面与手机双视口零溢出',
                dont: '不跳过门禁断言'
            })
            store.taskGoals.confirmBrief(unreadGoal.id, 2)
            store.taskGoals.transition(unreadGoal.id, ['aligning'], 'active')

            // Running child card #1 (counts as 1 of 4 running slots on MACHINE_ID!)
            const goalRunningChildSession = await createCliSession({
                tag: 'e2e21-goal-child-run',
                name: '子卡：运行手机视口巡检',
                path: DEMO_GOAL_REPO
            })
            const goalRunningChildTask = store.tasks.create({
                namespace: 'default',
                title: '子卡：运行手机视口巡检',
                prompt: '巡检 390px 视口',
                workdir: DEMO_GOAL_REPO,
                machineId: MACHINE_ID,
                column: 'running',
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            attachSessionToTask(state.hub.dbPath, goalRunningChildTask.id, goalRunningChildSession.id, 'running', { activeSession: true })
            await runner.attachSession(goalRunningChildSession.id, { thinking: true })
            store.taskGoals.addCard(unreadGoal.id, goalRunningChildTask.id)

            // 4. Fill remaining 3 running slots on MACHINE_ID (total 4 / 4 = DEFAULT_MACHINE_CONCURRENCY_LIMIT)
            // Running slot #2: quiet/stalled task (updated 75m ago, no session -> triggers pulse-stalled quiet alert)
            const stalledRunningTask = store.tasks.create({
                namespace: 'default',
                title: '长耗时历史索引重建',
                prompt: '重建历史索引',
                workdir: DEMO_REPO,
                machineId: MACHINE_ID,
                column: 'running',
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            updateTaskTimestampsAndError(state.hub.dbPath, stalledRunningTask.id, {
                updatedAt: now - 75 * 60_000
            })

            // Running slot #3 & #4: active healthy running tasks
            for (const idx of [3, 4] as const) {
                const runSession = await createCliSession({
                    tag: `e2e21-run-${idx}`,
                    name: `并发执行任务 #${idx}`,
                    path: DEMO_REPO
                })
                const runTask = store.tasks.create({
                    namespace: 'default',
                    title: `并发执行任务 #${idx}`,
                    prompt: `执行批量任务 ${idx}`,
                    workdir: DEMO_REPO,
                    machineId: MACHINE_ID,
                    column: 'running',
                    isolation: 'worktree',
                    spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
                })
                attachSessionToTask(state.hub.dbPath, runTask.id, runSession.id, 'running', { activeSession: true })
                await runner.attachSession(runSession.id, { thinking: true })
            }

            // Enqueue 2 tasks via real POST /api/tasks (start: true) while 4/4 slots are full!
            const queuedCreate1 = await apiJson<{ task: { id: string }; start?: { outcome: string; position?: number } }>(
                `${hubUrl}/api/tasks`,
                {
                    method: 'POST',
                    headers: memberHeaders,
                    body: JSON.stringify({
                        title: '排队任务：清理过期快照',
                        prompt: '清理超过 14 天的过期快照',
                        workdir: DEMO_REPO,
                        machineId: MACHINE_ID,
                        isolation: 'simple',
                        spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' },
                        start: true
                    })
                }
            )
            expect(queuedCreate1.status).toBe(201)
            expect(queuedCreate1.data.start?.outcome).toBe('queued')
            expect(queuedCreate1.data.start?.position).toBe(1)
            const queuedTask1Id = queuedCreate1.data.task.id

            const queuedCreate2 = await apiJson<{ task: { id: string }; start?: { outcome: string; position?: number } }>(
                `${hubUrl}/api/tasks`,
                {
                    method: 'POST',
                    headers: memberHeaders,
                    body: JSON.stringify({
                        title: '排队任务：同步文档索引',
                        prompt: '同步帮助文档目录索引',
                        workdir: DEMO_REPO,
                        machineId: MACHINE_ID,
                        isolation: 'simple',
                        spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' },
                        start: true
                    })
                }
            )
            expect(queuedCreate2.status).toBe(201)
            expect(queuedCreate2.data.start?.outcome).toBe('queued')
            expect(queuedCreate2.data.start?.position).toBe(2)
            const queuedTask2Id = queuedCreate2.data.task.id

            // Verify GET /api/tasks/queue reports 4/4 running + 2 queued
            const queuePulseRes = await apiJson<TaskQueuePulseResponse>(`${hubUrl}/api/tasks/queue`, {
                headers: memberHeaders
            })
            expect(queuePulseRes.status).toBe(200)
            expect(queuePulseRes.data.totalRunning).toBe(4)
            expect(queuePulseRes.data.totalCapacity).toBe(4)
            expect(queuePulseRes.data.totalQueued).toBe(2)
            expect(queuePulseRes.data.queued.map((q) => q.taskId)).toEqual([queuedTask1Id, queuedTask2Id])

            // 4b. Unified Decision Inbox tasks (standalone, not owned by goals):
            // (a) Task with 2 pending permission requests (approve one + deny one inline in /console!)
            const permRequests = {
                'perm-allow-1': {
                    tool: 'Bash',
                    arguments: { command: 'bun run test:shared' },
                    createdAt: now - 10_000
                },
                'perm-deny-2': {
                    tool: 'Bash',
                    arguments: { command: 'rm -rf ./dist-cache' },
                    createdAt: now - 5_000
                }
            }
            const permSession = await createCliSession({
                tag: 'e2e21-perm-task',
                name: '执行共享包单测校验',
                path: DEMO_REPO,
                agentState: {
                    controlledByUser: false,
                    requests: permRequests,
                    completedRequests: {}
                }
            })
            const permTask = store.tasks.create({
                namespace: 'default',
                title: '执行共享包单测校验',
                prompt: '运行共享包单测并确认构建产物',
                workdir: DEMO_REPO,
                machineId: MACHINE_ID,
                column: 'review',
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            attachSessionToTask(state.hub.dbPath, permTask.id, permSession.id, 'review', { activeSession: true })
            await runner.attachSession(permSession.id, {
                thinking: false,
                agentState: { controlledByUser: false, requests: permRequests, completedRequests: {} },
                agentStateVersion: permSession.agentStateVersion
            })

            // (b) Review task with handoff changes + 2 evidence items + clean auto-review (inline reject on /console -> silent repo memory!)
            const inlineRejectSession = await createCliSession({
                tag: 'e2e21-inline-reject',
                name: '优化队列重试退避策略',
                path: DEMO_REPO
            })
            store.messages.addMessage(inlineRejectSession.id, userEnvelope('优化队列重试退避策略'), 'ir-u1')
            store.messages.addMessage(inlineRejectSession.id, assistantEnvelope('已提交队列重试退避改动与测试证据。', 'ir-a1'), 'ir-a1')
            const inlineRejectTask = store.tasks.create({
                namespace: 'default',
                title: '优化队列重试退避策略',
                prompt: '优化队列重试退避策略',
                workdir: DEMO_REPO,
                machineId: MACHINE_ID,
                column: 'review',
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            attachSessionToTask(state.hub.dbPath, inlineRejectTask.id, inlineRejectSession.id, 'review', { activeSession: true })
            await runner.attachSession(inlineRejectSession.id, { thinking: false })
            store.taskHandoffs.create({
                taskId: inlineRejectTask.id,
                headSha: 'aa11bb22cc33dd',
                changes: ['重构退避延迟计算并补充并发边界单测'],
                checks: [{ text: '排队退避有界不溢出', status: 'pass' }],
                evidence: [
                    { kind: 'test', label: 'queue-backoff', summary: '18 passed', passed: true },
                    { kind: 'log', label: 'typecheck', summary: '0 errors', passed: true }
                ]
            })
            store.taskAutoReviews.record({
                taskId: inlineRejectTask.id,
                headSha: 'aa11bb22cc33dd',
                prNumber: 201,
                model: 'demo-model',
                outcome: 'ok',
                summary: '无阻塞缺陷',
                findings: [],
                error: null,
                createdAt: now - 30_000
            })

            // (c) Two low-risk mergeable PR tasks for batch-select + POST /api/tasks/batch-merge
            const mergePrSession1 = await createCliSession({ tag: 'e2e21-merge-pr-1', name: '精简控制台页眉间距', path: DEMO_REPO })
            const mergePrTask1 = store.tasks.create({
                namespace: 'default',
                title: '精简控制台页眉间距',
                prompt: '精简控制台页眉间距',
                workdir: DEMO_REPO,
                machineId: MACHINE_ID,
                column: 'review',
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            store.tasks.setPullRequest(mergePrTask1.id, 'default', {
                url: 'https://github.com/example/demo-repo/pull/301',
                number: 301,
                state: 'open',
                title: 'fix: refine console header spacing',
                headBranch: 'fix/console-header',
                baseBranch: 'main',
                isDraft: false,
                mergeable: true,
                checks: 'passing',
                checkedAt: now,
                headSha: '1111111222222233333334444444555555566666',
                mergeState: 'clean',
                reviewDecision: 'none',
                openedAt: now - 180_000,
                diffBreakdown: {
                    total: { files: 2, added: 20, removed: 4 },
                    source: { files: 1, added: 8, removed: 4 },
                    tests: { files: 1, added: 12, removed: 0 },
                    generated: { files: 0, added: 0, removed: 0 }
                }
            })
            store.taskAutoReviews.record({
                taskId: mergePrTask1.id,
                headSha: '1111111222222233333334444444555555566666',
                prNumber: 301,
                model: 'demo-model',
                outcome: 'ok',
                summary: '自动审通过',
                findings: [],
                error: null,
                createdAt: now - 20_000
            })
            attachSessionToTask(state.hub.dbPath, mergePrTask1.id, mergePrSession1.id, 'review', { activeSession: false })

            const mergePrSession2 = await createCliSession({ tag: 'e2e21-merge-pr-2', name: '补充园丁单色样式测试', path: DEMO_REPO })
            const mergePrTask2 = store.tasks.create({
                namespace: 'default',
                title: '补充园丁单色样式测试',
                prompt: '补充园丁单色样式测试',
                workdir: DEMO_REPO,
                machineId: MACHINE_ID,
                column: 'review',
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            store.tasks.setPullRequest(mergePrTask2.id, 'default', {
                url: 'https://github.com/example/demo-repo/pull/302',
                number: 302,
                state: 'open',
                title: 'test: verify gardener monochrome pills',
                headBranch: 'test/gardener-pills',
                baseBranch: 'main',
                isDraft: false,
                mergeable: true,
                checks: 'passing',
                checkedAt: now,
                headSha: 'aaaaaaa222222233333334444444555555566666',
                mergeState: 'clean',
                reviewDecision: 'none',
                openedAt: now - 160_000
            })
            attachSessionToTask(state.hub.dbPath, mergePrTask2.id, mergePrSession2.id, 'review', { activeSession: false })

            // (d) Worktree task in `review` with new local commits & NO PR -> renders `task-handoff-unpr-commits-bar`
            const unprWorktreePath = `${DEMO_REPO}-wt-unpr`
            const unprSession = await createCliSession({
                tag: 'e2e21-unpr-worktree',
                name: '本地提交待提 PR 校验',
                path: DEMO_REPO,
                worktreeBranch: 'feat/unpr-commits-demo',
                worktreePath: unprWorktreePath
            })
            store.messages.addMessage(unprSession.id, userEnvelope('完成改动并提交到 worktree 分支'), 'unpr-u1')
            store.messages.addMessage(unprSession.id, assistantEnvelope('已在本地 worktree 完成 2 次提交，尚未创建 PR。', 'unpr-a1'), 'unpr-a1')
            const unprTask = store.tasks.create({
                namespace: 'default',
                title: '本地提交待提 PR 校验',
                prompt: '完成改动并保留本地提交',
                workdir: DEMO_REPO,
                machineId: MACHINE_ID,
                column: 'review',
                isolation: 'worktree',
                baseRef: 'main',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            attachSessionToTask(state.hub.dbPath, unprTask.id, unprSession.id, 'review', {
                activeSession: true,
                branch: 'feat/unpr-commits-demo',
                worktreePath: unprWorktreePath,
                baseRef: 'main'
            })
            await runner.attachSession(unprSession.id, {
                thinking: false,
                worktreeGit: { aheadCount: 2, dirty: true }
            })

            // (e) Review task on its own session page for testing handoff reject -> silent repo memory -> 1-click Undo button
            const undoMemSession = await createCliSession({
                tag: 'e2e21-undo-mem',
                name: '统一接口错误码封装',
                path: DEMO_REPO
            })
            store.messages.addMessage(undoMemSession.id, userEnvelope('统一接口错误码封装'), 'um-u1')
            store.messages.addMessage(undoMemSession.id, assistantEnvelope('已封装错误码处理。', 'um-a1'), 'um-a1')
            const undoMemTask = store.tasks.create({
                namespace: 'default',
                title: '统一接口错误码封装',
                prompt: '统一接口错误码封装',
                workdir: DEMO_REPO,
                machineId: MACHINE_ID,
                column: 'review',
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            attachSessionToTask(state.hub.dbPath, undoMemTask.id, undoMemSession.id, 'review', { activeSession: true })
            await runner.attachSession(undoMemSession.id, { thinking: false })
            store.taskHandoffs.create({
                taskId: undoMemTask.id,
                headSha: 'cc44dd55ee66ff',
                changes: ['新增统一错误码映射工具'],
                checks: [{ text: '错误响应不含堆栈', status: 'pass' }],
                evidence: [{ kind: 'test', label: 'error-codes', summary: '9 passed', passed: true }]
            })

            // 5. Gardener config + report for /console/gardener opt-out pause/resume verification
            const gardenerCreateRes = await apiJson<{ config: { id: string } }>(`${hubUrl}/api/gardener/configs`, {
                method: 'POST',
                headers: memberHeaders,
                body: JSON.stringify({
                    workspaceUserId: memberUserId,
                    workdir: DEMO_REPO,
                    name: 'demo-repo',
                    cadenceDays: 7,
                    autoCreateCards: false,
                    spawn: { flavor: DEMO_FLAVOR }
                })
            })
            expect(gardenerCreateRes.status).toBe(201)
            const gardenerConfigId = gardenerCreateRes.data.config.id
            store.gardener.insertReport({
                configId: gardenerConfigId,
                namespace: 'default',
                workdir: DEMO_REPO,
                status: 'ok',
                summary: '1 finding',
                totalFindings: 1,
                newFindings: 1,
                resolvedFindings: 0,
                checks: [
                    { check: 'docs', status: 'clean', count: 0, detail: null },
                    { check: 'worktrees', status: 'issues', count: 1, detail: null }
                ],
                findings: [
                    {
                        key: 'worktrees:reclaimable',
                        check: 'worktrees',
                        severity: 'warning',
                        trend: 'new',
                        title: '1 个可回收的过期 worktree',
                        detail: '清理已完成任务的残留目录',
                        count: 1,
                        samples: ['/workspace/demo-repo-wt-old'],
                        screenshots: [],
                        spawnedTaskId: null,
                        spawnedSessionId: null
                    }
                ]
            })
            store.close()

            // Verify real GET /api/tasks/:id/worktree-commits returns aheadCount=2, dirty=true via MockRunner bash RPC
            const worktreeCommitsRes = await apiJson<WorktreeCommitsResponse>(
                `${hubUrl}/api/tasks/${unprTask.id}/worktree-commits`,
                { headers: memberHeaders }
            )
            expect(worktreeCommitsRes.status).toBe(200)
            expect(worktreeCommitsRes.data.hasCommitsAhead).toBe(true)
            expect(worktreeCommitsRes.data.aheadCount).toBe(2)
            expect(worktreeCommitsRes.data.dirty).toBe(true)

            // Verify real POST /api/tasks/batch-merge endpoint handles auth & returns 200 (zero 5xx)
            const realBatchMergeRes = await apiJson<BatchMergeTasksResponse>(`${hubUrl}/api/tasks/batch-merge`, {
                method: 'POST',
                headers: memberHeaders,
                body: JSON.stringify({ taskIds: [mergePrTask1.id], method: 'squash' })
            })
            expect(realBatchMergeRes.status).toBe(200)
            expect(realBatchMergeRes.data.summary.total).toBe(1)

            // ── Launch Playwright Chromium (Desktop 1440×900 first) ───────────────────────
            browser = await chromium.launch({
                headless: true,
                executablePath: browserExec.path!,
                args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
            })

            const session = await createAuthedSession(browser, webUrl, memberAuth, DESKTOP)
            const { page } = session

            // ── Step A: Desktop /sessions — minimal shell, non-pilot default, stateful goals + live unread & badge count ──
            await session.gotoReady(`${webUrl}/sessions`, [
                '[data-testid="sidebar-goals"]',
                '[data-testid="sidebar-console-alert-dot"]'
            ])

            // Verify minimal sidebar shell & zero pilot toggle/gating
            const shellMetrics = await page.evaluate(() => {
                const isVis = (el: Element): boolean => {
                    const h = el as HTMLElement
                    const s = window.getComputedStyle(h)
                    if (s.display === 'none' || s.visibility === 'hidden' || Number.parseFloat(s.opacity) === 0) return false
                    const r = h.getBoundingClientRect()
                    return r.width > 0.5 && r.height > 0.5
                }
                const sidebarActions = document.querySelector('.pw-sidebar-actions')
                const topActionButtons = sidebarActions
                    ? Array.from(sidebarActions.querySelectorAll('button, a[href]')).filter(isVis)
                    : []
                const bodyText = document.body.textContent ?? ''
                return {
                    topActionCount: topActionButtons.length,
                    hasPilotGatingText: /开启试点|试点模式|Pilot mode|Enable pilot/i.test(bodyText)
                }
            })
            expect(shellMetrics.topActionCount).toBe(4)
            expect(shellMetrics.hasPilotGatingText).toBe(false)
            await assertNoHorizontalOverflow(page, 'desktop /sessions')

            // Initial goal states on sidebar:
            // confirmGoal -> attention (red StatusDot + cue text), askGoal -> attention, unreadGoal -> working (baseline just marked seen)
            const confirmGoalLink = page.locator(`a[data-goal-id="${confirmGoal.id}"]`)
            const askGoalLink = page.locator(`a[data-goal-id="${askGoal.id}"]`)
            const unreadGoalLink = page.locator(`a[data-goal-id="${unreadGoal.id}"]`)
            await expect(confirmGoalLink.getAttribute('data-goal-state')).resolves.toBe('attention')
            await expect(askGoalLink.getAttribute('data-goal-state')).resolves.toBe('attention')
            await expect(unreadGoalLink.getAttribute('data-goal-state')).resolves.toBe('working')
            const goalDotCheck = await page.evaluate((ids: { confirmId: string; workingId: string }) => {
                const confirmDot = document.querySelector(`a[data-goal-id="${ids.confirmId}"] span.rounded-full`)
                const workingDot = document.querySelector(`a[data-goal-id="${ids.workingId}"] span.rounded-full`)
                const confirmNote = document.querySelector(`a[data-goal-id="${ids.confirmId}"]`)?.textContent ?? ''
                return {
                    confirmDotRed: typeof confirmDot?.className === 'string' && confirmDot.className.includes('--app-accent'),
                    workingDotRed: typeof workingDot?.className === 'string' && workingDot.className.includes('--app-accent'),
                    confirmHasCueText: /待你确认|Brief waits for you/i.test(confirmNote)
                }
            }, { confirmId: confirmGoal.id, workingId: unreadGoal.id })
            expect(goalDotCheck.confirmDotRed).toBe(true)
            expect(goalDotCheck.workingDotRed).toBe(false)
            expect(goalDotCheck.confirmHasCueText).toBe(true)

            // Topbar console alert badge = 2 attention goals (confirmGoal + askGoal) + 2 open proposals = 4
            // (goalChildReviewTask inside confirmGoal MUST NOT double-count!)
            const consoleDot = page.locator('[data-testid="sidebar-console-alert-dot"]')
            await page.waitForFunction(
                () => document.querySelector('[data-testid="sidebar-console-alert-dot"]')?.textContent?.trim() === '4',
                undefined,
                { timeout: 10_000 }
            )
            expect((await consoleDot.textContent())?.trim()).toBe('4')

            // Emit a live lead reply on unreadGoal -> sidebar row flips working -> attention (with unread label), badge increments 4 -> 5!
            runner.emitAssistantMessage(goalUnreadLeadSession.id, '桌面端和手机端回归已完成第一轮检查，请查看最新结果。')
            await page.waitForFunction(
                (gid: string) => {
                    const link = document.querySelector(`a[data-goal-id="${gid}"]`)
                    return link?.getAttribute('data-goal-state') === 'attention'
                        && /等你回复|Your reply/i.test(link?.textContent ?? '')
                        && document.querySelector('[data-testid="sidebar-console-alert-dot"]')?.textContent?.trim() === '5'
                },
                unreadGoal.id,
                { timeout: 12_000 }
            )

            // Open unreadGoal's page -> unread clears immediately, goal returns to `working`, badge drops 5 -> 4!
            await page.locator(`a[data-goal-id="${unreadGoal.id}"]`).click()
            await page.locator('[data-testid="goal-strip-toggle"]').waitFor({ state: 'visible', timeout: 15_000 })
            await page.waitForFunction(
                (gid: string) =>
                    document.querySelector(`a[data-goal-id="${gid}"]`)?.getAttribute('data-goal-state') === 'working'
                    && document.querySelector('[data-testid="sidebar-console-alert-dot"]')?.textContent?.trim() === '4',
                unreadGoal.id,
                { timeout: 12_000 }
            )
            await assertNoHorizontalOverflow(page, 'desktop /sessions/goals/$goalId')

            // ── Step B: Desktop /console + Mobile 390px populated /console overflow gate ──
            await session.gotoReady(`${webUrl}/console`, [
                '[data-testid="console-pulse-bar"]',
                '[data-testid="console-proposals-section"]',
                '[data-testid="dispatch-goals-section"]',
                '[data-testid="dispatch-waiting-section"]',
                `[data-testid="inbox-permissions-${permSession.id}"]`
            ])
            await assertNoHorizontalOverflow(page, 'desktop /console (populated)')

            // Verify fully populated /console (with open proposals, queue drawer, goals, permissions, diffBreakdown) at 390px mobile!
            await page.setViewportSize(MOBILE)
            await page.locator('[data-testid="pulse-queued-toggle"]').click()
            await page.locator('[data-testid="pulse-queued-list"]').waitFor({ state: 'visible', timeout: 8_000 })
            await assertNoHorizontalOverflow(page, 'mobile /console (populated with queue drawer, proposals & permissions)')
            await page.locator('[data-testid="pulse-queued-toggle"]').click()
            await page.locator('[data-testid="pulse-queued-list"]').waitFor({ state: 'hidden', timeout: 8_000 })
            await page.setViewportSize(DESKTOP)
            await assertNoHorizontalOverflow(page, 'desktop /console (restored)')

            // Non-pilot member console nav: Automation + Knowledge unlocked, Admin Reports hidden, no pilot text
            const consoleNav = await page.evaluate(() => {
                const buttons = Array.from(document.querySelectorAll('[data-testid="console-layout"] header nav button'))
                    .map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim())
                return {
                    hasAutomation: buttons.some((b) => /自动化|Automation/i.test(b)),
                    hasKnowledge: buttons.some((b) => /知识|技能|Knowledge|Skills/i.test(b)),
                    hasAdminReports: buttons.some((b) => /问题报告|Reports/i.test(b)),
                    hasPilotGatingText: /开启试点|试点模式|Pilot mode|Enable pilot/i.test(document.body.textContent ?? '')
                }
            })
            expect(consoleNav.hasAutomation).toBe(true)
            expect(consoleNav.hasKnowledge).toBe(true)
            expect(consoleNav.hasAdminReports).toBe(false)
            expect(consoleNav.hasPilotGatingText).toBe(false)

            // Verify Pulse Bar metrics:
            // Running: 4 / 4 (machine chip shows 4/4)
            await page.waitForFunction(
                (mid: string) =>
                    (document.querySelector('[data-testid="pulse-running"]')?.textContent ?? '').includes('4 / 4')
                    && (document.querySelector(`[data-testid="pulse-machine-${mid}"]`)?.textContent ?? '').includes('4/4'),
                MACHINE_ID,
                { timeout: 10_000 }
            )
            // Queued: 2 -> expand drawer -> dequeue queuedTask1 -> drops to 1
            expect((await page.locator('[data-testid="pulse-queued"]').textContent()) ?? '').toContain('2')
            await page.locator('[data-testid="pulse-queued-toggle"]').click()
            await page.locator('[data-testid="pulse-queued-list"]').waitFor({ state: 'visible', timeout: 8_000 })
            await expect(page.locator(`[data-testid="pulse-queued-row-${queuedTask1Id}"]`).isVisible()).resolves.toBe(true)
            await expect(page.locator(`[data-testid="pulse-queued-row-${queuedTask2Id}"]`).isVisible()).resolves.toBe(true)

            const dequeueRespPromise = page.waitForResponse(
                (res) => res.url().includes(`/api/tasks/${queuedTask1Id}/dequeue`) && res.request().method() === 'POST'
            )
            await page.locator(`[data-testid="pulse-dequeue-${queuedTask1Id}"]`).click()
            const dequeueResp = await dequeueRespPromise
            expect(dequeueResp.status()).toBe(200)
            await page.locator(`[data-testid="pulse-queued-row-${queuedTask1Id}"]`).waitFor({ state: 'hidden', timeout: 10_000 })
            await page.waitForFunction(
                () => (document.querySelector('[data-testid="pulse-queued"]')?.textContent ?? '').includes('1'),
                undefined,
                { timeout: 10_000 }
            )

            // Verify Stalled warning card shows >= 1 (quiet running task) and toggles filter chip cleanly
            await page.waitForFunction(
                () => {
                    const text = document.querySelector('[data-testid="pulse-stalled"]')?.textContent ?? ''
                    return /\b[1-9]\d*\b/.test(text)
                },
                undefined,
                { timeout: 10_000 }
            )
            await page.locator('[data-testid="pulse-stalled"]').click()
            await page.locator('[data-testid="stalled-filter-chip"]').waitFor({ state: 'visible', timeout: 8_000 })
            await page.locator('[data-testid="pulse-stalled"]').click()
            await page.locator('[data-testid="stalled-filter-chip"]').waitFor({ state: 'hidden', timeout: 8_000 })

            // Verify Goals section on /console counts attention goals accurately (confirmGoal + askGoal = 2, unreadGoal = working)
            await expect(page.locator(`[data-goal-row="${confirmGoal.id}"]`).getAttribute('data-goal-state')).resolves.toBe('attention')
            await expect(page.locator(`[data-goal-row="${askGoal.id}"]`).getAttribute('data-goal-state')).resolves.toBe('attention')
            await expect(page.locator(`[data-goal-row="${unreadGoal.id}"]`).getAttribute('data-goal-state')).resolves.toBe('working')

            // Verify Pulse Decisions count excludes goalChildReviewTask (no double counting!):
            // 2 open proposals + 2 attention goals + 6 standalone inbox tasks (permTask, inlineRejectTask, mergePrTask1, mergePrTask2, unprTask, undoMemTask) = 10
            await page.waitForFunction(
                () => {
                    const el = document.querySelector('[data-testid="pulse-decisions"]')
                    const num = el?.querySelector('.tabular-nums')?.textContent?.trim()
                    return num === '10'
                },
                undefined,
                { timeout: 10_000 }
            )

            // Verify Proactive Proposals reject -> approve closure inline on /console
            await expect(page.locator(`[data-testid="console-proposal-${rejectProposal.id}"]`).isVisible()).resolves.toBe(true)
            await expect(page.locator(`[data-testid="console-proposal-${approveProposal.id}"]`).isVisible()).resolves.toBe(true)

            // Reject Proposal A
            await page.locator(`[data-testid="console-proposal-reject-${rejectProposal.id}"]`).click()
            const rejectForm = page.locator(`[data-testid="console-proposal-reject-form-${rejectProposal.id}"]`)
            await rejectForm.waitFor({ state: 'visible', timeout: 8_000 })
            await rejectForm.locator('input').fill('低优先级提示暂不写入记忆')
            const rejectProposalResp = page.waitForResponse(
                (res) => res.url().includes(`/api/assistant/proposals/${rejectProposal.id}/reject`) && res.request().method() === 'POST'
            )
            await page.locator(`[data-testid="console-proposal-reject-confirm-${rejectProposal.id}"]`).click()
            expect((await rejectProposalResp).status()).toBe(200)
            await page.locator(`[data-testid="console-proposal-${rejectProposal.id}"]`).waitFor({ state: 'hidden', timeout: 10_000 })
            await page.locator('[data-testid="console-proposal-feedback"]').waitFor({ state: 'visible', timeout: 8_000 })

            // Approve & execute Proposal B -> real POST /api/assistant/proposals/:id/approve -> 2xx + repo memory created
            const approveProposalRespPromise = page.waitForResponse(
                (res) => res.url().includes(`/api/assistant/proposals/${approveProposal.id}/approve`) && res.request().method() === 'POST'
            )
            await page.locator(`[data-testid="console-proposal-approve-${approveProposal.id}"]`).click()
            const approveProposalResp = await approveProposalRespPromise
            expect(approveProposalResp.status()).toBe(200)
            const approvePayload = await approveProposalResp.json() as {
                proposal: AssistantProposal
                result: { ok: boolean; summary?: string; createdMemoryId?: string }
            }
            expect(approvePayload.proposal.status).toBe('executed')
            expect(approvePayload.result.ok).toBe(true)
            expect(approvePayload.result.createdMemoryId).toBeTruthy()
            await page.locator(`[data-testid="console-proposal-${approveProposal.id}"]`).waitFor({ state: 'hidden', timeout: 10_000 })
            const proposalFeedbackText = (await page.locator('[data-testid="console-proposal-feedback"]').textContent()) ?? ''
            expect(proposalFeedbackText).toContain('公开仓测试仅使用虚拟路径')
            expect(proposalFeedbackText).toMatch(/已写入仓库记忆|记忆/)

            // Verify Assistant Panel also reflects settled proposal states (executed + rejected)
            const assistantToggleBtn = page
                .locator('[data-testid="console-layout"] header button[aria-label*="助手"], [data-testid="console-layout"] header button[aria-label*="Assistant"]')
                .first()
            await assistantToggleBtn.click()
            const assistantAside = page.locator('aside[aria-label*="助手"], aside[aria-label*="Assistant"], aside[role="dialog"]').first()
            await assistantAside.waitFor({ state: 'visible', timeout: 10_000 })
            await assistantAside.locator('button[role="tab"][id$="-tab-questions"]').first().click()
            await assistantAside.locator(`[data-testid="assistant-proposal-settled-${approveProposal.id}"]`).waitFor({ state: 'visible', timeout: 10_000 })
            await assistantAside.locator(`[data-testid="assistant-proposal-settled-${rejectProposal.id}"]`).waitFor({ state: 'visible', timeout: 10_000 })
            await assistantAside.locator('button[aria-label*="关闭"], button[aria-label*="Close"]').first().click()
            await assistantAside.waitFor({ state: 'hidden', timeout: 8_000 })

            // Verify Inline Inbox metadata: change summary, evidence count, auto-review verdict
            const summaryText = (await page.locator(`[data-testid="inbox-summary-${inlineRejectTask.id}"]`).textContent()) ?? ''
            expect(summaryText).toContain('重构退避延迟计算并补充并发边界单测')
            const evidenceText = (await page.locator(`[data-testid="inbox-evidence-${inlineRejectTask.id}"]`).textContent()) ?? ''
            expect(evidenceText).toContain('2')
            const autoReviewText = (await page.locator(`[data-testid="inbox-autoreview-${inlineRejectTask.id}"]`).textContent()) ?? ''
            expect(autoReviewText).toMatch(/自动审通过|Auto-review passed/i)

            // Verify Inline Permission Strip approve + deny without entering session!
            await page.locator(`[data-testid="inbox-permissions-${permSession.id}"]`).waitFor({ state: 'visible', timeout: 10_000 })
            const allowPermResp = page.waitForResponse(
                (res) => res.url().includes(`/api/sessions/${permSession.id}/permissions/perm-allow-1/approve`) && res.request().method() === 'POST'
            )
            await page.locator('[data-testid="inbox-permission-approve-perm-allow-1"]').click()
            expect((await allowPermResp).status()).toBe(200)
            await page.locator('[data-testid="inbox-permission-item-perm-allow-1"]').waitFor({ state: 'hidden', timeout: 10_000 })

            const denyPermResp = page.waitForResponse(
                (res) => res.url().includes(`/api/sessions/${permSession.id}/permissions/perm-deny-2/deny`) && res.request().method() === 'POST'
            )
            await page.locator('[data-testid="inbox-permission-deny-perm-deny-2"]').click()
            expect((await denyPermResp).status()).toBe(200)
            await page.locator('[data-testid="inbox-permission-item-perm-deny-2"]').waitFor({ state: 'hidden', timeout: 10_000 })
            expect(runner.permissionDecisions).toEqual([
                { sessionId: permSession.id, requestId: 'perm-allow-1', approved: true },
                { sessionId: permSession.id, requestId: 'perm-deny-2', approved: false }
            ])

            // Verify Inline Handoff Reject on /console -> silently saves repo memory + HubEventRouter persists task.handoff_rejected!
            const rejectFeedbackReason = '每次调整队列退避策略时必须同步更新并发槽位计数并补齐边界单测'
            await page.locator(`[data-testid="inbox-reject-trigger-${inlineRejectTask.id}"]`).click()
            const inlineRejectForm = page.locator(`[data-testid="inbox-reject-form-${inlineRejectTask.id}"]`)
            await inlineRejectForm.waitFor({ state: 'visible', timeout: 8_000 })
            await inlineRejectForm.locator('input').fill(rejectFeedbackReason)
            const inlineRejectRespPromise = page.waitForResponse(
                (res) => res.url().includes(`/api/tasks/${inlineRejectTask.id}/handoff/reject`) && res.request().method() === 'POST'
            )
            await page.locator(`[data-testid="inbox-reject-submit-${inlineRejectTask.id}"]`).click()
            const inlineRejectResp = await inlineRejectRespPromise
            expect(inlineRejectResp.status()).toBe(200)
            const inlineRejectJson = await inlineRejectResp.json() as { autoSavedMemory?: { id: string; scope: string } }
            expect(inlineRejectJson.autoSavedMemory?.id).toBeTruthy()
            expect(inlineRejectJson.autoSavedMemory?.scope).toBe('repo')
            await page.locator('[data-testid="inbox-reject-notice"]').waitFor({ state: 'visible', timeout: 10_000 })
            expect((await page.locator('[data-testid="inbox-reject-notice"]').textContent()) ?? '').toMatch(/仓库记忆|repo memory/i)

            // Verify all 3 domain event types (task.stalled, gardener.new_findings, task.handoff_rejected) are persisted in work_graph_events
            const eventsListRes = await apiJson<{ events: WorkGraphEvent[] }>(
                `${hubUrl}/api/work-graph/events?workspaceUser=${memberUserId}&types=${HUB_DOMAIN_EVENT.TASK_STALLED},${HUB_DOMAIN_EVENT.GARDENER_NEW_FINDINGS},${HUB_DOMAIN_EVENT.TASK_HANDOFF_REJECTED}`,
                { headers: memberHeaders }
            )
            expect(eventsListRes.status).toBe(200)
            const eventTypes = new Set(eventsListRes.data.events.map((e) => e.eventType))
            expect(eventTypes.has(HUB_DOMAIN_EVENT.TASK_STALLED)).toBe(true)
            expect(eventTypes.has(HUB_DOMAIN_EVENT.GARDENER_NEW_FINDINGS)).toBe(true)
            expect(eventTypes.has(HUB_DOMAIN_EVENT.TASK_HANDOFF_REJECTED)).toBe(true)

            // Verify Batch Select + POST /api/tasks/batch-merge UI flow with controlled success + conflict-requeued result banner
            const batchMergeCaptured: Array<{ taskIds: string[]; method?: string }> = []
            await page.route('**/api/tasks/batch-merge', async (route) => {
                const body = route.request().postDataJSON() as { taskIds: string[]; method?: string }
                batchMergeCaptured.push(body)
                const controlled: BatchMergeTasksResponse = {
                    results: [
                        {
                            taskId: mergePrTask1.id,
                            prNumber: 301,
                            status: 'merged',
                            message: 'PR #301 merged'
                        },
                        {
                            taskId: mergePrTask2.id,
                            prNumber: 302,
                            status: 'conflict_requeued',
                            message: 'PR #302 has merge conflicts; requeued to agent for rebase and conflict resolution'
                        }
                    ],
                    summary: {
                        total: 2,
                        merged: 1,
                        conflictRequeued: 1,
                        skipped: 0,
                        failed: 0
                    }
                }
                await route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify(controlled)
                })
            })
            await page.locator('[data-testid="inbox-select-all-merge"]').click()
            await expect(page.locator(`[data-testid="inbox-select-${mergePrTask1.id}"]`).isChecked()).resolves.toBe(true)
            await expect(page.locator(`[data-testid="inbox-select-${mergePrTask2.id}"]`).isChecked()).resolves.toBe(true)
            await page.locator('[data-testid="inbox-batch-merge-btn"]').click()
            await page.locator('[data-testid="console-batch-merge-result"]').waitFor({ state: 'visible', timeout: 10_000 })
            await expect(page.locator(`[data-testid="batch-merge-conflict-${mergePrTask2.id}"]`).isVisible()).resolves.toBe(true)
            expect(batchMergeCaptured).toHaveLength(1)
            expect(batchMergeCaptured[0].method).toBe('squash')
            expect(new Set(batchMergeCaptured[0].taskIds)).toEqual(new Set([mergePrTask1.id, mergePrTask2.id]))
            await page.unroute('**/api/tasks/batch-merge')

            // ── Step C: Worktree task in review with un-PR'd commits -> task-handoff-unpr-commits-bar ──
            await session.gotoReady(`${webUrl}/sessions/${unprSession.id}`, [
                '[data-testid="task-handoff-unpr-commits-bar"]',
                '[data-testid="task-handoff-open-pr-button"]'
            ])
            const unprBarText = (await page.locator('[data-testid="task-handoff-unpr-commits-bar"]').textContent()) ?? ''
            expect(unprBarText).toContain('feat/unpr-commits-demo')
            expect(unprBarText).toContain('2')
            await expect(page.locator('[data-testid="task-handoff-unpr-dirty-hint"]').isVisible()).resolves.toBe(true)
            await assertNoHorizontalOverflow(page, 'desktop /sessions/$unprSessionId')

            // ── Step D: Gardener silent watch monochrome UI & opt-out pause/resume ────────
            await session.gotoReady(`${webUrl}/console/gardener`, [
                '[data-testid="gardener-watch-state"]',
                '[data-testid="gardener-toggle-enabled"]'
            ])
            await assertNoHorizontalOverflow(page, 'desktop /console/gardener')

            const gardenerInitial = await page.evaluate(() => {
                const badge = document.querySelector('[data-testid="gardener-watch-state"]')
                const cls = typeof badge?.className === 'string' ? badge.className : ''
                return {
                    text: (badge?.textContent ?? '').trim(),
                    hasNonMonochromeBadgeClass: /green|emerald|blue|amber|yellow/i.test(cls)
                }
            })
            expect(gardenerInitial.text).toMatch(/自动守护|静默守护|Auto-watching|Silent watch/i)
            expect(gardenerInitial.hasNonMonochromeBadgeClass).toBe(false)

            // Pause (opt-out) -> verify PATCH 200 & paused state
            const pauseGardenerResp = page.waitForResponse(
                (res) => res.url().includes(`/api/gardener/configs/${gardenerConfigId}`) && res.request().method() === 'PATCH'
            )
            await page.locator('[data-testid="gardener-toggle-enabled"]').click()
            expect((await pauseGardenerResp).status()).toBe(200)
            await page.waitForFunction(
                () => /已暂停|Paused/i.test((document.querySelector('[data-testid="gardener-watch-state"]')?.textContent ?? '').trim()),
                undefined,
                { timeout: 10_000 }
            )

            // Resume -> verify PATCH 200 & returns to silent watch
            const resumeGardenerResp = page.waitForResponse(
                (res) => res.url().includes(`/api/gardener/configs/${gardenerConfigId}`) && res.request().method() === 'PATCH'
            )
            await page.locator('[data-testid="gardener-toggle-enabled"]').click()
            expect((await resumeGardenerResp).status()).toBe(200)
            await page.waitForFunction(
                () => /自动守护|静默守护|Auto-watching|Silent watch/i.test((document.querySelector('[data-testid="gardener-watch-state"]')?.textContent ?? '').trim()),
                undefined,
                { timeout: 10_000 }
            )

            // ── Step E: Task page handoff reject -> silent repo memory capture & 1-click Undo ──
            await session.gotoReady(`${webUrl}/sessions/${undoMemSession.id}`, '[data-testid="task-handoff-banner"]')
            await page.locator('[data-testid="task-handoff-banner"]').getByRole('button', { name: /打回修改|Send back/i }).first().click()
            const rejectInput = page.locator('[data-testid="task-handoff-banner"] textarea, [data-testid="task-handoff-banner"] input[type="text"]').first()
            await rejectInput.waitFor({ state: 'visible', timeout: 8_000 })
            await rejectInput.fill('公共接口严禁泄露内部堆栈信息，统一返回规范错误码')
            const taskRejectRespPromise = page.waitForResponse(
                (res) => res.url().includes(`/api/tasks/${undoMemTask.id}/handoff/reject`) && res.request().method() === 'POST'
            )
            await page.locator('[data-testid="task-handoff-banner"]').getByRole('button', { name: /发送打回|Send back$/i }).first().click()
            const taskRejectResp = await taskRejectRespPromise
            expect(taskRejectResp.status()).toBe(200)
            const taskRejectJson = await taskRejectResp.json() as { autoSavedMemory?: { id: string } }
            const undoMemoryId = taskRejectJson.autoSavedMemory?.id
            expect(undoMemoryId).toBeTruthy()

            await page.locator('[data-testid="task-handoff-reject-correction-bar"]').waitFor({ state: 'visible', timeout: 10_000 })
            const undoMemoryBtn = page.locator('[data-testid="handoff-auto-memory-undo"]')
            await undoMemoryBtn.waitFor({ state: 'visible', timeout: 10_000 })

            // Confirm memory exists before undo
            const memoriesBeforeUndo = await apiJson<{ memories: AssistantMemory[] }>(
                `${hubUrl}/api/assistant/memories?workspaceUser=${memberUserId}`,
                { headers: memberHeaders }
            )
            expect(memoriesBeforeUndo.status).toBe(200)
            expect(memoriesBeforeUndo.data.memories.some((m) => m.id === undoMemoryId)).toBe(true)

            // Click Undo -> DELETE /api/assistant/memories/:id -> 200 -> removed from store
            const undoRespPromise = page.waitForResponse(
                (res) => res.url().includes(`/api/assistant/memories/${undoMemoryId}`) && res.request().method() === 'DELETE'
            )
            await undoMemoryBtn.click()
            expect((await undoRespPromise).status()).toBe(200)
            await undoMemoryBtn.waitFor({ state: 'hidden', timeout: 10_000 })

            const memoriesAfterUndo = await apiJson<{ memories: AssistantMemory[] }>(
                `${hubUrl}/api/assistant/memories?workspaceUser=${memberUserId}`,
                { headers: memberHeaders }
            )
            expect(memoriesAfterUndo.status).toBe(200)
            expect(memoriesAfterUndo.data.memories.some((m) => m.id === undoMemoryId)).toBe(false)

            // Verify non-pilot member can also access Knowledge (Trust & Skills) pages without gating or overflow
            await session.gotoReady(`${webUrl}/console/trust`, '[data-testid="trust-kpi-grid"]')
            await assertNoHorizontalOverflow(page, 'desktop /console/trust')
            await session.gotoReady(`${webUrl}/console/skills`, '[data-testid="console-layout"]')
            await assertNoHorizontalOverflow(page, 'desktop /console/skills')

            // Return to /sessions and confirm topbar console alert badge decremented from 4 -> 2 after settling both proposals!
            await session.gotoReady(`${webUrl}/sessions`, '[data-testid="sidebar-console-alert-dot"]')
            await page.waitForFunction(
                () => document.querySelector('[data-testid="sidebar-console-alert-dot"]')?.textContent?.trim() === '2',
                undefined,
                { timeout: 10_000 }
            )

            // ── Step F: Mobile viewport (390×844) full-route strict gate ──────────────────
            await page.setViewportSize(MOBILE)

            // Mobile /sessions: minimal shell (3 top actions), goals visible, zero overflow, no pilot toggle
            await session.gotoReady(`${webUrl}/sessions`, '[data-testid="sidebar-goals"]')
            await page.waitForFunction(
                () => document.querySelectorAll('.pw-sidebar-actions button').length === 3,
                undefined,
                { timeout: 10_000 }
            )
            const mobileSessionsMetrics = await page.evaluate(() => ({
                topActions: document.querySelectorAll('.pw-sidebar-actions button').length,
                hasPilotToggle: /开启试点|试点模式|Pilot mode|Enable pilot/i.test(document.body.textContent ?? '')
            }))
            expect(mobileSessionsMetrics.topActions).toBe(3)
            expect(mobileSessionsMetrics.hasPilotToggle).toBe(false)
            await assertNoHorizontalOverflow(page, 'mobile /sessions')

            // Mobile Goal page
            await session.gotoReady(`${webUrl}/sessions/goals/${confirmGoal.id}`, [
                '[data-testid="goal-grant-summary"]',
                '[data-testid="composer-toolbar-items"]'
            ])
            await assertNoHorizontalOverflow(page, 'mobile /sessions/goals/$goalId')

            // Mobile /console (Pulse bar + Goals + Inbox)
            await session.gotoReady(`${webUrl}/console`, [
                '[data-testid="console-pulse-bar"]',
                '[data-testid="dispatch-goals-section"]',
                '[data-testid="dispatch-waiting-section"]'
            ])
            await assertNoHorizontalOverflow(page, 'mobile /console')

            // Mobile /console/gardener & /console/trust
            await session.gotoReady(`${webUrl}/console/gardener`, [
                '[data-testid="gardener-watch-state"]',
                '[data-testid="gardener-toggle-enabled"]'
            ])
            await assertNoHorizontalOverflow(page, 'mobile /console/gardener')
            await session.gotoReady(`${webUrl}/console/trust`, '[data-testid="trust-kpi-grid"]')
            await assertNoHorizontalOverflow(page, 'mobile /console/trust')

            // Mobile worktree un-PR'd commits bar
            await session.gotoReady(`${webUrl}/sessions/${unprSession.id}`, '[data-testid="task-handoff-unpr-commits-bar"]')
            await assertNoHorizontalOverflow(page, 'mobile /sessions/$unprSessionId')

            // Strict zero-error gates across entire desktop + mobile walkthrough
            expect(session.pageErrors).toEqual([])
            expect(session.serverErrors).toEqual([])
            expect(session.consoleErrors).toEqual([])

            await session.context.close()
        } finally {
            if (browser) await browser.close().catch(() => {})
            if (runner) runner.close()
            await stopVerifyEnvironment({ stateDir, instance: 'dugong-21-flow' }).catch(() => {})
        }

        if (trackedHubPid) expect(isPidAlive(trackedHubPid)).toBe(false)
        if (trackedWebPid) expect(isPidAlive(trackedWebPid)).toBe(false)
        expect(existsSync(join(stateDir, 'state.json'))).toBe(false)
    }, 150_000)
})
