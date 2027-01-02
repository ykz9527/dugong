import { randomUUID } from 'node:crypto'
import type {
    QqOfficialChannelCredentials,
    QqOneBotChannelCredentials,
    StoredAssistantChannelBinding,
    StoredChannelCredentials
} from '../store'
import {
    BoundedDedupeSet,
    ChannelAuthError,
    createDefaultWebSocket,
    sleepAbortable,
    WS_READY_STATE_OPEN,
    type ChannelAdapter,
    type ChannelMonitorCallbacks,
    type ChannelReplyContext,
    type ChannelSendResult,
    type ChannelVerifyResult,
    type FetchLike,
    type WebSocketFactory,
    type WebSocketLike
} from './types'

/**
 * Native QQ personal-assistant channel adapter supporting two modes:
 * 1. `official` — Tencent QQ Bot Open Platform v2 (q.qq.com):
 *    AppID + AppSecret -> Gateway WebSocket (`GROUP_AND_C2C_EVENT`) + C2C REST API.
 * 2. `onebot` — OneBot v11 forward WebSocket (NapCat / Lagrange / LLOneBot):
 *    ws:// or wss:// endpoint + optional accessToken + private message RPC.
 */

const QQ_AUTH_URL = 'https://bots.qq.com/app/getAppAccessToken'
const QQ_PROD_API_BASE = 'https://api.sgroup.qq.com'
const QQ_SANDBOX_API_BASE = 'https://sandbox.api.sgroup.qq.com'
const QQ_INTENT_GROUP_AND_C2C = 1 << 25

const DEFAULT_API_TIMEOUT_MS = 15_000
const TOKEN_REFRESH_MARGIN_MS = 60_000
const PASSIVE_REPLY_WINDOW_MS = 4 * 60_000 + 45_000
const MAX_PASSIVE_REPLIES_PER_MSG = 5
const INITIAL_RECONNECT_MS = 2_000
const MAX_RECONNECT_MS = 60_000

const QQ_PROACTIVE_REJECT_CODES = new Set([22009, 304023, 304024, 304025, 304045, 304046])
const QQ_AUTH_ERROR_CODES = new Set([11244, 11245, 11246, 11247, 4001, 4004, 4914, 4915])

type CachedQqToken = {
    token: string
    expiresAt: number
}

type PassiveReplyTracker = {
    msgId: string
    receivedAt: number
    seq: number
}

type OneBotPendingEcho = {
    resolve: (value: { status?: string; retcode?: number; data?: { message_id?: number | string }; message?: string }) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
}

function extractOneBotMessageText(event: {
    raw_message?: unknown
    message?: unknown
}): string | null {
    if (Array.isArray(event.message)) {
        const parts: string[] = []
        for (const seg of event.message) {
            if (!seg || typeof seg !== 'object') continue
            const s = seg as { type?: unknown; data?: { text?: unknown } }
            if (s.type === 'text' && typeof s.data?.text === 'string') {
                parts.push(s.data.text)
            }
        }
        const joined = parts.join('').trim()
        if (joined) return joined
    }
    const raw = typeof event.raw_message === 'string'
        ? event.raw_message
        : typeof event.message === 'string'
            ? event.message
            : ''
    // Strip CQ codes like [CQ:image,...] while unescaping basic CQ entities.
    const cleaned = raw
        .replace(/\[CQ:[^\]]+\]/g, '')
        .replace(/&#91;/g, '[')
        .replace(/&#93;/g, ']')
        .replace(/&#44;/g, ',')
        .replace(/&amp;/g, '&')
        .trim()
    return cleaned || null
}

function assertQqCredentials(
    credentials: StoredChannelCredentials
): QqOfficialChannelCredentials | QqOneBotChannelCredentials {
    if (credentials.platform !== 'qq') {
        throw new Error('Expected QQ credentials')
    }
    return credentials
}

function qqApiBase(sandbox: boolean): string {
    return sandbox ? QQ_SANDBOX_API_BASE : QQ_PROD_API_BASE
}

export class QqChannelAdapter implements ChannelAdapter {
    private readonly fetchFn: FetchLike
    private readonly webSocketFactory: WebSocketFactory
    private readonly now: () => number
    private readonly reconnectBaseMs: number

    private readonly tokenCache = new Map<string, CachedQqToken>()
    private readonly passiveReplies = new Map<string, PassiveReplyTracker>()
    private readonly liveOneBotSockets = new Map<string, {
        ws: WebSocketLike
        pending: Map<string, OneBotPendingEcho>
    }>()

    constructor(opts?: {
        fetchFn?: FetchLike
        webSocketFactory?: WebSocketFactory
        now?: () => number
        reconnectBaseMs?: number
    }) {
        this.fetchFn = opts?.fetchFn ?? ((input, init) => fetch(input, init))
        this.webSocketFactory = opts?.webSocketFactory ?? createDefaultWebSocket
        this.now = opts?.now ?? Date.now
        this.reconnectBaseMs = opts?.reconnectBaseMs ?? INITIAL_RECONNECT_MS
    }

    clearCache(bindingId: string): void {
        this.tokenCache.delete(bindingId)
        this.passiveReplies.delete(bindingId)
        const live = this.liveOneBotSockets.get(bindingId)
        if (live) {
            for (const entry of live.pending.values()) {
                clearTimeout(entry.timer)
                entry.reject(new Error('QQ OneBot connection closed'))
            }
            live.pending.clear()
            this.liveOneBotSockets.delete(bindingId)
        }
    }

    async verifyCredentials(rawCredentials: StoredChannelCredentials): Promise<ChannelVerifyResult> {
        const creds = assertQqCredentials(rawCredentials)
        if (creds.mode === 'onebot') {
            return await this.verifyOneBot(creds)
        }
        const { token } = await this.fetchOfficialToken(creds)
        const gateway = await this.fetchOfficialGateway(creds.sandbox, token)
        if (!gateway) {
            throw new ChannelAuthError('QQ 官方机器人未返回 Gateway 地址，请检查 AppID 与 AppSecret')
        }
        return {}
    }

    async sendText(
        binding: StoredAssistantChannelBinding,
        text: string,
        replyContext?: ChannelReplyContext
    ): Promise<ChannelSendResult> {
        const creds = assertQqCredentials(binding.credentials)
        if (creds.mode === 'onebot') {
            return await this.sendOneBotText(binding, creds, text)
        }
        return await this.sendOfficialText(binding, creds, text, replyContext)
    }

    async runMonitor(
        bindingId: string,
        callbacks: ChannelMonitorCallbacks,
        signal: AbortSignal
    ): Promise<void> {
        const initial = callbacks.getBinding()
        if (!initial || initial.status !== 'active') return
        const creds = assertQqCredentials(initial.credentials)
        if (creds.mode === 'onebot') {
            await this.runOneBotMonitor(bindingId, callbacks, signal)
        } else {
            await this.runOfficialMonitor(bindingId, callbacks, signal)
        }
    }

    // --- QQ Official Bot (q.qq.com) ---

    private async runOfficialMonitor(
        bindingId: string,
        callbacks: ChannelMonitorCallbacks,
        signal: AbortSignal
    ): Promise<void> {
        let backoffMs = this.reconnectBaseMs
        let resumeSessionId: string | null = null
        let lastSeq: number | null = null
        const dedupe = new BoundedDedupeSet(500)

        while (!signal.aborted) {
            const binding = callbacks.getBinding()
            if (!binding || binding.status !== 'active') return
            const creds = assertQqCredentials(binding.credentials)
            if (creds.mode !== 'official') return

            try {
                const token = await this.getOfficialToken(bindingId, creds, false)
                const wsUrl = await this.fetchOfficialGateway(creds.sandbox, token, signal)
                if (signal.aborted) return

                const outcome = await this.connectOfficialWs({
                    bindingId,
                    wsUrl,
                    token,
                    resumeSessionId,
                    lastSeq,
                    dedupe,
                    callbacks,
                    signal
                })
                resumeSessionId = outcome.sessionId
                lastSeq = outcome.lastSeq
                if (outcome.connected) {
                    backoffMs = this.reconnectBaseMs
                }
                if (outcome.fatalAuthError) {
                    callbacks.onStatus('expired', outcome.fatalAuthError)
                    return
                }
                if (!signal.aborted) {
                    await sleepAbortable(backoffMs, signal)
                    backoffMs = Math.min(backoffMs * 2, MAX_RECONNECT_MS)
                }
            } catch (error) {
                if (signal.aborted) return
                if (error instanceof ChannelAuthError) {
                    callbacks.onStatus('expired', error.message)
                    return
                }
                callbacks.logError(`qq official monitor error binding=${bindingId}`, error)
                await sleepAbortable(backoffMs, signal)
                backoffMs = Math.min(backoffMs * 2, MAX_RECONNECT_MS)
            }
        }
    }

    private async connectOfficialWs(params: {
        bindingId: string
        wsUrl: string
        token: string
        resumeSessionId: string | null
        lastSeq: number | null
        dedupe: BoundedDedupeSet
        callbacks: ChannelMonitorCallbacks
        signal: AbortSignal
    }): Promise<{ sessionId: string | null; lastSeq: number | null; connected: boolean; fatalAuthError?: string }> {
        const ws = this.webSocketFactory(params.wsUrl)
        let sessionId = params.resumeSessionId
        let lastSeq = params.lastSeq
        let connected = false
        let fatalAuthError: string | undefined
        let heartbeatTimer: ReturnType<typeof setInterval> | null = null

        return await new Promise((resolve) => {
            let settled = false
            const finish = () => {
                if (settled) return
                settled = true
                if (heartbeatTimer) {
                    clearInterval(heartbeatTimer)
                    heartbeatTimer = null
                }
                params.signal.removeEventListener('abort', onAbort)
                resolve({ sessionId, lastSeq, connected, fatalAuthError })
            }
            const onAbort = () => {
                try {
                    ws.close(1000, 'shutdown')
                } catch {
                    // Ignore.
                }
                finish()
            }
            params.signal.addEventListener('abort', onAbort, { once: true })

            ws.addEventListener('message', (event) => {
                void (async () => {
                    if (typeof event.data !== 'string') return
                    let payload: {
                        op?: number
                        s?: number | null
                        t?: string
                        d?: Record<string, unknown>
                    }
                    try {
                        payload = JSON.parse(event.data) as typeof payload
                    } catch {
                        return
                    }

                    if (typeof payload.s === 'number') {
                        lastSeq = payload.s
                    }

                    // Op 10: Hello -> send Identify or Resume and arm heartbeat.
                    if (payload.op === 10) {
                        const interval = Number(payload.d?.heartbeat_interval ?? 41250)
                        if (heartbeatTimer) clearInterval(heartbeatTimer)
                        heartbeatTimer = setInterval(() => {
                            if (ws.readyState === WS_READY_STATE_OPEN) {
                                try {
                                    ws.send(JSON.stringify({ op: 1, d: lastSeq }))
                                } catch {
                                    // Close handler handles reconnect.
                                }
                            }
                        }, Math.max(5_000, interval))
                        heartbeatTimer.unref?.()

                        const authToken = `QQBot ${params.token}`
                        if (sessionId && lastSeq !== null) {
                            ws.send(JSON.stringify({
                                op: 6,
                                d: { token: authToken, session_id: sessionId, seq: lastSeq }
                            }))
                        } else {
                            ws.send(JSON.stringify({
                                op: 2,
                                d: {
                                    token: authToken,
                                    intents: QQ_INTENT_GROUP_AND_C2C,
                                    shard: [0, 1]
                                }
                            }))
                        }
                        return
                    }

                    // Op 7: Reconnect requested by gateway.
                    if (payload.op === 7) {
                        try {
                            ws.close(4000, 'reconnect')
                        } catch {
                            // Ignore.
                        }
                        return
                    }

                    // Op 9: Invalid session -> reset resume state and reconnect.
                    if (payload.op === 9) {
                        sessionId = null
                        lastSeq = null
                        try {
                            ws.close(4000, 'invalid_session')
                        } catch {
                            // Ignore.
                        }
                        return
                    }

                    // Op 0: Dispatch events.
                    if (payload.op === 0 && payload.d) {
                        if (payload.t === 'READY') {
                            connected = true
                            if (typeof payload.d.session_id === 'string') {
                                sessionId = payload.d.session_id
                            }
                            const user = payload.d.user as { username?: unknown } | undefined
                            if (typeof user?.username === 'string' && user.username.trim()) {
                                params.callbacks.onBotName?.(user.username.trim())
                            }
                            params.callbacks.log(`qq official gateway ready binding=${params.bindingId}`)
                            return
                        }

                        if (payload.t === 'RESUMED') {
                            connected = true
                            return
                        }

                        if (payload.t === 'C2C_MESSAGE_CREATE') {
                            const msgId = typeof payload.d.id === 'string' ? payload.d.id.trim() : ''
                            const content = typeof payload.d.content === 'string' ? payload.d.content.trim() : ''
                            const author = payload.d.author as { user_openid?: unknown; id?: unknown } | undefined
                            const openId = typeof author?.user_openid === 'string'
                                ? author.user_openid.trim()
                                : typeof author?.id === 'string'
                                    ? author.id.trim()
                                    : ''
                            if (!openId || !content) return
                            if (msgId) {
                                if (params.dedupe.has(msgId)) return
                                params.dedupe.add(msgId)
                                this.passiveReplies.set(params.bindingId, {
                                    msgId,
                                    receivedAt: this.now(),
                                    seq: 0
                                })
                            }
                            await params.callbacks.onInbound({
                                senderId: openId,
                                text: content,
                                messageId: msgId || undefined,
                                replyContext: msgId ? { messageId: msgId } : undefined
                            })
                        }
                    }
                })().catch((err) => {
                    params.callbacks.logError(`qq official inbound error binding=${params.bindingId}`, err)
                })
            })

            ws.addEventListener('error', (err) => {
                if (!params.signal.aborted) {
                    params.callbacks.logError(`qq official ws error binding=${params.bindingId}`, err)
                }
            })

            ws.addEventListener('close', (event) => {
                if (typeof event.code === 'number' && QQ_AUTH_ERROR_CODES.has(event.code)) {
                    fatalAuthError = `QQ 官方机器人鉴权或权限错误（close=${event.code}），请检查 AppID / AppSecret 及机器人权限`
                }
                finish()
            })
        })
    }

    private async sendOfficialText(
        binding: StoredAssistantChannelBinding,
        creds: QqOfficialChannelCredentials,
        text: string,
        replyContext?: ChannelReplyContext
    ): Promise<ChannelSendResult> {
        const openId = binding.targetUserId.trim()
        if (!openId) {
            throw new Error('尚未获取到 QQ 用户 OpenID，请先在 QQ 私聊给机器人发一条消息')
        }

        const sendOnce = async (forceRefresh: boolean): Promise<ChannelSendResult> => {
            const token = await this.getOfficialToken(binding.id, creds, forceRefresh)
            const body: Record<string, unknown> = {
                content: text,
                msg_type: 0
            }

            // Use passive reply context when replying within QQ's 5-minute window.
            const preferredMsgId = replyContext?.messageId
            const tracked = this.passiveReplies.get(binding.id)
            if (preferredMsgId) {
                const nextSeq = tracked && tracked.msgId === preferredMsgId
                    ? (tracked.seq += 1)
                    : 1
                if (!tracked || tracked.msgId !== preferredMsgId) {
                    this.passiveReplies.set(binding.id, { msgId: preferredMsgId, receivedAt: this.now(), seq: nextSeq })
                }
                body.msg_id = preferredMsgId
                body.msg_seq = nextSeq
            } else if (
                tracked
                && this.now() - tracked.receivedAt < PASSIVE_REPLY_WINDOW_MS
                && tracked.seq < MAX_PASSIVE_REPLIES_PER_MSG
            ) {
                tracked.seq += 1
                body.msg_id = tracked.msgId
                body.msg_seq = tracked.seq
            }

            const res = await this.fetchFn(
                `${qqApiBase(creds.sandbox)}/v2/users/${encodeURIComponent(openId)}/messages`,
                {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `QQBot ${token}`
                    },
                    body: JSON.stringify(body)
                }
            )
            const raw = await res.text()
            const parsed = (raw.trim() ? JSON.parse(raw) : {}) as { id?: string; code?: number; message?: string }

            if (!res.ok) {
                if (!forceRefresh && res.status === 401) {
                    this.tokenCache.delete(binding.id)
                    return await sendOnce(true)
                }
                if (typeof parsed.code === 'number' && QQ_PROACTIVE_REJECT_CODES.has(parsed.code)) {
                    return { proactiveRejected: true }
                }
                if (res.status === 401 || (typeof parsed.code === 'number' && QQ_AUTH_ERROR_CODES.has(parsed.code))) {
                    throw new ChannelAuthError(`QQ 凭证已失效（HTTP ${res.status}），请重新配置 AppID / AppSecret`)
                }
                throw new Error(`QQ 发送失败（HTTP ${res.status}${parsed.code ? ` code=${parsed.code}` : ''}${parsed.message ? `: ${parsed.message}` : ''}）`)
            }
            return { messageId: parsed.id }
        }

        return await sendOnce(false)
    }

    private async getOfficialToken(
        bindingId: string,
        creds: QqOfficialChannelCredentials,
        forceRefresh: boolean
    ): Promise<string> {
        if (!forceRefresh) {
            const cached = this.tokenCache.get(bindingId)
            if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.now()) {
                return cached.token
            }
        }
        const { token, expiresInSec } = await this.fetchOfficialToken(creds)
        this.tokenCache.set(bindingId, {
            token,
            expiresAt: this.now() + Math.max(60, expiresInSec) * 1000
        })
        return token
    }

    private async fetchOfficialToken(
        creds: QqOfficialChannelCredentials
    ): Promise<{ token: string; expiresInSec: number }> {
        const res = await this.fetchWithTimeout(QQ_AUTH_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                appId: creds.appId,
                clientSecret: creds.appSecret
            })
        })
        const raw = await res.text()
        if (!res.ok) {
            throw new ChannelAuthError(`QQ 凭证校验失败（HTTP ${res.status}），请检查 AppID 与 AppSecret`)
        }
        const parsed = (raw.trim() ? JSON.parse(raw) : {}) as {
            access_token?: string
            expires_in?: number | string
            code?: number
            message?: string
        }
        if (!parsed.access_token) {
            throw new ChannelAuthError(`QQ 凭证校验失败：${parsed.message ?? '未返回 access_token'}`)
        }
        const expiresInSec = typeof parsed.expires_in === 'string'
            ? Number.parseInt(parsed.expires_in, 10)
            : (parsed.expires_in ?? 7200)
        return {
            token: parsed.access_token,
            expiresInSec: Number.isFinite(expiresInSec) ? expiresInSec : 7200
        }
    }

    private async fetchOfficialGateway(
        sandbox: boolean,
        token: string,
        signal?: AbortSignal
    ): Promise<string> {
        const res = await this.fetchWithTimeout(`${qqApiBase(sandbox)}/gateway`, {
            method: 'GET',
            headers: { Authorization: `QQBot ${token}` },
            signal
        })
        const raw = await res.text()
        if (res.status === 401) {
            throw new ChannelAuthError('QQ 官方机器人 Token 无效，请检查 AppID 与 AppSecret')
        }
        if (!res.ok) {
            throw new Error(`获取 QQ Gateway 失败（HTTP ${res.status}）`)
        }
        const parsed = (raw.trim() ? JSON.parse(raw) : {}) as { url?: string }
        if (!parsed.url) {
            throw new Error('QQ Gateway 响应缺少 url')
        }
        return parsed.url
    }

    // --- OneBot v11 (NapCat / Lagrange / LLOneBot) ---

    private buildOneBotWsUrl(creds: QqOneBotChannelCredentials): { url: string; headers?: Record<string, string> } {
        const headers = creds.accessToken ? { Authorization: `Bearer ${creds.accessToken}` } : undefined
        return { url: creds.wsUrl, headers }
    }

    private async verifyOneBot(creds: QqOneBotChannelCredentials): Promise<ChannelVerifyResult> {
        const { url, headers } = this.buildOneBotWsUrl(creds)
        const ws = this.webSocketFactory(url, headers ? { headers } : undefined)
        const echo = `verify-${randomUUID()}`

        return await new Promise<ChannelVerifyResult>((resolve, reject) => {
            let settled = false
            const timer = setTimeout(() => {
                if (settled) return
                settled = true
                try { ws.close() } catch {}
                reject(new Error('连接 OneBot WebSocket 超时，请确认地址与端口可达'))
            }, 8_000)
            timer.unref?.()

            const done = (fn: () => void) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                try { ws.close(1000, 'verify') } catch {}
                fn()
            }

            ws.addEventListener('open', () => {
                try {
                    ws.send(JSON.stringify({ action: 'get_login_info', params: {}, echo }))
                } catch {
                    done(() => resolve({}))
                }
            })

            ws.addEventListener('message', (event) => {
                if (typeof event.data !== 'string') return
                try {
                    const parsed = JSON.parse(event.data) as {
                        echo?: string
                        status?: string
                        data?: { nickname?: string; user_id?: number | string }
                    }
                    if (parsed.echo !== echo) return
                    const nickname = parsed.data?.nickname?.trim()
                    done(() => resolve(nickname ? { botName: nickname } : {}))
                } catch {
                    // Wait for matching echo or timeout.
                }
            })

            ws.addEventListener('error', () => {
                done(() => reject(new Error('无法连接到 OneBot WebSocket 服务，请检查地址与 Access Token')))
            })

            ws.addEventListener('close', (event) => {
                if (!settled) {
                    done(() => reject(new Error(`OneBot WebSocket 连接被关闭（code=${event.code ?? 0}），请检查 Access Token`)))
                }
            })
        })
    }

    private async runOneBotMonitor(
        bindingId: string,
        callbacks: ChannelMonitorCallbacks,
        signal: AbortSignal
    ): Promise<void> {
        let backoffMs = this.reconnectBaseMs
        const dedupe = new BoundedDedupeSet(500)

        while (!signal.aborted) {
            const binding = callbacks.getBinding()
            if (!binding || binding.status !== 'active') return
            const creds = assertQqCredentials(binding.credentials)
            if (creds.mode !== 'onebot') return

            const { url, headers } = this.buildOneBotWsUrl(creds)
            const ws = this.webSocketFactory(url, headers ? { headers } : undefined)
            const pending = new Map<string, OneBotPendingEcho>()
            let opened = false

            await new Promise<void>((resolve) => {
                let settled = false
                const finish = () => {
                    if (settled) return
                    settled = true
                    const current = this.liveOneBotSockets.get(bindingId)
                    if (current?.ws === ws) {
                        this.liveOneBotSockets.delete(bindingId)
                    }
                    for (const entry of pending.values()) {
                        clearTimeout(entry.timer)
                        entry.reject(new Error('OneBot WebSocket disconnected'))
                    }
                    pending.clear()
                    signal.removeEventListener('abort', onAbort)
                    resolve()
                }
                const onAbort = () => {
                    try { ws.close(1000, 'shutdown') } catch {}
                    finish()
                }
                signal.addEventListener('abort', onAbort, { once: true })

                ws.addEventListener('open', () => {
                    opened = true
                    backoffMs = this.reconnectBaseMs
                    this.liveOneBotSockets.set(bindingId, { ws, pending })
                    callbacks.log(`qq onebot ws connected binding=${bindingId}`)
                })

                ws.addEventListener('message', (event) => {
                    void (async () => {
                        if (typeof event.data !== 'string') return
                        let payload: Record<string, unknown>
                        try {
                            payload = JSON.parse(event.data) as Record<string, unknown>
                        } catch {
                            return
                        }

                        // Resolve pending RPC echo responses.
                        if (typeof payload.echo === 'string' && pending.has(payload.echo)) {
                            const entry = pending.get(payload.echo)!
                            pending.delete(payload.echo)
                            clearTimeout(entry.timer)
                            entry.resolve(payload as { status?: string; retcode?: number; data?: { message_id?: number | string }; message?: string })
                            return
                        }

                        if (payload.post_type !== 'message' || payload.message_type !== 'private') return
                        const userIdRaw = payload.user_id
                        const senderId = typeof userIdRaw === 'number' || typeof userIdRaw === 'string'
                            ? String(userIdRaw).trim()
                            : ''
                        if (!senderId) return

                        const msgId = payload.message_id !== undefined ? String(payload.message_id) : ''
                        if (msgId) {
                            if (dedupe.has(msgId)) return
                            dedupe.add(msgId)
                        }

                        const text = extractOneBotMessageText(payload)
                        if (!text) return

                        await callbacks.onInbound({
                            senderId,
                            text,
                            messageId: msgId || undefined
                        })
                    })().catch((err) => {
                        callbacks.logError(`qq onebot inbound error binding=${bindingId}`, err)
                    })
                })

                ws.addEventListener('error', (err) => {
                    if (!signal.aborted) {
                        callbacks.logError(`qq onebot ws error binding=${bindingId}`, err)
                    }
                })

                ws.addEventListener('close', () => {
                    finish()
                })
            })

            if (!signal.aborted) {
                if (!opened) {
                    await sleepAbortable(backoffMs, signal)
                    backoffMs = Math.min(backoffMs * 2, MAX_RECONNECT_MS)
                } else {
                    await sleepAbortable(this.reconnectBaseMs, signal)
                }
            }
        }
    }

    private async sendOneBotText(
        binding: StoredAssistantChannelBinding,
        creds: QqOneBotChannelCredentials,
        text: string
    ): Promise<ChannelSendResult> {
        const target = binding.targetUserId.trim()
        if (!target) {
            throw new Error('尚未获取到目标 QQ 号，请先在 QQ 给机器人私聊发送一条消息或填写目标 QQ 号')
        }
        const numericId = /^\d+$/.test(target) ? Number(target) : target

        const live = this.liveOneBotSockets.get(binding.id)
        if (live && live.ws.readyState === WS_READY_STATE_OPEN) {
            return await this.sendOneBotRpc(live.ws, live.pending, numericId, text)
        }

        // Fallback: open a transient OneBot WebSocket to send the message.
        const { url, headers } = this.buildOneBotWsUrl(creds)
        const ws = this.webSocketFactory(url, headers ? { headers } : undefined)
        const pending = new Map<string, OneBotPendingEcho>()

        return await new Promise<ChannelSendResult>((resolve, reject) => {
            let settled = false
            const done = (fn: () => void) => {
                if (settled) return
                settled = true
                for (const entry of pending.values()) {
                    clearTimeout(entry.timer)
                }
                pending.clear()
                try { ws.close(1000, 'done') } catch {}
                fn()
            }

            ws.addEventListener('open', () => {
                void this.sendOneBotRpc(ws, pending, numericId, text)
                    .then((res) => done(() => resolve(res)))
                    .catch((err) => done(() => reject(err)))
            })
            ws.addEventListener('message', (event) => {
                if (typeof event.data !== 'string') return
                try {
                    const parsed = JSON.parse(event.data) as { echo?: string }
                    if (typeof parsed.echo === 'string' && pending.has(parsed.echo)) {
                        const entry = pending.get(parsed.echo)!
                        pending.delete(parsed.echo)
                        clearTimeout(entry.timer)
                        entry.resolve(parsed as { status?: string; retcode?: number; data?: { message_id?: number | string }; message?: string })
                    }
                } catch {
                    // Ignore.
                }
            })
            ws.addEventListener('error', () => {
                done(() => reject(new Error('OneBot WebSocket 未连接，发送失败')))
            })
            ws.addEventListener('close', () => {
                if (!settled) {
                    done(() => reject(new Error('OneBot WebSocket 连接意外断开')))
                }
            })
        })
    }

    private sendOneBotRpc(
        ws: WebSocketLike,
        pending: Map<string, OneBotPendingEcho>,
        userId: number | string,
        message: string
    ): Promise<ChannelSendResult> {
        const echo = `send-${randomUUID()}`
        return new Promise<ChannelSendResult>((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(echo)
                reject(new Error('OneBot 发送消息超时'))
            }, DEFAULT_API_TIMEOUT_MS)
            timer.unref?.()

            pending.set(echo, {
                timer,
                reject,
                resolve: (resp) => {
                    if (resp.status === 'failed' || (typeof resp.retcode === 'number' && resp.retcode !== 0)) {
                        reject(new Error(`OneBot 发送失败（retcode=${resp.retcode ?? -1}${resp.message ? `: ${resp.message}` : ''}）`))
                        return
                    }
                    resolve({
                        messageId: resp.data?.message_id !== undefined ? String(resp.data.message_id) : undefined
                    })
                }
            })

            try {
                ws.send(JSON.stringify({
                    action: 'send_private_msg',
                    params: { user_id: userId, message },
                    echo
                }))
            } catch (error) {
                clearTimeout(timer)
                pending.delete(echo)
                reject(error instanceof Error ? error : new Error(String(error)))
            }
        })
    }

    private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
        const internal = new AbortController()
        const timer = setTimeout(() => internal.abort(), DEFAULT_API_TIMEOUT_MS)
        timer.unref?.()
        const external = init.signal
        const onExternalAbort = () => internal.abort()
        if (external) {
            if (external.aborted) internal.abort()
            else external.addEventListener('abort', onExternalAbort, { once: true })
        }
        try {
            return await this.fetchFn(url, { ...init, signal: internal.signal })
        } finally {
            clearTimeout(timer)
            if (external) external.removeEventListener('abort', onExternalAbort)
        }
    }
}
