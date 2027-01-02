import { afterEach, describe, expect, it } from 'bun:test'
import type { SyncEvent } from '@hapi/protocol'
import { Store } from '../store'
import type { AssistantService } from '../sync/assistantService'
import type { Session, SyncEngine } from '../sync/syncEngine'
import {
    decodeFeishuFrame,
    encodeFeishuFrame,
    FEISHU_FRAME_METHOD_CONTROL,
    FEISHU_FRAME_METHOD_DATA,
    getFeishuHeader
} from './feishuProto'
import { FeishuChannelAdapter } from './feishuAdapter'
import { QqChannelAdapter } from './qqAdapter'
import { DingTalkChannelAdapter } from './dingtalkAdapter'
import { AssistantChannelService } from './service'
import { WS_READY_STATE_OPEN, type WebSocketLike } from './types'

class FakeWebSocket implements WebSocketLike {
    readyState = WS_READY_STATE_OPEN
    readonly sent: Array<string | Uint8Array | ArrayBuffer> = []
    private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>()

    constructor(readonly url: string, readonly options?: { headers?: Record<string, string> }) {}

    send(data: string | Uint8Array | ArrayBuffer): void {
        this.sent.push(data)
    }

    close(code = 1000, reason = ''): void {
        if (this.readyState === 3) return
        this.readyState = 3
        this.emit('close', { code, reason })
    }

    addEventListener(type: string, listener: (...args: never[]) => void): void {
        let set = this.listeners.get(type)
        if (!set) {
            set = new Set()
            this.listeners.set(type, set)
        }
        set.add(listener as (...args: unknown[]) => void)
    }

    removeEventListener(type: string, listener: (...args: never[]) => void): void {
        this.listeners.get(type)?.delete(listener as (...args: unknown[]) => void)
    }

    emit(type: string, payload?: unknown): void {
        for (const fn of [...(this.listeners.get(type) ?? [])]) {
            fn(payload)
        }
    }
}

function jsonResp(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' }
    })
}

async function flushMicrotasks(ticks = 6): Promise<void> {
    for (let i = 0; i < ticks; i += 1) {
        await Promise.resolve()
    }
    await new Promise((r) => setTimeout(r, 10))
}

describe('Feishu protobuf codec & text extraction', () => {
    it('round-trips pbbp2 frames with uint64 ids, headers, and payload bytes', () => {
        const payload = new TextEncoder().encode(JSON.stringify({ ok: true }))
        const encoded = encodeFeishuFrame({
            seqId: 9007199254740995n,
            logId: 42n,
            service: 33554432,
            method: FEISHU_FRAME_METHOD_DATA,
            headers: [
                { key: 'type', value: 'event' },
                { key: 'message_id', value: 'om_12345' }
            ],
            payloadType: 'json',
            payload
        })

        const decoded = decodeFeishuFrame(encoded)
        expect(decoded.seqId).toBe(9007199254740995n)
        expect(decoded.logId).toBe(42n)
        expect(decoded.service).toBe(33554432)
        expect(decoded.method).toBe(FEISHU_FRAME_METHOD_DATA)
        expect(getFeishuHeader(decoded, 'type')).toBe('event')
        expect(getFeishuHeader(decoded, 'message_id')).toBe('om_12345')
        expect(decoded.payloadType).toBe('json')
        expect(new TextDecoder().decode(decoded.payload)).toBe('{"ok":true}')
    })
})

describe('Platform adapters (Feishu, QQ official, QQ OneBot, DingTalk)', () => {
    const cleanups: Array<() => Promise<void> | void> = []

    afterEach(async () => {
        while (cleanups.length > 0) {
            await cleanups.pop()?.()
        }
    })

    it('Feishu adapter reassembles chunked WS events, sends ACK, and delivers outbound replies', async () => {
        const sockets: FakeWebSocket[] = []
        const sentHttp: Array<{ url: string; body: unknown; auth: string | null }> = []

        const adapter = new FeishuChannelAdapter({
            fetchFn: async (input, init) => {
                const url = String(input)
                const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
                const auth = new Headers(init?.headers).get('authorization')
                sentHttp.push({ url, body, auth })

                if (url.includes('/tenant_access_token/internal')) {
                    return jsonResp({ code: 0, tenant_access_token: 't-feishu-tok', expire: 7200 })
                }
                if (url.includes('/bot/v3/info')) {
                    return jsonResp({ code: 0, bot: { app_name: 'DugongFeishuBot' } })
                }
                if (url.includes('/callback/ws/endpoint')) {
                    return jsonResp({
                        code: 0,
                        data: { URL: 'wss://ws.feishu.test/ws?service_id=77', ClientConfig: { PingInterval: 60 } }
                    })
                }
                if (url.includes('/im/v1/messages')) {
                    return jsonResp({ code: 0, data: { message_id: 'om_reply_1' } })
                }
                return jsonResp({ code: 0 })
            },
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url)
                sockets.push(ws)
                return ws
            },
            reconnectBaseMs: 20
        })

        const creds = {
            platform: 'feishu' as const,
            appId: 'cli_demo',
            appSecret: 'sec_demo',
            domain: 'feishu' as const
        }
        const verified = await adapter.verifyCredentials(creds)
        expect(verified.botName).toBe('DugongFeishuBot')

        const store = new Store(':memory:')
        cleanups.push(() => store.close())
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'Alice', paths: ['/work/a'] })
        const binding = store.assistantChannels.upsertBinding({
            namespace: 'default',
            workspaceUserId: user.id,
            platform: 'feishu',
            botIdentity: 'feishu:cli_demo',
            targetUserId: 'ou_alice_1',
            credentials: creds
        })

        const inbound: Array<{ senderId: string; text: string; messageId?: string; replyContext?: unknown }> = []
        const ac = new AbortController()
        const monitorPromise = adapter.runMonitor(
            binding.id,
            {
                getBinding: () => store.assistantChannels.getById(binding.id),
                onInbound: async (msg) => { inbound.push(msg) },
                onStatus: () => {},
                log: () => {},
                logError: () => {}
            },
            ac.signal
        )
        cleanups.push(async () => {
            ac.abort()
            await monitorPromise
        })

        await flushMicrotasks()
        expect(sockets).toHaveLength(1)
        const ws = sockets[0]
        ws.emit('open')

        // Opening sends a CONTROL ping frame.
        expect(ws.sent.length).toBe(1)
        const pingDecoded = decodeFeishuFrame(ws.sent[0] as Uint8Array)
        expect(pingDecoded.method).toBe(FEISHU_FRAME_METHOD_CONTROL)
        expect(getFeishuHeader(pingDecoded, 'type')).toBe('ping')

        // Split a Feishu im.message.receive_v1 event across 2 binary fragments.
        const eventBytes = new TextEncoder().encode(JSON.stringify({
            header: { event_id: 'evt-1', event_type: 'im.message.receive_v1' },
            event: {
                sender: { sender_type: 'user', sender_id: { open_id: 'ou_alice_1' } },
                message: {
                    message_id: 'om_in_1',
                    chat_type: 'p2p',
                    message_type: 'text',
                    content: JSON.stringify({ text: '帮我查一下任务状态' })
                }
            }
        }))
        const mid = Math.floor(eventBytes.byteLength / 2)
        const part0 = encodeFeishuFrame({
            seqId: 10n,
            logId: 20n,
            service: 77,
            method: FEISHU_FRAME_METHOD_DATA,
            headers: [
                { key: 'type', value: 'event' },
                { key: 'message_id', value: 'frag-1' },
                { key: 'sum', value: '2' },
                { key: 'seq', value: '0' }
            ],
            payload: eventBytes.subarray(0, mid)
        })
        const part1 = encodeFeishuFrame({
            seqId: 11n,
            logId: 20n,
            service: 77,
            method: FEISHU_FRAME_METHOD_DATA,
            headers: [
                { key: 'type', value: 'event' },
                { key: 'message_id', value: 'frag-1' },
                { key: 'sum', value: '2' },
                { key: 'seq', value: '1' }
            ],
            payload: eventBytes.subarray(mid)
        })

        ws.emit('message', { data: part0 })
        await flushMicrotasks()
        expect(inbound).toHaveLength(0)

        ws.emit('message', { data: part1 })
        await flushMicrotasks()
        expect(inbound).toEqual([{
            senderId: 'ou_alice_1',
            text: '帮我查一下任务状态',
            messageId: 'om_in_1',
            replyContext: { messageId: 'om_in_1' }
        }])

        // Verify ACK frame was sent back to Feishu.
        expect(ws.sent.length).toBe(2)
        const ackDecoded = decodeFeishuFrame(ws.sent[1] as Uint8Array)
        expect(ackDecoded.method).toBe(FEISHU_FRAME_METHOD_DATA)
        expect(JSON.parse(new TextDecoder().decode(ackDecoded.payload))).toEqual({ code: 200 })

        // Also verify rich-text `post` event extraction through the WS handler.
        const postEvent = encodeFeishuFrame({
            seqId: 12n,
            logId: 21n,
            service: 77,
            method: FEISHU_FRAME_METHOD_DATA,
            headers: [{ key: 'type', value: 'event' }],
            payload: new TextEncoder().encode(JSON.stringify({
                header: { event_id: 'evt-post-1', event_type: 'im.message.receive_v1' },
                event: {
                    sender: { sender_type: 'user', sender_id: { open_id: 'ou_alice_1' } },
                    message: {
                        message_id: 'om_in_2',
                        chat_type: 'p2p',
                        message_type: 'post',
                        content: JSON.stringify({
                            zh_cn: {
                                title: '部署检查',
                                content: [[
                                    { tag: 'text', text: '查看 ' },
                                    { tag: 'a', text: 'PR', href: 'https://example.test/pr/1' }
                                ]]
                            }
                        })
                    }
                }
            }))
        })
        ws.emit('message', { data: postEvent })
        await flushMicrotasks()
        expect(inbound[1]?.text).toBe('部署检查\n查看 PR (https://example.test/pr/1)')

        // Verify outbound proactive send uses open_id and Bearer token.
        const outRes = await adapter.sendText(binding, '测试推送')
        expect(outRes.messageId).toBe('om_reply_1')
        const sendReq = sentHttp.find((r) => r.url.includes('/im/v1/messages?receive_id_type=open_id'))
        expect(sendReq?.auth).toBe('Bearer t-feishu-tok')
        expect(sendReq?.body).toEqual({
            receive_id: 'ou_alice_1',
            msg_type: 'text',
            content: JSON.stringify({ text: '测试推送' })
        })
    })

    it('QQ Official Bot adapter handles Gateway Identify, C2C_MESSAGE_CREATE, passive reply, and proactive quota rejection', async () => {
        const sockets: FakeWebSocket[] = []
        const sentPayloads: unknown[] = []
        let rejectProactive = false

        const adapter = new QqChannelAdapter({
            fetchFn: async (input, init) => {
                const url = String(input)
                if (url.includes('getAppAccessToken')) {
                    return jsonResp({ access_token: 'qq-tok-1', expires_in: 7200 })
                }
                if (url.endsWith('/gateway')) {
                    return jsonResp({ url: 'wss://gateway.qq.test/ws' })
                }
                if (url.includes('/v2/users/')) {
                    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
                    sentPayloads.push(body)
                    if (rejectProactive && !body?.msg_id) {
                        return jsonResp({ code: 22009, message: 'msg limit exceeded' }, 400)
                    }
                    return jsonResp({ id: 'qq-msg-out-1' })
                }
                return jsonResp({})
            },
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url)
                sockets.push(ws)
                return ws
            },
            reconnectBaseMs: 20
        })

        const store = new Store(':memory:')
        cleanups.push(() => store.close())
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'Alice', paths: ['/work/a'] })
        const binding = store.assistantChannels.upsertBinding({
            namespace: 'default',
            workspaceUserId: user.id,
            platform: 'qq',
            botIdentity: 'official:prod:102030',
            targetUserId: 'qq_openid_1',
            credentials: {
                platform: 'qq',
                mode: 'official',
                appId: '102030',
                appSecret: 'qq-secret',
                sandbox: false
            }
        })

        const inbound: Array<{ senderId: string; text: string }> = []
        let detectedBotName = ''
        const ac = new AbortController()
        const monitorPromise = adapter.runMonitor(
            binding.id,
            {
                getBinding: () => store.assistantChannels.getById(binding.id),
                onInbound: async (msg) => { inbound.push({ senderId: msg.senderId, text: msg.text }) },
                onStatus: () => {},
                onBotName: (name) => { detectedBotName = name },
                log: () => {},
                logError: () => {}
            },
            ac.signal
        )
        cleanups.push(async () => {
            ac.abort()
            await monitorPromise
        })

        await flushMicrotasks()
        expect(sockets).toHaveLength(1)
        const ws = sockets[0]

        // Gateway Hello -> client sends Identify with GROUP_AND_C2C_EVENT intent.
        ws.emit('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }) })
        await flushMicrotasks()
        const identify = JSON.parse(ws.sent[0] as string) as { op: number; d: { intents: number; token: string } }
        expect(identify.op).toBe(2)
        expect(identify.d.intents).toBe(1 << 25)
        expect(identify.d.token).toBe('QQBot qq-tok-1')

        // READY updates bot name.
        ws.emit('message', {
            data: JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 's-1', user: { username: 'DugongQQBot' } } })
        })
        await flushMicrotasks()
        expect(detectedBotName).toBe('DugongQQBot')

        // C2C_MESSAGE_CREATE inbound triggers passive reply tracking.
        ws.emit('message', {
            data: JSON.stringify({
                op: 0,
                s: 2,
                t: 'C2C_MESSAGE_CREATE',
                d: { id: 'qq-in-1', content: '你好', author: { user_openid: 'qq_openid_1' } }
            })
        })
        await flushMicrotasks()
        expect(inbound).toEqual([{ senderId: 'qq_openid_1', text: '你好' }])

        const reply = await adapter.sendText(binding, '收到', { messageId: 'qq-in-1' })
        expect(reply.messageId).toBe('qq-msg-out-1')
        expect(sentPayloads[0]).toEqual({ content: '收到', msg_type: 0, msg_id: 'qq-in-1', msg_seq: 1 })

        // Clearing passive tracker and simulating proactive quota rejection returns proactiveRejected.
        adapter.clearCache(binding.id)
        rejectProactive = true
        const rejected = await adapter.sendText(binding, '主动告警')
        expect(rejected.proactiveRejected).toBe(true)
    })

    it('QQ OneBot v11 adapter strips CQ codes, dispatches private messages, and sends send_private_msg RPC', async () => {
        const sockets: FakeWebSocket[] = []
        const adapter = new QqChannelAdapter({
            webSocketFactory: (url, opts) => {
                const ws = new FakeWebSocket(url, opts)
                sockets.push(ws)
                return ws
            },
            reconnectBaseMs: 20
        })

        const store = new Store(':memory:')
        cleanups.push(() => store.close())
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'Alice', paths: ['/work/a'] })
        const binding = store.assistantChannels.upsertBinding({
            namespace: 'default',
            workspaceUserId: user.id,
            platform: 'qq',
            botIdentity: 'onebot:ws://127.0.0.1:3001:123456',
            targetUserId: '123456',
            credentials: {
                platform: 'qq',
                mode: 'onebot',
                wsUrl: 'ws://127.0.0.1:3001',
                accessToken: 'onebot-tok'
            }
        })

        const inbound: Array<{ senderId: string; text: string }> = []
        const ac = new AbortController()
        const monitorPromise = adapter.runMonitor(
            binding.id,
            {
                getBinding: () => store.assistantChannels.getById(binding.id),
                onInbound: async (msg) => { inbound.push({ senderId: msg.senderId, text: msg.text }) },
                onStatus: () => {},
                log: () => {},
                logError: () => {}
            },
            ac.signal
        )
        cleanups.push(async () => {
            ac.abort()
            await monitorPromise
        })

        await flushMicrotasks()
        const ws = sockets[0]
        expect(ws.options?.headers?.Authorization).toBe('Bearer onebot-tok')
        ws.emit('open')

        ws.emit('message', {
            data: JSON.stringify({
                post_type: 'message',
                message_type: 'private',
                user_id: 123456,
                message_id: 901,
                raw_message: '[CQ:image,file=a.png] 查看进度 &#91;ok&#93;'
            })
        })
        await flushMicrotasks()
        expect(inbound).toEqual([{ senderId: '123456', text: '查看进度 [ok]' }])

        const sendPromise = adapter.sendText(binding, '一切正常')
        await flushMicrotasks()
        const rpc = JSON.parse(ws.sent[0] as string) as { action: string; params: { user_id: number; message: string }; echo: string }
        expect(rpc.action).toBe('send_private_msg')
        expect(rpc.params).toEqual({ user_id: 123456, message: '一切正常' })

        ws.emit('message', {
            data: JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 777 }, echo: rpc.echo })
        })
        expect(await sendPromise).toEqual({ messageId: '777' })
    })

    it('DingTalk adapter answers SYSTEM ping, ACKs CALLBACK DM, and replies via sessionWebhook or oToMessages', async () => {
        const sockets: FakeWebSocket[] = []
        const webhookCalls: unknown[] = []
        const batchCalls: unknown[] = []
        let webhookErrcode = 0

        const adapter = new DingTalkChannelAdapter({
            fetchFn: async (input, init) => {
                const url = String(input)
                const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
                if (url.includes('/oauth2/accessToken')) {
                    return jsonResp({ accessToken: 'dt-tok-1', expireIn: 7200 })
                }
                if (url.includes('/gateway/connections/open')) {
                    return jsonResp({ endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: 'tk-1' })
                }
                if (url.startsWith('https://oapi.dingtalk.com/robot/sendBySession')) {
                    webhookCalls.push(body)
                    return jsonResp(webhookErrcode === 0
                        ? { errcode: 0 }
                        : { errcode: webhookErrcode, errmsg: 'session expired' })
                }
                if (url.includes('/robot/oToMessages/batchSend')) {
                    batchCalls.push(body)
                    return jsonResp({ processQueryKey: 'pqk-1' })
                }
                return jsonResp({})
            },
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url)
                sockets.push(ws)
                return ws
            },
            reconnectBaseMs: 20
        })

        const store = new Store(':memory:')
        cleanups.push(() => store.close())
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'Alice', paths: ['/work/a'] })
        const binding = store.assistantChannels.upsertBinding({
            namespace: 'default',
            workspaceUserId: user.id,
            platform: 'dingtalk',
            botIdentity: 'ding_app_1',
            targetUserId: 'staff_alice',
            credentials: { platform: 'dingtalk', appId: 'ding_app_1', appSecret: 'ding_sec_1' }
        })

        const inbound: Array<{ senderId: string; text: string; webhook?: string }> = []
        const ac = new AbortController()
        const monitorPromise = adapter.runMonitor(
            binding.id,
            {
                getBinding: () => store.assistantChannels.getById(binding.id),
                onInbound: async (msg) => {
                    inbound.push({
                        senderId: msg.senderId,
                        text: msg.text,
                        webhook: msg.replyContext?.sessionWebhook
                    })
                },
                onStatus: () => {},
                log: () => {},
                logError: () => {}
            },
            ac.signal
        )
        cleanups.push(async () => {
            ac.abort()
            await monitorPromise
        })

        await flushMicrotasks()
        const ws = sockets[0]
        ws.emit('open')

        // SYSTEM ping -> echo pong.
        ws.emit('message', {
            data: JSON.stringify({ type: 'SYSTEM', headers: { messageId: 'm-ping', topic: 'ping' }, data: '{"opaque":"1"}' })
        })
        await flushMicrotasks()
        expect(JSON.parse(ws.sent[0] as string)).toMatchObject({ code: 200, headers: { messageId: 'm-ping' } })

        // CALLBACK private DM -> ACK + dispatch.
        ws.emit('message', {
            data: JSON.stringify({
                type: 'CALLBACK',
                headers: { messageId: 'm-cb-1', topic: '/v1.0/im/bot/messages/get' },
                data: JSON.stringify({
                    msgId: 'dt-msg-1',
                    conversationType: '1',
                    senderStaffId: 'staff_alice',
                    text: { content: '汇报一下状态' },
                    sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
                    sessionWebhookExpiredTime: Date.now() + 60_000
                })
            })
        })
        await flushMicrotasks()
        expect(inbound).toEqual([{
            senderId: 'staff_alice',
            text: '汇报一下状态',
            webhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=abc'
        }])

        // Direct reply uses sessionWebhook; proactive push uses oToMessages/batchSend.
        await adapter.sendText(binding, '即时回复', {
            sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
            sessionWebhookExpiredAt: Date.now() + 60_000
        })
        expect(webhookCalls).toEqual([{ msgtype: 'text', text: { content: '即时回复' } }])

        const proactive = await adapter.sendText(binding, '异常提醒')
        expect(proactive.messageId).toBe('pqk-1')
        expect(batchCalls).toHaveLength(1)

        // HTTP 200 with non-zero errcode on sessionWebhook must fall back to oToMessages/batchSend.
        webhookErrcode = 310000
        const fallback = await adapter.sendText(binding, '回退测试', {
            sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
            sessionWebhookExpiredAt: Date.now() + 60_000
        })
        expect(fallback.messageId).toBe('pqk-1')
        expect(batchCalls).toHaveLength(2)
    })
})

describe('AssistantChannelService end-to-end orchestration', () => {
    const cleanups: Array<() => Promise<void> | void> = []

    afterEach(async () => {
        while (cleanups.length > 0) {
            await cleanups.pop()?.()
        }
    })

    it('pins first DM sender, drops strangers, runs /status & permission approval, forwards to assistant, and flushes offline alerts', async () => {
        const store = new Store(':memory:')
        cleanups.push(() => store.close())

        const alice = store.workspaceUsers.create({ namespace: 'default', name: 'Alice', paths: ['/work/alice'] })
        const task = store.tasks.create({
            namespace: 'default',
            title: 'Fix build',
            prompt: 'Fix it',
            workdir: '/work/alice',
            column: 'running',
            spawn: {}
        })
        const assistantRow = store.sessions.getOrCreateSession(
            'tag-a',
            { role: 'assistant', workspaceUserId: alice.id, path: '/work/alice', host: 'box' },
            null,
            'default'
        )
        const realSessionId = assistantRow.id
        store.assistant.setSessionId(alice.id, realSessionId, 'default')

        const sentMessages: Array<{ bindingId: string; text: string }> = []
        const approvedPerms: Array<{ sessionId: string; requestId: string }> = []
        const assistantSent: string[] = []
        const events: SyncEvent[] = []
        let nowMs = Date.UTC(2026, 11, 31, 6, 0, 0) // 14:00 Asia/Shanghai (outside quiet hours)

        const liveSession: Session = {
            id: realSessionId,
            namespace: 'default',
            seq: 1,
            createdAt: nowMs,
            updatedAt: nowMs,
            metadata: { role: 'assistant', workspaceUserId: alice.id, path: '/work/alice', host: 'box' },
            metadataVersion: 1,
            agentState: {
                requests: {
                    'req-1': { tool: 'Bash', arguments: { command: 'bun test' } }
                }
            },
            agentStateVersion: 1,
            active: true,
            activeAt: nowMs,
            thinking: false,
            thinkingAt: 0,
            model: null,
            modelReasoningEffort: null,
            effort: null,
            serviceTier: null,
            todos: [],
            todosUpdatedAt: 0
        }

        const fakeEngine = {
            subscribe: () => () => {},
            getSession: (id: string) => (id === realSessionId ? liveSession : null),
            getSessionByNamespace: (id: string, ns: string) => (id === realSessionId && ns === 'default' ? liveSession : null),
            getSessionsByNamespace: (ns: string) => (ns === 'default' ? [liveSession] : []),
            approvePermission: async (sessionId: string, requestId: string) => {
                approvedPerms.push({ sessionId, requestId })
                if (liveSession.agentState?.requests) {
                    delete liveSession.agentState.requests[requestId]
                }
            },
            denyPermission: async () => {}
        } as unknown as SyncEngine

        const fakeAssistant = {
            findSessionId: () => realSessionId,
            send: async (req: { text: string }) => {
                assistantSent.push(req.text)
                store.messages.addMessage(realSessionId, { role: 'user', content: { type: 'text', text: req.text } })
                return { type: 'ok' as const, sessionId: realSessionId }
            }
        } as unknown as AssistantService

        const fakeFeishuAdapter = {
            verifyCredentials: async () => ({ botName: 'TestFeishu' }),
            runMonitor: async (_id: string, _cb: unknown, signal: AbortSignal) => {
                await new Promise<void>((resolve) => {
                    if (signal.aborted) resolve()
                    else signal.addEventListener('abort', () => resolve(), { once: true })
                })
            },
            sendText: async (binding: { id: string }, text: string) => {
                sentMessages.push({ bindingId: binding.id, text })
                return { messageId: `m-${sentMessages.length}` }
            }
        }

        const service = new AssistantChannelService({
            store,
            getSyncEngine: () => fakeEngine,
            getAssistantService: () => fakeAssistant,
            publish: (ev) => { events.push(ev) },
            adapters: { feishu: fakeFeishuAdapter },
            now: () => nowMs,
            alertAggregationMs: 10,
            permissionAlertDelayMs: 50,
            log: () => {},
            logError: () => {}
        })
        service.start()
        cleanups.push(() => service.stop())

        // Bind Feishu without targetUserId -> starts unactivated.
        const bound = await service.bind('default', {
            workspaceUserId: alice.id,
            platform: 'feishu',
            appId: 'cli_alice',
            appSecret: 'sec_alice',
            domain: 'feishu'
        })
        expect(bound.windowState).toBe('unactivated')
        expect(bound.botName).toBe('TestFeishu')
        expect(events.some((e) => e.type === 'assistant-channel-binding-updated' && e.platform === 'feishu')).toBe(true)

        // Blocked alert while unactivated gets queued offline instead of dropped.
        const blockedTask = store.tasks.move(task.id, 'default', 'blocked')!
        service.onTaskChanged(blockedTask)
        await new Promise((r) => setTimeout(r, 40))
        expect(store.assistantChannels.countPendingAlerts(bound.id)).toBe(1)

        // First DM pins Alice's open_id, flushes the queued offline alert, AND executes /status.
        await service.handleInboundMessage(bound.id, { senderId: 'ou_alice', text: '/status' })
        expect(store.assistantChannels.getById(bound.id)?.targetUserId).toBe('ou_alice')
        expect(store.assistantChannels.countPendingAlerts(bound.id)).toBe(0)
        expect(sentMessages.some((m) => m.text.includes('离线期间有 1 条未读异常'))).toBe(true)
        expect(sentMessages.some((m) => m.text.includes('dugong 状态 · Alice'))).toBe(true)

        // Stranger message is strictly ignored.
        const beforeStranger = sentMessages.length
        await service.handleInboundMessage(bound.id, { senderId: 'ou_stranger', text: '/status' })
        expect(sentMessages.length).toBe(beforeStranger)

        // Approve pending permission via fast-path command.
        await service.handleInboundMessage(bound.id, { senderId: 'ou_alice', text: '批准 #1' })
        expect(approvedPerms).toEqual([{ sessionId: realSessionId, requestId: 'req-1' }])

        // Free-form text forwards to personal assistant and delivers reply on ready event.
        await service.handleInboundMessage(bound.id, { senderId: 'ou_alice', text: '总结一下今天的任务' })
        expect(assistantSent).toEqual(['总结一下今天的任务'])

        store.messages.addMessage(realSessionId, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: { content: [{ type: 'text', text: '今天共有 1 个阻塞任务。' }] }
                }
            }
        })
        service.handleSyncEvent({
            type: 'message-received',
            sessionId: realSessionId,
            message: {
                id: 'ev-ready',
                seq: 99,
                content: { role: 'agent', content: { type: 'event', data: { type: 'ready' } } },
                createdAt: nowMs
            }
        } as unknown as SyncEvent)
        await new Promise((r) => setTimeout(r, 20))
        expect(sentMessages.some((m) => m.text.includes('今天共有 1 个阻塞任务。'))).toBe(true)
    })
})
