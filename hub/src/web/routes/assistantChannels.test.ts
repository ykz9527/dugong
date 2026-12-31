import { afterEach, describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { Store } from '../../store'
import { AssistantChannelService } from '../../channels/service'
import type { WebAppEnv } from '../middleware/auth'
import { createAssistantChannelRoutes } from './assistantChannels'

describe('assistant-channels web routes', () => {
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
        const bob = store.workspaceUsers.create({ namespace: 'default', name: 'Bob', paths: ['/work/bob'] })
        const otherNs = store.workspaceUsers.create({ namespace: 'team-b', name: 'Carol', paths: ['/work/carol'] })

        const makeAdapter = (name: string) => ({
            verifyCredentials: async () => ({ botName: name }),
            runMonitor: async (_id: string, _cb: unknown, signal: AbortSignal) => {
                await new Promise<void>((resolve) => {
                    if (signal.aborted) resolve()
                    else signal.addEventListener('abort', () => resolve(), { once: true })
                })
            },
            sendText: async () => ({ messageId: 'msg-ok-1' })
        })

        const service = new AssistantChannelService({
            store,
            getSyncEngine: () => null,
            getAssistantService: () => null,
            publish: () => {},
            adapters: {
                feishu: makeAdapter('FeishuBot'),
                qq: makeAdapter('QqBot'),
                dingtalk: makeAdapter('DingBot')
            },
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
        app.route('/api', createAssistantChannelRoutes({
            store,
            getAssistantChannelService: () => service
        }))

        return { store, alice, bob, otherNs, service, app }
    }

    it('enforces namespace scoping, supports bind/config/test/unbind, blocks duplicate bots, and never leaks secrets', async () => {
        const { alice, bob, otherNs, app } = setup()

        // Cross-namespace access must 404.
        const cross = await app.request(`/api/assistant-channels/bindings?workspaceUser=${otherNs.id}`)
        expect(cross.status).toBe(404)

        // Initially empty.
        const empty = await app.request(`/api/assistant-channels/bindings?workspaceUser=${alice.id}`)
        expect(empty.status).toBe(200)
        expect(await empty.json()).toEqual({ bindings: [] })

        // Bind Feishu + QQ OneBot for Alice.
        const bindFeishu = await app.request('/api/assistant-channels/bind', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: alice.id,
                platform: 'feishu',
                appId: 'cli_feishu_99',
                appSecret: 'secret-feishu-never-leak',
                domain: 'feishu',
                targetUserId: 'ou_alice_1234'
            })
        })
        expect(bindFeishu.status).toBe(200)
        const feishuRaw = await bindFeishu.text()
        expect(feishuRaw).not.toContain('secret-feishu-never-leak')
        const feishuBody = JSON.parse(feishuRaw) as { binding: { platform: string; windowState: string; botName: string } }
        expect(feishuBody.binding.platform).toBe('feishu')
        expect(feishuBody.binding.windowState).toBe('active')
        expect(feishuBody.binding.botName).toBe('FeishuBot')

        // Bob cannot bind the same Feishu bot.
        const conflict = await app.request('/api/assistant-channels/bind', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: bob.id,
                platform: 'feishu',
                appId: 'cli_feishu_99',
                appSecret: 'secret-feishu-never-leak',
                domain: 'feishu'
            })
        })
        expect(conflict.status).toBe(409)

        // Bind QQ OneBot with accessToken (must never leak).
        const bindQq = await app.request('/api/assistant-channels/bind', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: alice.id,
                platform: 'qq',
                mode: 'onebot',
                wsUrl: 'ws://127.0.0.1:3001',
                accessToken: 'secret-onebot-token',
                targetUserId: '1008611'
            })
        })
        expect(bindQq.status).toBe(200)
        expect(await bindQq.text()).not.toContain('secret-onebot-token')

        // List returns both bindings without secrets.
        const listRes = await app.request(`/api/assistant-channels/bindings?workspaceUser=${alice.id}`)
        expect(listRes.status).toBe(200)
        const listText = await listRes.text()
        expect(listText).not.toContain('secret-feishu-never-leak')
        expect(listText).not.toContain('secret-onebot-token')
        const listed = JSON.parse(listText) as { bindings: Array<{ platform: string }> }
        expect(listed.bindings.map((b) => b.platform)).toEqual(['feishu', 'qq'])

        // Update alert config.
        const patchRes = await app.request('/api/assistant-channels/config', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: alice.id,
                platform: 'feishu',
                cooldownMinutes: 30,
                maxProactivePerDay: 15
            })
        })
        expect(patchRes.status).toBe(200)
        const patched = await patchRes.json() as { binding: { config: { cooldownMinutes: number; maxProactivePerDay: number } } }
        expect(patched.binding.config.cooldownMinutes).toBe(30)
        expect(patched.binding.config.maxProactivePerDay).toBe(15)

        // Send test message.
        const testRes = await app.request('/api/assistant-channels/test', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspaceUserId: alice.id, platform: 'feishu' })
        })
        expect(testRes.status).toBe(200)
        expect(await testRes.json()).toEqual({ ok: true, messageId: 'msg-ok-1' })

        // Unbind Feishu; QQ remains.
        const delRes = await app.request(`/api/assistant-channels/binding?workspaceUser=${alice.id}&platform=feishu`, {
            method: 'DELETE'
        })
        expect(delRes.status).toBe(200)

        const afterDel = await app.request(`/api/assistant-channels/bindings?workspaceUser=${alice.id}`)
        const remaining = await afterDel.json() as { bindings: Array<{ platform: string }> }
        expect(remaining.bindings.map((b) => b.platform)).toEqual(['qq'])
    })
})
