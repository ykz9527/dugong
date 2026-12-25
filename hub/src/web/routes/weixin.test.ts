import { afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { createConfiguration, getConfiguration } from '../../configuration'
import { Store } from '../../store'
import { IlinkClient } from '../../weixin/ilinkClient'
import { WeixinService } from '../../weixin/service'
import type { WebAppEnv } from '../middleware/auth'
import type { CliEnv } from './cli'
import { createCliWeixinRoutes } from './cliWeixin'
import { createWeixinRoutes } from './weixin'

beforeAll(async () => {
    const config = await createConfiguration()
    if (!config.cliApiToken) {
        config._setCliApiToken('test-cli-token', 'env', false)
    }
})

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' }
    })
}

describe('weixin web routes', () => {
    const cleanups: Array<() => Promise<void> | void> = []

    afterEach(async () => {
        while (cleanups.length > 0) {
            await cleanups.pop()?.()
        }
    })

    function setup() {
        const store = new Store(':memory:')
        cleanups.push(() => store.close())

        const alice = store.workspaceUsers.create({ namespace: 'default', name: 'Alice', paths: ['/work/alice'] })
        const otherNsUser = store.workspaceUsers.create({ namespace: 'team-b', name: 'Bob', paths: ['/work/bob'] })

        const service = new WeixinService({
            store,
            getSyncEngine: () => null,
            getAssistantService: () => null,
            publish: () => {},
            client: new IlinkClient({
                fetchFn: async (input) => {
                    const url = String(input)
                    if (url.includes('get_bot_qrcode')) {
                        return jsonResponse({ qrcode: 'qr-1', qrcode_img_content: 'https://wx.qq.com/qr-1' })
                    }
                    if (url.includes('get_qrcode_status')) {
                        return jsonResponse({ status: 'wait' })
                    }
                    return jsonResponse({ ret: 0, message_id: '9001' })
                }
            }),
            loginPollTimeoutMs: 200,
            loginPollSleepMs: 50,
            generateTerminalQr: async () => '[QR]',
            log: () => {},
            logError: () => {}
        })
        cleanups.push(() => service.stop())

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('userId', 1)
            c.set('namespace', c.req.header('x-test-ns') ?? 'default')
            await next()
        })
        app.route('/api', createWeixinRoutes({
            store,
            getWeixinService: () => service
        }))

        return { store, alice, otherNsUser, service, app }
    }

    it('enforces namespace/user scoping and never leaks raw tokens', async () => {
        const { store, alice, otherNsUser, app } = setup()

        // Cross-namespace access must 404.
        const crossRes = await app.request(`/api/weixin/binding?workspaceUser=${otherNsUser.id}`)
        expect(crossRes.status).toBe(404)

        // Initially unbound.
        const emptyRes = await app.request(`/api/weixin/binding?workspaceUser=${alice.id}`)
        expect(emptyRes.status).toBe(200)
        expect(await emptyRes.json()).toEqual({ binding: null })

        // Start QR login.
        const startRes = await app.request('/api/weixin/login/start', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspaceUserId: alice.id })
        })
        expect(startRes.status).toBe(200)
        const started = await startRes.json() as { sessionKey: string; qrcodeUrl: string }
        expect(started.qrcodeUrl).toBe('https://wx.qq.com/qr-1')

        // Save binding and update alert config.
        const binding = store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: alice.id,
            ilinkBotId: 'bot5555@im.bot',
            ilinkUserId: 'wxuser7777@im.wechat',
            botToken: 'super-secret-bot-token',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })
        store.weixin.recordInbound(binding.id, 'super-secret-context-token')

        const patchRes = await app.request('/api/weixin/config', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: alice.id,
                alertsEnabled: true,
                alertTypes: ['blocked', 'permission'],
                maxProactivePerDay: 5
            })
        })
        expect(patchRes.status).toBe(200)
        const patchedRaw = await patchRes.text()
        expect(patchedRaw).not.toContain('super-secret-bot-token')
        expect(patchedRaw).not.toContain('super-secret-context-token')
        const patched = JSON.parse(patchedRaw) as { binding: { config: { maxProactivePerDay: number; alertTypes: string[] }; windowState: string } }
        expect(patched.binding.config.maxProactivePerDay).toBe(5)
        expect(patched.binding.config.alertTypes).toEqual(['blocked', 'permission'])
        expect(patched.binding.windowState).toBe('active')

        // Test outbound message.
        const testRes = await app.request('/api/weixin/test', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspaceUserId: alice.id })
        })
        expect(testRes.status).toBe(200)
        expect((await testRes.json() as { ok: boolean }).ok).toBe(true)

        // Unbind.
        const delRes = await app.request(`/api/weixin/binding?workspaceUser=${alice.id}`, { method: 'DELETE' })
        expect(delRes.status).toBe(200)
        expect(store.weixin.getByWorkspaceUser('default', alice.id)).toBeNull()
    })

    it('lists only namespace-local workspace users on CLI weixin routes', async () => {
        const { store, alice, otherNsUser, service } = setup()
        const token = getConfiguration().cliApiToken
        const cliApp = new Hono<CliEnv>()
        cliApp.route('/cli', createCliWeixinRoutes({
            store,
            getWeixinService: () => service
        }))

        const res = await cliApp.request('/cli/weixin/users', {
            headers: { Authorization: `Bearer ${token}` }
        })
        expect(res.status).toBe(200)
        const body = await res.json() as { namespace: string; users: Array<{ id: string; name: string }> }
        expect(body.namespace).toBe('default')
        expect(body.users.map((u) => u.id)).toEqual([alice.id])
        expect(body.users.some((u) => u.id === otherNsUser.id)).toBe(false)

        const crossRes = await cliApp.request(`/cli/weixin/binding?workspaceUser=${otherNsUser.id}`, {
            headers: { Authorization: `Bearer ${token}` }
        })
        expect(crossRes.status).toBe(404)
    })
})
