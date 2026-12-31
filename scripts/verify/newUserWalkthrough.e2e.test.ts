import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CREATABLE_AGENT_FLAVORS } from '@hapi/protocol/modes'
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

const SAMPLE_WORKDIR = '/workspace/demo-app'
const GOAL_WORKDIR = '/workspace/demo-goal'
const MACHINE_ID = 'demo-runner-1'
const DEMO_FLAVOR = CREATABLE_AGENT_FLAVORS[1] ?? CREATABLE_AGENT_FLAVORS[0]
const MODEL_PROBE_RPC_METHODS = Object.values(RPC_METHODS).filter((method) =>
    /^list.*(Models|ReasoningEffortOptions)/i.test(method)
)
const DESKTOP = { width: 1440, height: 900 }
const MOBILE = { width: 390, height: 844 }

const tempRoot = mkdtempSync(join(tmpdir(), 'dg-new-user-e2e-'))
const stateDir = join(tempRoot, 'state')
const evidenceDir = join(tempRoot, 'evidence')

type MockRunnerHandle = {
    attachSession: (sessionId: string, options: { thinking: boolean }) => Promise<void>
    detachSession: (sessionId: string) => void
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

function assistantEnvelope(text: string, uuid: string, usage?: { inputTokens: number; contextWindow: number }) {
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
                    content: [{ type: 'text', text }],
                    ...(usage ? {
                        usage: {
                            input_tokens: usage.inputTokens,
                            output_tokens: 800,
                            context_window: usage.contextWindow
                        }
                    } : {})
                }
            }
        },
        meta: { sentFrom: 'verify-seed' }
    }
}

function attachSessionToTask(dbPath: string, taskId: string, sessionId: string, column: string, activeSession: boolean): void {
    const db = new Database(dbPath)
    db.exec('PRAGMA busy_timeout = 5000;')
    const now = Date.now()
    try {
        db.prepare(`
            UPDATE tasks
            SET current_session_id = ?, column_id = ?, last_run_status = ?, updated_at = ?
            WHERE id = ?
        `).run(sessionId, column, column === 'running' ? 'running' : 'succeeded', now, taskId)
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
                workspaceRoots: [SAMPLE_WORKDIR],
                displayName: 'Demo Runner',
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

    const sessionSockets = new Map<string, { socket: Socket; timer: ReturnType<typeof setInterval>; thinking: boolean }>()

    const attachSession = async (sessionId: string, options: { thinking: boolean }): Promise<void> => {
        const existing = sessionSockets.get(sessionId)
        if (existing) {
            existing.thinking = options.thinking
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
        sSocket.emit('rpc-register', { method: `${sessionId}:abort` })
        sSocket.emit('rpc-register', { method: `${sessionId}:killSession` })
        for (const method of MODEL_PROBE_RPC_METHODS) {
            sSocket.emit('rpc-register', { method: `${sessionId}:${method}` })
        }
        sSocket.on('rpc-request', (req: { method: string; params: string }, cb: (resp: string) => void) => {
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
            const entry = sessionSockets.get(sessionId)
            sSocket.emit('session-alive', {
                sid: sessionId,
                time: Date.now(),
                thinking: entry?.thinking ?? options.thinking,
                mode: 'remote'
            })
        }
        emitAlive()
        const timer = setInterval(emitAlive, 5_000)
        sessionSockets.set(sessionId, { socket: sSocket, timer, thinking: options.thinking })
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
                    exists[p] = p === SAMPLE_WORKDIR || p === `${SAMPLE_WORKDIR}/.git` || p === GOAL_WORKDIR || p === `${GOAL_WORKDIR}/.git`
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
                const directory = typeof params.directory === 'string' ? params.directory : SAMPLE_WORKDIR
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
                            name: 'New Task Conversation'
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
        detachSession,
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
    setAuth: (auth: { token: string; user: Record<string, unknown> }) => Promise<void>
    gotoReady: (url: string, readySelector: string | string[]) => Promise<void>
    gotoRedirect: (url: string, expectedPathAndHash: string) => Promise<void>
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

    const setAuth = async (auth: { token: string; user: Record<string, unknown> }): Promise<void> => {
        await page.evaluate(
            ({ origin, sessionPayload }: { origin: string; sessionPayload: string }) => {
                localStorage.clear()
                localStorage.setItem('hapi-lang', 'zh-CN')
                localStorage.setItem(`dugong_auth_session::${origin}`, sessionPayload)
            },
            { origin: webOrigin, sessionPayload: JSON.stringify(auth) }
        )
    }

    // In Vite dev mode with `hmr: false`, the first hit to a lazy route can trigger
    // dependency re-optimization (`504 Outdated Optimize Dep`) or a transient
    // `ERR_NETWORK_CHANGED` chunk abort. Wait for all required selectors (including
    // lazy children like embedded `SessionChat`) within the retry window.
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
                    selectors.map((selector) => page.locator(selector).waitFor({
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

    const gotoRedirect = async (url: string, expectedPathAndHash: string): Promise<void> => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            retryingNavigation = attempt < 2
            navigating = true
            try {
                await page.goto(url, { waitUntil: 'domcontentloaded' })
                navigating = false
                await page.waitForFunction(
                    (target: string) => `${window.location.pathname}${window.location.hash}` === target,
                    expectedPathAndHash,
                    { timeout: attempt === 0 ? 10_000 : 15_000 }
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

    return { context, page, pageErrors, consoleErrors, serverErrors, setAuth, gotoReady, gotoRedirect }
}

afterAll(async () => {
    await stopVerifyEnvironment({ stateDir }).catch(() => {})
    rmSync(tempRoot, { recursive: true, force: true })
})

describe('new-user minimalist default UX walkthrough', () => {
    it('verifies landing, new-task direct-to-chat, calm session workspace, member review closure, settings 9->4, and goal noise reduction', async () => {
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
                instance: 'new-user-walkthrough',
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

            // Bootstrap admin + create zero-background regular members (role: member, pilot: false)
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

            const memberCreate = await apiJson<{ user: { id: string }; activationToken: string }>(`${hubUrl}/api/admin/users`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${adminToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    username: 'newmember',
                    name: '新成员',
                    role: 'member',
                    pilot: false,
                    paths: [SAMPLE_WORKDIR]
                })
            })
            expect(memberCreate.status).toBe(201)
            const memberUserId = memberCreate.data.user.id
            const memberAct = await apiJson<{ token: string; user: Record<string, unknown> }>(`${hubUrl}/api/auth/activate`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    token: memberCreate.data.activationToken,
                    password: 'MemberPassword123!'
                })
            })
            expect(memberAct.status).toBe(200)
            const memberAuth = memberAct.data

            const goalMemberCreate = await apiJson<{ user: { id: string }; activationToken: string }>(`${hubUrl}/api/admin/users`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${adminToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    username: 'goalmember',
                    name: '目标成员',
                    role: 'member',
                    pilot: false,
                    paths: [GOAL_WORKDIR]
                })
            })
            expect(goalMemberCreate.status).toBe(201)
            const goalMemberAct = await apiJson<{ token: string; user: Record<string, unknown> }>(`${hubUrl}/api/auth/activate`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    token: goalMemberCreate.data.activationToken,
                    password: 'MemberPassword123!'
                })
            })
            expect(goalMemberAct.status).toBe(200)
            const goalMemberAuth = goalMemberAct.data
            const goalMemberUserId = goalMemberCreate.data.user.id

            browser = await chromium.launch({
                headless: true,
                executablePath: browserExec.path!,
                args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
            })

            // Reuse a single persistent BrowserContext/Page across scenarios (avoiding Vite dev-mode prefetch aborts)
            const session = await createAuthedSession(browser, webUrl, memberAuth, DESKTOP)
            const { page } = session

            // 1. First-run landing (desktop & mobile) + 2. New task dialog & direct jump to session
            await session.gotoReady(`${webUrl}/sessions`, '[data-testid="first-run-launchpad"]')
            await page.waitForFunction(
                (expectedDir: string) => {
                    const input = document.querySelector('#launchpad-workdir') as HTMLInputElement | null
                    return input?.value === expectedDir
                },
                SAMPLE_WORKDIR,
                { timeout: 10_000 }
            )

            const landingMetrics = await page.evaluate(() => {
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
                const topActionLabels = topActionButtons.map((el) =>
                    (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').replace(/\s+/g, ' ').trim()
                )
                const workdirInput = document.querySelector('#launchpad-workdir') as HTMLInputElement | null
                const fueDots = Array.from(document.querySelectorAll('span')).filter((el) => {
                    if (!isVis(el)) return false
                    const cls = el.className || ''
                    return typeof cls === 'string' && cls.includes('h-2') && cls.includes('w-2') && cls.includes('rounded-full') && cls.includes('-top-0.5') && cls.includes('-right-0.5')
                }).length
                return {
                    topActionCount: topActionButtons.length,
                    hasBugReportTopAction: topActionLabels.some((label) => /报告问题|提\s*Bug|Report/i.test(label)),
                    workdirValue: workdirInput?.value ?? '',
                    fueDots,
                    overflow: document.documentElement.scrollWidth > window.innerWidth + 1
                }
            })
            expect(landingMetrics.topActionCount).toBe(4)
            expect(landingMetrics.hasBugReportTopAction).toBe(true)
            expect(landingMetrics.workdirValue).toBe(SAMPLE_WORKDIR)
            expect(landingMetrics.fueDots).toBe(0)
            expect(landingMetrics.overflow).toBe(false)

            // Sidebar footer `⋯` two-step menu exposes Browse files + GitHub Star cleanly
            const footerMoreBtn = page.locator('[data-testid="sidebar-footer-more"]')
            await footerMoreBtn.waitFor({ state: 'visible', timeout: 10_000 })
            await footerMoreBtn.click()
            const footerMenu = page.locator('[data-testid="sidebar-footer-menu"]')
            await footerMenu.waitFor({ state: 'visible', timeout: 8_000 })
            await expect(footerMenu.locator('[data-testid="sidebar-footer-browse"]').isVisible()).resolves.toBe(true)
            await expect(footerMenu.locator('[data-testid="sidebar-footer-github-star"]').isVisible()).resolves.toBe(true)
            await page.keyboard.press('Escape')
            await footerMenu.waitFor({ state: 'hidden', timeout: 8_000 })

            // Mobile landing overflow & slim header check (resize viewport in place)
            await page.setViewportSize(MOBILE)
            await page.waitForFunction(
                () => document.querySelectorAll('.pw-sidebar-actions button').length === 3,
                undefined,
                { timeout: 10_000 }
            )
            const mobileLandingInfo = await page.evaluate(() => ({
                topActions: document.querySelectorAll('.pw-sidebar-actions button').length,
                overflow: document.documentElement.scrollWidth > window.innerWidth + 1
            }))
            expect(mobileLandingInfo.topActions).toBe(3)
            expect(mobileLandingInfo.overflow).toBe(false)

            // Back to desktop -> open `+` new-task dialog, assert minimal controls + preselected workdir, submit -> direct jump to /sessions/$id
            await page.setViewportSize(DESKTOP)
            await page.waitForFunction(
                () => document.querySelectorAll('.pw-sidebar-actions button').length === 4,
                undefined,
                { timeout: 10_000 }
            )
            await page.locator('.pw-sidebar-actions button[title]').last().click()
            const dialog = page.locator('[role="dialog"]').first()
            await dialog.waitFor({ state: 'visible', timeout: 10_000 })
            await page.waitForFunction(
                (expectedDir: string) => {
                    const out = document.querySelector('[role="dialog"] output')
                    return (out?.textContent ?? '').trim() === expectedDir
                },
                SAMPLE_WORKDIR,
                { timeout: 10_000 }
            )

            const dialogMetrics = await page.evaluate(() => {
                const dlg = document.querySelector('[role="dialog"]')
                if (!dlg) return null
                const isVis = (el: Element): boolean => {
                    const h = el as HTMLElement
                    const s = window.getComputedStyle(h)
                    if (s.display === 'none' || s.visibility === 'hidden' || Number.parseFloat(s.opacity) === 0) return false
                    const r = h.getBoundingClientRect()
                    return r.width > 0.5 && r.height > 0.5
                }
                const buttons = Array.from(dlg.querySelectorAll('button')).filter(isVis)
                const inputs = Array.from(dlg.querySelectorAll('input:not([type="hidden"]), textarea, select')).filter(isVis)
                const labels = buttons.map((b) => (b.textContent ?? '').trim())
                return {
                    controlCount: buttons.length + inputs.length,
                    workdir: (dlg.querySelector('output')?.textContent ?? '').trim(),
                    hasBacklogButton: labels.some((l) => /仅存待办|Save to backlog/i.test(l)),
                    hasGoalToggle: labels.some((l) => /^(任务|目标|Task|Goal)$/.test(l))
                }
            })
            expect(dialogMetrics).not.toBeNull()
            expect(dialogMetrics!.controlCount).toBeLessThanOrEqual(5)
            expect(dialogMetrics!.workdir).toBe(SAMPLE_WORKDIR)
            expect(dialogMetrics!.hasBacklogButton).toBe(false)
            expect(dialogMetrics!.hasGoalToggle).toBe(false)

            await dialog.locator('textarea').first().fill('优化示例应用首屏加载速度')
            await dialog.getByRole('button', { name: /开始|Start/i }).first().click()
            await page.waitForURL(/\/sessions\/[^/?#]+/, { timeout: 15_000 })
            expect(new URL(page.url()).pathname).toMatch(/^\/sessions\/[^/]+$/)

            // Seed deterministic Scenario 3, 4, 6 sessions/tasks/handoffs/goals
            const createCliSession = async (input: { tag: string; name: string; path: string; worktreeBranch?: string }) => {
                const res = await apiJson<{ session: { id: string } }>(`${hubUrl}/cli/sessions`, {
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
                                    worktreePath: `${input.path}-wt`
                                }
                            } : {})
                        },
                        agentState: { controlledByUser: false, requests: {}, completedRequests: {} }
                    })
                })
                expect(res.status).toBe(200)
                return res.data.session.id
            }

            const store = new Store(state.hub.dbPath)
            for (const existing of store.tasks.list('default', { includeArchived: true })) {
                store.tasks.delete(existing.id, 'default')
            }

            const idleSessionId = await createCliSession({
                tag: 'e2e-idle',
                name: '首页性能优化',
                path: SAMPLE_WORKDIR,
                worktreeBranch: 'feat/perf'
            })
            store.messages.addMessage(idleSessionId, userEnvelope('分析首屏加载耗时'), 'idle-u1')
            store.messages.addMessage(
                idleSessionId,
                assistantEnvelope('已完成排查并拆分路由。', 'idle-a1', { inputTokens: 32_000, contextWindow: 200_000 }),
                'idle-a1'
            )
            await runner.attachSession(idleSessionId, { thinking: false })

            const runningSessionId = await createCliSession({
                tag: 'e2e-running',
                name: '流式导出重构',
                path: SAMPLE_WORKDIR,
                worktreeBranch: 'feat/export'
            })
            store.messages.addMessage(runningSessionId, userEnvelope('改造订单导出为流式下载'), 'run-u1')
            store.messages.addMessage(
                runningSessionId,
                assistantEnvelope('正在运行回归测试…', 'run-a1', { inputTokens: 162_000, contextWindow: 200_000 }),
                'run-a1'
            )
            await runner.attachSession(runningSessionId, { thinking: true })

            const now = Date.now()
            const blockedSessionId = await createCliSession({ tag: 'e2e-blocked', name: '修复回调签名', path: SAMPLE_WORKDIR })
            const blockedTask = store.tasks.create({
                namespace: 'default',
                title: '修复回调签名',
                prompt: '修复回调签名校验',
                workdir: SAMPLE_WORKDIR,
                machineId: MACHINE_ID,
                column: 'blocked',
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            attachSessionToTask(state.hub.dbPath, blockedTask.id, blockedSessionId, 'blocked', false)

            const reviewSessionId = await createCliSession({ tag: 'e2e-review', name: '精简引导文案', path: SAMPLE_WORKDIR })
            store.messages.addMessage(reviewSessionId, userEnvelope('去掉界面工程术语'), 'rev-u1')
            store.messages.addMessage(reviewSessionId, assistantEnvelope('文案已收敛并完成验证。', 'rev-a1'), 'rev-a1')
            const reviewTask = store.tasks.create({
                namespace: 'default',
                title: '精简引导文案',
                prompt: '去掉界面工程术语',
                workdir: SAMPLE_WORKDIR,
                machineId: MACHINE_ID,
                column: 'review',
                isolation: 'simple',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            attachSessionToTask(state.hub.dbPath, reviewTask.id, reviewSessionId, 'review', true)
            store.taskHandoffs.create({
                taskId: reviewTask.id,
                headSha: 'abc1234567890',
                changes: ['精简欢迎文案'],
                checks: [{ text: '首屏无工程配置术语', status: 'pass' }],
                evidence: [{ kind: 'test', label: 'unit-suite', summary: '12 passed', passed: true }]
            })
            await runner.attachSession(reviewSessionId, { thinking: false })

            const lightweightSessionId = await createCliSession({ tag: 'e2e-lightweight', name: '整理接口说明', path: SAMPLE_WORKDIR })
            store.messages.addMessage(lightweightSessionId, userEnvelope('整理一下接口参数说明'), 'lw-u1')
            store.messages.addMessage(lightweightSessionId, assistantEnvelope('已整理好接口参数说明。', 'lw-a1'), 'lw-a1')
            const lightweightTask = store.tasks.create({
                namespace: 'default',
                title: '整理接口说明',
                prompt: '整理一下接口参数说明',
                workdir: SAMPLE_WORKDIR,
                machineId: MACHINE_ID,
                column: 'review',
                isolation: 'simple',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            attachSessionToTask(state.hub.dbPath, lightweightTask.id, lightweightSessionId, 'review', true)
            await runner.attachSession(lightweightSessionId, { thinking: false })

            const mergeableSessionId = await createCliSession({ tag: 'e2e-mergeable', name: '新增导出快捷键', path: SAMPLE_WORKDIR })
            const mergeableTask = store.tasks.create({
                namespace: 'default',
                title: '新增导出快捷键',
                prompt: '添加导出快捷键',
                workdir: SAMPLE_WORKDIR,
                machineId: MACHINE_ID,
                column: 'review',
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            store.tasks.setPullRequest(mergeableTask.id, 'default', {
                url: 'https://github.com/example/demo-app/pull/88',
                number: 88,
                state: 'open',
                title: 'feat: export shortcut',
                headBranch: 'feat/export-shortcut',
                baseBranch: 'main',
                isDraft: false,
                mergeable: true,
                checks: 'passing',
                checkedAt: now,
                headSha: 'def1111222233334444555566667777888899990',
                mergeState: 'clean',
                reviewDecision: 'none',
                openedAt: now - 120_000
            })
            attachSessionToTask(state.hub.dbPath, mergeableTask.id, mergeableSessionId, 'review', false)

            const workingTask = store.tasks.create({
                namespace: 'default',
                title: '流式导出重构',
                prompt: '改造订单导出为流式下载',
                workdir: SAMPLE_WORKDIR,
                machineId: MACHINE_ID,
                column: 'running',
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            attachSessionToTask(state.hub.dbPath, workingTask.id, runningSessionId, 'running', true)

            const doneSessionId = await createCliSession({ tag: 'e2e-done', name: '修复暗色边框', path: SAMPLE_WORKDIR })
            const doneTask = store.tasks.create({
                namespace: 'default',
                title: '修复暗色边框',
                prompt: '优化暗色分割线对比度',
                workdir: SAMPLE_WORKDIR,
                machineId: MACHINE_ID,
                column: 'done',
                isolation: 'simple',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            attachSessionToTask(state.hub.dbPath, doneTask.id, doneSessionId, 'done', false)

            const goalConfirmLeadSessionId = await createCliSession({ tag: 'e2e-goal-confirm', name: '极简体验升级', path: GOAL_WORKDIR })
            const goalConfirmLeadTask = store.tasks.create({
                namespace: 'default',
                title: '极简体验升级',
                prompt: '推进极简默认体验升级',
                workdir: GOAL_WORKDIR,
                machineId: MACHINE_ID,
                column: 'review',
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            attachSessionToTask(state.hub.dbPath, goalConfirmLeadTask.id, goalConfirmLeadSessionId, 'review', true)
            await runner.attachSession(goalConfirmLeadSessionId, { thinking: false })
            const confirmGoal = store.taskGoals.create({
                namespace: 'default',
                workspaceUserId: goalMemberUserId,
                title: '极简体验升级',
                machineId: MACHINE_ID,
                workdir: GOAL_WORKDIR,
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' },
                leadTaskId: goalConfirmLeadTask.id
            })
            store.taskGoals.setBrief(confirmGoal.id, {
                goal: '收敛首屏、会话页与设置页默认噪音',
                accept: '端到端测试全部通过',
                dont: '不新增模式开关'
            })
            store.taskGoals.takeWake(confirmGoal.id, 30)

            const goalActiveLeadSessionId = await createCliSession({ tag: 'e2e-goal-active', name: '移动端打磨', path: GOAL_WORKDIR })
            const goalActiveLeadTask = store.tasks.create({
                namespace: 'default',
                title: '移动端打磨',
                prompt: '打磨移动端体验',
                workdir: GOAL_WORKDIR,
                machineId: MACHINE_ID,
                column: 'review',
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' }
            })
            attachSessionToTask(state.hub.dbPath, goalActiveLeadTask.id, goalActiveLeadSessionId, 'review', true)
            await runner.attachSession(goalActiveLeadSessionId, { thinking: false })
            const activeGoal = store.taskGoals.create({
                namespace: 'default',
                workspaceUserId: goalMemberUserId,
                title: '移动端打磨',
                machineId: MACHINE_ID,
                workdir: GOAL_WORKDIR,
                isolation: 'worktree',
                spawn: { flavor: DEMO_FLAVOR, model: 'demo-model' },
                leadTaskId: goalActiveLeadTask.id
            })
            store.taskGoals.setBrief(activeGoal.id, {
                goal: '消除 390px 屏幕溢出',
                accept: '手机端验收无溢出',
                dont: '不破坏桌面分栏'
            })
            store.taskGoals.confirmBrief(activeGoal.id, 2)
            store.taskGoals.transition(activeGoal.id, ['aligning'], 'active')
            store.taskGoals.takeWake(activeGoal.id, 30)
            store.close()

            const db = new Database(state.hub.dbPath)
            db.exec('PRAGMA busy_timeout = 5000;')
            try {
                db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(now - 60_000, mergeableTask.id)
                db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(now - 30_000, lightweightTask.id)
                db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(now, reviewTask.id)
                db.prepare('UPDATE messages SET invoked_at = created_at WHERE invoked_at IS NULL').run()
                db.prepare('DELETE FROM tasks WHERE current_session_id = ?').run(idleSessionId)
            } finally {
                db.close()
            }

            // 3. Session workspace (idle + menu + running)
            await session.gotoReady(`${webUrl}/sessions/${idleSessionId}`, '[data-testid="composer-toolbar-items"]')
            await page.waitForTimeout(400)

            const idleInfo = await page.evaluate(() => {
                const isVis = (el: Element): boolean => {
                    const h = el as HTMLElement
                    const s = window.getComputedStyle(h)
                    if (s.display === 'none' || s.visibility === 'hidden' || Number.parseFloat(s.opacity) === 0) return false
                    const r = h.getBoundingClientRect()
                    return r.width > 0.5 && r.height > 0.5
                }
                const headerBar = Array.from(document.querySelectorAll('.max-w-content')).find((el) =>
                    Boolean(el.querySelector('button[aria-haspopup="menu"]')) && !el.closest('[data-testid="sidebar-footer"]')
                ) ?? null
                const statusEl = headerBar?.querySelector('[data-testid="session-header-status"]') ?? null
                const infoCol = headerBar?.querySelector('.min-w-0.flex-1') ?? null
                let engMetaCount = 0
                if (infoCol) {
                    for (const row of Array.from(infoCol.children).slice(1)) {
                        if (!isVis(row)) continue
                        engMetaCount += Array.from(row.querySelectorAll('span')).filter((el) => {
                            if (!isVis(el) || el === statusEl || statusEl?.contains(el)) return false
                            if (Array.from(el.children).some((c) => c.tagName === 'SPAN' && isVis(c))) return false
                            return (el.textContent ?? '').trim().length > 0
                        }).length
                    }
                }
                const composerRow = document.querySelector('[data-testid="composer-toolbar-items"]')?.parentElement ?? null
                const composerButtons = composerRow ? Array.from(composerRow.querySelectorAll('button')).filter(isVis) : []
                const hasStop = composerButtons.some((b) => /停止|中止|Abort|Stop/i.test(b.getAttribute('aria-label') || ''))
                const ctxBtn = document.querySelector('button[aria-label*="上下文"], button[aria-label*="Context"]')
                const fueDots = Array.from(document.querySelectorAll('span')).filter((el) => {
                    if (!isVis(el)) return false
                    const cls = el.className || ''
                    return typeof cls === 'string' && cls.includes('h-2') && cls.includes('w-2') && cls.includes('rounded-full') && cls.includes('-top-0.5') && cls.includes('-right-0.5')
                }).length
                return {
                    headerButtonCount: headerBar ? Array.from(headerBar.querySelectorAll('button')).filter(isVis).length : 0,
                    engMetaCount,
                    statusText: statusEl?.textContent?.trim() ?? null,
                    composerButtonCount: composerButtons.length,
                    hasStop,
                    hasCtxWarning: Boolean(ctxBtn && isVis(ctxBtn)),
                    fueDots
                }
            })
            expect(idleInfo.headerButtonCount).toBe(3)
            expect(idleInfo.engMetaCount).toBe(0)
            expect(idleInfo.statusText).toBeTruthy()
            expect(idleInfo.composerButtonCount).toBe(3)
            expect(idleInfo.hasStop).toBe(false)
            expect(idleInfo.hasCtxWarning).toBe(false)
            expect(idleInfo.fueDots).toBe(0)

            // Expand `⋯` menu: 4 top-level items -> clicking More tools expands all advanced tools
            await page.locator('button[aria-haspopup="menu"]:not([data-testid="sidebar-footer-more"])').first().click()
            const sessionMenu = page.locator('[role="menu"]:not([data-testid="sidebar-footer-menu"])').first()
            await sessionMenu.waitFor({ state: 'visible', timeout: 8_000 })
            const topMenuCount = await sessionMenu.locator('button[role="menuitem"], [data-testid="session-menu-more-tools"]').count()
            expect(topMenuCount).toBe(4)
            await sessionMenu.locator('[data-testid="session-menu-more-tools"]').click()
            const expandedMenuCount = await sessionMenu.locator('button[role="menuitem"]').count()
            expect(expandedMenuCount).toBeGreaterThanOrEqual(8)

            // Running session: stop button + >=70% context warning auto-surface
            await session.gotoReady(`${webUrl}/sessions/${runningSessionId}`, '[data-testid="composer-toolbar-items"]')
            await page.waitForFunction(
                () => {
                    const ctxBtn = document.querySelector('button[aria-label*="上下文"], button[aria-label*="Context"]')
                    const buttons = Array.from(document.querySelectorAll('[data-testid="composer-toolbar-items"] button'))
                    const hasStop = buttons.some((b) => /停止|中止|Abort|Stop/i.test(b.getAttribute('aria-label') || ''))
                    return Boolean(ctxBtn && hasStop)
                },
                undefined,
                { timeout: 15_000 }
            )
            const runningInfo = await page.evaluate(() => {
                const isVis = (el: Element): boolean => {
                    const h = el as HTMLElement
                    const s = window.getComputedStyle(h)
                    if (s.display === 'none' || s.visibility === 'hidden' || Number.parseFloat(s.opacity) === 0) return false
                    const r = h.getBoundingClientRect()
                    return r.width > 0.5 && r.height > 0.5
                }
                const composerRow = document.querySelector('[data-testid="composer-toolbar-items"]')?.parentElement ?? null
                const composerButtons = composerRow ? Array.from(composerRow.querySelectorAll('button')).filter(isVis) : []
                const hasStop = composerButtons.some((b) => /停止|中止|Abort|Stop/i.test(b.getAttribute('aria-label') || ''))
                const ctxBtn = document.querySelector('button[aria-label*="上下文"], button[aria-label*="Context"]')
                return { hasStop, hasCtxWarning: Boolean(ctxBtn && isVis(ctxBtn)) }
            })
            expect(runningInfo.hasStop).toBe(true)
            expect(runningInfo.hasCtxWarning).toBe(true)

            // 4. Regular non-pilot member: smart sidebar grouping (Option A) + one-click accept closure + undo archive
            await session.gotoReady(`${webUrl}/sessions/${reviewSessionId}`, '[data-testid="task-handoff-banner"]')
            await page.waitForFunction(
                () => document.body.textContent?.includes('新增导出快捷键') && document.body.textContent?.includes('精简引导文案'),
                undefined,
                { timeout: 10_000 }
            )

            const sidebarCheck = await page.evaluate(() => {
                const isVis = (el: Element): boolean => {
                    const h = el as HTMLElement
                    const s = window.getComputedStyle(h)
                    if (s.display === 'none' || s.visibility === 'hidden' || Number.parseFloat(s.opacity) === 0) return false
                    const r = h.getBoundingClientRect()
                    return r.width > 0.5 && r.height > 0.5
                }
                const sidebarCol = document.querySelector('.pw-sidebar-header')?.parentElement ?? document.body
                const headings = Array.from(sidebarCol.querySelectorAll('.pw-eyebrow, button[aria-expanded]'))
                    .filter((el) => isVis(el) && !el.closest('.pw-sidebar-header') && !el.closest('[data-testid="sidebar-footer"]'))
                    .map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim())
                const links = Array.from(sidebarCol.querySelectorAll('a[href^="/sessions/"]'))
                    .filter(isVis)
                    .map((a) => (a.textContent ?? '').replace(/\s+/g, ' ').trim())
                const mergeableTag = sidebarCol.querySelector('[data-testid="task-row-mergeable-tag"]')
                const mergeableTagClass = typeof mergeableTag?.className === 'string' ? mergeableTag.className : ''
                return {
                    headings,
                    hasStandaloneMergeable: headings.some((h) => /^可合并|^Ready to merge/i.test(h)),
                    hasParked: headings.some((h) => /^暂放|^Parked/i.test(h)),
                    reviewOrder: links.filter((t) => t.includes('新增导出快捷键') || t.includes('精简引导文案')),
                    mergeableTagVisible: Boolean(mergeableTag && isVis(mergeableTag)),
                    mergeableTagHasGreenClass: /badge-success|green|emerald/i.test(mergeableTagClass),
                    mergeableTagMonochrome: /border-\[var\(--app-fg\)\]|border-current/.test(mergeableTagClass),
                    doneCollapsed: !links.some((t) => t.includes('修复暗色边框'))
                }
            })
            expect(sidebarCheck.hasStandaloneMergeable).toBe(false)
            expect(sidebarCheck.hasParked).toBe(false)
            expect(sidebarCheck.reviewOrder[0]).toContain('新增导出快捷键')
            expect(sidebarCheck.reviewOrder[0]).toMatch(/可合并|Mergeable|Ready to merge/i)
            expect(sidebarCheck.mergeableTagVisible).toBe(true)
            expect(sidebarCheck.mergeableTagHasGreenClass).toBe(false)
            expect(sidebarCheck.mergeableTagMonochrome).toBe(true)
            expect(sidebarCheck.reviewOrder[1]).toContain('精简引导文案')
            expect(sidebarCheck.doneCollapsed).toBe(true)

            // Formal handoff review task keeps Accept / Send back -> click Accept to auto-close, stop session, silently archive, show Undo Archive, then restore
            const formalPrimaryBtn = page.locator('[data-testid="task-handoff-banner"] [data-testid="handoff-primary-action"]')
            await formalPrimaryBtn.waitFor({ state: 'visible', timeout: 10_000 })
            expect((await formalPrimaryBtn.textContent())?.trim()).toMatch(/^通过$|^Accept$/)
            await formalPrimaryBtn.click()
            await page.locator('[data-testid="task-handoff-undo-archive"]').waitFor({ state: 'visible', timeout: 10_000 })

            const acceptedTask = await apiJson<{ task?: { column: string; archivedAt: number | null } }>(
                `${hubUrl}/api/tasks/${reviewTask.id}`,
                { headers: { Authorization: `Bearer ${memberAuth.token}` } }
            )
            const acceptedSession = await apiJson<{ session?: { active: boolean } }>(
                `${hubUrl}/api/sessions/${reviewSessionId}`,
                { headers: { Authorization: `Bearer ${memberAuth.token}` } }
            )
            expect(acceptedTask.data.task?.column).toBe('done')
            expect(acceptedTask.data.task?.archivedAt).not.toBeNull()
            expect(acceptedSession.data.session?.active).toBe(false)

            await page.locator('[data-testid="task-handoff-undo-archive"]').click()
            await page.locator('[data-testid="task-handoff-undo-archive"]').waitFor({ state: 'hidden', timeout: 10_000 })
            const restoredTask = await apiJson<{ task?: { archivedAt: number | null } }>(
                `${hubUrl}/api/tasks/${reviewTask.id}`,
                { headers: { Authorization: `Bearer ${memberAuth.token}` } }
            )
            expect(restoredTask.data.task?.archivedAt).toBeNull()

            // PR #155: plain simple review task without formal handoff / Open PR / auto-review uses lightweight wrap-up strip
            await session.gotoReady(`${webUrl}/sessions/${lightweightSessionId}`, '[data-testid="task-handoff-banner"]')
            const lightweightBanner = page.locator('[data-testid="task-handoff-banner"]')
            const lightweightPrimaryBtn = lightweightBanner.locator('[data-testid="handoff-primary-action"]')
            await lightweightPrimaryBtn.waitFor({ state: 'visible', timeout: 10_000 })
            const lightweightText = (await lightweightBanner.textContent()) ?? ''
            expect(lightweightText).toMatch(/本轮已完成|Done for now/)
            expect(lightweightText).not.toMatch(/待验收|Ready for review|打回修改|Send back/)
            expect((await lightweightPrimaryBtn.textContent())?.trim()).toMatch(/^完成并归档$|^Finish & archive$/)

            await lightweightPrimaryBtn.click()
            await page.locator('[data-testid="task-handoff-undo-archive"]').waitFor({ state: 'visible', timeout: 10_000 })
            const lightweightNotice = (await page.locator('[data-testid="task-handoff-merge-notice"]').textContent()) ?? ''
            expect(lightweightNotice).toMatch(/已完成并归档|Finished and archived\./)

            const finishedLightweightTask = await apiJson<{ task?: { column: string; archivedAt: number | null } }>(
                `${hubUrl}/api/tasks/${lightweightTask.id}`,
                { headers: { Authorization: `Bearer ${memberAuth.token}` } }
            )
            const finishedLightweightSession = await apiJson<{ session?: { active: boolean } }>(
                `${hubUrl}/api/sessions/${lightweightSessionId}`,
                { headers: { Authorization: `Bearer ${memberAuth.token}` } }
            )
            expect(finishedLightweightTask.data.task?.column).toBe('done')
            expect(finishedLightweightTask.data.task?.archivedAt).not.toBeNull()
            expect(finishedLightweightSession.data.session?.active).toBe(false)

            await page.locator('[data-testid="task-handoff-undo-archive"]').click()
            await page.locator('[data-testid="task-handoff-undo-archive"]').waitFor({ state: 'hidden', timeout: 10_000 })
            const restoredLightweightTask = await apiJson<{ task?: { archivedAt: number | null } }>(
                `${hubUrl}/api/tasks/${lightweightTask.id}`,
                { headers: { Authorization: `Bearer ${memberAuth.token}` } }
            )
            expect(restoredLightweightTask.data.task?.archivedAt).toBeNull()

            // 5. Settings 9 -> 4 + legacy redirects
            await session.gotoReady(`${webUrl}/settings`, 'aside nav')
            await page.waitForFunction(
                () => document.querySelectorAll('aside nav button').length >= 4,
                undefined,
                { timeout: 10_000 }
            )

            const categoryLabels = await page.evaluate(() => {
                const buttons = Array.from(document.querySelectorAll('aside nav button'))
                return buttons
                    .map((b) => (b.textContent ?? '').replace(/\s+/g, ' ').trim())
                    .filter((label) => label.length > 0 && !/控制台|Console/i.test(label))
            })
            expect(categoryLabels).toHaveLength(4)

            const expectedRedirects: Array<[string, string]> = [
                ['/settings/display', '/settings/general#appearance'],
                ['/settings/voice', '/settings/chat#voice'],
                ['/settings/weixin', '/settings/connections#weixin']
            ]
            for (const [legacyPath, expected] of expectedRedirects) {
                await session.gotoRedirect(`${webUrl}${legacyPath}`, expected)
                const url = new URL(page.url())
                expect(`${url.pathname}${url.hash}`).toBe(expected)
            }

            // 5b. Regular non-admin member has default-on access to goals, gardener, trust, and corrections while admin & cross-member boundaries stay locked
            const memberHeaders = {
                Authorization: `Bearer ${memberAuth.token}`,
                'Content-Type': 'application/json'
            }
            expect((await apiJson(`${hubUrl}/api/goals?workspaceUser=${memberUserId}`, { headers: memberHeaders })).status).toBe(200)
            expect((await apiJson(`${hubUrl}/api/gardener?workspaceUser=${memberUserId}`, { headers: memberHeaders })).status).toBe(200)
            expect((await apiJson(`${hubUrl}/api/trust/summary?workspaceUser=${memberUserId}`, { headers: memberHeaders })).status).toBe(200)
            expect((await apiJson(`${hubUrl}/api/corrections/suggest`, {
                method: 'POST',
                headers: memberHeaders,
                body: JSON.stringify({
                    workspaceUserId: memberUserId,
                    sessionId: reviewSessionId,
                    messageText: '界面文案统一保持简洁'
                })
            })).status).toBe(200)
            expect((await apiJson(`${hubUrl}/api/corrections/apply`, {
                method: 'POST',
                headers: memberHeaders,
                body: JSON.stringify({
                    workspaceUserId: memberUserId,
                    sessionId: reviewSessionId,
                    target: 'memory',
                    title: '界面文案简洁',
                    description: '所有界面保持简洁无冗余术语',
                    content: '保持界面文案简洁，不引入工程术语。'
                })
            })).status).toBe(201)

            // Cross-member and admin-only isolation remain strictly 403
            expect((await apiJson(`${hubUrl}/api/goals?workspaceUser=${goalMemberUserId}`, { headers: memberHeaders })).status).toBe(403)
            expect((await apiJson(`${hubUrl}/api/gardener?workspaceUser=${goalMemberUserId}`, { headers: memberHeaders })).status).toBe(403)
            expect((await apiJson(`${hubUrl}/api/admin/users`, { headers: memberHeaders })).status).toBe(403)
            expect((await apiJson(`${hubUrl}/api/usage/summary`, { headers: memberHeaders })).status).toBe(403)
            expect((await apiJson(`${hubUrl}/api/bug-reports/deploys`, { headers: memberHeaders })).status).toBe(403)

            // Console Automation (Gardener) & Knowledge (Trust) are unlocked for regular members, while Reports stays admin-only
            await session.gotoReady(`${webUrl}/console/gardener`, '[data-testid="console-layout"]')
            const consoleNav = await page.evaluate(() => {
                const buttons = Array.from(document.querySelectorAll('[data-testid="console-layout"] header nav button'))
                    .map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim())
                return {
                    hasAutomation: buttons.some((b) => /自动化|Automation/i.test(b)),
                    hasKnowledge: buttons.some((b) => /技能|知识|Skills/i.test(b)),
                    hasAdminReports: buttons.some((b) => /问题报告|Reports/i.test(b))
                }
            })
            expect(consoleNav.hasAutomation).toBe(true)
            expect(consoleNav.hasKnowledge).toBe(true)
            expect(consoleNav.hasAdminReports).toBe(false)

            await session.gotoReady(`${webUrl}/console/trust`, '[data-testid="trust-kpi-grid"]')

            // 6. Goal page noise reduction + no spurious task review bar on lead conversation (regular non-pilot member)
            await session.setAuth(goalMemberAuth)
            await session.gotoReady(`${webUrl}/sessions/goals/${confirmGoal.id}`, [
                '[data-testid="goal-grant-summary"]',
                '[data-testid="composer-toolbar-items"]'
            ])
            await page.waitForTimeout(300)

            const confirmGoalCheck = await page.evaluate(() => {
                const topText = `${document.querySelector('header')?.textContent ?? ''} ${document.querySelector('[data-testid="goal-strip"]')?.textContent ?? ''}`
                return {
                    hasBudget: /\d+\s*\/\s*12|卡片预算/.test(topText),
                    hasWakes: /今天唤醒|今日唤醒|wakes/i.test(topText),
                    hasSpuriousHandoff: Boolean(document.querySelector('[data-testid="task-handoff-banner"]'))
                }
            })
            expect(confirmGoalCheck.hasBudget).toBe(false)
            expect(confirmGoalCheck.hasWakes).toBe(false)
            expect(confirmGoalCheck.hasSpuriousHandoff).toBe(false)

            await session.gotoReady(`${webUrl}/sessions/goals/${activeGoal.id}`, [
                '[data-testid="goal-strip-toggle"]',
                '[data-testid="composer-toolbar-items"]'
            ])
            await page.waitForTimeout(300)
            const activeGoalCheck = await page.evaluate(() => ({
                expanded: document.querySelector('[data-testid="goal-strip-toggle"]')?.getAttribute('aria-expanded'),
                hasSpuriousHandoff: Boolean(document.querySelector('[data-testid="task-handoff-banner"]'))
            }))
            expect(activeGoalCheck.expanded).toBe('false')
            expect(activeGoalCheck.hasSpuriousHandoff).toBe(false)
            expect(session.pageErrors).toEqual([])
            expect(session.serverErrors).toEqual([])
            expect(session.consoleErrors).toEqual([])
            await session.context.close()
        } finally {
            if (browser) await browser.close().catch(() => {})
            if (runner) runner.close()
            await stopVerifyEnvironment({ stateDir, instance: 'new-user-walkthrough' }).catch(() => {})
        }

        if (trackedHubPid) expect(isPidAlive(trackedHubPid)).toBe(false)
        if (trackedWebPid) expect(isPidAlive(trackedWebPid)).toBe(false)
        expect(existsSync(join(stateDir, 'state.json'))).toBe(false)
    }, 120_000)
})
