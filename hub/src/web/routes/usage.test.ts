import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { MACHINE_CAPABILITIES, type SyncEvent } from '@hapi/protocol'
import type { UsageQuotasResponse } from '@hapi/protocol/apiTypes'
import { isSignInMutedSync, readMutedSignIns } from '../../config/mutedSignIns'
import { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'
import { createUsageRoutes } from './usage'

const tempDirs: string[] = []

afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createTempDataDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'dugong-usage-test-'))
    tempDirs.push(dir)
    return dir
}

function createApp(store: Store, namespace: string): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', namespace)
        await next()
    })
    app.route('/api', createUsageRoutes(store))
    return app
}

describe('GET /api/usage/summary', () => {
    it('returns a no-store summary for the hub owner', async () => {
        const store = new Store(':memory:')
        try {
            const response = await createApp(store, 'default').request('/api/usage/summary?range=30d')

            expect(response.status).toBe(200)
            expect(response.headers.get('cache-control')).toBe('no-store')
            const body = await response.json() as { range: { from: number | null; to: number | null }; totals: { requests: number } }
            expect(typeof body.range.from).toBe('number')
            expect(typeof body.range.to).toBe('number')
            expect(body.totals.requests).toBe(0)
        } finally {
            store.close()
        }
    })

    it('rejects non-default namespaces', async () => {
        const store = new Store(':memory:')
        try {
            const response = await createApp(store, 'tenant').request('/api/usage/summary')

            expect(response.status).toBe(403)
            expect(await response.json()).toEqual({ error: 'Usage summary is only available to the hub owner' })
        } finally {
            store.close()
        }
    })

    it('validates IANA time zones', async () => {
        const store = new Store(':memory:')
        try {
            for (const timeZone of ['America/New_York', 'Asia/Shanghai']) {
                const response = await createApp(store, 'default').request(`/api/usage/summary?timeZone=${encodeURIComponent(timeZone)}`)
                expect(response.status).toBe(200)
            }
            for (const timeZone of ['Mars/Olympus', 'x'.repeat(101)]) {
                const response = await createApp(store, 'default').request(`/api/usage/summary?timeZone=${encodeURIComponent(timeZone)}`)
                expect(response.status).toBe(400)
            }
        } finally {
            store.close()
        }
    })

    it('returns CLI account quotas across online machines on GET /api/usage/quotas', async () => {
        const store = new Store(':memory:')
        try {
            const fakeSyncEngine = {
                getOnlineMachinesByNamespace: () => [
                    {
                        id: 'machine-1',
                        active: true,
                        metadata: {
                            displayName: 'Dev Box',
                            host: 'dev-host',
                            capabilities: [MACHINE_CAPABILITIES.AgentQuotas]
                        }
                    }
                ],
                getAgentQuotas: async (_machineId: string, opts?: { refresh?: boolean }) => ({
                    fetchedAt: 1700000000000,
                    accounts: [
                        {
                            agent: 'codex' as const,
                            available: true,
                            status: 'ok' as const,
                            accountLabel: 'user@example.com',
                            planLabel: opts?.refresh ? 'Pro (Refreshed)' : 'Pro',
                            buckets: [
                                {
                                    id: 'codex-primary',
                                    label: 'Weekly (7d)',
                                    group: null,
                                    window: 'weekly',
                                    usedPercent: 18,
                                    remainingPercent: 82,
                                    resetsAt: 1700600000000
                                }
                            ],
                            updatedAt: 1700000000000
                        }
                    ]
                })
            }

            const app = new Hono<WebAppEnv>()
            app.use('*', async (c, next) => {
                c.set('namespace', 'default')
                await next()
            })
            app.route('/api', createUsageRoutes(store, () => fakeSyncEngine as never))

            const response = await app.request('/api/usage/quotas?refresh=1')
            expect(response.status).toBe(200)
            const body = await response.json() as { machines: Array<{ machineId: string; machineName: string | null; accounts: Array<{ planLabel?: string }> }> }
            expect(body.machines).toHaveLength(1)
            expect(body.machines[0]?.machineId).toBe('machine-1')
            expect(body.machines[0]?.machineName).toBe('Dev Box')
            expect(body.machines[0]?.accounts[0]?.planLabel).toBe('Pro (Refreshed)')
        } finally {
            store.close()
        }
    })

    it('attaches the last good reading to a failed one, without windows that have reset', async () => {
        const store = new Store(':memory:')
        try {
            const bucket = (id: string, resetsAt: number) => ({ id, label: id, usedPercent: 80, remainingPercent: 20, resetsAt })
            const good = {
                agent: 'agy' as const, available: true, status: 'ok' as const, updatedAt: 5,
                buckets: [bucket('weekly', Date.now() + 60_000), bucket('5h', Date.now() - 1)]
            }
            let read: () => Promise<unknown> = async () => ({ fetchedAt: 5, accounts: [good] })
            const engine = {
                getOnlineMachinesByNamespace: () => [{ id: 'm1', active: true, metadata: { host: 'box', capabilities: [MACHINE_CAPABILITIES.AgentQuotas] } }],
                getAgentQuotas: () => read()
            }
            const app = new Hono<WebAppEnv>()
            app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
            app.route('/api', createUsageRoutes(store, () => engine as never))
            const account = async () => {
                const body = await (await app.request('/api/usage/quotas')).json() as UsageQuotasResponse
                return body.machines[0].accounts[0]
            }
            expect(await account()).toEqual(good)

            read = async () => ({ fetchedAt: 6, accounts: [{ agent: 'agy', available: true, status: 'error', buckets: [], note: 'timed out', updatedAt: 6 }] })
            const lastKnown = { buckets: [good.buckets[0]], updatedAt: 5 }
            expect(await account()).toMatchObject({ status: 'error', buckets: [], lastKnown })

            read = async () => { throw new Error('RPC timeout') }
            expect(await account()).toMatchObject({ agent: 'agy', status: 'error', note: 'RPC timeout', lastKnown })
        } finally {
            store.close()
        }
    })

    it('persists mutedSignIns via PUT /api/usage/muted-sign-ins, validates input, enforces admin access, and broadcasts SSE', async () => {
        const store = new Store(':memory:')
        const dataDir = await createTempDataDir()
        const events: SyncEvent[] = []
        const mutedCallbacks: string[][] = []
        try {
            const makeApp = (namespace: string) => {
                const app = new Hono<WebAppEnv>()
                app.use('*', async (c, next) => {
                    c.set('namespace', namespace)
                    await next()
                })
                app.route('/api', createUsageRoutes(store, () => null, undefined, {
                    dataDir,
                    publish: (event) => events.push(event),
                    onSignInsMuted: (keys) => mutedCallbacks.push(keys)
                }))
                return app
            }

            const ownerApp = makeApp('default')
            const tenantApp = makeApp('tenant')

            // Rejects non-admin namespace.
            const denied = await tenantApp.request('/api/usage/muted-sign-ins', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ keys: ['m1:claude'], muted: true })
            })
            expect(denied.status).toBe(403)

            // Rejects invalid key format and empty key arrays.
            const invalidKey = await ownerApp.request('/api/usage/muted-sign-ins', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ keys: ['bad key without colon'], muted: true })
            })
            expect(invalidKey.status).toBe(400)

            const emptyKeys = await ownerApp.request('/api/usage/muted-sign-ins', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ keys: [], muted: true })
            })
            expect(emptyKeys.status).toBe(400)

            // Persists deduplicated and sorted keys.
            const putMute = await ownerApp.request('/api/usage/muted-sign-ins', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ keys: ['m2:codex', 'm1:claude', 'm2:codex'], muted: true })
            })
            expect(putMute.status).toBe(200)
            expect(await putMute.json()).toEqual({ mutedSignIns: ['m1:claude', 'm2:codex'] })
            expect(await readMutedSignIns(dataDir)).toEqual(['m1:claude', 'm2:codex'])
            expect(isSignInMutedSync(dataDir, 'm1:claude')).toBe(true)
            expect(isSignInMutedSync(dataDir, 'm1:agy')).toBe(false)
            expect(mutedCallbacks).toEqual([['m2:codex', 'm1:claude', 'm2:codex']])
            expect(events).toContainEqual({
                type: 'usage-muted-sign-ins-updated',
                namespace: 'default',
                mutedSignIns: ['m1:claude', 'm2:codex']
            })

            // GET /api/usage/quotas returns persisted mutedSignIns.
            const getQuotas = await ownerApp.request('/api/usage/quotas')
            expect(getQuotas.status).toBe(200)
            expect((await getQuotas.json() as UsageQuotasResponse).mutedSignIns).toEqual(['m1:claude', 'm2:codex'])

            // Unmute removes one key and broadcasts again.
            const putUnmute = await ownerApp.request('/api/usage/muted-sign-ins', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ keys: ['m1:claude'], muted: false })
            })
            expect(putUnmute.status).toBe(200)
            expect(await putUnmute.json()).toEqual({ mutedSignIns: ['m2:codex'] })
            expect(isSignInMutedSync(dataDir, 'm1:claude')).toBe(false)
            expect(isSignInMutedSync(dataDir, 'm2:codex')).toBe(true)
        } finally {
            store.close()
        }
    })

    it('skips onQuotaAlert for muted accounts and auto-unmutes when an account recovers to ok', async () => {
        const store = new Store(':memory:')
        const dataDir = await createTempDataDir()
        const alerts: Array<{ accountKey: string; title: string; detail: string; signInKey?: string }> = []
        const recovered: string[] = []
        const events: SyncEvent[] = []
        try {
            let accounts: Array<Record<string, unknown>> = [
                { agent: 'claude', available: true, status: 'unauthenticated', buckets: [], note: 'expired', updatedAt: 10 },
                { agent: 'codex', available: true, status: 'error', spendControlReached: true, buckets: [], note: 'limit', updatedAt: 10 },
                {
                    agent: 'agy',
                    available: true,
                    status: 'ok',
                    buckets: [{ id: 'weekly', label: 'Weekly', usedPercent: 97, remainingPercent: 3, resetsAt: null }],
                    updatedAt: 10
                }
            ]
            const engine = {
                getOnlineMachinesByNamespace: () => [{
                    id: 'm1',
                    active: true,
                    metadata: { displayName: 'Box-1', host: 'box-1', capabilities: [MACHINE_CAPABILITIES.AgentQuotas] }
                }],
                getAgentQuotas: async () => ({ fetchedAt: 10, accounts })
            }

            const app = new Hono<WebAppEnv>()
            app.use('*', async (c, next) => {
                c.set('namespace', 'default')
                await next()
            })
            app.route('/api', createUsageRoutes(
                store,
                () => engine as never,
                (accountKey, title, detail, signInKey) => alerts.push({ accountKey, title, detail, signInKey }),
                {
                    dataDir,
                    publish: (event) => events.push(event),
                    onAccountRecovered: (signInKey) => recovered.push(signInKey)
                }
            ))

            // Mute claude (unauthenticated), codex (spendControlReached), and agy (low quota).
            const muteRes = await app.request('/api/usage/muted-sign-ins', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ keys: ['m1:claude', 'm1:codex', 'm1:agy'], muted: true })
            })
            expect(muteRes.status).toBe(200)
            events.length = 0

            // All three are muted -> zero alerts fired; agy still has low quota (3%) so it MUST stay muted.
            const firstPoll = await app.request('/api/usage/quotas')
            expect(firstPoll.status).toBe(200)
            const firstBody = await firstPoll.json() as UsageQuotasResponse
            expect(alerts).toEqual([])
            expect(recovered).toEqual(['m1:agy'])
            expect(firstBody.mutedSignIns).toEqual(['m1:agy', 'm1:claude', 'm1:codex'])
            expect(await readMutedSignIns(dataDir)).toEqual(['m1:agy', 'm1:claude', 'm1:codex'])
            expect(events).toEqual([])

            // Second poll: claude recovers to healthy ok -> auto-unmutes and broadcasts SSE;
            // agy still has 3% remaining -> remains muted and does NOT trigger onQuotaAlert.
            events.length = 0
            recovered.length = 0
            accounts = [
                { agent: 'claude', available: true, status: 'ok', buckets: [{ id: 'weekly', label: 'Weekly', usedPercent: 10, remainingPercent: 90, resetsAt: null }], updatedAt: 20 },
                { agent: 'codex', available: true, status: 'ok', spendControlReached: true, buckets: [{ id: 'weekly', label: 'Weekly', usedPercent: 10, remainingPercent: 90, resetsAt: null }], updatedAt: 20 },
                { agent: 'agy', available: true, status: 'ok', buckets: [{ id: 'weekly', label: 'Weekly', usedPercent: 97, remainingPercent: 3, resetsAt: null }], updatedAt: 20 }
            ]

            const secondPoll = await app.request('/api/usage/quotas')
            const secondBody = await secondPoll.json() as UsageQuotasResponse
            expect(secondBody.mutedSignIns).toEqual(['m1:agy', 'm1:codex'])
            expect(await readMutedSignIns(dataDir)).toEqual(['m1:agy', 'm1:codex'])
            expect(recovered).toEqual(['m1:claude', 'm1:codex', 'm1:agy'])
            expect(alerts).toEqual([])
            expect(events).toContainEqual({
                type: 'usage-muted-sign-ins-updated',
                namespace: 'default',
                mutedSignIns: ['m1:agy', 'm1:codex']
            })

            // Third poll: agy quota resets to 80% -> now healthy, so it auto-unmutes;
            // claude (already unmuted) now drops to 3% -> fires low-quota alert.
            events.length = 0
            accounts = [
                { agent: 'claude', available: true, status: 'ok', buckets: [{ id: 'weekly', label: 'Weekly', usedPercent: 97, remainingPercent: 3, resetsAt: null }], updatedAt: 30 },
                { agent: 'codex', available: true, status: 'ok', spendControlReached: true, buckets: [{ id: 'weekly', label: 'Weekly', usedPercent: 10, remainingPercent: 90, resetsAt: null }], updatedAt: 30 },
                { agent: 'agy', available: true, status: 'ok', buckets: [{ id: 'weekly', label: 'Weekly', usedPercent: 20, remainingPercent: 80, resetsAt: null }], updatedAt: 30 }
            ]

            const thirdPoll = await app.request('/api/usage/quotas')
            const thirdBody = await thirdPoll.json() as UsageQuotasResponse
            expect(thirdBody.mutedSignIns).toEqual(['m1:codex'])
            expect(alerts).toEqual([{
                accountKey: 'm1:claude:weekly',
                title: 'Box-1 · claude 配额不足',
                detail: 'Weekly 剩余 3%',
                signInKey: 'm1:claude'
            }])
            expect(events).toContainEqual({
                type: 'usage-muted-sign-ins-updated',
                namespace: 'default',
                mutedSignIns: ['m1:codex']
            })
        } finally {
            store.close()
        }
    })
})
