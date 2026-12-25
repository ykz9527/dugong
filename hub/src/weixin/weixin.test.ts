import { afterEach, describe, expect, it } from 'bun:test'
import type { SyncEvent } from '@hapi/protocol'
import { Store } from '../store'
import type { AssistantService } from '../sync/assistantService'
import type { Session, SyncEngine } from '../sync/syncEngine'
import { parseWeixinCommand } from './commands'
import {
    DEFAULT_ILINK_BASE_URL,
    IlinkClient,
    IlinkMessageItemType,
    IlinkMessageType,
    isValidRedirectHost,
    normalizeIlinkBaseUrl,
    normalizeRedirectBaseUrl,
    parseIlinkJson
} from './ilinkClient'
import { filterMarkdownForWeixin, splitWeixinText } from './markdownFilter'
import { isWithinQuietHours, WeixinService } from './service'

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' }
    })
}

describe('weixin protocol helpers', () => {
    it('preserves uint64 message_id losslessly as strings', () => {
        const raw = '{"ret":0,"message_id":9007199254740993123,"msgs":[{"message_id":1844674407370955161}]}'
        const parsed = parseIlinkJson<{ message_id: string; msgs: Array<{ message_id: string }> }>(raw)
        expect(parsed.message_id).toBe('9007199254740993123')
        expect(parsed.msgs[0].message_id).toBe('1844674407370955161')
    })

    it('validates IDC redirect hosts and base URLs safely', () => {
        expect(isValidRedirectHost('sz.ilinkai.weixin.qq.com')).toBe(true)
        expect(isValidRedirectHost('sz.ilinkai.weixin.qq.com:443')).toBe(true)
        expect(isValidRedirectHost('hk.ilinkai.wechat.com')).toBe(true)
        expect(isValidRedirectHost('evil.qq.com')).toBe(false)
        expect(normalizeRedirectBaseUrl('https://sz.ilinkai.weixin.qq.com')).toBe('https://sz.ilinkai.weixin.qq.com')
        expect(normalizeRedirectBaseUrl('http://sz.ilinkai.weixin.qq.com')).toBeNull()
        expect(isValidRedirectHost('ilink.example.com:8443')).toBe(false)
        expect(isValidRedirectHost('evil.com/path')).toBe(false)
        expect(isValidRedirectHost('https://evil.com')).toBe(false)
        expect(normalizeIlinkBaseUrl('https://sz.ilinkai.weixin.qq.com/extra')).toBe('https://sz.ilinkai.weixin.qq.com')
        expect(normalizeIlinkBaseUrl('https://hk.ilinkai.wechat.com')).toBe('https://hk.ilinkai.wechat.com')
        expect(normalizeIlinkBaseUrl('https://other.qq.com')).toBe(DEFAULT_ILINK_BASE_URL)
        expect(normalizeIlinkBaseUrl('http://sz.ilinkai.weixin.qq.com')).toBe(DEFAULT_ILINK_BASE_URL)
        expect(normalizeIlinkBaseUrl('https://evil.example.com')).toBe(DEFAULT_ILINK_BASE_URL)
    })

    it('filters unsupported CJK markdown and splits long text cleanly', () => {
        const cleaned = filterMarkdownForWeixin([
            '##### 五级标题',
            '这里有 *中文斜体* 和 **加粗** 以及 *english*。',
            '![截图](https://example.com/a.png)',
            '```ts',
            'const x = "*中文斜体保持不变*"',
            '```'
        ].join('\n'))
        expect(cleaned).toContain('五级标题')
        expect(cleaned).not.toContain('#####')
        expect(cleaned).toContain('中文斜体')
        expect(cleaned).not.toContain('*中文斜体*')
        expect(cleaned).toContain('**加粗**')
        expect(cleaned).toContain('*english*')
        expect(cleaned).toContain('[图片: 截图]')
        expect(cleaned).toContain('const x = "*中文斜体保持不变*"')

        const chunks = splitWeixinText(`${'a'.repeat(50)}\n\n${'b'.repeat(50)}\n\n${'c'.repeat(50)}`, 70)
        expect(chunks).toEqual(['a'.repeat(50), 'b'.repeat(50), 'c'.repeat(50)])
    })

    it('parses fast-path commands without intercepting free-form sentences', () => {
        expect(parseWeixinCommand('/status')).toEqual({ kind: 'status' })
        expect(parseWeixinCommand('状态')).toEqual({ kind: 'status' })
        expect(parseWeixinCommand('/mute 30m')).toEqual({ kind: 'mute', durationMs: 30 * 60_000, label: '30 分钟' })
        expect(parseWeixinCommand('允许并记住 #2')).toEqual({ kind: 'approve', index: 2, remember: true })
        expect(parseWeixinCommand('拒绝')).toEqual({ kind: 'deny', index: null })
        expect(parseWeixinCommand('改选 #1 方案B')).toEqual({ kind: 'override_question', index: 1, answer: '方案B' })
        expect(parseWeixinCommand('帮我把那个任务重启一下')).toBeNull()
    })

    it('handles overnight quiet hours accurately', () => {
        const at2330Utc = Date.UTC(2026, 11, 25, 23, 30, 0)
        const at0730Utc = Date.UTC(2026, 11, 25, 7, 30, 0)
        const at1400Utc = Date.UTC(2026, 11, 25, 14, 0, 0)
        const cfg = { quietHoursEnabled: true, quietHoursStart: '23:00', quietHoursEnd: '08:00', timeZone: 'UTC' }
        expect(isWithinQuietHours(at2330Utc, cfg)).toBe(true)
        expect(isWithinQuietHours(at0730Utc, cfg)).toBe(true)
        expect(isWithinQuietHours(at1400Utc, cfg)).toBe(false)
    })
})

describe('WeixinService end-to-end flows', () => {
    const cleanups: Array<() => Promise<void> | void> = []

    afterEach(async () => {
        while (cleanups.length > 0) {
            await cleanups.pop()?.()
        }
    })

    function setupHarness(opts?: {
        fetchFn?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
        now?: () => number
    }) {
        const store = new Store(':memory:')
        cleanups.push(() => store.close())

        const alice = store.workspaceUsers.create({ namespace: 'default', name: 'Alice', paths: ['/work/alice'] })
        const bob = store.workspaceUsers.create({ namespace: 'default', name: 'Bob', paths: ['/work/bob'] })

        const events: SyncEvent[] = []
        const sentMessages: Array<{ to: string; text: string; contextToken?: string }> = []
        const assistantSends: Array<{ namespace: string; workspaceUserId: string; text: string }> = []
        const approvedPermissions: Array<{ sessionId: string; requestId: string; decision?: string }> = []
        const deniedPermissions: Array<{ sessionId: string; requestId: string }> = []

        const sessions = new Map<string, Session>()
        const listeners = new Set<(event: SyncEvent) => void>()

        const syncEngine = {
            getSession: (id: string) => sessions.get(id),
            getSessionByNamespace: (id: string, ns: string) => {
                const s = sessions.get(id)
                return s && s.namespace === ns ? s : undefined
            },
            getSessionsByNamespace: (ns: string) => [...sessions.values()].filter((s) => s.namespace === ns),
            subscribe: (fn: (event: SyncEvent) => void) => {
                listeners.add(fn)
                return () => listeners.delete(fn)
            },
            approvePermission: async (
                sessionId: string,
                requestId: string,
                _mode?: unknown,
                _allowTools?: unknown,
                decision?: string
            ) => {
                approvedPermissions.push({ sessionId, requestId, decision })
                const session = sessions.get(sessionId)
                if (session?.agentState?.requests) {
                    delete session.agentState.requests[requestId]
                }
            },
            denyPermission: async (sessionId: string, requestId: string) => {
                deniedPermissions.push({ sessionId, requestId })
                const session = sessions.get(sessionId)
                if (session?.agentState?.requests) {
                    delete session.agentState.requests[requestId]
                }
            }
        } as unknown as SyncEngine

        // Pre-create Alice's assistant session in SQLite + in-memory session map.
        const assistantRow = store.sessions.getOrCreateSession('tag-alice-assistant', {
            path: '/tmp/assistant',
            host: '37.1',
            role: 'assistant',
            workspaceUserId: alice.id,
            flavor: 'codex'
        }, null, 'default')
        store.assistant.setSessionId(alice.id, 'default', assistantRow.id)
        const assistantSession: Session = {
            id: assistantRow.id,
            namespace: 'default',
            seq: 1,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            active: true,
            activeAt: Date.now(),
            metadata: {
                path: '/tmp/assistant',
                host: '37.1',
                role: 'assistant',
                workspaceUserId: alice.id,
                flavor: 'codex'
            },
            metadataVersion: 1,
            agentState: { controlledByUser: false, requests: {} },
            agentStateVersion: 1,
            thinking: false,
            thinkingAt: 0,
            model: null,
            modelReasoningEffort: null,
            effort: null,
            serviceTier: null
        }
        sessions.set(assistantSession.id, assistantSession)

        const assistantService = {
            findSessionId: (ns: string, uid: string) => store.assistant.getSessionId(uid, ns),
            send: async (input: { namespace: string; workspaceUserId: string; text: string }) => {
                assistantSends.push(input)
                const sid = store.assistant.getSessionId(input.workspaceUserId, input.namespace) ?? assistantSession.id
                store.messages.addMessage(sid, { role: 'user', content: { type: 'text', text: input.text } })
                return { type: 'success' as const, sessionId: sid, contextSent: false }
            }
        } as unknown as AssistantService

        const defaultFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
            const url = String(input)
            if (url.includes('ilink/bot/sendmessage')) {
                const payload = JSON.parse(String(init?.body ?? '{}')) as {
                    msg?: { to_user_id?: string; context_token?: string; item_list?: Array<{ text_item?: { text?: string } }> }
                }
                sentMessages.push({
                    to: payload.msg?.to_user_id ?? '',
                    text: payload.msg?.item_list?.[0]?.text_item?.text ?? '',
                    contextToken: payload.msg?.context_token
                })
                return jsonResponse({ ret: 0, message_id: '700001' })
            }
            if (url.includes('ilink/bot/getconfig')) {
                return jsonResponse({ ret: 0, typing_ticket: 'ticket-1' })
            }
            if (url.includes('ilink/bot/sendtyping') || url.includes('notifystart') || url.includes('notifystop')) {
                return jsonResponse({ ret: 0 })
            }
            return jsonResponse({ ret: 0 })
        }

        const service = new WeixinService({
            store,
            getSyncEngine: () => syncEngine,
            getAssistantService: () => assistantService,
            publish: (event) => events.push(event),
            client: new IlinkClient({ fetchFn: opts?.fetchFn ?? defaultFetch }),
            now: opts?.now,
            permissionAlertDelayMs: 15,
            alertAggregationMs: 15,
            loginPollTimeoutMs: 500,
            loginPollSleepMs: 5,
            generateTerminalQr: async () => '[QR]',
            log: () => {},
            logError: () => {}
        })
        cleanups.push(() => service.stop())

        return {
            store,
            alice,
            bob,
            events,
            sentMessages,
            assistantSends,
            approvedPermissions,
            deniedPermissions,
            sessions,
            assistantSession,
            service,
            emitSync: (event: SyncEvent) => {
                service.handleSyncEvent(event)
                for (const fn of listeners) fn(event)
            }
        }
    }

    it('completes QR login with IDC redirect + verify code and persists binding', async () => {
        let pollStep = 0
        const seenUrls: string[] = []

        const h = setupHarness({
            fetchFn: async (input) => {
                const url = String(input)
                seenUrls.push(url)
                if (url.includes('get_bot_qrcode')) {
                    return jsonResponse({ qrcode: 'qr-abc', qrcode_img_content: 'https://wx.qq.com/qr-abc' })
                }
                if (url.includes('get_qrcode_status')) {
                    pollStep += 1
                    if (pollStep === 1) {
                        return jsonResponse({ status: 'scaned_but_redirect', redirect_host: 'sz.ilinkai.weixin.qq.com' })
                    }
                    if (pollStep === 2) {
                        return jsonResponse({ status: 'need_verifycode' })
                    }
                    if (url.includes('verify_code=4829')) {
                        return jsonResponse({
                            status: 'confirmed',
                            ilink_bot_id: 'bot999@im.bot',
                            ilink_user_id: 'alice_wx@im.wechat',
                            bot_token: 'tok-live-secret',
                            baseurl: 'https://sz.ilinkai.weixin.qq.com'
                        })
                    }
                    return jsonResponse({ status: 'wait' })
                }
                return jsonResponse({ ret: 0 })
            }
        })

        const started = await h.service.startLogin('default', h.alice.id)
        expect(started.qrcodeUrl).toBe('https://wx.qq.com/qr-abc')
        expect(started.qrcodeTerminal).toBe('[QR]')

        // Wait until login manager reaches need_verifycode.
        const deadline = Date.now() + 2000
        while (Date.now() < deadline) {
            const st = h.service.getLoginStatus('default', h.alice.id, started.sessionKey)
            if (st?.status === 'need_verifycode') break
            await new Promise((r) => setTimeout(r, 10))
        }
        expect(h.service.getLoginStatus('default', h.alice.id, started.sessionKey)?.status).toBe('need_verifycode')
        // Other user cannot inspect Alice's login session.
        expect(h.service.getLoginStatus('default', h.bob.id, started.sessionKey)).toBeNull()

        const submitted = h.service.submitVerifyCode('default', h.alice.id, started.sessionKey, '4829')
        expect(submitted.ok).toBe(true)
        if (submitted.ok) {
            expect(submitted.status.status).toBe('scaned')
        }

        while (Date.now() < deadline) {
            const st = h.service.getLoginStatus('default', h.alice.id, started.sessionKey)
            if (st?.status === 'confirmed') break
            await new Promise((r) => setTimeout(r, 10))
        }

        const finalStatus = h.service.getLoginStatus('default', h.alice.id, started.sessionKey)
        expect(finalStatus?.status).toBe('confirmed')
        expect(finalStatus?.binding?.botIdMasked).toBe('***t999@im.bot')
        expect(seenUrls.some((u) => u.startsWith('https://sz.ilinkai.weixin.qq.com/ilink/bot/get_qrcode_status'))).toBe(true)
    })

    it('isolates inbound users, routes voice transcripts to personal assistant, handles permission approval and relays reply', async () => {
        const h = setupHarness()
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot1@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-alice',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })

        // Stranger message must be dropped completely.
        await h.service.handleInboundMessage(binding.id, {
            from_user_id: 'stranger@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-stranger',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '查一下任务' } }]
        })
        expect(h.assistantSends.length).toBe(0)
        expect(h.sentMessages.length).toBe(0)

        // Alice sends a Weixin voice message with auto-transcribed text.
        await h.service.handleInboundMessage(binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-1',
            item_list: [{ type: IlinkMessageItemType.VOICE, voice_item: { text: '帮我启动支付修复任务' } }]
        })
        expect(h.assistantSends).toEqual([{
            namespace: 'default',
            workspaceUserId: h.alice.id,
            text: '帮我启动支付修复任务'
        }])

        // Assistant triggers a confirm-first tool permission (task_start) mid-turn.
        h.assistantSession.agentState!.requests = {
            'req-1': {
                tool: 'mcp__dugong__task_start',
                arguments: { taskId: 't-1' },
                createdAt: Date.now()
            }
        }
        h.emitSync({ type: 'session-updated', sessionId: h.assistantSession.id, namespace: 'default' })
        await new Promise((r) => setTimeout(r, 20))
        expect(h.sentMessages.some((m) => m.text.includes('个人助手请求确认 #1') && m.text.includes('允许并记住'))).toBe(true)

        // Alice replies "允许并记住 #1" -> approves permission AND records standing grant.
        await h.service.handleInboundMessage(binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-2',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '允许并记住 #1' } }]
        })
        expect(h.approvedPermissions).toEqual([{ sessionId: h.assistantSession.id, requestId: 'req-1', decision: 'approved' }])
        expect(h.store.assistant.hasGrant(h.alice.id, 'mcp__dugong__task_start')).toBe(true)

        // Assistant finishes turn and emits ready.
        h.store.messages.addMessage(h.assistantSession.id, {
            role: 'agent',
            content: {
                type: 'codex',
                data: { type: 'message', message: '已经启动支付修复任务，正在监控运行状态。' }
            }
        })
        h.emitSync({
            type: 'message-received',
            sessionId: h.assistantSession.id,
            namespace: 'default',
            message: {
                id: 'm-ready',
                seq: 99,
                localId: null,
                content: { role: 'agent', content: { type: 'event', data: { type: 'ready' } } },
                createdAt: Date.now()
            }
        })
        await new Promise((r) => setTimeout(r, 20))
        expect(h.sentMessages.at(-1)?.text).toBe('已经启动支付修复任务，正在监控运行状态。')
        expect(h.sentMessages.at(-1)?.contextToken).toBe('ctx-2')
    })

    it('caches offline alerts when window is unactivated and flushes them once user messages the bot', async () => {
        const fixedNow = Date.UTC(2026, 11, 25, 6, 0, 0) // 14:00 Asia/Shanghai (outside quiet hours)
        const h = setupHarness({ now: () => fixedNow })
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot2@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-alice',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })

        // Alice's task enters blocked BEFORE she has ever messaged the bot (no contextToken yet).
        const task = h.store.tasks.create({
            namespace: 'default',
            title: '修复支付回调',
            prompt: 'fix',
            workdir: '/work/alice/app',
            column: 'running',
            spawn: {}
        })
        h.service.onTaskChanged(task)
        const blocked = h.store.tasks.move(task.id, 'default', 'blocked')!
        h.service.onTaskChanged(blocked)

        // Wait past aggregation window.
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages.length).toBe(0)
        expect(h.store.weixin.countPendingAlerts(binding.id)).toBe(1)

        // Alice sends her first greeting -> activates channel, receives cached offline alert,
        // AND forwards the greeting straight to the personal assistant so it shows up in Web chat.
        await h.service.handleInboundMessage(binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-wake',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '你好' } }]
        })
        expect(h.store.weixin.countPendingAlerts(binding.id)).toBe(0)
        expect(h.sentMessages.some((m) => m.text.includes('未读异常') && m.text.includes('修复支付回调'))).toBe(true)
        expect(h.assistantSends).toEqual([{
            namespace: 'default',
            workspaceUserId: h.alice.id,
            text: '你好'
        }])
    })

    it('retries transient poll network errors, accepts confirmed without ilink_user_id, and pins sender on first message', async () => {
        let pollAttempts = 0
        const h = setupHarness({
            fetchFn: async (input) => {
                const url = String(input)
                if (url.includes('get_bot_qrcode')) {
                    return jsonResponse({ qrcode: 'qr-net', qrcode_img_content: 'https://wx.qq.com/qr-net' })
                }
                if (url.includes('get_qrcode_status')) {
                    pollAttempts += 1
                    if (pollAttempts === 1) {
                        throw new TypeError('socket hang up')
                    }
                    return jsonResponse({
                        status: 'confirmed',
                        ilink_bot_id: 'bot-no-uid@im.bot',
                        bot_token: 'tok-no-uid',
                        baseurl: 'https://hk.ilinkai.wechat.com'
                    })
                }
                return jsonResponse({ ret: 0, message_id: '700099' })
            }
        })

        const started = await h.service.startLogin('default', h.alice.id)
        const deadline = Date.now() + 2000
        while (Date.now() < deadline) {
            const st = h.service.getLoginStatus('default', h.alice.id, started.sessionKey)
            if (st?.status === 'confirmed') break
            await new Promise((r) => setTimeout(r, 10))
        }
        expect(h.service.getLoginStatus('default', h.alice.id, started.sessionKey)?.status).toBe('confirmed')
        const saved = h.store.weixin.getByWorkspaceUser('default', h.alice.id)!
        expect(saved.ilinkUserId).toBe('')
        expect(saved.baseUrl).toBe('https://hk.ilinkai.wechat.com')

        // First inbound message pins ilinkUserId and forwards to assistant.
        await h.service.handleInboundMessage(saved.id, {
            from_user_id: 'alice_first@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-first',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '测试一下' } }]
        })
        expect(h.store.weixin.getById(saved.id)?.ilinkUserId).toBe('alice_first@im.wechat')
        expect(h.assistantSends.length).toBe(1)

        // Subsequent message from another Weixin user must still be dropped.
        await h.service.handleInboundMessage(saved.id, {
            from_user_id: 'intruder@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-intruder',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '偷看任务' } }]
        })
        expect(h.assistantSends.length).toBe(1)
    })

    it('extracts assistant replies even after >50 intermediate tool events in one turn', async () => {
        const h = setupHarness()
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot-long@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-long',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })

        await h.service.handleInboundMessage(binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-long',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '排查全部日志' } }]
        })

        h.store.messages.addMessage(h.assistantSession.id, {
            role: 'agent',
            content: { type: 'codex', data: { type: 'message', message: '已定位到根因并整理好修复方案。' } }
        })
        for (let i = 0; i < 60; i += 1) {
            h.store.messages.addMessage(h.assistantSession.id, {
                role: 'agent',
                content: { type: 'codex', data: { type: 'reasoning', message: `step ${i}` } }
            })
        }
        h.emitSync({
            type: 'message-received',
            sessionId: h.assistantSession.id,
            namespace: 'default',
            message: {
                id: 'm-ready-long',
                seq: 200,
                localId: null,
                content: { role: 'agent', content: { type: 'event', data: { type: 'ready' } } },
                createdAt: Date.now()
            }
        })
        await new Promise((r) => setTimeout(r, 20))
        expect(h.sentMessages.at(-1)?.text).toBe('已定位到根因并整理好修复方案。')
    })

    it('marks binding expired when Weixin rejects outbound with errcode -14', async () => {
        const h = setupHarness({
            fetchFn: async () => jsonResponse({ ret: -14, errcode: -14, errmsg: 'token expired' })
        })
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot3@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-expired',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })
        h.store.weixin.recordInbound(binding.id, 'ctx-ok')

        const res = await h.service.sendTestMessage('default', h.alice.id)
        expect(res.ok).toBe(false)
        expect(h.store.weixin.getById(binding.id)?.status).toBe('expired')
        expect(h.events.some((e) => e.type === 'weixin-binding-updated' && e.workspaceUserId === h.alice.id)).toBe(true)
    })
})
