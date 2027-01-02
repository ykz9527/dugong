import type { DingTalkChannelCredentials, StoredAssistantChannelBinding, StoredChannelCredentials } from '../store'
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
    type WebSocketFactory
} from './types'

/**
 * Native DingTalk (钉钉) personal-assistant channel adapter using official
 * Stream Mode WebSocket long-connection (zero public URL required) + Open API.
 */

const DINGTALK_API_BASE = 'https://api.dingtalk.com'
const DINGTALK_BOT_TOPIC = '/v1.0/im/bot/messages/get'
const DEFAULT_API_TIMEOUT_MS = 15_000
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000
const INITIAL_RECONNECT_MS = 2_000
const MAX_RECONNECT_MS = 60_000

type CachedToken = {
    token: string
    expiresAt: number
}

function assertDingTalkCredentials(credentials: StoredChannelCredentials): DingTalkChannelCredentials {
    if (credentials.platform !== 'dingtalk') {
        throw new Error('Expected DingTalk credentials')
    }
    return credentials
}

function isAllowedDingTalkWebhook(rawUrl: string): boolean {
    try {
        const parsed = new URL(rawUrl)
        if (parsed.protocol !== 'https:') return false
        const host = parsed.hostname.toLowerCase()
        return host === 'oapi.dingtalk.com' || host.endsWith('.dingtalk.com')
    } catch {
        return false
    }
}

export class DingTalkChannelAdapter implements ChannelAdapter {
    private readonly fetchFn: FetchLike
    private readonly webSocketFactory: WebSocketFactory
    private readonly now: () => number
    private readonly reconnectBaseMs: number
    private readonly tokenCache = new Map<string, CachedToken>()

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
        const creds = assertDingTalkCredentials(rawCredentials)
        await this.fetchAccessToken(creds)
        return {}
    }

    async sendText(
        binding: StoredAssistantChannelBinding,
        text: string,
        replyContext?: ChannelReplyContext
    ): Promise<ChannelSendResult> {
        const creds = assertDingTalkCredentials(binding.credentials)

        // Prefer live sessionWebhook for direct replies when valid & unexpired.
        if (
            replyContext?.sessionWebhook
            && isAllowedDingTalkWebhook(replyContext.sessionWebhook)
            && (!replyContext.sessionWebhookExpiredAt || replyContext.sessionWebhookExpiredAt > this.now() + 5_000)
        ) {
            try {
                const res = await this.fetchWithTimeout(replyContext.sessionWebhook, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        msgtype: 'text',
                        text: { content: text }
                    })
                })
                if (res.ok) {
                    const raw = await res.text()
                    if (!raw.trim()) {
                        return {}
                    }
                    try {
                        const parsed = JSON.parse(raw) as { errcode?: unknown }
                        if (parsed.errcode === undefined || parsed.errcode === 0) {
                            return {}
                        }
                    } catch {
                        // Treat unparseable response as failure and fall back to oToMessages API.
                    }
                }
            } catch {
                // Fall through to oToMessages API if webhook request fails or times out.
            }
            // Fall through to oToMessages API if webhook expired, errored, or returned non-zero errcode.
        }

        const staffId = binding.targetUserId.trim()
        if (!staffId) {
            throw new Error('尚未获取到钉钉用户 Staff ID，请先在钉钉私聊给机器人发一条消息')
        }

        const sendOnce = async (forceRefresh: boolean): Promise<ChannelSendResult> => {
            const token = await this.getAccessToken(binding.id, creds, forceRefresh)
            const res = await this.fetchWithTimeout(`${DINGTALK_API_BASE}/v1.0/robot/oToMessages/batchSend`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-acs-dingtalk-access-token': token
                },
                body: JSON.stringify({
                    robotCode: creds.appId,
                    userIds: [staffId],
                    msgKey: 'sampleText',
                    msgParam: JSON.stringify({ content: text })
                })
            })
            const raw = await res.text()
            if (!res.ok) {
                if (!forceRefresh && res.status === 401) {
                    this.tokenCache.delete(binding.id)
                    return await sendOnce(true)
                }
                if (res.status === 401 || res.status === 403) {
                    throw new ChannelAuthError(`钉钉凭证失效或缺少单聊推送权限（HTTP ${res.status}）`)
                }
                throw new Error(`钉钉发送失败（HTTP ${res.status}）`)
            }
            const parsed = (raw.trim() ? JSON.parse(raw) : {}) as { processQueryKey?: string }
            return { messageId: parsed.processQueryKey }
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
            const creds = assertDingTalkCredentials(binding.credentials)

            try {
                const { endpoint, ticket } = await this.openStreamConnection(creds, signal)
                if (signal.aborted) return
                const separator = endpoint.includes('?') ? '&' : '?'
                const wsUrl = `${endpoint}${separator}ticket=${encodeURIComponent(ticket)}`
                backoffMs = this.reconnectBaseMs

                await this.connectStreamWs({
                    bindingId,
                    wsUrl,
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
                callbacks.logError(`dingtalk monitor error binding=${bindingId}`, error)
                await sleepAbortable(backoffMs, signal)
                backoffMs = Math.min(backoffMs * 2, MAX_RECONNECT_MS)
            }
        }
    }

    private async connectStreamWs(params: {
        bindingId: string
        wsUrl: string
        dedupe: BoundedDedupeSet
        callbacks: ChannelMonitorCallbacks
        signal: AbortSignal
    }): Promise<void> {
        const ws = this.webSocketFactory(params.wsUrl)
        return await new Promise<void>((resolve) => {
            let settled = false
            const finish = () => {
                if (settled) return
                settled = true
                params.signal.removeEventListener('abort', onAbort)
                resolve()
            }
            const onAbort = () => {
                try { ws.close(1000, 'shutdown') } catch {}
                finish()
            }
            params.signal.addEventListener('abort', onAbort, { once: true })

            ws.addEventListener('open', () => {
                params.callbacks.log(`dingtalk stream ws connected binding=${params.bindingId}`)
            })

            ws.addEventListener('message', (event) => {
                void (async () => {
                    if (typeof event.data !== 'string') return
                    let frame: {
                        type?: string
                        headers?: { messageId?: string; topic?: string }
                        data?: string
                    }
                    try {
                        frame = JSON.parse(event.data) as typeof frame
                    } catch {
                        return
                    }

                    const messageId = frame.headers?.messageId ?? ''
                    const topic = frame.headers?.topic ?? ''

                    if (frame.type === 'SYSTEM') {
                        if (topic === 'ping' && ws.readyState === WS_READY_STATE_OPEN) {
                            ws.send(JSON.stringify({
                                code: 200,
                                headers: {
                                    contentType: 'application/json',
                                    messageId
                                },
                                message: 'OK',
                                data: frame.data ?? '{}'
                            }))
                        } else if (topic === 'disconnect') {
                            try { ws.close(1000, 'server_disconnect') } catch {}
                        }
                        return
                    }

                    if (frame.type !== 'CALLBACK') return

                    // Acknowledge callback immediately.
                    if (ws.readyState === WS_READY_STATE_OPEN) {
                        try {
                            ws.send(JSON.stringify({
                                code: 200,
                                headers: {
                                    contentType: 'application/json',
                                    messageId
                                },
                                message: 'OK',
                                data: '{}'
                            }))
                        } catch {
                            // Ignore transient send error.
                        }
                    }

                    if (!frame.data) return
                    let body: {
                        msgId?: string
                        conversationType?: string
                        senderStaffId?: string
                        senderId?: string
                        msgtype?: string
                        text?: { content?: string }
                        sessionWebhook?: string
                        sessionWebhookExpiredTime?: number
                    }
                    try {
                        body = JSON.parse(frame.data) as typeof body
                    } catch {
                        return
                    }

                    // Private 1:1 chat only (`conversationType === '1'`).
                    if (body.conversationType && body.conversationType !== '1') return

                    const senderId = body.senderStaffId?.trim() || body.senderId?.trim() || ''
                    const text = body.text?.content?.trim() ?? ''
                    if (!senderId || !text) return

                    const dedupeKey = body.msgId?.trim() || messageId
                    if (dedupeKey) {
                        if (params.dedupe.has(dedupeKey)) return
                        params.dedupe.add(dedupeKey)
                    }

                    const replyContext: ChannelReplyContext = {}
                    if (body.sessionWebhook && isAllowedDingTalkWebhook(body.sessionWebhook)) {
                        replyContext.sessionWebhook = body.sessionWebhook
                        if (typeof body.sessionWebhookExpiredTime === 'number') {
                            replyContext.sessionWebhookExpiredAt = body.sessionWebhookExpiredTime
                        }
                    }

                    await params.callbacks.onInbound({
                        senderId,
                        text,
                        messageId: body.msgId?.trim() || undefined,
                        replyContext
                    })
                })().catch((err) => {
                    params.callbacks.logError(`dingtalk inbound error binding=${params.bindingId}`, err)
                })
            })

            ws.addEventListener('error', (err) => {
                if (!params.signal.aborted) {
                    params.callbacks.logError(`dingtalk ws error binding=${params.bindingId}`, err)
                }
            })

            ws.addEventListener('close', () => {
                finish()
            })
        })
    }

    private async openStreamConnection(
        creds: DingTalkChannelCredentials,
        signal?: AbortSignal
    ): Promise<{ endpoint: string; ticket: string }> {
        const res = await this.fetchWithTimeout(`${DINGTALK_API_BASE}/v1.0/gateway/connections/open`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                clientId: creds.appId,
                clientSecret: creds.appSecret,
                subscriptions: [{ type: 'CALLBACK', topic: DINGTALK_BOT_TOPIC }],
                ua: 'dugong/1.0'
            }),
            signal
        })
        const raw = await res.text()
        if (res.status === 401 || res.status === 403) {
            throw new ChannelAuthError(`钉钉 Stream 鉴权失败（HTTP ${res.status}），请检查 Client ID 与 Client Secret`)
        }
        if (!res.ok) {
            throw new Error(`建立钉钉 Stream 连接失败（HTTP ${res.status}）`)
        }
        const parsed = (raw.trim() ? JSON.parse(raw) : {}) as { endpoint?: string; ticket?: string }
        if (!parsed.endpoint || !parsed.ticket) {
            throw new Error('钉钉未返回 Stream endpoint / ticket，请确认机器人已开启 Stream 模式')
        }
        return { endpoint: parsed.endpoint, ticket: parsed.ticket }
    }

    private async getAccessToken(
        bindingId: string,
        creds: DingTalkChannelCredentials,
        forceRefresh: boolean
    ): Promise<string> {
        if (!forceRefresh) {
            const cached = this.tokenCache.get(bindingId)
            if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.now()) {
                return cached.token
            }
        }
        const { token, expireSec } = await this.fetchAccessToken(creds)
        this.tokenCache.set(bindingId, {
            token,
            expiresAt: this.now() + Math.max(60, expireSec) * 1000
        })
        return token
    }

    private async fetchAccessToken(
        creds: DingTalkChannelCredentials
    ): Promise<{ token: string; expireSec: number }> {
        const res = await this.fetchWithTimeout(`${DINGTALK_API_BASE}/v1.0/oauth2/accessToken`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                appKey: creds.appId,
                appSecret: creds.appSecret
            })
        })
        const raw = await res.text()
        if (!res.ok) {
            throw new ChannelAuthError(`钉钉凭证校验失败（HTTP ${res.status}），请检查 Client ID 与 Client Secret`)
        }
        const parsed = (raw.trim() ? JSON.parse(raw) : {}) as { accessToken?: string; expireIn?: number }
        if (!parsed.accessToken) {
            throw new ChannelAuthError('钉钉未返回 accessToken，请检查 Client ID 与 Client Secret')
        }
        return {
            token: parsed.accessToken,
            expireSec: parsed.expireIn ?? 7200
        }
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
