import crypto from 'node:crypto'
import {
    aes128EcbPaddedSize,
    buildCdnDownloadUrl,
    buildCdnUploadUrl,
    decryptAes128Ecb,
    DEFAULT_WEIXIN_CDN_BASE_URL,
    encodeOutboundAesKey,
    encryptAes128Ecb,
    isOfficialWeixinHostname,
    normalizeIlinkCdnBaseUrl,
    parseIlinkAesKey,
    redactUrlForLog,
    validateWeixinCdnUrl,
    WeixinCdnSecurityError,
    WeixinMediaTooLargeError
} from './mediaCrypto'

/**
 * Minimal native client for Tencent's official Weixin iLink Bot HTTP/JSON protocol.
 *
 * Mirrors the wire format verified in `@tencent-weixin/openclaw-weixin@2.4.10`
 * without pulling in any external host framework dependency.
 *
 * Security invariant: bearer tokens, AES keys, signed CDN query params, and
 * context tokens are never logged or interpolated into thrown error messages.
 */

export const DEFAULT_ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const DEFAULT_ILINK_CDN_BASE_URL = DEFAULT_WEIXIN_CDN_BASE_URL
export const DEFAULT_ILINK_BOT_TYPE = '3'
export const STALE_TOKEN_ERRCODE = -14

export { normalizeIlinkCdnBaseUrl }

const ILINK_APP_ID = 'bot'
const ILINK_COMPAT_VERSION = '2.4.10'
const DUGONG_BOT_AGENT = 'dugong/1.0.0'

const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000
const DEFAULT_API_TIMEOUT_MS = 15_000
const DEFAULT_CONFIG_TIMEOUT_MS = 10_000
const DEFAULT_CDN_TIMEOUT_MS = 60_000
const CDN_UPLOAD_MAX_RETRIES = 3
const CDN_MAX_REDIRECTS = 2

function buildClientVersion(version: string): number {
    const parts = version.split('.').map((p) => Number.parseInt(p, 10))
    const major = parts[0] ?? 0
    const minor = parts[1] ?? 0
    const patch = parts[2] ?? 0
    return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff)
}

const ILINK_CLIENT_VERSION = String(buildClientVersion(ILINK_COMPAT_VERSION))

export const IlinkUploadMediaType = {
    IMAGE: 1,
    VIDEO: 2,
    FILE: 3,
    VOICE: 4
} as const

export type IlinkUploadMediaTypeValue = (typeof IlinkUploadMediaType)[keyof typeof IlinkUploadMediaType]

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

export type IlinkCdnMedia = {
    encrypt_query_param?: string
    aes_key?: string
    encrypt_type?: number
    full_url?: string
}

export type IlinkImageItem = {
    media?: IlinkCdnMedia
    thumb_media?: IlinkCdnMedia
    aeskey?: string
    url?: string
    mid_size?: number
    thumb_size?: number
    thumb_height?: number
    thumb_width?: number
    hd_size?: number
}

export type IlinkVoiceItem = {
    media?: IlinkCdnMedia
    encode_type?: number
    bits_per_sample?: number
    sample_rate?: number
    playtime?: number
    text?: string
}

export type IlinkFileItem = {
    media?: IlinkCdnMedia
    file_name?: string
    md5?: string
    len?: string
}

export type IlinkVideoItem = {
    media?: IlinkCdnMedia
    video_size?: number
    play_length?: number
    video_md5?: string
    thumb_media?: IlinkCdnMedia
    thumb_size?: number
    thumb_height?: number
    thumb_width?: number
}

export type IlinkPartialText = {
    start: string
    end: string
    startindex: number
    endindex: number
    quotemd5: string
}

export type IlinkRefMessage = {
    message_item?: IlinkMessageItem
    title?: string
    svr_id?: string
    partial_text?: IlinkPartialText
}

export type IlinkMessageItem = {
    type?: number
    create_time_ms?: number
    update_time_ms?: number
    is_completed?: boolean
    msg_id?: string
    ref_msg?: IlinkRefMessage
    text_item?: { text?: string }
    image_item?: IlinkImageItem
    voice_item?: IlinkVoiceItem
    file_item?: IlinkFileItem
    video_item?: IlinkVideoItem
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

export type IlinkGetUploadUrlReq = {
    filekey: string
    media_type: IlinkUploadMediaTypeValue
    to_user_id: string
    rawsize: number
    rawfilemd5: string
    filesize: number
    thumb_rawsize?: number
    thumb_rawfilemd5?: string
    thumb_filesize?: number
    no_need_thumb?: boolean
    aeskey: string
}

export type IlinkGetUploadUrlResp = {
    ret?: number
    errcode?: number
    errmsg?: string
    upload_param?: string
    thumb_upload_param?: string
    upload_full_url?: string
}

export type IlinkUploadedMedia = {
    filekey: string
    downloadEncryptedQueryParam: string
    /** 32-char lowercase hex AES-128 key; never log. */
    aeskeyHex: string
    fileSize: number
    fileSizeCiphertext: number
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

async function readBoundedResponseBuffer(res: Response, maxBytes: number): Promise<Buffer> {
    const contentLengthHeader = res.headers.get('content-length')
    if (contentLengthHeader) {
        const declared = Number.parseInt(contentLengthHeader, 10)
        if (Number.isFinite(declared) && declared > maxBytes) {
            try {
                await res.body?.cancel()
            } catch {
                // Ignore stream cancel errors.
            }
            throw new WeixinMediaTooLargeError(maxBytes, declared)
        }
    }

    if (!res.body) {
        const buf = Buffer.from(await res.arrayBuffer())
        if (buf.byteLength > maxBytes) {
            throw new WeixinMediaTooLargeError(maxBytes, buf.byteLength)
        }
        return buf
    }

    const reader = res.body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    try {
        while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value || value.byteLength === 0) continue
            total += value.byteLength
            if (total > maxBytes) {
                await reader.cancel().catch(() => {})
                throw new WeixinMediaTooLargeError(maxBytes, total)
            }
            chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
        }
        return Buffer.concat(chunks, total)
    } finally {
        reader.releaseLock()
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

    /**
     * Perform a CDN HTTP request with SSRF-protected URL validation, explicit
     * timeout, and manual redirect validation across official Weixin domains only.
     */
    private async fetchValidatedCdn(params: {
        rawUrl: string
        method: 'GET' | 'POST'
        headers?: Record<string, string>
        body?: Uint8Array
        timeoutMs?: number
        abortSignal?: AbortSignal
    }): Promise<Response> {
        let currentUrl = validateWeixinCdnUrl(params.rawUrl).toString()
        const timeoutMs = params.timeoutMs ?? DEFAULT_CDN_TIMEOUT_MS
        const internal = timeoutMs > 0 ? new AbortController() : undefined
        const timer = internal && timeoutMs > 0
            ? setTimeout(() => internal.abort(), timeoutMs)
            : undefined
        const { signal, cleanup } = combineAbortSignals(internal, params.abortSignal)

        try {
            for (let hop = 0; hop <= CDN_MAX_REDIRECTS; hop += 1) {
                let res: Response
                try {
                    res = await this.fetchFn(currentUrl, {
                        method: params.method,
                        headers: params.headers,
                        ...(params.body ? { body: params.body } : {}),
                        redirect: 'manual',
                        ...(signal ? { signal } : {})
                    })
                } catch (error) {
                    if (error instanceof Error && error.name === 'AbortError') {
                        throw error
                    }
                    if (error instanceof WeixinCdnSecurityError) {
                        throw error
                    }
                    throw new IlinkApiError(`CDN ${params.method} transport failed at ${redactUrlForLog(currentUrl)}`)
                }

                const isRedirect = res.status >= 300 && res.status < 400
                if (!isRedirect) {
                    return res
                }

                // For POST uploads only permit 307/308 method-preserving redirects;
                // for GET downloads allow standard 301/302/303/307/308 within Weixin CDN.
                const allowedStatus = params.method === 'POST'
                    ? (res.status === 307 || res.status === 308)
                    : (res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308)
                const location = res.headers.get('location')
                await res.body?.cancel().catch(() => {})
                if (!allowedStatus || !location || hop === CDN_MAX_REDIRECTS) {
                    throw new WeixinCdnSecurityError(`CDN redirect rejected (HTTP ${res.status} at ${redactUrlForLog(currentUrl)})`)
                }
                const resolvedNext = new URL(location, currentUrl).toString()
                currentUrl = validateWeixinCdnUrl(resolvedNext).toString()
            }
            throw new WeixinCdnSecurityError('CDN exceeded maximum redirect hops')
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

    async getUploadUrl(opts: IlinkApiOptions & IlinkGetUploadUrlReq): Promise<IlinkGetUploadUrlResp> {
        const rawText = await this.postRaw({
            baseUrl: opts.baseUrl,
            endpoint: 'ilink/bot/getuploadurl',
            body: JSON.stringify({
                filekey: opts.filekey,
                media_type: opts.media_type,
                to_user_id: opts.to_user_id,
                rawsize: opts.rawsize,
                rawfilemd5: opts.rawfilemd5,
                filesize: opts.filesize,
                ...(opts.thumb_rawsize !== undefined ? { thumb_rawsize: opts.thumb_rawsize } : {}),
                ...(opts.thumb_rawfilemd5 !== undefined ? { thumb_rawfilemd5: opts.thumb_rawfilemd5 } : {}),
                ...(opts.thumb_filesize !== undefined ? { thumb_filesize: opts.thumb_filesize } : {}),
                no_need_thumb: opts.no_need_thumb ?? true,
                aeskey: opts.aeskey,
                base_info: buildBaseInfo()
            }),
            token: opts.token,
            timeoutMs: opts.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
            label: 'getUploadUrl',
            abortSignal: opts.abortSignal
        })
        const resp = rawText.trim() ? (JSON.parse(rawText) as IlinkGetUploadUrlResp) : {}
        if ((resp.ret !== undefined && resp.ret !== 0) || (resp.errcode !== undefined && resp.errcode !== 0)) {
            throw new IlinkApiError(
                `getUploadUrl failed (ret=${resp.ret ?? 0}, errcode=${resp.errcode ?? 0}, errmsg=${resp.errmsg ?? 'none'})`,
                { ret: resp.ret, errcode: resp.errcode, errmsg: resp.errmsg }
            )
        }
        return resp
    }

    /**
     * Encrypt a buffer with AES-128-ECB, obtain a pre-signed upload URL via
     * `getuploadurl`, and POST ciphertext to the Weixin CDN with retry & SSRF checks.
     */
    async uploadEncryptedMedia(
        opts: IlinkApiOptions & {
            cdnBaseUrl: string
            toUserId: string
            mediaType: IlinkUploadMediaTypeValue
            plaintext: Buffer
            cdnTimeoutMs?: number
        }
    ): Promise<IlinkUploadedMedia> {
        const rawsize = opts.plaintext.byteLength
        const rawfilemd5 = crypto.createHash('md5').update(opts.plaintext).digest('hex')
        const filesize = aes128EcbPaddedSize(rawsize)
        const filekey = crypto.randomBytes(16).toString('hex')
        const aesKeyRaw = crypto.randomBytes(16)
        const aeskeyHex = aesKeyRaw.toString('hex')

        const uploadUrlResp = await this.getUploadUrl({
            baseUrl: opts.baseUrl,
            token: opts.token,
            timeoutMs: opts.timeoutMs,
            abortSignal: opts.abortSignal,
            filekey,
            media_type: opts.mediaType,
            to_user_id: opts.toUserId,
            rawsize,
            rawfilemd5,
            filesize,
            no_need_thumb: true,
            aeskey: aeskeyHex
        })

        const uploadFullUrl = uploadUrlResp.upload_full_url?.trim()
        const uploadParam = uploadUrlResp.upload_param?.trim()
        let cdnUrl: string
        if (uploadFullUrl) {
            cdnUrl = validateWeixinCdnUrl(uploadFullUrl).toString()
        } else if (uploadParam) {
            cdnUrl = validateWeixinCdnUrl(
                buildCdnUploadUrl({
                    cdnBaseUrl: opts.cdnBaseUrl,
                    uploadParam,
                    filekey
                })
            ).toString()
        } else {
            throw new IlinkApiError('getUploadUrl returned neither upload_full_url nor upload_param')
        }

        const ciphertext = encryptAes128Ecb(opts.plaintext, aesKeyRaw)
        const payload = new Uint8Array(ciphertext.buffer, ciphertext.byteOffset, ciphertext.byteLength)

        let lastError: unknown
        for (let attempt = 1; attempt <= CDN_UPLOAD_MAX_RETRIES; attempt += 1) {
            try {
                const res = await this.fetchValidatedCdn({
                    rawUrl: cdnUrl,
                    method: 'POST',
                    headers: { 'Content-Type': 'application/octet-stream' },
                    body: payload,
                    timeoutMs: opts.cdnTimeoutMs ?? DEFAULT_CDN_TIMEOUT_MS,
                    abortSignal: opts.abortSignal
                })

                if (res.status >= 400 && res.status < 500) {
                    const errHeader = res.headers.get('x-error-message')
                    await res.body?.cancel().catch(() => {})
                    throw new IlinkApiError(
                        `CDN upload rejected with HTTP ${res.status}${errHeader ? ` (${errHeader.slice(0, 120)})` : ''}`,
                        { httpStatus: res.status }
                    )
                }
                if (res.status !== 200) {
                    const errHeader = res.headers.get('x-error-message')
                    await res.body?.cancel().catch(() => {})
                    throw new IlinkApiError(
                        `CDN upload server error HTTP ${res.status}${errHeader ? ` (${errHeader.slice(0, 120)})` : ''}`,
                        { httpStatus: res.status }
                    )
                }

                const downloadParam = res.headers.get('x-encrypted-param')?.trim()
                await res.body?.cancel().catch(() => {})
                if (!downloadParam) {
                    throw new IlinkApiError('CDN upload response missing x-encrypted-param header')
                }

                return {
                    filekey,
                    downloadEncryptedQueryParam: downloadParam,
                    aeskeyHex,
                    fileSize: rawsize,
                    fileSizeCiphertext: filesize
                }
            } catch (error) {
                lastError = error
                if (error instanceof WeixinCdnSecurityError) throw error
                if (error instanceof IlinkApiError && error.httpStatus && error.httpStatus >= 400 && error.httpStatus < 500) {
                    throw error
                }
                if (opts.abortSignal?.aborted) {
                    throw error
                }
                if (attempt === CDN_UPLOAD_MAX_RETRIES) {
                    break
                }
            }
        }

        throw lastError instanceof Error
            ? lastError
            : new IlinkApiError(`CDN upload failed after ${CDN_UPLOAD_MAX_RETRIES} attempts`)
    }

    /**
     * Download media bytes from Weixin CDN with domain allowlist validation,
     * streaming size enforcement, timeout, and optional AES-128-ECB decryption.
     */
    async downloadCdnMedia(opts: {
        cdnBaseUrl: string
        encryptedQueryParam?: string | null
        fullUrl?: string | null
        aesKeyHex?: string | null
        aesKeyBase64?: string | null
        maxBytes: number
        timeoutMs?: number
        abortSignal?: AbortSignal
    }): Promise<Buffer> {
        const fullUrl = opts.fullUrl?.trim()
        const queryParam = opts.encryptedQueryParam?.trim()
        let url: string
        if (fullUrl) {
            url = validateWeixinCdnUrl(fullUrl).toString()
        } else if (queryParam) {
            url = validateWeixinCdnUrl(buildCdnDownloadUrl(queryParam, opts.cdnBaseUrl)).toString()
        } else {
            throw new IlinkApiError('CDN download target missing (need full_url or encrypt_query_param)')
        }

        const hasKey = Boolean(opts.aesKeyHex?.trim() || opts.aesKeyBase64?.trim())
        const key = hasKey
            ? parseIlinkAesKey({ hexKey: opts.aesKeyHex, base64Key: opts.aesKeyBase64 })
            : null

        // Ciphertext can be up to 16 bytes larger than plaintext due to PKCS7 padding.
        const maxWireBytes = key ? aes128EcbPaddedSize(opts.maxBytes) : opts.maxBytes

        const res = await this.fetchValidatedCdn({
            rawUrl: url,
            method: 'GET',
            timeoutMs: opts.timeoutMs ?? DEFAULT_CDN_TIMEOUT_MS,
            abortSignal: opts.abortSignal
        })

        if (!res.ok) {
            await res.body?.cancel().catch(() => {})
            throw new IlinkApiError(
                `CDN download failed with HTTP ${res.status} at ${redactUrlForLog(url)}`,
                { httpStatus: res.status }
            )
        }

        let wireBytes: Buffer
        try {
            wireBytes = await readBoundedResponseBuffer(res, maxWireBytes)
        } catch (error) {
            if (error instanceof WeixinMediaTooLargeError) {
                throw new WeixinMediaTooLargeError(opts.maxBytes, error.actualBytes)
            }
            throw error
        }
        const plaintext = key ? decryptAes128Ecb(wireBytes, key) : wireBytes
        if (plaintext.byteLength > opts.maxBytes) {
            throw new WeixinMediaTooLargeError(opts.maxBytes, plaintext.byteLength)
        }
        return plaintext
    }

    /** Send a single structured MessageItem downstream (iLink requires single-entry item_list). */
    async sendMessageItem(
        opts: IlinkApiOptions & {
            toUserId: string
            item: IlinkMessageItem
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
                    item_list: [opts.item],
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

    async sendTextMessage(
        opts: IlinkApiOptions & {
            toUserId: string
            text: string
            contextToken?: string | null
            clientId?: string
        }
    ): Promise<{ clientId: string; serverMessageId?: string }> {
        return await this.sendMessageItem({
            ...opts,
            item: {
                type: IlinkMessageItemType.TEXT,
                text_item: { text: opts.text }
            }
        })
    }

    async sendImageMessage(
        opts: IlinkApiOptions & {
            toUserId: string
            uploaded: IlinkUploadedMedia
            contextToken?: string | null
            clientId?: string
            width?: number
            height?: number
        }
    ): Promise<{ clientId: string; serverMessageId?: string }> {
        const hasDims = typeof opts.width === 'number' && opts.width > 0
            && typeof opts.height === 'number' && opts.height > 0
        return await this.sendMessageItem({
            ...opts,
            item: {
                type: IlinkMessageItemType.IMAGE,
                image_item: {
                    media: {
                        encrypt_query_param: opts.uploaded.downloadEncryptedQueryParam,
                        aes_key: encodeOutboundAesKey(opts.uploaded.aeskeyHex),
                        encrypt_type: 1
                    },
                    aeskey: opts.uploaded.aeskeyHex,
                    mid_size: opts.uploaded.fileSizeCiphertext,
                    hd_size: opts.uploaded.fileSizeCiphertext,
                    ...(hasDims ? { thumb_width: opts.width, thumb_height: opts.height } : {})
                }
            }
        })
    }

    async sendVideoMessage(
        opts: IlinkApiOptions & {
            toUserId: string
            uploaded: IlinkUploadedMedia
            contextToken?: string | null
            clientId?: string
        }
    ): Promise<{ clientId: string; serverMessageId?: string }> {
        return await this.sendMessageItem({
            ...opts,
            item: {
                type: IlinkMessageItemType.VIDEO,
                video_item: {
                    media: {
                        encrypt_query_param: opts.uploaded.downloadEncryptedQueryParam,
                        aes_key: encodeOutboundAesKey(opts.uploaded.aeskeyHex),
                        encrypt_type: 1
                    },
                    video_size: opts.uploaded.fileSizeCiphertext
                }
            }
        })
    }

    async sendFileMessage(
        opts: IlinkApiOptions & {
            toUserId: string
            fileName: string
            uploaded: IlinkUploadedMedia
            contextToken?: string | null
            clientId?: string
        }
    ): Promise<{ clientId: string; serverMessageId?: string }> {
        return await this.sendMessageItem({
            ...opts,
            item: {
                type: IlinkMessageItemType.FILE,
                file_item: {
                    media: {
                        encrypt_query_param: opts.uploaded.downloadEncryptedQueryParam,
                        aes_key: encodeOutboundAesKey(opts.uploaded.aeskeyHex),
                        encrypt_type: 1
                    },
                    file_name: opts.fileName,
                    len: String(opts.uploaded.fileSize)
                }
            }
        })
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
