import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SignJWT } from 'jose'
import { createConfiguration, resetConfigurationForTests } from '../../configuration'
import { createEventLoopProbe, type EventLoopSnapshot } from '../../diagnostics/eventLoopProbe'
import {
    getDefaultSyncCallTracker,
    isSyncOperationTrackingEnabled
} from '../../diagnostics/syncCallTracker'
import { Store } from '../../store'
import { SSEManager } from '../../sse/sseManager'
import { VisibilityTracker } from '../../visibility/visibilityTracker'
import { createWebApp } from '../server'

const originalDugongHome = process.env.DUGONG_HOME
const originalDbPath = process.env.DB_PATH
const originalCliApiToken = process.env.CLI_API_TOKEN

let tempHomeDir = ''

beforeAll(async () => {
    tempHomeDir = await mkdtemp(join(tmpdir(), 'dugong-diag-routes-'))
    process.env.DUGONG_HOME = tempHomeDir
    delete process.env.DB_PATH
    process.env.CLI_API_TOKEN = 'test-diag-cli-token-123456'
    await createConfiguration()
})

afterAll(async () => {
    resetConfigurationForTests()
    if (originalDugongHome === undefined) delete process.env.DUGONG_HOME
    else process.env.DUGONG_HOME = originalDugongHome
    if (originalDbPath === undefined) delete process.env.DB_PATH
    else process.env.DB_PATH = originalDbPath
    if (originalCliApiToken === undefined) delete process.env.CLI_API_TOKEN
    else process.env.CLI_API_TOKEN = originalCliApiToken
    if (tempHomeDir) {
        await rm(tempHomeDir, { recursive: true, force: true })
    }
})

async function signToken(jwtSecret: Uint8Array, namespace: string): Promise<string> {
    return await new SignJWT({ uid: 1, ns: namespace })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(jwtSecret)
}

async function createTestWebApp(options: {
    store: Store
    jwtSecret: Uint8Array
    getEventLoopProbe?: () => ReturnType<typeof createEventLoopProbe> | null
}) {
    const visibility = new VisibilityTracker()
    const sseManager = new SSEManager(0, visibility)
    const app = await createWebApp({
        getSyncEngine: () => null,
        getTaskOrchestrator: () => null,
        getTaskReview: () => null,
        getTaskWorktree: () => null,
        getSseManager: () => sseManager,
        getVisibilityTracker: () => visibility,
        getEventLoopProbe: options.getEventLoopProbe,
        jwtSecret: options.jwtSecret,
        store: options.store,
        vapidPublicKey: 'test-vapid',
        embeddedAssetMap: null
    })
    return { app, sseManager }
}

describe('GET /api/diagnostics/event-loop & /health summary', () => {
    it('enforces authentication (401) and admin authorization (403), returning snapshot for hub owner', async () => {
        const store = new Store(':memory:')
        const jwtSecret = randomBytes(32)
        let monoMs = 500
        let wallMs = 1_750_000_000_000
        const timerState: { callback: (() => void) | null } = { callback: null }

        const probe = createEventLoopProbe({
            env: {},
            windowMs: 500,
            subtractResolution: false,
            clock: {
                now: () => monoMs,
                wallNow: () => wallMs,
                cpuMs: () => 50
            },
            timers: {
                setTimeout: (cb) => {
                    timerState.callback = cb
                    return { unref: () => undefined }
                },
                clearTimeout: () => {
                    timerState.callback = null
                }
            },
            createHistogram: () => ({
                enable: () => true,
                disable: () => true,
                reset: () => {},
                percentile: (p: number) => (p <= 50 ? 1.2 * 1e6 : 8.5 * 1e6),
                max: 14.3 * 1e6,
                count: 25
            })
        })
        probe.start()

        // Trigger one 220ms stall window
        monoMs += 720
        wallMs += 720
        timerState.callback?.()

        const { app, sseManager } = await createTestWebApp({
            store,
            jwtSecret,
            getEventLoopProbe: () => probe
        })

        try {
            // 1. Unauthenticated request must fail with 401
            const unauthRes = await app.request('/api/diagnostics/event-loop')
            expect(unauthRes.status).toBe(401)

            // 2. Non-default namespace must fail with 403
            const tenantToken = await signToken(jwtSecret, 'tenant-a')
            const tenantRes = await app.request('/api/diagnostics/event-loop', {
                headers: { authorization: `Bearer ${tenantToken}` }
            })
            expect(tenantRes.status).toBe(403)

            // 3. Hub owner gets full diagnostic snapshot with no-store header
            const ownerToken = await signToken(jwtSecret, 'default')
            const okRes = await app.request('/api/diagnostics/event-loop', {
                headers: { authorization: `Bearer ${ownerToken}` }
            })
            expect(okRes.status).toBe(200)
            expect(okRes.headers.get('cache-control')).toBe('no-store')
            const body = await okRes.json() as EventLoopSnapshot
            expect(body.enabled).toBe(true)
            expect(body.running).toBe(true)
            expect(body.uptimeMs).toBe(720)
            expect(body.histogram).toEqual({
                p50Ms: 1.2,
                p99Ms: 8.5,
                maxMs: 14.3,
                samples: 25
            })
            expect(body.totalStalls).toBe(1)
            expect(body.totalStalledMs).toBe(220)
            expect(body.recentStalls).toHaveLength(1)
            expect(body.recentStalls[0].maxGapMs).toBe(220)

            // 4. /health stays unauthenticated and includes only scalar eventLoopLagP99Ms
            const healthRes = await app.request('/health')
            expect(healthRes.status).toBe(200)
            const health = await healthRes.json() as {
                status: string
                protocolVersion: number
                eventLoopLagP99Ms: number
                capabilities: { workGraph: boolean }
            }
            expect(health.status).toBe('ok')
            expect(typeof health.protocolVersion).toBe('number')
            expect(health.capabilities.workGraph).toBe(true)
            expect(health.eventLoopLagP99Ms).toBe(8.5)
        } finally {
            await probe.stop()
            sseManager.stop()
            store.close()
        }
    })

    it('returns disabled snapshot when no probe is attached and preserves /health contract', async () => {
        const store = new Store(':memory:')
        const jwtSecret = randomBytes(32)
        const { app, sseManager } = await createTestWebApp({ store, jwtSecret })

        try {
            const ownerToken = await signToken(jwtSecret, 'default')
            const res = await app.request('/api/diagnostics/event-loop', {
                headers: { authorization: `Bearer ${ownerToken}` }
            })
            expect(res.status).toBe(200)
            const body = await res.json() as EventLoopSnapshot
            expect(body.enabled).toBe(false)
            expect(body.running).toBe(false)
            expect(body.recentStalls).toEqual([])

            const healthRes = await app.request('/health')
            expect(healthRes.status).toBe(200)
            const health = await healthRes.json() as Record<string, unknown>
            expect(health.status).toBe('ok')
            expect('eventLoopLagP99Ms' in health).toBe(false)
        } finally {
            sseManager.stop()
            store.close()
        }
    })

    it('records synchronous HTTP API route segment in default sync tracker without breaking responses', async () => {
        const store = new Store(':memory:')
        const jwtSecret = randomBytes(32)
        const tracker = getDefaultSyncCallTracker()
        const wasEnabled = isSyncOperationTrackingEnabled()
        const { app, sseManager } = await createTestWebApp({ store, jwtSecret })

        try {
            tracker.setEnabled(true)
            // Set due time in the past so any route invocation registers its sync segment
            tracker.reset(0)

            const ownerToken = await signToken(jwtSecret, 'default')
            const res = await app.request('/api/diagnostics/event-loop', {
                headers: { authorization: `Bearer ${ownerToken}` }
            })
            expect(res.status).toBe(200)

            const longest = tracker.longest()
            expect(longest).not.toBeNull()
            expect(longest?.source).toBe('http.api')
            expect(longest?.label).toBe('GET /api/diagnostics/event-loop')
        } finally {
            tracker.setEnabled(wasEnabled)
            sseManager.stop()
            store.close()
        }
    })

    it('excludes async I/O wait time from HTTP sync attribution middleware', async () => {
        const store = new Store(':memory:')
        const jwtSecret = randomBytes(32)
        const tracker = getDefaultSyncCallTracker()
        const wasEnabled = isSyncOperationTrackingEnabled()
        const { app, sseManager } = await createTestWebApp({ store, jwtSecret })
        app.get('/api/test-async-delay', async (c) => {
            await new Promise((resolve) => setTimeout(resolve, 40))
            return c.json({ ok: true })
        })

        try {
            tracker.setEnabled(true)
            tracker.reset(0)

            const ownerToken = await signToken(jwtSecret, 'default')
            const res = await app.request('/api/test-async-delay', {
                headers: { authorization: `Bearer ${ownerToken}` }
            })
            expect(res.status).toBe(200)
            expect(await res.json()).toEqual({ ok: true })

            const longest = tracker.longest()
            expect(longest).not.toBeNull()
            expect(longest?.source).toBe('http.api')
            expect(longest?.label).toBe('GET /api/test-async-delay')
            // Async 40ms wait must NOT be billed as synchronous event-loop blocking
            expect(longest?.durationMs ?? Infinity).toBeLessThan(30)
        } finally {
            tracker.setEnabled(wasEnabled)
            sseManager.stop()
            store.close()
        }
    })
})
