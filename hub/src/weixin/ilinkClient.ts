import crypto from 'node:crypto'

/**
 * Minimal native client for Tencent's official Weixin iLink Bot HTTP/JSON protocol.
 *
 * Mirrors the wire format verified in `@tencent-weixin/openclaw-weixin@2.4.10`
 * without pulling in any external host framework dependency.
 *
 * Security invariant: bearer tokens and context tokens are never logged or
 * interpolated into thrown error messages.
 */

export const DEFAULT_ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const DEFAULT_ILINK_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'
export const DEFAULT_ILINK_BOT_TYPE = '3'
export const STALE_TOKEN_ERRCODE = -14

const ILINK_APP_ID = 'bot'
const ILINK_COMPAT_VERSION = '2.4.10'
const DUGONG_BOT_AGENT = 'dugong/1.0.0'

const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000
const DEFAULT_API_TIMEOUT_MS = 15_000
const DEFAULT_CONFIG_TIMEOUT_MS = 10_000

function buildClientVersion(version: string): number {
    const parts = version.split('.').map((p) => Number.parseInt(p, 10))
    const major = parts[0] ?? 0
    const minor = parts[1] ?? 0
    const patch = parts[2] ?? 0
    return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff)
}

const ILINK_CLIENT_VERSION = String(buildClientVersion(ILINK_COMPAT_VERSION))

export const IlinkMessageType = {
    NONE: 0,
    USER: 1,
    BOT: 2
} as const

export const IlinkMessageItemType = {
    NONE: 0,
    TEXT: 1,
    IMAGE: 2,
    VOICE: 3,
    FILE: 4,
    VIDEO: 5,
    TOOL_CALL_START: 11,
    TOOL_CALL_RESULT: 12
} as const

export const IlinkMessageState = {
    NEW: 0,
    GENERATING: 1,
    FINISH: 2
} as const

export const IlinkTypingStatus = {
    TYPING: 1,
    CANCEL: 2
} as const

export type IlinkBaseInfo = {
    channel_version: string
    bot_agent: string
}

export type IlinkMessageItem = {
    type?: number
    create_time_ms?: number
    is_completed?: boolean
    msg_id?: string
    text_item?: { text?: string }
    voice_item?: { text?: string }
    file_item?: { file_name?: string }
    tool_call_start_item?: { tool_name?: string; tool_call_id?: string }
    tool_call_result_item?: { tool_name?: string; tool_call_id?: string; status?: string }
}

export type IlinkWeixinMessage = {
    seq?: number
    message_id?: string
    from_user_id?: string
    to_user_id?: string
    client_id?: string
    create_time_ms?: number
    session_id?: string
    message_type?: number
    message_state?: number
    item_list?: IlinkMessageItem[]
    context_token?: string
    run_id?: string
}

export type IlinkQrCodeResponse = {
    qrcode: string
    qrcode_img_content: string
}

export type IlinkQrStatusValue =
    | 'wait'
    | 'scaned'
    | 'confirmed'
    | 'expired'
    | 'scaned_but_redirect'
    | 'need_verifycode'
    | 'verify_code_blocked'
    | 'binded_redirect'

export type IlinkQrStatusResponse = {
    status: IlinkQrStatusValue
    bot_token?: string
    ilink_bot_id?: string
    baseurl?: string
    ilink_user_id?: string
    redirect_host?: string
}

export type IlinkGetUpdatesResp = {
    ret?: number
    errcode?: number
    errmsg?: string
    msgs?: IlinkWeixinMessage[]
    get_updates_buf?: string
    longpolling_timeout_ms?: number
}

export type IlinkSendMessageResp = {
    message_id?: string
    ret?: number
    errcode?: number
    errmsg?: string
}

export type IlinkGetConfigResp = {
    ret?: number
    errcode?: number
    errmsg?: string
    typing_ticket?: string
}

export type IlinkStatusResp = {
    ret?: number
    errcode?: number
    errmsg?: string
}

export type IlinkApiOptions = {
    baseUrl: string
    token?: string
    timeoutMs?: number
    abortSignal?: AbortSignal
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export class IlinkApiError extends Error {
    readonly ret?: number
    readonly errcode?: number
    readonly errmsg?: string
    readonly httpStatus?: number

    constructor(
        message: string,
        opts?: { ret?: number; errcode?: number; errmsg?: string; httpStatus?: number }
    ) {
        super(message)
        this.name = 'IlinkApiError'
        this.ret = opts?.ret
        this.errcode = opts?.errcode
        this.errmsg = opts?.errmsg
        this.httpStatus = opts?.httpStatus
    }

    get isStaleToken(): boolean {
        return this.errcode === STALE_TOKEN_ERRCODE || this.ret === STALE_TOKEN_ERRCODE
    }

    get isContextWindowError(): boolean {
        return this.ret === -2 || this.errcode === -2
    }
}

const LOSSLESS_ID_FIELDS = new Set(['message_id', 'msg_id', 'svr_id'])

/**
 * Quote uint64 message identifier fields before `JSON.parse` so 64-bit ids
 * survive intact as strings.
 */
export function parseIlinkJson<T>(rawText: string): T {
    let output = ''
    let index = 0
    while (index < rawText.length) {
        if (rawText[index] !== '"') {
            output += rawText[index++]
            continue
        }

        const stringStart = index
        index += 1
        let escaped = false
        while (index < rawText.length) {
            const char = rawText[index++]
            if (escaped) {
                escaped = false
            } else if (char === '\\') {
                escaped = true
            } else if (char === '"') {
                break
            }
        }
        const stringToken = rawText.slice(stringStart, index)
        output += stringToken

        let cursor = index
        while (/\s/.test(rawText[cursor] ?? '')) cursor += 1
        if (rawText[cursor] !== ':') continue

        let key: unknown
        try {
            key = JSON.parse(stringToken)
        } catch {
            continue
        }
        if (typeof key !== 'string' || !LOSSLESS_ID_FIELDS.has(key)) continue

        output += rawText.slice(index, cursor + 1)
        cursor += 1
        while (/\s/.test(rawText[cursor] ?? '')) {
            output += rawText[cursor++]
        }
        const numberStart = cursor
        if (rawText[cursor] === '-') cursor += 1
        while (/\d/.test(rawText[cursor] ?? '')) cursor += 1
        if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === '-')) {
            output += `"${rawText.slice(numberStart, cursor)}"`
            index = cursor
        } else {
            index = numberStart
        }
    }
    return JSON.parse(output) as T
}

function ensureTrailingSlash(url: string): string {
    return url.endsWith('/') ? url : `${url}/`
}

function randomWechatUin(): string {
    const uint32 = crypto.randomBytes(4).readUInt32BE(0)
    return Buffer.from(String(uint32), 'utf-8').toString('base64')
}

function buildBaseInfo(): IlinkBaseInfo {
    return {
        channel_version: ILINK_COMPAT_VERSION,
        bot_agent: DUGONG_BOT_AGENT
    }
}

function buildCommonHeaders(): Record<string, string> {
    return {
        'iLink-App-Id': ILINK_APP_ID,
        'iLink-App-ClientVersion': ILINK_CLIENT_VERSION
    }
}

function buildPostHeaders(token?: string): Record<string, string> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        AuthorizationType: 'ilink_bot_token',
        'X-WECHAT-UIN': randomWechatUin(),
        ...buildCommonHeaders()
    }
    if (token?.trim()) {
        headers.Authorization = `Bearer ${token.trim()}`
    }
    return headers
}

function combineAbortSignals(internal?: AbortController, external?: AbortSignal): {
    signal?: AbortSignal
    cleanup: () => void
} {
    if (!external) return { signal: internal?.signal, cleanup: () => {} }
    if (!internal) return { signal: external, cleanup: () => {} }
    if (external.aborted) {
        internal.abort()
        return { signal: internal.signal, cleanup: () => {} }
    }
    const onAbort = () => internal.abort()
    external.addEventListener('abort', onAbort, { once: true })
    return {
        signal: internal.signal,
        cleanup: () => external.removeEventListener('abort', onAbort)
    }
}

const ALLOWED_WEIXIN_ROOT_DOMAINS = ['weixin.qq.com', 'wechat.com', 'wx.qq.com', 'qq.com'] as const

function isOfficialWeixinHostname(hostname: string): boolean {
    const lower = hostname.toLowerCase()
    return ALLOWED_WEIXIN_ROOT_DOMAINS.some((root) => lower === root || lower.endsWith(`.${root}`))
}

export function normalizeRedirectBaseUrl(host?: string | null): string | null {
    const trimmed = host?.trim()
    if (!trimmed || trimmed.length > 253) return null
    if (/^http:\/\//i.test(trimmed)) return null
    const candidate = /^https:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
    try {
        const parsed = new URL(candidate)
        if (parsed.protocol !== 'https:') return null
        if (parsed.username || parsed.password) return null
        if (parsed.pathname && parsed.pathname !== '/') return null
        if (parsed.search || parsed.hash) return null
        if (!isOfficialWeixinHostname(parsed.hostname)) return null
        return parsed.origin
    } catch {
        return null
    }
}

export function isValidRedirectHost(host: string): boolean {
    return normalizeRedirectBaseUrl(host) !== null
}

export function normalizeIlinkBaseUrl(raw?: string | null): string {
    const trimmed = raw?.trim()
    if (!trimmed) return DEFAULT_ILINK_BASE_URL
    try {
        const parsed = new URL(trimmed)
        if (parsed.protocol !== 'https:') return DEFAULT_ILINK_BASE_URL
        if (!isOfficialWeixinHostname(parsed.hostname)) return DEFAULT_ILINK_BASE_URL
        return parsed.origin
    } catch {
        return DEFAULT_ILINK_BASE_URL
    }
}

export class IlinkClient {
    private readonly fetchFn: FetchLike

    constructor(opts?: { fetchFn?: FetchLike }) {
        this.fetchFn = opts?.fetchFn ?? ((input, init) => fetch(input, init))
    }

    private async getRaw(params: {
        baseUrl: string
        endpoint: string
        timeoutMs?: number
        label: string
        abortSignal?: AbortSignal
    }): Promise<string> {
        const url = new URL(params.endpoint, ensureTrailingSlash(params.baseUrl))
        const internal = params.timeoutMs && params.timeoutMs > 0 ? new AbortController() : undefined
        const timer = internal && params.timeoutMs
            ? setTimeout(() => internal.abort(), params.timeoutMs)
            : undefined
        const { signal, cleanup } = combineAbortSignals(internal, params.abortSignal)
        try {
            const res = await this.fetchFn(url.toString(), {
                method: 'GET',
                headers: buildCommonHeaders(),
                ...(signal ? { signal } : {})
            })
            const rawText = await res.text()
            if (!res.ok) {
                throw new IlinkApiError(`${params.label} failed with HTTP ${res.status}`, { httpStatus: res.status })
            }
            return rawText
        } finally {
            if (timer !== undefined) clearTimeout(timer)
            cleanup()
        }
    }

    private async postRaw(params: {
        baseUrl: string
        endpoint: string
        body: string
        token?: string
        timeoutMs?: number
        label: string
        abortSignal?: AbortSignal
    }): Promise<string> {
        const url = new URL(params.endpoint, ensureTrailingSlash(params.baseUrl))
        const internal = params.timeoutMs && params.timeoutMs > 0 ? new AbortController() : undefined
        const timer = internal && params.timeoutMs
            ? setTimeout(() => internal.abort(), params.timeoutMs)
            : undefined
        const { signal, cleanup } = combineAbortSignals(internal, params.abortSignal)
        try {
            const res = await this.fetchFn(url.toString(), {
                method: 'POST',
                headers: buildPostHeaders(params.token),
                body: params.body,
                ...(signal ? { signal } : {})
            })
            const rawText = await res.text()
            if (!res.ok) {
                throw new IlinkApiError(`${params.label} failed with HTTP ${res.status}`, { httpStatus: res.status })
            }
            return rawText
        } finally {
            if (timer !== undefined) clearTimeout(timer)
            cleanup()
        }
    }

    async fetchQrCode(params?: {
        baseUrl?: string
        botType?: string
        localTokenList?: string[]
        abortSignal?: AbortSignal
    }): Promise<IlinkQrCodeResponse> {
        const baseUrl = params?.baseUrl || DEFAULT_ILINK_BASE_URL
        const botType = params?.botType || DEFAULT_ILINK_BOT_TYPE
        const rawText = await this.postRaw({
            baseUrl,
            endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
            body: JSON.stringify({
                local_token_list: (params?.localTokenList ?? []).slice(0, 10)
            }),
            timeoutMs: DEFAULT_API_TIMEOUT_MS,
            label: 'fetchQrCode',
            abortSignal: params?.abortSignal
        })
        const parsed = JSON.parse(rawText) as Partial<IlinkQrCodeResponse>
        if (!parsed.qrcode || !parsed.qrcode_img_content) {
            throw new IlinkApiError('fetchQrCode returned incomplete QR payload')
        }
        return {
            qrcode: parsed.qrcode,
            qrcode_img_content: parsed.qrcode_img_content
        }
    }

    async pollQrStatus(params: {
        baseUrl: string
        qrcode: string
        verifyCode?: string
        timeoutMs?: number
        abortSignal?: AbortSignal
    }): Promise<IlinkQrStatusResponse> {
        let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(params.qrcode)}`
        if (params.verifyCode) {
            endpoint += `&verify_code=${encodeURIComponent(params.verifyCode)}`
        }
        try {
            const rawText = await this.getRaw({
                baseUrl: params.baseUrl,
                endpoint,
                timeoutMs: params.timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS,
                label: 'pollQrStatus',
                abortSignal: params.abortSignal
            })
            return JSON.parse(rawText) as IlinkQrStatusResponse
        } catch (error) {
            if (params.abortSignal?.aborted) {
                return { status: 'wait' }
            }
            if (error instanceof Error && error.name === 'AbortError') {
                return { status: 'wait' }
            }
            // Match official openclaw-weixin: treat gateway timeouts (5xx) and transient
            // network/socket resets as wait so QR long-polling keeps retrying.
            if (error instanceof IlinkApiError) {
                if (error.httpStatus && error.httpStatus >= 400 && error.httpStatus < 500) {
                    throw error
                }
                return { status: 'wait' }
            }
            return { status: 'wait' }
        }
    }

    async notifyStart(opts: IlinkApiOptions): Promise<IlinkStatusResp> {
        const rawText = await this.postRaw({
            baseUrl: opts.baseUrl,
            endpoint: 'ilink/bot/msg/notifystart',
            body: JSON.stringify({ base_info: buildBaseInfo() }),
            token: opts.token,
            timeoutMs: opts.timeoutMs ?? DEFAULT_CONFIG_TIMEOUT_MS,
            label: 'notifyStart',
            abortSignal: opts.abortSignal
        })
        return JSON.parse(rawText) as IlinkStatusResp
    }

    async notifyStop(opts: IlinkApiOptions): Promise<IlinkStatusResp> {
        const rawText = await this.postRaw({
            baseUrl: opts.baseUrl,
            endpoint: 'ilink/bot/msg/notifystop',
            body: JSON.stringify({ base_info: buildBaseInfo() }),
            token: opts.token,
            timeoutMs: opts.timeoutMs ?? DEFAULT_CONFIG_TIMEOUT_MS,
            label: 'notifyStop'
        })
        return JSON.parse(rawText) as IlinkStatusResp
    }

    async getUpdates(opts: IlinkApiOptions & { getUpdatesBuf?: string }): Promise<IlinkGetUpdatesResp> {
        try {
            const rawText = await this.postRaw({
                baseUrl: opts.baseUrl,
                endpoint: 'ilink/bot/getupdates',
                body: JSON.stringify({
                    get_updates_buf: opts.getUpdatesBuf ?? '',
                    base_info: buildBaseInfo()
                }),
                token: opts.token,
                timeoutMs: opts.timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS,
                label: 'getUpdates',
                abortSignal: opts.abortSignal
            })
            return parseIlinkJson<IlinkGetUpdatesResp>(rawText)
        } catch (error) {
            if (error instanceof Error && error.name === 'AbortError') {
                return { ret: 0, msgs: [], get_updates_buf: opts.getUpdatesBuf }
            }
            throw error
        }
    }

    async sendTextMessage(
        opts: IlinkApiOptions & {
            toUserId: string
            text: string
            contextToken?: string | null
            clientId?: string
        }
    ): Promise<{ clientId: string; serverMessageId?: string }> {
        const clientId = opts.clientId ?? `dugong-wx-${crypto.randomUUID()}`
        const rawText = await this.postRaw({
            baseUrl: opts.baseUrl,
            endpoint: 'ilink/bot/sendmessage',
            body: JSON.stringify({
                msg: {
                    from_user_id: '',
                    to_user_id: opts.toUserId,
                    client_id: clientId,
                    message_type: IlinkMessageType.BOT,
                    message_state: IlinkMessageState.FINISH,
                    item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: opts.text } }],
                    ...(opts.contextToken ? { context_token: opts.contextToken } : {})
                },
                base_info: buildBaseInfo()
            }),
            token: opts.token,
            timeoutMs: opts.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
            label: 'sendMessage',
            abortSignal: opts.abortSignal
        })
        const resp = rawText.trim() ? parseIlinkJson<IlinkSendMessageResp>(rawText) : {}
        if ((resp.ret !== undefined && resp.ret !== 0) || (resp.errcode !== undefined && resp.errcode !== 0)) {
            throw new IlinkApiError(
                `sendMessage failed (ret=${resp.ret ?? 0}, errcode=${resp.errcode ?? 0}, errmsg=${resp.errmsg ?? 'none'})`,
                { ret: resp.ret, errcode: resp.errcode, errmsg: resp.errmsg }
            )
        }
        return {
            clientId,
            ...(resp.message_id ? { serverMessageId: resp.message_id } : {})
        }
    }

    async getConfig(
        opts: IlinkApiOptions & { ilinkUserId: string; contextToken?: string | null }
    ): Promise<IlinkGetConfigResp> {
        const rawText = await this.postRaw({
            baseUrl: opts.baseUrl,
            endpoint: 'ilink/bot/getconfig',
            body: JSON.stringify({
                ilink_user_id: opts.ilinkUserId,
                ...(opts.contextToken ? { context_token: opts.contextToken } : {}),
                base_info: buildBaseInfo()
            }),
            token: opts.token,
            timeoutMs: opts.timeoutMs ?? DEFAULT_CONFIG_TIMEOUT_MS,
            label: 'getConfig',
            abortSignal: opts.abortSignal
        })
        return JSON.parse(rawText) as IlinkGetConfigResp
    }

    async sendTyping(
        opts: IlinkApiOptions & {
            ilinkUserId: string
            typingTicket: string
            status: (typeof IlinkTypingStatus)[keyof typeof IlinkTypingStatus]
        }
    ): Promise<void> {
        await this.postRaw({
            baseUrl: opts.baseUrl,
            endpoint: 'ilink/bot/sendtyping',
            body: JSON.stringify({
                ilink_user_id: opts.ilinkUserId,
                typing_ticket: opts.typingTicket,
                status: opts.status,
                base_info: buildBaseInfo()
            }),
            token: opts.token,
            timeoutMs: opts.timeoutMs ?? DEFAULT_CONFIG_TIMEOUT_MS,
            label: 'sendTyping',
            abortSignal: opts.abortSignal
        })
    }
}
