import { afterEach, describe, expect, it } from 'bun:test'
import { GOAL_LEAD_FLAVORS, encodeTaskError, formatTaskErrorText, type SyncEvent, type TaskPullRequest } from '@hapi/protocol'
import { formatWeixinDayKey, Store } from '../store'
import type { AssistantService } from '../sync/assistantService'
import type { ProactiveAssistantService } from '../sync/proactiveAssistant'
import type { Session, SyncEngine } from '../sync/syncEngine'
import { VisibilityTracker } from '../visibility/visibilityTracker'
import { formatWeixinHelpText, parseWeixinCommand } from './commands'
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
        expect(parseWeixinCommand('/proposals')).toEqual({ kind: 'proposals' })
        expect(parseWeixinCommand('提案')).toEqual({ kind: 'proposals' })
        expect(parseWeixinCommand('批准提案')).toEqual({ kind: 'approve_proposal', index: null })
        expect(parseWeixinCommand('同意提案 #2')).toEqual({ kind: 'approve_proposal', index: 2 })
        expect(parseWeixinCommand('/approve-proposal 3')).toEqual({ kind: 'approve_proposal', index: 3 })
        expect(parseWeixinCommand('驳回提案')).toEqual({ kind: 'reject_proposal', index: null, note: null })
        expect(parseWeixinCommand('驳回提案 #1 暂时不合并')).toEqual({ kind: 'reject_proposal', index: 1, note: '暂时不合并' })
        expect(parseWeixinCommand('拒绝提案 2 先观察')).toEqual({ kind: 'reject_proposal', index: 2, note: '先观察' })
        expect(parseWeixinCommand('/reject-proposal 暂不需要')).toEqual({ kind: 'reject_proposal', index: null, note: '暂不需要' })
        expect(parseWeixinCommand('驳回提案 2026年再说')).toEqual({ kind: 'reject_proposal', index: null, note: '2026年再说' })
        expect(parseWeixinCommand('驳回提案之后帮我看看代码')).toBeNull()
        expect(parseWeixinCommand('帮我把那个任务重启一下')).toBeNull()

        const help = formatWeixinHelpText()
        expect(help).toContain('dugong')
        expect(help).toContain('/proposals')
        expect(help).toContain('批准提案 #1')
        expect(help).toContain('驳回提案 #1')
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
        turnTimeoutMs?: number
        visibilityTracker?: VisibilityTracker | null
        isSignInMuted?: (signInKey: string) => boolean
        proactiveAssistant?: ProactiveAssistantService | null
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
            if (url.includes('ilink/bot/getupdates')) {
                return await new Promise<Response>((resolve, reject) => {
                    const signal = init?.signal
                    if (signal?.aborted) {
                        reject(new DOMException('Aborted', 'AbortError'))
                        return
                    }
                    signal?.addEventListener('abort', () => {
                        reject(new DOMException('Aborted', 'AbortError'))
                    }, { once: true })
                })
            }
            if (url.includes('ilink/bot/sendtyping') || url.includes('notifystart') || url.includes('notifystop')) {
                return jsonResponse({ ret: 0 })
            }
            return jsonResponse({ ret: 0 })
        }

        const createService = (serviceOpts?: {
            now?: () => number
            turnTimeoutMs?: number
            visibilityTracker?: VisibilityTracker | null
            isSignInMuted?: (signInKey: string) => boolean
            proactiveAssistant?: ProactiveAssistantService | null
        }) => {
            const instance = new WeixinService({
                store,
                getSyncEngine: () => syncEngine,
                getAssistantService: () => assistantService,
                getProactiveAssistant: () => serviceOpts?.proactiveAssistant ?? opts?.proactiveAssistant ?? null,
                publish: (event) => events.push(event),
                visibilityTracker: serviceOpts?.visibilityTracker ?? opts?.visibilityTracker,
                isSignInMuted: serviceOpts?.isSignInMuted ?? opts?.isSignInMuted,
                client: new IlinkClient({ fetchFn: opts?.fetchFn ?? defaultFetch }),
                now: serviceOpts?.now ?? opts?.now,
                permissionAlertDelayMs: 15,
                alertAggregationMs: 15,
                turnTimeoutMs: serviceOpts?.turnTimeoutMs ?? opts?.turnTimeoutMs,
                loginPollTimeoutMs: 500,
                loginPollSleepMs: 5,
                generateTerminalQr: async () => '[QR]',
                log: () => {},
                logError: () => {}
            })
            cleanups.push(() => instance.stop())
            return instance
        }

        const service = createService()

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
            createService,
            emitToSubscribers: (event: SyncEvent) => {
                for (const fn of listeners) fn(event)
            },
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

    it('drops recovered or resolved alerts before flush without charging daily quota or dedupe state', async () => {
        const fixedNow = Date.UTC(2026, 11, 25, 6, 0, 0) // 14:00 Asia/Shanghai
        const h = setupHarness({ now: () => fixedNow })
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot-fresh@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-fresh-check',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })
        h.store.weixin.recordInbound(binding.id, 'ctx-fresh', fixedNow)
        h.store.weixin.updateConfig('default', h.alice.id, {
            alertTypes: ['blocked', 'permission', 'question', 'review', 'quota']
        })

        // 1) Task transiently enters blocked and recovers to running within the 30s buffer.
        const transientTask = h.store.tasks.create({
            namespace: 'default',
            title: '短暂阻塞任务',
            prompt: 'fix transient',
            workdir: '/work/alice/transient',
            column: 'running',
            spawn: {}
        })
        h.service.onTaskChanged(transientTask)
        const blocked = h.store.tasks.move(transientTask.id, 'default', 'blocked')!
        h.service.onTaskChanged(blocked)
        const recovered = h.store.tasks.move(transientTask.id, 'default', 'running')!
        h.service.onTaskChanged(recovered)

        // 2) Task transiently enters review and moves to done before flush.
        const reviewTask = h.store.tasks.create({
            namespace: 'default',
            title: '已人工收尾任务',
            prompt: 'review then done',
            workdir: '/work/alice/review-done',
            column: 'running',
            spawn: {}
        })
        h.service.onTaskChanged(reviewTask)
        const inReview = h.store.tasks.move(reviewTask.id, 'default', 'review')!
        h.service.onTaskChanged(inReview)
        const doneTask = h.store.tasks.move(reviewTask.id, 'default', 'done')!
        h.service.onTaskChanged(doneTask)

        // 3) Permission stuck alert queued, then resolved before aggregation flush.
        const workerSession: Session = {
            ...h.assistantSession,
            id: 'sess-worker-1',
            metadata: { path: '/work/alice/app', host: '37.1', flavor: 'codex' },
            agentState: {
                controlledByUser: false,
                requests: {
                    'req-stale': { tool: 'Bash', arguments: { command: 'ls' }, createdAt: fixedNow }
                }
            }
        }
        h.sessions.set(workerSession.id, workerSession)
        h.emitSync({ type: 'session-updated', sessionId: workerSession.id, namespace: 'default' })
        await new Promise((r) => setTimeout(r, 20)) // past permissionAlertDelayMs (15ms), now in alert buffer
        delete workerSession.agentState!.requests!['req-stale']

        // 4) Open question queued, then answered before aggregation flush.
        const q = h.store.assistant.createQuestion({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            taskId: null,
            question: '是否开启缓存？',
            options: ['开启', '关闭'],
            chosen: '开启',
            rationale: '默认开启',
            rollback: '可随时关闭'
        })
        h.emitSync({ type: 'assistant-questions-updated', namespace: 'default', workspaceUserId: h.alice.id })
        h.store.assistant.closeQuestion(q.id, 'default', 'confirmed', '开启')

        await new Promise((r) => setTimeout(r, 40))

        const dayKey = formatWeixinDayKey(fixedNow, 'Asia/Shanghai')
        expect(h.sentMessages.length).toBe(0)
        expect(h.store.weixin.getDailyProactiveCount(binding.id, dayKey)).toBe(0)
        expect(h.store.weixin.getLastAlertSentAt(binding.id, `task:${transientTask.id}:blocked`)).toBeNull()
        expect(h.store.weixin.getLastAlertSentAt(binding.id, `task:${reviewTask.id}:review:review`)).toBeNull()
        expect(h.store.weixin.getLastAlertSentAt(binding.id, 'perm:sess-worker-1:req-stale')).toBeNull()
        expect(h.store.weixin.getLastAlertSentAt(binding.id, `question:${q.id}`)).toBeNull()
        expect(h.store.weixin.countPendingAlerts(binding.id)).toBe(0)

        // When the same task later becomes genuinely blocked, it must NOT be suppressed by stale dedupe.
        const blockedAgain = h.store.tasks.move(transientTask.id, 'default', 'blocked')!
        h.service.onTaskChanged(blockedAgain)
        await new Promise((r) => setTimeout(r, 40))

        expect(h.sentMessages.length).toBe(1)
        expect(h.sentMessages[0].text).toContain('[阻塞] 短暂阻塞任务')
        expect(h.store.weixin.getDailyProactiveCount(binding.id, dayKey)).toBe(1)
        expect(h.store.weixin.getLastAlertSentAt(binding.id, `task:${transientTask.id}:blocked`)).toBe(fixedNow)
    })

    it('drops stale offline/quiet-hours alerts on catch-up flush and delivers only still-active ones', async () => {
        const quietNow = Date.UTC(2026, 11, 25, 16, 0, 0) // 00:00 Asia/Shanghai (inside quiet hours 23:00-08:00)
        const h = setupHarness({ now: () => quietNow })
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot-quiet@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-quiet-check',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })
        h.store.weixin.recordInbound(binding.id, 'ctx-quiet', quietNow)

        const taskRecovered = h.store.tasks.create({
            namespace: 'default',
            title: '静默期间已恢复',
            prompt: 'p1',
            workdir: '/work/alice/q1',
            column: 'running',
            spawn: {}
        })
        const taskStillBlocked = h.store.tasks.create({
            namespace: 'default',
            title: '静默期间仍阻塞',
            prompt: 'p2',
            workdir: '/work/alice/q2',
            column: 'running',
            spawn: {}
        })
        h.service.onTaskChanged(taskRecovered)
        h.service.onTaskChanged(taskStillBlocked)
        h.service.onTaskChanged(h.store.tasks.move(taskRecovered.id, 'default', 'blocked')!)
        h.service.onTaskChanged(h.store.tasks.move(taskStillBlocked.id, 'default', 'blocked')!)

        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages.length).toBe(0)
        expect(h.store.weixin.countPendingAlerts(binding.id)).toBe(2)

        // First task recovers before user wakes the bot.
        h.store.tasks.move(taskRecovered.id, 'default', 'running')

        await h.service.handleInboundMessage(binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-wake-quiet',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '/status' } }]
        })

        expect(h.store.weixin.countPendingAlerts(binding.id)).toBe(0)
        const catchup = h.sentMessages.find((m) => m.text.includes('离线期间有 1 条未读异常'))
        expect(catchup).toBeDefined()
        expect(catchup!.text).toContain('静默期间仍阻塞')
        expect(catchup!.text).not.toContain('静默期间已恢复')

        // If all pending offline alerts have recovered, catch-up sends no alert message at all.
        h.store.tasks.move(taskStillBlocked.id, 'default', 'running')
        h.store.weixin.enqueuePendingAlert(binding.id, {
            dedupeKey: `task:${taskStillBlocked.id}:blocked`,
            title: '[阻塞] 静默期间仍阻塞',
            body: 'old error'
        }, quietNow)
        expect(h.store.weixin.countPendingAlerts(binding.id)).toBe(1)

        const beforeCount = h.sentMessages.length
        await h.service.handleInboundMessage(binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-wake-2',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '/help' } }]
        })
        expect(h.store.weixin.countPendingAlerts(binding.id)).toBe(0)
        const newMessages = h.sentMessages.slice(beforeCount)
        expect(newMessages.some((m) => m.text.includes('离线期间'))).toBe(false)
    })

    it('persists active assistant turns across hub restarts, delivers live post-restart replies, and avoids partial output', async () => {
        let nowMs = Date.UTC(2026, 11, 25, 6, 30, 0)
        const h = setupHarness({ now: () => nowMs, turnTimeoutMs: 5 * 60_000 })
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot-restart-live@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-restart-live',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })

        await h.service.handleInboundMessage(binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-deploy',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '部署并重启 dugong-local-hub' } }]
        })
        expect(h.store.weixin.getActiveTurn(h.assistantSession.id)).not.toBeNull()

        // Assistant writes an intermediate progress message (no ready event yet) right before hub stops.
        h.store.messages.addMessage(h.assistantSession.id, {
            role: 'agent',
            content: { type: 'codex', data: { type: 'message', message: '正在执行部署重启，请稍候…' } }
        })

        // Simulate hub restart: old service stops (must NOT delete SQLite turn), new service boots.
        await h.service.stop()
        expect(h.store.weixin.getActiveTurn(h.assistantSession.id)).not.toBeNull()

        nowMs += 5_000
        const restarted = h.createService({ now: () => nowMs, turnTimeoutMs: 5 * 60_000 })
        restarted.start()
        await new Promise((r) => setTimeout(r, 25))

        // Half-written turn without ready must NOT be delivered prematurely.
        expect(h.sentMessages.length).toBe(0)
        expect(h.store.weixin.getActiveTurn(h.assistantSession.id)).not.toBeNull()

        // Assistant completes the turn after hub comes back up and emits live ready.
        h.store.messages.addMessage(h.assistantSession.id, {
            role: 'agent',
            content: { type: 'codex', data: { type: 'message', message: 'dugong-local-hub 重启完成，所有检查通过。' } }
        })
        const readyMsg = h.store.messages.addMessage(h.assistantSession.id, {
            role: 'agent',
            content: { type: 'event', data: { type: 'ready' } }
        })
        h.emitToSubscribers({
            type: 'message-received',
            sessionId: h.assistantSession.id,
            namespace: 'default',
            message: {
                id: readyMsg.id,
                seq: readyMsg.seq,
                localId: null,
                content: readyMsg.content,
                createdAt: readyMsg.createdAt
            }
        })
        await new Promise((r) => setTimeout(r, 30))

        expect(h.sentMessages.length).toBe(1)
        expect(h.sentMessages[0].text).toContain('正在执行部署重启，请稍候…')
        expect(h.sentMessages[0].text).toContain('dugong-local-hub 重启完成，所有检查通过。')
        expect(h.sentMessages[0].contextToken).toBe('ctx-deploy')
        expect(h.store.weixin.getActiveTurn(h.assistantSession.id)).toBeNull()

        // Duplicate ready frame or another restart must never re-send the turn.
        h.emitToSubscribers({
            type: 'message-received',
            sessionId: h.assistantSession.id,
            namespace: 'default',
            message: {
                id: readyMsg.id,
                seq: readyMsg.seq,
                localId: null,
                content: readyMsg.content,
                createdAt: readyMsg.createdAt
            }
        })
        await restarted.stop()
        const restartedAgain = h.createService({ now: () => nowMs + 1000, turnTimeoutMs: 5 * 60_000 })
        restartedAgain.start()
        await new Promise((r) => setTimeout(r, 25))
        expect(h.sentMessages.length).toBe(1)
    })

    it('delivers completed turn on startup recovery when ready happened during restart, respects thinking guard and TTL', async () => {
        let nowMs = Date.UTC(2026, 11, 25, 6, 40, 0)
        const h = setupHarness({ now: () => nowMs, turnTimeoutMs: 60_000 })
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot-restart-catchup@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-restart-catchup',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })

        await h.service.handleInboundMessage(binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-missed-ready',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '检查部署状态' } }]
        })
        await h.service.stop()

        // Assistant finished and persisted reply + ready while hub was restarting.
        h.store.messages.addMessage(h.assistantSession.id, {
            role: 'agent',
            content: { type: 'codex', data: { type: 'message', message: '服务已在线，延迟正常。' } }
        })
        h.store.messages.addMessage(h.assistantSession.id, {
            role: 'agent',
            content: { type: 'event', data: { type: 'ready' } }
        })

        // If session is still marked thinking, startup recovery must hold off and wait for live ready.
        h.assistantSession.thinking = true
        const thinkingBoot = h.createService({ now: () => nowMs + 2_000, turnTimeoutMs: 60_000 })
        thinkingBoot.start()
        await new Promise((r) => setTimeout(r, 25))
        expect(h.sentMessages.length).toBe(0)
        expect(h.store.weixin.getActiveTurn(h.assistantSession.id)).not.toBeNull()
        await thinkingBoot.stop()

        // Once session is not thinking, startup recovery delivers the missed terminal reply once and cleans up.
        h.assistantSession.thinking = false
        const recoveredBoot = h.createService({ now: () => nowMs + 4_000, turnTimeoutMs: 60_000 })
        recoveredBoot.start()
        await new Promise((r) => setTimeout(r, 30))
        expect(h.sentMessages.length).toBe(1)
        expect(h.sentMessages[0].text).toBe('服务已在线，延迟正常。')
        expect(h.sentMessages[0].contextToken).toBe('ctx-missed-ready')
        expect(h.store.weixin.getActiveTurn(h.assistantSession.id)).toBeNull()
        await recoveredBoot.stop()

        // Second restart must be strictly idempotent (no duplicate send).
        const thirdBoot = h.createService({ now: () => nowMs + 6_000, turnTimeoutMs: 60_000 })
        thirdBoot.start()
        await new Promise((r) => setTimeout(r, 25))
        expect(h.sentMessages.length).toBe(1)
        await thirdBoot.stop()

        // Expired persisted turn past TTL is pruned without delivery.
        h.store.weixin.upsertActiveTurn({
            sessionId: h.assistantSession.id,
            bindingId: binding.id,
            afterSeq: 0,
            createdAt: nowMs
        })
        const expiredBoot = h.createService({ now: () => nowMs + 120_000, turnTimeoutMs: 60_000 })
        expiredBoot.start()
        await new Promise((r) => setTimeout(r, 25))
        expect(h.sentMessages.length).toBe(1)
        expect(h.store.weixin.getActiveTurn(h.assistantSession.id)).toBeNull()
    })

    it('sends review alerts for no-handoff, PR-linked, all-green handoff, and issue handoff tasks with round-safe dedupe', async () => {
        const fixedNow = Date.UTC(2026, 11, 25, 6, 0, 0) // 14:00 Asia/Shanghai
        const h = setupHarness({ now: () => fixedNow })
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot-review@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-review-test',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })
        h.store.weixin.recordInbound(binding.id, 'ctx-review', fixedNow)

        // By default `review` is disabled -> no alert.
        const defaultTask = h.store.tasks.create({
            namespace: 'default',
            title: '默认不推审阅',
            prompt: 'p0',
            workdir: '/work/alice/r0',
            column: 'running',
            spawn: {}
        })
        h.service.onTaskChanged(defaultTask)
        h.service.onTaskChanged(h.store.tasks.move(defaultTask.id, 'default', 'review')!)
        await new Promise((r) => setTimeout(r, 35))
        expect(h.sentMessages.length).toBe(0)

        // Enable `review` alert type.
        h.store.weixin.updateConfig('default', h.alice.id, {
            alertTypes: ['blocked', 'permission', 'question', 'review', 'quota']
        })

        // 1) No handoff, no PR -> concise default review summary.
        const plainTask = h.store.tasks.create({
            namespace: 'default',
            title: '普通修复任务',
            prompt: 'p1',
            workdir: '/work/alice/r1',
            column: 'running',
            spawn: {}
        })
        const run1 = h.store.tasks.startRun({ taskId: plainTask.id, namespace: 'default', origin: 'user' })
        expect(run1.outcome).toBe('started')
        h.service.onTaskChanged(h.store.tasks.get(plainTask.id)!)
        if (run1.outcome === 'started') {
            h.store.tasks.finishRun(run1.run.id, { status: 'succeeded', column: 'review' })
        }
        const plainReview = h.store.tasks.get(plainTask.id)!
        h.service.onTaskChanged(plainReview)
        await new Promise((r) => setTimeout(r, 35))

        expect(h.sentMessages.length).toBe(1)
        expect(h.sentMessages[0].text).toContain('【dugong 待审阅提醒】')
        expect(h.sentMessages[0].text).toContain('[待审阅] 普通修复任务')
        expect(h.sentMessages[0].text).toContain('任务已完成，进入待审阅')

        // Same run toggling review -> running -> review within cooldown is deduped (no spam).
        h.service.onTaskChanged(h.store.tasks.move(plainTask.id, 'default', 'running')!)
        h.service.onTaskChanged(h.store.tasks.move(plainTask.id, 'default', 'review')!)
        await new Promise((r) => setTimeout(r, 35))
        expect(h.sentMessages.length).toBe(1)

        // Round 2 on the same no-handoff task with a new run ID must still notify despite 15m cooldown.
        const run2 = h.store.tasks.startRun({ taskId: plainTask.id, namespace: 'default', origin: 'followup' })
        expect(run2.outcome).toBe('started')
        h.service.onTaskChanged(h.store.tasks.get(plainTask.id)!)
        const pr: TaskPullRequest = {
            url: 'https://github.com/ykz9527/dugong/pull/128',
            number: 128,
            state: 'open',
            title: '修复微信通知体验',
            headBranch: 'fix/weixin',
            baseBranch: 'main',
            isDraft: false,
            mergeable: true,
            checks: 'passing',
            checkedAt: fixedNow
        }
        h.store.tasks.setPullRequest(plainTask.id, 'default', pr)
        if (run2.outcome === 'started') {
            h.store.tasks.finishRun(run2.run.id, { status: 'succeeded', column: 'review' })
        }
        h.service.onTaskChanged(h.store.tasks.get(plainTask.id)!)
        await new Promise((r) => setTimeout(r, 35))

        expect(h.sentMessages.length).toBe(2)
        expect(h.sentMessages[1].text).toContain('[待审阅] 普通修复任务')
        expect(h.sentMessages[1].text).toContain('PR #128')
        expect(h.sentMessages[1].text).toContain('修复微信通知体验')

        // 2) All-green handoff -> notifies with handoff summary and pass check count.
        const greenTask = h.store.tasks.create({
            namespace: 'default',
            title: '全绿交付单任务',
            prompt: 'p2',
            workdir: '/work/alice/r2',
            column: 'running',
            spawn: {}
        })
        h.service.onTaskChanged(greenTask)
        h.store.taskHandoffs.create({
            taskId: greenTask.id,
            changes: ['补齐单测与状态复核'],
            checks: [
                { text: 'bun typecheck', status: 'pass' },
                { text: 'bun run test', status: 'pass' }
            ],
            evidence: []
        })
        h.service.onTaskChanged(h.store.tasks.move(greenTask.id, 'default', 'review')!)
        await new Promise((r) => setTimeout(r, 35))

        expect(h.sentMessages.length).toBe(3)
        expect(h.sentMessages[2].text).toContain('[待审阅] 全绿交付单任务')
        expect(h.sentMessages[2].text).toContain('2 项核验通过')
        expect(h.sentMessages[2].text).toContain('补齐单测与状态复核')

        // 3) Handoff with fail/question checks -> prioritizes anomaly/question summary.
        const issueTask = h.store.tasks.create({
            namespace: 'default',
            title: '异常交付单任务',
            prompt: 'p3',
            workdir: '/work/alice/r3',
            column: 'running',
            spawn: {}
        })
        h.service.onTaskChanged(issueTask)
        h.store.taskHandoffs.create({
            taskId: issueTask.id,
            changes: ['调整超时策略'],
            checks: [
                { text: '单测通过', status: 'pass' },
                { text: 'E2E 回归', status: 'fail' },
                { text: '是否开启默认重试', status: 'question' }
            ],
            evidence: []
        })
        h.service.onTaskChanged(h.store.tasks.move(issueTask.id, 'default', 'review')!)
        await new Promise((r) => setTimeout(r, 35))

        expect(h.sentMessages.length).toBe(4)
        expect(h.sentMessages[3].text).toContain('[待审阅] 异常交付单任务')
        expect(h.sentMessages[3].text).toContain('失败：E2E 回归')
        expect(h.sentMessages[3].text).toContain('待决：是否开启默认重试')

        // 4) Other user's task (Bob) must never alert Alice.
        const bobTask = h.store.tasks.create({
            namespace: 'default',
            title: 'Bob 专属任务',
            prompt: 'p4',
            workdir: '/work/bob/app',
            column: 'running',
            spawn: {}
        })
        h.service.onTaskChanged(bobTask)
        h.service.onTaskChanged(h.store.tasks.move(bobTask.id, 'default', 'review')!)
        await new Promise((r) => setTimeout(r, 35))
        expect(h.sentMessages.length).toBe(4)
    })

    it('extends active turn timeout while session is still thinking and sends notice instead of silent drop on hard expiry', async () => {
        let nowMs = Date.UTC(2026, 11, 25, 7, 30, 0)
        const h = setupHarness({ now: () => nowMs, turnTimeoutMs: 40 })
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot-timeout@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-timeout-test',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })

        // 1) Session stays thinking past initial timeout -> extended rather than dropped, then delivers reply on ready.
        h.assistantSession.thinking = true
        await h.service.handleInboundMessage(binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-long-turn',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '做一次深入排查' } }]
        })

        nowMs += 45
        await new Promise((r) => setTimeout(r, 55))
        expect(h.store.weixin.getActiveTurn(h.assistantSession.id)).not.toBeNull()
        expect(h.sentMessages.length).toBe(0)

        h.assistantSession.thinking = false
        h.store.messages.addMessage(h.assistantSession.id, {
            role: 'agent',
            content: { type: 'codex', data: { type: 'message', message: '深度排查已完成。' } }
        })
        const readyMsg = h.store.messages.addMessage(h.assistantSession.id, {
            role: 'agent',
            content: { type: 'event', data: { type: 'ready' } }
        })
        h.service.handleSyncEvent({
            type: 'message-received',
            sessionId: h.assistantSession.id,
            namespace: 'default',
            message: {
                id: readyMsg.id,
                seq: readyMsg.seq,
                localId: null,
                content: readyMsg.content,
                createdAt: readyMsg.createdAt
            }
        })
        await new Promise((r) => setTimeout(r, 30))
        expect(h.sentMessages.length).toBe(1)
        expect(h.sentMessages[0].text).toBe('深度排查已完成。')

        // 2) Idle session that truly exceeds timeout -> cleans up active turn and notifies Weixin user.
        h.assistantSession.thinking = false
        await h.service.handleInboundMessage(binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-expired-turn',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '不会回复的测试' } }]
        })
        nowMs += 100
        await new Promise((r) => setTimeout(r, 60))
        expect(h.store.weixin.getActiveTurn(h.assistantSession.id)).toBeNull()
        expect(h.sentMessages.length).toBe(2)
        expect(h.sentMessages[1].text).toContain('已超过微信等待时长')
    })

    it('ignores superseded handoffs in review alerts and prunes stale offline alerts once superseded', async () => {
        const fixedNow = Date.UTC(2026, 11, 25, 6, 0, 0)
        const h = setupHarness({ now: () => fixedNow })
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot-sup@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-sup-test',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })
        h.store.weixin.updateConfig('default', h.alice.id, {
            alertTypes: ['blocked', 'permission', 'question', 'review', 'quota']
        })
        h.store.weixin.recordInbound(binding.id, 'ctx-sup', fixedNow)

        // 1. Live review alert after v1 is superseded must NOT show stale v1 checks/changes.
        const task = h.store.tasks.create({
            namespace: 'default',
            title: 'PPT 制作任务',
            prompt: '制作母库',
            workdir: '/work/alice/ppt',
            column: 'running',
            spawn: { flavor: 'claude', kind: 'conversation' }
        })
        h.service.onTaskChanged(task)
        const v1 = h.store.taskHandoffs.create({
            taskId: task.id,
            changes: ['旧版 V1 母库'],
            checks: [{ text: '旧版比选 A 还是 B？', status: 'question' }],
            evidence: []
        })
        h.store.taskHandoffs.supersedePending(task.id)
        h.service.onTaskChanged(h.store.tasks.move(task.id, 'default', 'review')!)
        await new Promise((r) => setTimeout(r, 35))

        expect(h.sentMessages.length).toBe(1)
        expect(h.sentMessages[0].text).toContain('[待审阅] PPT 制作任务')
        expect(h.sentMessages[0].text).toContain('任务已完成，进入待审阅')
        expect(h.sentMessages[0].text).not.toContain('旧版比选 A 还是 B')
        expect(h.sentMessages[0].text).not.toContain('旧版 V1 母库')
        expect(h.store.taskHandoffs.get(v1.id)?.decision).toBe('superseded')

        // 2. Offline pending alert queued for a specific handoff is pruned once that handoff is superseded.
        const task2 = h.store.tasks.create({
            namespace: 'default',
            title: '离线待审任务',
            prompt: 'p2',
            workdir: '/work/alice/ppt2',
            column: 'review',
            spawn: { flavor: 'claude', kind: 'conversation' }
        })
        const v1Offline = h.store.taskHandoffs.create({
            taskId: task2.id,
            changes: ['离线旧版'],
            checks: [{ text: '离线旧问项？', status: 'question' }],
            evidence: []
        })
        h.store.weixin.enqueuePendingAlert(binding.id, {
            dedupeKey: `task:${task2.id}:review:${v1Offline.id}`,
            title: `[待审阅] ${task2.title}`,
            body: '待决：离线旧问项？'
        }, fixedNow)

        h.store.taskHandoffs.supersedePending(task2.id)

        // Inbound message flushes offline pending alerts; the superseded handoff alert must be discarded.
        await h.service.handleInboundMessage(binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-sup-2',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '/status' } }]
        })
        expect(h.store.weixin.listPendingAlerts(binding.id)).toEqual([])
        expect(h.sentMessages.some((m) => m.text.includes('离线旧问项'))).toBe(false)
    })

    it('suppresses quota alerts when sign-in is muted or web UI is active', async () => {
        const fixedNow = Date.UTC(2026, 11, 25, 6, 0, 0) // 14:00 Asia/Shanghai
        const mutedSet = new Set<string>(['m1:claude'])
        const visibility = new VisibilityTracker()
        visibility.registerConnection('conn-1', 'default', 'visible')
        const h = setupHarness({
            now: () => fixedNow,
            visibilityTracker: visibility,
            isSignInMuted: (key) => mutedSet.has(key)
        })
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot-quota-guard@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-quota-guard',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })
        h.store.weixin.recordInbound(binding.id, 'ctx-guard', fixedNow)

        // 1) Muted sign-in never alerts even when web is hidden.
        visibility.setVisibility('conn-1', 'default', 'hidden')
        h.service.reportQuotaAlert('default', 'm1:claude:auth', 'Box · claude 登录失效', '请重新登录', 'm1:claude')
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages.length).toBe(0)
        expect(h.store.weixin.countPendingAlerts(binding.id)).toBe(0)

        // 2) Unmuted quota alert respects suppressWhenWebActive (urgent === false).
        visibility.setVisibility('conn-1', 'default', 'visible')
        h.service.reportQuotaAlert('default', 'm1:codex:auth', 'Box · codex 登录失效', '请重新登录', 'm1:codex')
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages.length).toBe(0)

        // 3) Once web becomes hidden, the unmuted quota alert delivers normally.
        visibility.setVisibility('conn-1', 'default', 'hidden')
        h.service.reportQuotaAlert('default', 'm1:codex:auth', 'Box · codex 登录失效', '请重新登录', 'm1:codex')
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages.length).toBe(1)
        expect(h.sentMessages[0].text).toContain('[配额] Box · codex 登录失效')
    })

    it('sends unauthenticated quota alert only once until account recovers to ok, then alerts again on next failure', async () => {
        let nowMs = Date.UTC(2026, 11, 25, 1, 0, 0) // 09:00 Asia/Shanghai (keeps +13h at 22:00, outside quiet hours)
        const h = setupHarness({ now: () => nowMs })
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot-auth-once@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-auth-once',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })
        h.store.weixin.recordInbound(binding.id, 'ctx-auth-once', nowMs)

        // First auth failure -> sends once.
        h.service.reportQuotaAlert('default', 'm1:claude:auth', 'Box · claude 登录失效', '请重新登录', 'm1:claude')
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages.length).toBe(1)

        // Repeated polls after 13 hours and even 10 days (with another alert triggering dedupe cleanup) -> still only 1 alert.
        nowMs += 13 * 60 * 60_000
        h.store.weixin.recordInbound(binding.id, 'ctx-auth-once-2', nowMs)
        h.service.reportQuotaAlert('default', 'm1:claude:auth', 'Box · claude 登录失效', '请重新登录', 'm1:claude')
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages.length).toBe(1)

        nowMs += 10 * 24 * 60 * 60_000
        h.store.weixin.recordInbound(binding.id, 'ctx-auth-once-3', nowMs)
        // Trigger dedupe cleanup via an unrelated alert record; :auth dedupe must survive.
        h.store.weixin.recordAlertSent(binding.id, 'task:other:blocked', nowMs)
        h.service.reportQuotaAlert('default', 'm1:claude:auth', 'Box · claude 登录失效', '请重新登录', 'm1:claude')
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages.length).toBe(1)

        // Account recovers to ok -> clears :auth dedupe.
        h.service.onQuotaAccountRecovered('default', 'm1:claude')
        expect(h.store.weixin.getLastAlertSentAt(binding.id, 'quota:m1:claude:auth')).toBeNull()

        // Subsequent auth failure -> sends 2nd alert.
        h.service.reportQuotaAlert('default', 'm1:claude:auth', 'Box · claude 登录失效', '再次失效', 'm1:claude')
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages.length).toBe(2)
        expect(h.sentMessages[1].text).toContain('再次失效')
    })

    it('discards queued and offline pending quota alerts once muted or recovered', async () => {
        const quietNow = Date.UTC(2026, 11, 25, 16, 0, 0) // 00:00 Asia/Shanghai (inside quiet hours)
        const mutedSet = new Set<string>()
        const h = setupHarness({
            now: () => quietNow,
            isSignInMuted: (key) => mutedSet.has(key)
        })
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot-quota-pending@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-quota-pending',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })
        h.store.weixin.recordInbound(binding.id, 'ctx-pending', quietNow)

        // 1) Alert buffered in memory, then muted before aggregation timer fires -> dropped without queueing.
        h.service.reportQuotaAlert('default', 'm1:agy:auth', 'Box · agy 登录失效', '未登录', 'm1:agy')
        mutedSet.add('m1:agy')
        h.service.onSignInsMuted('default', ['m1:agy'])
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages.length).toBe(0)
        expect(h.store.weixin.countPendingAlerts(binding.id)).toBe(0)

        // 2) Two alerts enter offline pending queue during quiet hours.
        h.service.reportQuotaAlert('default', 'm1:claude:auth', 'Box · claude 登录失效', '需要登录', 'm1:claude')
        h.service.reportQuotaAlert('default', 'm1:codex:auth', 'Box · codex 登录失效', '需要登录', 'm1:codex')
        await new Promise((r) => setTimeout(r, 40))
        expect(h.store.weixin.countPendingAlerts(binding.id)).toBe(2)

        // 3) Muting m1:claude via PUT hook purges its pending alert immediately.
        mutedSet.add('m1:claude')
        h.service.onSignInsMuted('default', ['m1:claude'])
        expect(h.store.weixin.listPendingAlerts(binding.id).map((item) => item.dedupeKey)).toEqual(['quota:m1:codex:auth'])

        // 4) Even if m1:codex is muted without calling onSignInsMuted, catch-up flush drops it via isAlertTargetStillActive.
        mutedSet.add('m1:codex')
        await h.service.handleInboundMessage(binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-wake-quota',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '/status' } }]
        })
        expect(h.store.weixin.countPendingAlerts(binding.id)).toBe(0)
        expect(h.sentMessages.some((m) => m.text.includes('登录失效'))).toBe(false)
    })

    it('formats coded task errors in blocked alerts and /status without leaking hapi:/dugong: prefixes', async () => {
        const fixedNow = Date.UTC(2026, 11, 25, 6, 0, 0) // 14:00 Asia/Shanghai
        const h = setupHarness({ now: () => fixedNow })
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot-err-fmt@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-err-fmt',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })
        h.store.weixin.recordInbound(binding.id, 'ctx-err-fmt', fixedNow)

        const makeBlockedTask = (title: string, error: string | null, status: 'orphaned' | 'failed' = 'failed') => {
            const task = h.store.tasks.create({
                namespace: 'default',
                title,
                prompt: 'fix',
                workdir: '/work/alice/app',
                column: 'ready',
                spawn: {}
            })
            const run = h.store.tasks.startRun({ taskId: task.id, namespace: 'default', origin: 'user' })
            if (run.outcome !== 'started') throw new Error('run not started')
            h.service.onTaskChanged(h.store.tasks.get(task.id)!)
            const settled = h.store.tasks.finishRun(run.run.id, { status, column: 'blocked', error })
            if (settled.outcome !== 'finished' || !settled.task) throw new Error('run not finished')
            h.service.onTaskChanged(settled.task)
            return settled.task
        }

        makeBlockedTask('服务重启中断卡', encodeTaskError('run.interrupted'), 'orphaned')
        makeBlockedTask('旧前缀指令未达卡', 'hapi:run.promptUndelivered|socket hung up', 'failed')
        makeBlockedTask('原始报错卡', 'protected branch hook declined', 'failed')
        makeBlockedTask('无详情状态卡', null, 'orphaned')

        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages.length).toBe(1)
        const alertText = h.sentMessages[0].text
        expect(alertText).toContain(formatTaskErrorText(encodeTaskError('run.interrupted'), 'zh-CN')!)
        expect(alertText).toContain(formatTaskErrorText('hapi:run.promptUndelivered|socket hung up', 'zh-CN')!)
        expect(alertText).toContain('protected branch hook declined')
        expect(alertText).toContain('最近运行状态：被中断')
        expect(alertText).not.toContain('hapi:')
        expect(alertText).not.toContain('dugong:')

        await h.service.handleInboundMessage(binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-err-status',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '/status' } }]
        })
        const statusText = h.sentMessages.at(-1)?.text ?? ''
        expect(statusText).toContain('阻塞任务：')
        expect(statusText).toContain(formatTaskErrorText(encodeTaskError('run.interrupted'), 'zh-CN')!)
        expect(statusText).toContain(formatTaskErrorText('hapi:run.promptUndelivered|socket hung up', 'zh-CN')!)
        expect(statusText).toContain('protected branch hook declined')
        expect(statusText).not.toContain('hapi:')
        expect(statusText).not.toContain('dugong:')
    })

    it('delivers goal alerts with (goalId, kind, key) dedupe, web-active/quiet-hours/daily-cap guardrails, and stale pruning', async () => {
        let nowMs = Date.UTC(2026, 11, 25, 6, 0, 0) // 14:00 Asia/Shanghai (daytime)
        const visibility = new VisibilityTracker()
        visibility.registerConnection('conn-goal', 'default', 'visible')
        const h = setupHarness({
            now: () => nowMs,
            visibilityTracker: visibility
        })
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot-goal-alerts@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-goal-alerts',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })
        h.store.weixin.recordInbound(binding.id, 'ctx-goal-1', nowMs)

        const leadFlavor = GOAL_LEAD_FLAVORS[0]
        const leadTask = h.store.tasks.create({
            namespace: 'default',
            title: '重构任务编排',
            prompt: 'align goal',
            workdir: '/workspace/demo-app',
            column: 'ready',
            spawn: { flavor: leadFlavor }
        })
        const leadSessionRow = h.store.sessions.getOrCreateSession('tag-goal-lead', {
            path: '/workspace/demo-app',
            host: 'demo-box',
            flavor: leadFlavor
        }, null, 'default')
        const leadRun = h.store.tasks.startRun({ taskId: leadTask.id, namespace: 'default', origin: 'user' })
        if (leadRun.outcome !== 'started') throw new Error('lead run not started')
        h.store.tasks.attachRunSession(leadRun.run.id, leadSessionRow.id)
        const leadSession: Session = {
            id: leadSessionRow.id,
            namespace: 'default',
            seq: 1,
            createdAt: nowMs,
            updatedAt: nowMs,
            active: true,
            activeAt: nowMs,
            metadata: { path: '/workspace/demo-app', host: 'demo-box', flavor: leadFlavor },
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
        h.sessions.set(leadSession.id, leadSession)

        const goal = h.store.taskGoals.create({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            title: '重构任务编排',
            machineId: 'm-1',
            workdir: '/workspace/demo-app',
            isolation: 'worktree',
            spawn: { flavor: leadFlavor },
            leadTaskId: leadTask.id
        })
        h.store.taskGoals.setBrief(goal.id, {
            goal: '实现目标有状态化',
            accept: '单测与验证全绿',
            dont: '不改侧栏壳层'
        })

        // 1. Non-urgent goal alert respects suppressWhenWebActive while web is visible.
        h.service.reportGoalAlert({
            goal: h.store.taskGoals.get(goal.id)!,
            kind: 'brief_draft',
            key: 'v1',
            title: '目标说明写好了',
            body: '「重构任务编排」的说明等你确认。',
            urgent: false
        })
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages.length).toBe(0)

        // 2. Once web is hidden, alert delivers and deduplicates repeated (goalId, kind, key).
        visibility.setVisibility('conn-goal', 'default', 'hidden')
        h.service.reportGoalAlert({
            goal: h.store.taskGoals.get(goal.id)!,
            kind: 'brief_draft',
            key: 'v1',
            title: '目标说明写好了',
            body: '「重构任务编排」的说明等你确认。',
            urgent: false
        })
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages.length).toBe(1)
        expect(h.sentMessages[0].text).toContain('【dugong 目标提醒】')
        expect(h.sentMessages[0].text).toContain('[目标] 目标说明写好了')

        // Duplicate within cooldown is ignored.
        h.service.reportGoalAlert({
            goal: h.store.taskGoals.get(goal.id)!,
            kind: 'brief_draft',
            key: 'v1',
            title: '目标说明写好了',
            body: '「重构任务编排」的说明等你确认。',
            urgent: false
        })
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages.length).toBe(1)

        // 3. Pre-send freshness check: if owner confirms brief before buffer flushes, stale alert is discarded.
        h.service.reportGoalAlert({
            goal: h.store.taskGoals.get(goal.id)!,
            kind: 'brief_draft',
            key: 'v2',
            title: '目标说明写好了',
            body: '「重构任务编排」的说明等你确认。',
            urgent: false
        })
        h.store.taskGoals.confirmBrief(goal.id, 2)
        h.store.taskGoals.transition(goal.id, ['aligning'], 'active')
        h.service.onGoalChanged(h.store.taskGoals.get(goal.id)!)
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages.length).toBe(1)
        expect(h.store.weixin.getLastAlertSentAt(binding.id, `goal:${goal.id}:brief_draft:v2`)).toBeNull()

        // 4. Lead permission alert includes actionable #N tag when session request is active.
        leadSession.agentState = {
            controlledByUser: false,
            requests: { 'req-1': { tool: 'Bash', arguments: { command: 'bun run test' } } }
        }
        // Align Alice's paths so collectPendingRefs recognizes leadSession ownership.
        h.store.workspaceUsers.update(h.alice.id, 'default', { paths: ['/work/alice', '/workspace/demo-app'] })
        h.service.reportGoalAlert({
            goal: h.store.taskGoals.get(goal.id)!,
            kind: 'lead_permission',
            key: 'req-1',
            title: '目标主对话待审批',
            body: '「重构任务编排」：Bash: bun run test',
            urgent: false
        })
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages.length).toBe(2)
        expect(h.sentMessages[1].text).toContain('[目标] 目标主对话待审批 #1')
        leadSession.agentState = { controlledByUser: false, requests: {} }

        // 5. Quiet hours queue offline pending alert; finishing goal to done prunes it before catch-up flush.
        nowMs = Date.UTC(2026, 11, 25, 16, 0, 0) // 00:00 Asia/Shanghai (inside quiet hours)
        h.store.weixin.recordInbound(binding.id, 'ctx-goal-quiet', nowMs)
        const ask = h.store.taskGoals.addAsk(goal.id, {
            kind: 'ask',
            title: '是否合并 PR',
            detail: 'CI 已绿'
        })
        h.service.reportGoalAlert({
            goal: h.store.taskGoals.get(goal.id)!,
            kind: 'ask',
            key: ask.id,
            title: ask.title,
            body: '「重构任务编排」：CI 已绿',
            urgent: false
        })
        await new Promise((r) => setTimeout(r, 40))
        expect(h.store.weixin.countPendingAlerts(binding.id)).toBe(1)

        h.store.taskGoals.transition(goal.id, ['active'], 'done')
        h.store.taskGoals.resolveAllAsks(goal.id)
        h.service.onGoalChanged(h.store.taskGoals.get(goal.id)!)
        expect(h.store.weixin.countPendingAlerts(binding.id)).toBe(0)
    })

    it('reports live attention and working goals in /status while ignoring done goals', async () => {
        const fixedNow = Date.UTC(2026, 11, 25, 6, 0, 0)
        const h = setupHarness({ now: () => fixedNow })
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot-goal-status@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-goal-status',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })
        h.store.weixin.recordInbound(binding.id, 'ctx-goal-status', fixedNow)

        const leadFlavor = GOAL_LEAD_FLAVORS[0]
        const createGoalWithLead = (title: string, leadColumn: 'ready' | 'running' | 'done') => {
            const lead = h.store.tasks.create({
                namespace: 'default',
                title,
                prompt: 'lead',
                workdir: '/workspace/demo-app',
                column: leadColumn,
                spawn: { flavor: leadFlavor }
            })
            return h.store.taskGoals.create({
                namespace: 'default',
                workspaceUserId: h.alice.id,
                title,
                machineId: 'm-1',
                workdir: '/workspace/demo-app',
                isolation: 'worktree',
                spawn: { flavor: leadFlavor },
                leadTaskId: lead.id
            })
        }

        // 1) Waiting goal (aligning with draft brief ready to confirm).
        const waitingGoal = createGoalWithLead('发布新版本', 'ready')
        h.store.taskGoals.setBrief(waitingGoal.id, { goal: 'g', accept: 'a', dont: 'd' })

        // 2) Working goal (confirmed active with running lead).
        const workingGoal = createGoalWithLead('性能优化', 'running')
        h.store.taskGoals.setBrief(workingGoal.id, { goal: 'g', accept: 'a', dont: 'd' })
        h.store.taskGoals.confirmBrief(workingGoal.id, 2)
        h.store.taskGoals.transition(workingGoal.id, ['aligning'], 'active')

        // 3) Done goal (excluded from live status summary).
        const doneGoal = createGoalWithLead('历史目标', 'done')
        h.store.taskGoals.transition(doneGoal.id, ['aligning'], 'done')

        await h.service.handleInboundMessage(binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-goal-status-2',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '/status' } }]
        })

        const statusText = h.sentMessages.at(-1)?.text ?? ''
        expect(statusText).toContain('目标：1 个待你确认 · 1 个推进中')
        expect(statusText).toContain('待介入目标：')
        expect(statusText).toContain('发布新版本（说明待确认）')
        expect(statusText).not.toContain('历史目标')
    })

    it('delivers proactive proposal alerts with dedupe, mute, quiet hours, web-active suppression, daily cap, and pre-send stale skip', async () => {
        let nowMs = Date.UTC(2026, 11, 25, 6, 0, 0) // 14:00 Asia/Shanghai
        const visibility = new VisibilityTracker()
        visibility.registerConnection('conn-prop', 'default', 'visible')
        const h = setupHarness({
            now: () => nowMs,
            visibilityTracker: visibility
        })
        const binding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot-prop-alerts@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-prop-alerts',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })
        h.store.weixin.recordInbound(binding.id, 'ctx-prop-1', nowMs)

        const createOpenProposal = (title: string, dedupeKey: string, severity: 'attention' | 'urgent' = 'attention') =>
            h.store.assistantProposals.create({
                namespace: 'default',
                workspaceUserId: h.alice.id,
                kind: 'batch_merge',
                severity,
                title,
                summary: `${title} 摘要`,
                rationale: 'CI 全部通过',
                action: { type: 'batch_merge', taskIds: ['task-a', 'task-b'], deploy: true },
                dedupeKey,
                now: nowMs
            }).proposal

        // 1) Web active suppresses proposal alert.
        const p1 = createOpenProposal('合并 2 个绿灯 PR', 'merge:1', 'urgent')
        h.service.reportProposalAlert(p1)
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages).toHaveLength(0)

        // 2) Web hidden -> delivers once with title, summary, impact scope, #1 and shortcut hint; dedupes by proposal.id.
        visibility.setVisibility('conn-prop', 'default', 'hidden')
        h.service.reportProposalAlert(p1)
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages).toHaveLength(1)
        const alertText = h.sentMessages[0].text
        expect(alertText).toContain('【dugong 副主厨建议】')
        expect(alertText).toContain('[副主厨建议·紧急] 合并 2 个绿灯 PR（提案 #1）')
        expect(alertText).toContain('合并 2 个绿灯 PR 摘要')
        expect(alertText).toContain('影响范围：批量合并 2 个 PR 并触发部署检查')
        expect(alertText).toContain('批准提案 #1')
        expect(alertText).toContain('驳回提案 #1')

        // Same proposal.id never re-alerts.
        h.service.reportProposalAlert(p1)
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages).toHaveLength(1)

        // 3) Pre-send freshness check: if proposal is decided before buffer flushes, it is skipped cleanly.
        const p2 = createOpenProposal('修复卡死任务', 'stalled:2')
        h.service.reportProposalAlert(p2)
        h.store.assistantProposals.updateDecision(p2.id, 'default', 'rejected', { decisionNote: '已手动处理', now: nowMs })
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages).toHaveLength(1)
        expect(h.store.weixin.getLastAlertSentAt(binding.id, `proposal:${p2.id}`)).toBeNull()

        // 4) Temporary mute queues offline instead of pushing; approving it via Web prunes the stale offline alert.
        h.store.weixin.updateConfig('default', h.alice.id, { mutedUntil: nowMs + 60 * 60_000 })
        const p3 = createOpenProposal('固化纠偏规则', 'codify:3')
        h.service.reportProposalAlert(p3)
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages).toHaveLength(1)
        expect(h.store.weixin.countPendingAlerts(binding.id)).toBe(1)

        h.store.assistantProposals.updateDecision(p3.id, 'default', 'approved', { now: nowMs })
        h.emitSync({
            type: 'assistant-proposals-updated',
            namespace: 'default',
            workspaceUserId: h.alice.id,
            proposalId: p3.id
        })
        expect(h.store.weixin.countPendingAlerts(binding.id)).toBe(0)

        // 5) Daily proactive cap blocks immediate push and queues offline instead.
        h.store.weixin.updateConfig('default', h.alice.id, { mutedUntil: null, maxProactivePerDay: 1 })
        const p4 = createOpenProposal('发起目标', 'goal:4')
        h.service.reportProposalAlert(p4)
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages).toHaveLength(1) // Already hit daily cap of 1 from p1.
        expect(h.store.weixin.countPendingAlerts(binding.id)).toBe(1)

        // 6) Quiet hours also queue offline without pushing.
        h.store.weixin.updateConfig('default', h.alice.id, { maxProactivePerDay: 8 })
        nowMs = Date.UTC(2026, 11, 25, 16, 0, 0) // 00:00 Asia/Shanghai
        h.store.weixin.recordInbound(binding.id, 'ctx-prop-quiet', nowMs)
        const p5 = createOpenProposal('夜间巡检提案', 'night:5')
        h.service.reportProposalAlert(p5)
        await new Promise((r) => setTimeout(r, 40))
        expect(h.sentMessages.some((m) => m.text.includes('夜间巡检提案'))).toBe(false)
        expect(h.store.weixin.listPendingAlerts(binding.id).some((item) => item.dedupeKey === `proposal:${p5.id}`)).toBe(true)
    })

    it('handles /proposals, /pending, /status, 批准提案, 驳回提案, bare 批准/驳回 safety, and strict cross-user isolation', async () => {
        const fixedNow = Date.UTC(2026, 11, 25, 6, 0, 0)
        const approveCalls: Array<{ namespace: string; proposalId: string; callerId?: string }> = []
        const rejectCalls: Array<{ namespace: string; proposalId: string; note?: string; callerId?: string }> = []

        const h = setupHarness({ now: () => fixedNow })
        let failNextApprove = false
        const mockProactive = {
            approveProposal: async (namespace: string, proposalId: string, callerWorkspaceUserId?: string) => {
                approveCalls.push({ namespace, proposalId, callerId: callerWorkspaceUserId })
                const current = h.store.assistantProposals.get(proposalId, namespace)
                if (!current) return { ok: false as const, status: 404 as const, error: 'Proposal not found' }
                if (callerWorkspaceUserId && current.workspaceUserId !== callerWorkspaceUserId) {
                    return { ok: false as const, status: 403 as const, error: 'Access denied' }
                }
                const claimed = h.store.assistantProposals.updateDecision(proposalId, namespace, 'approved', { now: fixedNow })
                if (!claimed) return { ok: false as const, status: 409 as const, error: 'Proposal is no longer open', proposal: current }
                if (failNextApprove) {
                    failNextApprove = false
                    const res = { ok: false, summary: 'PR #12 有冲突无法合并', error: 'merge conflict' }
                    const finalRow = h.store.assistantProposals.markFailed(claimed.id, namespace, res, fixedNow)!
                    return { ok: true as const, proposal: finalRow, result: res }
                }
                const res = { ok: true, summary: '已合并 1 个 PR', details: ['修复认证：PR #88 已合并'] }
                const finalRow = h.store.assistantProposals.markExecuted(claimed.id, namespace, res, fixedNow)!
                return { ok: true as const, proposal: finalRow, result: res }
            },
            rejectProposal: (
                namespace: string,
                proposalId: string,
                options?: { note?: string; callerWorkspaceUserId?: string }
            ) => {
                rejectCalls.push({ namespace, proposalId, note: options?.note, callerId: options?.callerWorkspaceUserId })
                const current = h.store.assistantProposals.get(proposalId, namespace)
                if (!current) return { ok: false as const, status: 404 as const, error: 'Proposal not found' }
                if (options?.callerWorkspaceUserId && current.workspaceUserId !== options.callerWorkspaceUserId) {
                    return { ok: false as const, status: 403 as const, error: 'Access denied' }
                }
                const updated = h.store.assistantProposals.updateDecision(proposalId, namespace, 'rejected', {
                    decisionNote: options?.note ?? null,
                    now: fixedNow
                })
                if (!updated) return { ok: false as const, status: 409 as const, error: 'Proposal is no longer open', proposal: current }
                return { ok: true as const, proposal: updated }
            }
        } as unknown as ProactiveAssistantService

        const service = h.createService({ now: () => fixedNow, proactiveAssistant: mockProactive })
        const aliceBinding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            ilinkBotId: 'bot-alice-prop@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'tok-alice-prop',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })
        const bobBinding = h.store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: h.bob.id,
            ilinkBotId: 'bot-bob-prop@im.bot',
            ilinkUserId: 'bob_wx@im.wechat',
            botToken: 'tok-bob-prop',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })
        h.store.weixin.recordInbound(aliceBinding.id, 'ctx-alice', fixedNow)
        h.store.weixin.recordInbound(bobBinding.id, 'ctx-bob', fixedNow)

        const sendText = async (bindingId: string, fromUserId: string, text: string) => {
            await service.handleInboundMessage(bindingId, {
                from_user_id: fromUserId,
                message_type: IlinkMessageType.USER,
                context_token: `ctx-${bindingId}`,
                item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text } }]
            })
            return h.sentMessages.at(-1)?.text ?? ''
        }

        const p1 = h.store.assistantProposals.create({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            kind: 'batch_merge',
            severity: 'urgent',
            title: '合并绿灯 PR #88',
            summary: '自动审阅与 CI 均通过',
            rationale: '已通过全部检查',
            action: { type: 'batch_merge', taskIds: ['task-88'] },
            dedupeKey: 'merge:88',
            now: fixedNow
        }).proposal

        // 1) Cross-user isolation: Bob sees zero proposals and cannot approve/reject Alice's.
        const bobProposals = await sendText(bobBinding.id, 'bob_wx@im.wechat', '/proposals')
        expect(bobProposals).toContain('当前没有待处理的副主厨主动提案')
        const bobApprove = await sendText(bobBinding.id, 'bob_wx@im.wechat', '批准提案 #1')
        expect(bobApprove).toContain('当前没有待处理的副主厨主动提案')
        expect(approveCalls).toHaveLength(0)

        // 2) Bare 批准 with 1 open proposal & 0 pending permissions gives friendly guidance without executing or calling LLM.
        const bareHint = await sendText(aliceBinding.id, 'alice_wx@im.wechat', '批准')
        expect(bareHint).toContain('提案 #1「合并绿灯 PR #88」')
        expect(bareHint).toContain('批准提案')
        expect(approveCalls).toHaveLength(0)
        expect(h.assistantSends).toHaveLength(0)

        // 3) When a pending permission ALSO exists, /pending groups them distinctly and bare 批准 approves the permission without touching the proposal!
        h.assistantSession.agentState = {
            controlledByUser: false,
            requests: { 'req-perm-1': { tool: 'mcp__dugong__task_start', arguments: { taskId: 'task-1' } } }
        }
        const pendingText = await sendText(aliceBinding.id, 'alice_wx@im.wechat', '/pending')
        expect(pendingText).toContain('#1 [权限]')
        expect(pendingText).toContain('副主厨主动提案')
        expect(pendingText).toContain('提案 #1 [紧急] 合并绿灯 PR #88')

        const statusText = await sendText(aliceBinding.id, 'alice_wx@im.wechat', '/status')
        expect(statusText).toContain('主动提案：1')
        expect(statusText).toContain('合并绿灯 PR #88')

        await sendText(aliceBinding.id, 'alice_wx@im.wechat', '批准')
        expect(h.approvedPermissions).toEqual([{ sessionId: h.assistantSession.id, requestId: 'req-perm-1', decision: 'approved' }])
        expect(approveCalls).toHaveLength(0)
        expect(h.store.assistantProposals.get(p1.id, 'default')?.status).toBe('open')

        // 4) Single open proposal can omit #n on 批准提案 -> executes and replies structured summary + details.
        const approvedReply = await sendText(aliceBinding.id, 'alice_wx@im.wechat', '批准提案')
        expect(approveCalls).toEqual([{ namespace: 'default', proposalId: p1.id, callerId: h.alice.id }])
        expect(approvedReply).toContain('已批准并执行提案 #1「合并绿灯 PR #88」')
        expect(approvedReply).toContain('已合并 1 个 PR')
        expect(approvedReply).toContain('修复认证：PR #88 已合并')

        // 5) Two new proposals: /proposals lists #1 and #2, 驳回提案 #2 [reason] rejects #2 with note, 批准提案 #1 reports execution failure cleanly.
        const p2 = h.store.assistantProposals.create({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            kind: 'batch_merge',
            severity: 'urgent',
            title: '合并冲突 PR #12',
            summary: '待合并 PR #12',
            rationale: '已通过单测',
            action: { type: 'batch_merge', taskIds: ['task-12'] },
            dedupeKey: 'merge:12',
            now: fixedNow
        }).proposal
        const p3 = h.store.assistantProposals.create({
            namespace: 'default',
            workspaceUserId: h.alice.id,
            kind: 'gardener_fix',
            severity: 'attention',
            title: '清理过期测试',
            summary: '园丁发现 3 项测试债务',
            rationale: '周巡检发现',
            action: { type: 'gardener_fix', workdir: '/work/alice/app', title: '清理过期测试', prompt: 'clean' },
            dedupeKey: 'gardener:clean',
            now: fixedNow
        }).proposal

        const listReply = await sendText(aliceBinding.id, 'alice_wx@im.wechat', '提案')
        expect(listReply).toContain('提案 #1 [紧急] 合并冲突 PR #12')
        expect(listReply).toContain('提案 #2 清理过期测试')

        const rejectReply = await sendText(aliceBinding.id, 'alice_wx@im.wechat', '驳回提案 #2 本周先不动')
        expect(rejectCalls).toEqual([{ namespace: 'default', proposalId: p3.id, note: '本周先不动', callerId: h.alice.id }])
        expect(rejectReply).toContain('已驳回提案 #2「清理过期测试」（原因：本周先不动）')
        expect(h.store.assistantProposals.get(p3.id, 'default')?.status).toBe('rejected')
        expect(h.store.assistantProposals.get(p3.id, 'default')?.decisionNote).toBe('本周先不动')

        failNextApprove = true
        const failedReply = await sendText(aliceBinding.id, 'alice_wx@im.wechat', '批准提案 #1')
        expect(approveCalls.at(-1)).toEqual({ namespace: 'default', proposalId: p2.id, callerId: h.alice.id })
        expect(failedReply).toContain('提案 #1「合并冲突 PR #12」执行失败')
        expect(failedReply).toContain('PR #12 有冲突无法合并')
    })
})
