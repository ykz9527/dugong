import type { FeishuDomain } from '@hapi/protocol'
import type { FeishuChannelCredentials, StoredAssistantChannelBinding, StoredChannelCredentials } from '../store'
import {
    decodeFeishuFrame,
    encodeFeishuFrame,
    FEISHU_FRAME_METHOD_CONTROL,
    FEISHU_FRAME_METHOD_DATA,
    getFeishuHeader,
    type FeishuFrame
} from './feishuProto'
import {
    BoundedDedupeSet,
    ChannelAuthError,
    createDefaultWebSocket,
    sleepAbortable,
    toUint8Array,
    WS_READY_STATE_OPEN,
    type ChannelAdapter,
    type ChannelMonitorCallbacks,
    type ChannelReplyContext,
    type ChannelSendResult,
    type ChannelVerifyResult,
    type FetchLike,
    type WebSocketFactory
} from './types'

/**
 * Native Feishu / Lark Open Platform adapter using official WebSocket
 * long-connection mode (no public webhook URL required) + Open API v1/v3.
 */

const FEISHU_OPEN_BASE: Record<FeishuDomain, string> = {
    feishu: 'https://open.feishu.cn',
    lark: 'https://open.larksuite.com'
}

const DEFAULT_API_TIMEOUT_MS = 15_000
const DEFAULT_PING_INTERVAL_SEC = 120
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000
const INITIAL_RECONNECT_MS = 2_000
const MAX_RECONNECT_MS = 60_000
const FRAGMENT_TTL_MS = 30_000

const INVALID_TOKEN_CODES = new Set([99991661, 99991663, 99991664, 99991668])
const AUTH_ERROR_CODES = new Set([10003, 10014, 20001, 20002, 20003, 20004, 99991664])

type CachedToken = {
    token: string
    expiresAt: number
}

type FeishuEndpointResp = {
    code?: number
    msg?: string
    data?: {
        URL?: string
        ClientConfig?: {
            PingInterval?: number
            ReconnectInterval?: number
        }
    }
}

type FeishuEventEnvelope = {
    schema?: string
    header?: {
        event_id?: string
        event_type?: string
    }
    event?: {
        sender?: {
            sender_type?: string
            sender_id?: {
                open_id?: string
                union_id?: string
                user_id?: string
            }
        }
        message?: {
            message_id?: string
            chat_id?: string
            chat_type?: string
            message_type?: string
            content?: string
        }
    }
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function feishuBaseUrl(domain: FeishuDomain): string {
    return FEISHU_OPEN_BASE[domain] ?? FEISHU_OPEN_BASE.feishu
}

function extractFeishuMessageText(messageType: string, rawContent: string): string | null {
    let parsed: unknown
    try {
        parsed = JSON.parse(rawContent)
    } catch {
        return null
    }
    if (!parsed || typeof parsed !== 'object') return null

    if (messageType === 'text') {
        const text = (parsed as { text?: unknown }).text
        if (typeof text !== 'string') return null
        // Strip Feishu mention placeholders like @_user_1 if any.
        const cleaned = text.replace(/@_user_\d+\s*/g, '').trim()
        return cleaned || null
    }

    if (messageType === 'post') {
        const obj = parsed as Record<string, unknown>
        const localeBlock = (obj.zh_cn ?? obj.en_us ?? obj) as {
            title?: unknown
            content?: unknown
        }
        const lines: string[] = []
        if (typeof localeBlock.title === 'string' && localeBlock.title.trim()) {
            lines.push(localeBlock.title.trim())
        }
        if (Array.isArray(localeBlock.content)) {
            for (const paragraph of localeBlock.content) {
                if (!Array.isArray(paragraph)) continue
                const parts: string[] = []
                for (const node of paragraph) {
                    if (!node || typeof node !== 'object') continue
                    const item = node as { tag?: unknown; text?: unknown; href?: unknown }
                    if (item.tag === 'text' && typeof item.text === 'string') {
                        parts.push(item.text)
                    } else if (item.tag === 'a' && typeof item.text === 'string') {
                        parts.push(typeof item.href === 'string' ? `${item.text} (${item.href})` : item.text)
                    } else if (item.tag === 'code_block' && typeof item.text === 'string') {
                        parts.push(item.text)
                    }
                }
                const joined = parts.join('').trim()
                if (joined) lines.push(joined)
            }
        }
        const full = lines.join('\n').trim()
        return full || null
    }

    return null
}

function assertFeishuCredentials(credentials: StoredChannelCredentials): FeishuChannelCredentials {
    if (credentials.platform !== 'feishu') {
        throw new Error('Expected Feishu credentials')
    }
    return credentials
}

export class FeishuChannelAdapter implements ChannelAdapter {
    private readonly fetchFn: FetchLike
    private readonly webSocketFactory: WebSocketFactory
    private readonly now: () => number
    private readonly tokenCache = new Map<string, CachedToken>()
    private readonly reconnectBaseMs: number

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
    }

    async verifyCredentials(rawCredentials: StoredChannelCredentials): Promise<ChannelVerifyResult> {
        const creds = assertFeishuCredentials(rawCredentials)
        const token = await this.fetchTenantAccessToken(creds)
        let botName: string | undefined
        try {
            const base = feishuBaseUrl(creds.domain)
            const res = await this.fetchJson<{ code?: number; bot?: { app_name?: string } }>(
                `${base}/open-apis/bot/v3/info`,
                {
                    method: 'GET',
                    headers: { Authorization: `Bearer ${token}` }
                }
            )
            if (res.code === 0 && res.bot?.app_name?.trim()) {
                botName = res.bot.app_name.trim()
            }
        } catch {
            // Bot info endpoint is optional; valid tenant_access_token suffices.
        }
        return botName ? { botName } : {}
    }

    async sendText(
        binding: StoredAssistantChannelBinding,
        text: string,
        replyContext?: ChannelReplyContext
    ): Promise<ChannelSendResult> {
        const creds = assertFeishuCredentials(binding.credentials)
        const targetUserId = binding.targetUserId.trim()
        if (!targetUserId && !replyContext?.messageId) {
            throw new Error('尚未获取到飞书用户 Open ID，请先在飞书私聊给机器人发一条消息')
        }

        const sendOnce = async (forceRefresh: boolean): Promise<ChannelSendResult> => {
            const token = await this.getTenantAccessToken(binding.id, creds, forceRefresh)
            const base = feishuBaseUrl(creds.domain)
            const useReply = Boolean(replyContext?.messageId)
            const url = useReply
                ? `${base}/open-apis/im/v1/messages/${encodeURIComponent(replyContext!.messageId!)}/reply`
                : `${base}/open-apis/im/v1/messages?receive_id_type=open_id`
            const payload = useReply
                ? { msg_type: 'text', content: JSON.stringify({ text }) }
                : { receive_id: targetUserId, msg_type: 'text', content: JSON.stringify({ text }) }

            const resp = await this.fetchJson<{
                code?: number
                msg?: string
                data?: { message_id?: string }
            }>(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json; charset=utf-8',
                    Authorization: `Bearer ${token}`
                },
                body: JSON.stringify(payload)
            })

            if (resp.code && resp.code !== 0) {
                if (!forceRefresh && INVALID_TOKEN_CODES.has(resp.code)) {
                    this.tokenCache.delete(binding.id)
                    return await sendOnce(true)
                }
                if (AUTH_ERROR_CODES.has(resp.code)) {
                    throw new ChannelAuthError(`飞书凭证失效（code=${resp.code}），请重新配置 App ID / App Secret`)
                }
                throw new Error(`飞书发送失败（code=${resp.code}: ${resp.msg ?? 'unknown'}）`)
            }
            return { messageId: resp.data?.message_id }
        }

        return await sendOnce(false)
    }

    async runMonitor(
        bindingId: string,
        callbacks: ChannelMonitorCallbacks,
        signal: AbortSignal
    ): Promise<void> {
        let backoffMs = this.reconnectBaseMs
        const dedupe = new BoundedDedupeSet(500)

        while (!signal.aborted) {
            const binding = callbacks.getBinding()
            if (!binding || binding.status !== 'active') return
            const creds = assertFeishuCredentials(binding.credentials)

            try {
                const endpoint = await this.fetchWsEndpoint(creds, signal)
                if (signal.aborted) return

                const serviceId = this.extractServiceId(endpoint.url)
                let pingIntervalSec = endpoint.pingIntervalSec
                backoffMs = this.reconnectBaseMs

                await this.connectWsSession({
                    bindingId,
                    url: endpoint.url,
                    serviceId,
                    getPingIntervalSec: () => pingIntervalSec,
                    setPingIntervalSec: (sec) => {
                        if (Number.isFinite(sec) && sec >= 10) pingIntervalSec = sec
                    },
                    dedupe,
                    callbacks,
                    signal
                })
            } catch (error) {
                if (signal.aborted) return
                if (error instanceof ChannelAuthError) {
                    callbacks.onStatus('expired', error.message)
                    return
                }
                callbacks.logError(`feishu monitor error binding=${bindingId}`, error)
                await sleepAbortable(backoffMs, signal)
                backoffMs = Math.min(backoffMs * 2, MAX_RECONNECT_MS)
            }
        }
    }

    private async connectWsSession(params: {
        bindingId: string
        url: string
        serviceId: number
        getPingIntervalSec: () => number
        setPingIntervalSec: (sec: number) => void
        dedupe: BoundedDedupeSet
        callbacks: ChannelMonitorCallbacks
        signal: AbortSignal
    }): Promise<void> {
        const ws = this.webSocketFactory(params.url)
        const fragments = new Map<string, { sum: number; parts: Array<Uint8Array | undefined>; createdAt: number }>()
        let pingTimer: ReturnType<typeof setInterval> | null = null
        let seqCounter = 1n

        const sendPing = () => {
            if (ws.readyState !== WS_READY_STATE_OPEN) return
            const pingFrame = encodeFeishuFrame({
                seqId: seqCounter++,
                logId: 0n,
                service: params.serviceId,
                method: FEISHU_FRAME_METHOD_CONTROL,
                headers: [{ key: 'type', value: 'ping' }]
            })
            try {
                ws.send(pingFrame)
            } catch {
                // Close handler will reconnect.
            }
        }

        const armPingTimer = () => {
            if (pingTimer) clearInterval(pingTimer)
            pingTimer = setInterval(sendPing, Math.max(10, params.getPingIntervalSec()) * 1000)
            pingTimer.unref?.()
        }

        return await new Promise<void>((resolve) => {
            let settled = false
            const finish = () => {
                if (settled) return
                settled = true
                if (pingTimer) {
                    clearInterval(pingTimer)
                    pingTimer = null
                }
                params.signal.removeEventListener('abort', onAbort)
                resolve()
            }
            const onAbort = () => {
                try {
                    ws.close(1000, 'shutdown')
                } catch {
                    // Ignore close errors during shutdown.
                }
                finish()
            }
            params.signal.addEventListener('abort', onAbort, { once: true })

            ws.addEventListener('open', () => {
                params.callbacks.log(`feishu ws connected binding=${params.bindingId}`)
                sendPing()
                armPingTimer()
            })

            ws.addEventListener('message', (event) => {
                void this.handleWsMessage(event.data, ws, fragments, armPingTimer, params).catch((err) => {
                    params.callbacks.logError(`feishu inbound dispatch error binding=${params.bindingId}`, err)
                })
            })

            ws.addEventListener('error', (err) => {
                if (!params.signal.aborted) {
                    params.callbacks.logError(`feishu ws error binding=${params.bindingId}`, err)
                }
            })

            ws.addEventListener('close', () => {
                finish()
            })
        })
    }

    private async handleWsMessage(
        rawData: unknown,
        ws: ReturnType<WebSocketFactory>,
        fragments: Map<string, { sum: number; parts: Array<Uint8Array | undefined>; createdAt: number }>,
        armPingTimer: () => void,
        params: {
            bindingId: string
            setPingIntervalSec: (sec: number) => void
            dedupe: BoundedDedupeSet
            callbacks: ChannelMonitorCallbacks
        }
    ): Promise<void> {
        const bytes = await toUint8Array(rawData)
        if (!bytes || bytes.byteLength === 0) return

        let frame: FeishuFrame
        try {
            frame = decodeFeishuFrame(bytes)
        } catch (err) {
            params.callbacks.logError(`feishu frame decode failed binding=${params.bindingId}`, err)
            return
        }

        const frameType = getFeishuHeader(frame, 'type')
        if (frame.method === FEISHU_FRAME_METHOD_CONTROL) {
            this.handleControlFrame(frame, frameType, armPingTimer, params.setPingIntervalSec)
            return
        }

        if (frame.method !== FEISHU_FRAME_METHOD_DATA || frameType !== 'event') {
            return
        }

        const payloadBytes = this.assemblePayload(frame, fragments)
        if (!payloadBytes) return

        this.sendEventAck(ws, frame)
        await this.dispatchFeishuEvent(payloadBytes, params.dedupe, params.callbacks)
    }

    private handleControlFrame(
        frame: FeishuFrame,
        frameType: string | undefined,
        armPingTimer: () => void,
        setPingIntervalSec: (sec: number) => void
    ): void {
        if (frameType !== 'pong' || !frame.payload || frame.payload.byteLength === 0) return
        try {
            const cfg = JSON.parse(textDecoder.decode(frame.payload)) as { PingInterval?: number }
            if (typeof cfg.PingInterval === 'number' && cfg.PingInterval >= 10) {
                setPingIntervalSec(cfg.PingInterval)
                armPingTimer()
            }
        } catch {
            // Ignore malformed pong config.
        }
    }

    private sendEventAck(ws: ReturnType<WebSocketFactory>, frame: FeishuFrame): void {
        if (ws.readyState !== WS_READY_STATE_OPEN) return
        const ackFrame = encodeFeishuFrame({
            seqId: frame.seqId,
            logId: frame.logId,
            service: frame.service,
            method: FEISHU_FRAME_METHOD_DATA,
            headers: [
                ...frame.headers,
                { key: 'biz_rt', value: '0' }
            ],
            payload: textEncoder.encode(JSON.stringify({ code: 200 }))
        })
        try {
            ws.send(ackFrame)
        } catch {
            // Ignore transient send error.
        }
    }

    private async dispatchFeishuEvent(
        payloadBytes: Uint8Array,
        dedupe: BoundedDedupeSet,
        callbacks: ChannelMonitorCallbacks
    ): Promise<void> {
        let envelope: FeishuEventEnvelope
        try {
            envelope = JSON.parse(textDecoder.decode(payloadBytes)) as FeishuEventEnvelope
        } catch {
            return
        }

        if (envelope.header?.event_type?.trim() !== 'im.message.receive_v1') return

        const message = envelope.event?.message
        const sender = envelope.event?.sender
        if (!message || !sender) return
        if (message.chat_type && message.chat_type !== 'p2p') return
        if (sender.sender_type && sender.sender_type !== 'user') return

        const openId = sender.sender_id?.open_id?.trim()
        if (!openId) return

        const dedupeKey = envelope.header?.event_id?.trim() || message.message_id?.trim() || ''
        if (dedupeKey) {
            if (dedupe.has(dedupeKey)) return
            dedupe.add(dedupeKey)
        }

        const text = extractFeishuMessageText(message.message_type ?? 'text', message.content ?? '')
        if (!text) return

        const messageId = message.message_id?.trim() || undefined
        await callbacks.onInbound({
            senderId: openId,
            text,
            messageId,
            replyContext: messageId ? { messageId } : undefined
        })
    }

    private assemblePayload(
        frame: FeishuFrame,
        fragments: Map<string, { sum: number; parts: Array<Uint8Array | undefined>; createdAt: number }>
    ): Uint8Array | null {
        const chunk = frame.payload ?? new Uint8Array(0)
        const sum = Number.parseInt(getFeishuHeader(frame, 'sum') ?? '1', 10)
        const seq = Number.parseInt(getFeishuHeader(frame, 'seq') ?? '0', 10)
        const msgId = getFeishuHeader(frame, 'message_id') ?? ''

        if (!Number.isFinite(sum) || sum <= 1 || !msgId) {
            return chunk
        }

        const now = this.now()
        for (const [key, entry] of fragments) {
            if (now - entry.createdAt > FRAGMENT_TTL_MS) {
                fragments.delete(key)
            }
        }

        let entry = fragments.get(msgId)
        if (!entry || entry.sum !== sum) {
            entry = { sum, parts: new Array<Uint8Array | undefined>(sum).fill(undefined), createdAt: now }
            fragments.set(msgId, entry)
        }
        if (seq >= 0 && seq < sum) {
            entry.parts[seq] = chunk
        }

        if (entry.parts.some((p) => p === undefined)) {
            return null
        }

        fragments.delete(msgId)
        const total = entry.parts.reduce((acc, part) => acc + (part?.byteLength ?? 0), 0)
        const merged = new Uint8Array(total)
        let offset = 0
        for (const part of entry.parts) {
            if (!part) continue
            merged.set(part, offset)
            offset += part.byteLength
        }
        return merged
    }

    private extractServiceId(wsUrl: string): number {
        try {
            const parsed = new URL(wsUrl)
            const raw = parsed.searchParams.get('service_id')
            const id = raw ? Number.parseInt(raw, 10) : 0
            return Number.isFinite(id) ? id : 0
        } catch {
            return 0
        }
    }

    private async fetchWsEndpoint(
        creds: FeishuChannelCredentials,
        signal?: AbortSignal
    ): Promise<{ url: string; pingIntervalSec: number }> {
        const base = feishuBaseUrl(creds.domain)
        const resp = await this.fetchJson<FeishuEndpointResp>(
            `${base}/callback/ws/endpoint`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    locale: 'zh'
                },
                body: JSON.stringify({
                    AppID: creds.appId,
                    AppSecret: creds.appSecret
                }),
                signal
            }
        )

        if (resp.code && resp.code !== 0) {
            if (AUTH_ERROR_CODES.has(resp.code) || resp.code === 1) {
                throw new ChannelAuthError(`飞书长连接鉴权失败（code=${resp.code}: ${resp.msg ?? 'invalid credentials'}）`)
            }
            throw new Error(`获取飞书长连接地址失败（code=${resp.code}: ${resp.msg ?? 'unknown'}）`)
        }
        const url = resp.data?.URL?.trim()
        if (!url) {
            throw new Error('飞书未返回长连接地址，请确认应用已开启「使用长连接接收事件」')
        }
        const pingIntervalSec = resp.data?.ClientConfig?.PingInterval ?? DEFAULT_PING_INTERVAL_SEC
        return { url, pingIntervalSec }
    }

    private async getTenantAccessToken(
        bindingId: string,
        creds: FeishuChannelCredentials,
        forceRefresh = false
    ): Promise<string> {
        if (!forceRefresh) {
            const cached = this.tokenCache.get(bindingId)
            if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.now()) {
                return cached.token
            }
        }
        const { token, expireSec } = await this.fetchTenantAccessTokenWithTtl(creds)
        this.tokenCache.set(bindingId, {
            token,
            expiresAt: this.now() + Math.max(60, expireSec) * 1000
        })
        return token
    }

    private async fetchTenantAccessToken(creds: FeishuChannelCredentials): Promise<string> {
        const { token } = await this.fetchTenantAccessTokenWithTtl(creds)
        return token
    }

    private async fetchTenantAccessTokenWithTtl(
        creds: FeishuChannelCredentials
    ): Promise<{ token: string; expireSec: number }> {
        const base = feishuBaseUrl(creds.domain)
        const resp = await this.fetchJson<{
            code?: number
            msg?: string
            tenant_access_token?: string
            expire?: number
        }>(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({
                app_id: creds.appId,
                app_secret: creds.appSecret
            })
        })

        if (resp.code && resp.code !== 0) {
            throw new ChannelAuthError(`飞书凭证校验失败（code=${resp.code}: ${resp.msg ?? 'invalid app_id or app_secret'}）`)
        }
        if (!resp.tenant_access_token) {
            throw new ChannelAuthError('飞书未返回 tenant_access_token，请检查 App ID 与 App Secret')
        }
        return {
            token: resp.tenant_access_token,
            expireSec: resp.expire ?? 7200
        }
    }

    private async fetchJson<T>(url: string, init: RequestInit): Promise<T> {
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
            const res = await this.fetchFn(url, { ...init, signal: internal.signal })
            const raw = await res.text()
            if (!res.ok) {
                throw new Error(`Feishu HTTP ${res.status}`)
            }
            return (raw.trim() ? JSON.parse(raw) : {}) as T
        } finally {
            clearTimeout(timer)
            if (external) external.removeEventListener('abort', onExternalAbort)
        }
    }
}
