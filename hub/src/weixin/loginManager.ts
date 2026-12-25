import { randomUUID } from 'node:crypto'
import QRCode from 'qrcode'
import {
    maskWeixinIdentifier,
    type WeixinLoginStartResponse,
    type WeixinLoginStatusResponse,
    type WeixinQrLoginState
} from '@hapi/protocol'
import { WeixinBotAlreadyBoundError, type Store, type StoredWeixinBinding } from '../store'
import {
    DEFAULT_ILINK_BASE_URL,
    DEFAULT_ILINK_BOT_TYPE,
    DEFAULT_ILINK_CDN_BASE_URL,
    IlinkClient,
    normalizeIlinkBaseUrl,
    normalizeRedirectBaseUrl
} from './ilinkClient'

const LOGIN_SESSION_TTL_MS = 8 * 60_000
const MAX_QR_REFRESH_COUNT = 3
const POLL_LOOP_SLEEP_MS = 1000

type LoginSession = {
    sessionKey: string
    namespace: string
    workspaceUserId: string
    qrcode: string
    qrcodeUrl: string
    qrcodeTerminal?: string
    currentApiBaseUrl: string
    status: WeixinQrLoginState
    message: string
    startedAt: number
    updatedAt: number
    verifyCodeWaiting: boolean
    pendingVerifyCode?: string
    verifyCodeResolver?: () => void
    abortController: AbortController
    bindingId?: string
}

export type WeixinLoginManagerDeps = {
    store: Store
    client: IlinkClient
    onBound: (binding: StoredWeixinBinding) => Promise<void> | void
    pollTimeoutMs?: number
    pollSleepMs?: number
    generateTerminalQr?: (url: string) => Promise<string | undefined>
    log?: (message: string) => void
    logError?: (message: string, error?: unknown) => void
}

async function defaultGenerateTerminalQr(url: string): Promise<string | undefined> {
    try {
        return await QRCode.toString(url, {
            type: 'terminal',
            small: true,
            margin: 1,
            errorCorrectionLevel: 'L'
        })
    } catch {
        return undefined
    }
}

function isTerminalState(status: WeixinQrLoginState): boolean {
    return status === 'confirmed'
        || status === 'already_connected'
        || status === 'expired'
        || status === 'failed'
}

export class WeixinLoginManager {
    private readonly sessions = new Map<string, LoginSession>()
    private readonly userSessionIndex = new Map<string, string>()
    private readonly pollTimeoutMs: number
    private readonly pollSleepMs: number
    private readonly generateTerminalQr: (url: string) => Promise<string | undefined>
    private readonly log: (message: string) => void
    private readonly logError: (message: string, error?: unknown) => void

    constructor(private readonly deps: WeixinLoginManagerDeps) {
        this.pollTimeoutMs = deps.pollTimeoutMs ?? 35_000
        this.pollSleepMs = deps.pollSleepMs ?? POLL_LOOP_SLEEP_MS
        this.generateTerminalQr = deps.generateTerminalQr ?? defaultGenerateTerminalQr
        this.log = deps.log ?? ((msg) => console.log(`[weixin] ${msg}`))
        this.logError = deps.logError ?? ((msg, err) => console.error(`[weixin] ${msg}`, err instanceof Error ? err.message : err ?? ''))
    }

    stop(): void {
        for (const session of this.sessions.values()) {
            session.abortController.abort()
            session.verifyCodeResolver?.()
        }
        this.sessions.clear()
        this.userSessionIndex.clear()
    }

    private userKey(namespace: string, workspaceUserId: string): string {
        return `${namespace}:${workspaceUserId}`
    }

    private purgeExpired(): void {
        const now = Date.now()
        for (const [key, session] of this.sessions) {
            if (now - session.startedAt > LOGIN_SESSION_TTL_MS && isTerminalState(session.status)) {
                this.sessions.delete(key)
                const uKey = this.userKey(session.namespace, session.workspaceUserId)
                if (this.userSessionIndex.get(uKey) === key) {
                    this.userSessionIndex.delete(uKey)
                }
            }
        }
    }

    async startLogin(
        namespace: string,
        workspaceUserId: string,
        opts?: { force?: boolean }
    ): Promise<WeixinLoginStartResponse> {
        this.purgeExpired()
        const uKey = this.userKey(namespace, workspaceUserId)
        const existingKey = this.userSessionIndex.get(uKey)
        const existing = existingKey ? this.sessions.get(existingKey) : undefined

        if (!opts?.force && existing && !isTerminalState(existing.status) && Date.now() - existing.startedAt < LOGIN_SESSION_TTL_MS) {
            return {
                sessionKey: existing.sessionKey,
                qrcodeUrl: existing.qrcodeUrl,
                qrcodeTerminal: existing.qrcodeTerminal,
                status: existing.status,
                message: existing.message
            }
        }

        if (existing) {
            existing.abortController.abort()
            existing.verifyCodeResolver?.()
            this.sessions.delete(existing.sessionKey)
        }

        // Only pass this user's own active bot token (and skip on forced re-bind)
        // so another user's binding or an expired (-14) token is never revived via `binded_redirect`.
        const ownBinding = this.deps.store.weixin.getByWorkspaceUser(namespace, workspaceUserId)
        const localTokenList = !opts?.force && ownBinding?.status === 'active' && ownBinding.botToken
            ? [ownBinding.botToken]
            : []

        const qr = await this.deps.client.fetchQrCode({
            baseUrl: DEFAULT_ILINK_BASE_URL,
            botType: DEFAULT_ILINK_BOT_TYPE,
            localTokenList
        })
        const qrcodeTerminal = await this.generateTerminalQr(qr.qrcode_img_content)

        const sessionKey = randomUUID()
        const now = Date.now()
        const session: LoginSession = {
            sessionKey,
            namespace,
            workspaceUserId,
            qrcode: qr.qrcode,
            qrcodeUrl: qr.qrcode_img_content,
            qrcodeTerminal,
            currentApiBaseUrl: DEFAULT_ILINK_BASE_URL,
            status: 'wait',
            message: '请使用手机微信扫描二维码',
            startedAt: now,
            updatedAt: now,
            verifyCodeWaiting: false,
            abortController: new AbortController()
        }
        this.sessions.set(sessionKey, session)
        this.userSessionIndex.set(uKey, sessionKey)
        this.log(`login start ns=${namespace} user=${workspaceUserId} session=${sessionKey} force=${Boolean(opts?.force)} localTokens=${localTokenList.length}`)

        void this.runPollLoop(session)

        return {
            sessionKey,
            qrcodeUrl: session.qrcodeUrl,
            qrcodeTerminal: session.qrcodeTerminal,
            status: session.status,
            message: session.message
        }
    }

    getStatus(namespace: string, workspaceUserId: string, sessionKey: string): WeixinLoginStatusResponse | null {
        const session = this.sessions.get(sessionKey)
        if (!session || session.namespace !== namespace || session.workspaceUserId !== workspaceUserId) {
            return null
        }
        const binding = session.bindingId
            ? this.deps.store.weixin.getById(session.bindingId)
            : this.deps.store.weixin.getByWorkspaceUser(namespace, workspaceUserId)
        return {
            sessionKey: session.sessionKey,
            status: session.status,
            message: session.message,
            qrcodeUrl: session.qrcodeUrl,
            qrcodeTerminal: session.qrcodeTerminal,
            binding: binding ? this.deps.store.weixin.toSummary(binding) : null
        }
    }

    submitVerifyCode(
        namespace: string,
        workspaceUserId: string,
        sessionKey: string,
        verifyCode: string
    ): { ok: true; status: WeixinLoginStatusResponse } | { ok: false; error: string } {
        const session = this.sessions.get(sessionKey)
        if (!session || session.namespace !== namespace || session.workspaceUserId !== workspaceUserId) {
            return { ok: false, error: '登录会话不存在或已过期' }
        }
        if (session.status !== 'need_verifycode') {
            return { ok: false, error: '当前状态不需要输入配对码' }
        }
        session.pendingVerifyCode = verifyCode.trim()
        session.verifyCodeWaiting = false
        session.status = 'scaned'
        session.message = '正在校验配对数字…'
        session.updatedAt = Date.now()
        const resolver = session.verifyCodeResolver
        session.verifyCodeResolver = undefined
        resolver?.()

        return {
            ok: true,
            status: this.getStatus(namespace, workspaceUserId, sessionKey)!
        }
    }

    cancelForUser(namespace: string, workspaceUserId: string): void {
        const uKey = this.userKey(namespace, workspaceUserId)
        const sessionKey = this.userSessionIndex.get(uKey)
        if (!sessionKey) return
        const session = this.sessions.get(sessionKey)
        if (session) {
            session.abortController.abort()
            session.verifyCodeResolver?.()
            this.sessions.delete(sessionKey)
        }
        this.userSessionIndex.delete(uKey)
    }

    private async waitForVerifyCode(session: LoginSession, deadline: number): Promise<boolean> {
        if (session.pendingVerifyCode) return true
        session.verifyCodeWaiting = true
        return await new Promise<boolean>((resolve) => {
            const remaining = Math.max(100, deadline - Date.now())
            const timer = setTimeout(() => {
                session.verifyCodeResolver = undefined
                resolve(false)
            }, remaining)
            const onAbort = () => {
                clearTimeout(timer)
                session.verifyCodeResolver = undefined
                resolve(false)
            }
            session.abortController.signal.addEventListener('abort', onAbort, { once: true })
            session.verifyCodeResolver = () => {
                clearTimeout(timer)
                session.abortController.signal.removeEventListener('abort', onAbort)
                resolve(Boolean(session.pendingVerifyCode))
            }
        })
    }

    private async refreshQr(session: LoginSession, refreshAttempt: number): Promise<boolean> {
        const ownBinding = this.deps.store.weixin.getByWorkspaceUser(session.namespace, session.workspaceUserId)
        const localTokenList = ownBinding?.status === 'active' && ownBinding.botToken ? [ownBinding.botToken] : []
        try {
            const qr = await this.deps.client.fetchQrCode({
                baseUrl: DEFAULT_ILINK_BASE_URL,
                botType: DEFAULT_ILINK_BOT_TYPE,
                localTokenList,
                abortSignal: session.abortController.signal
            })
            session.qrcode = qr.qrcode
            session.qrcodeUrl = qr.qrcode_img_content
            session.qrcodeTerminal = await this.generateTerminalQr(qr.qrcode_img_content)
            session.currentApiBaseUrl = DEFAULT_ILINK_BASE_URL
            session.pendingVerifyCode = undefined
            session.status = 'wait'
            session.message = `二维码已刷新 (${refreshAttempt}/${MAX_QR_REFRESH_COUNT})，请重新扫描`
            session.updatedAt = Date.now()
            return true
        } catch (error) {
            session.status = 'failed'
            session.message = error instanceof Error ? `刷新二维码失败：${error.message}` : '刷新二维码失败'
            session.updatedAt = Date.now()
            return false
        }
    }

    private async runPollLoop(session: LoginSession): Promise<void> {
        const deadline = session.startedAt + LOGIN_SESSION_TTL_MS
        let qrRefreshCount = 1

        while (!session.abortController.signal.aborted && Date.now() < deadline) {
            try {
                const resp = await this.deps.client.pollQrStatus({
                    baseUrl: session.currentApiBaseUrl,
                    qrcode: session.qrcode,
                    verifyCode: session.pendingVerifyCode,
                    timeoutMs: this.pollTimeoutMs,
                    abortSignal: session.abortController.signal
                })

                if (session.abortController.signal.aborted) return

                switch (resp.status) {
                    case 'wait':
                        break

                    case 'scaned':
                        if (session.pendingVerifyCode) {
                            session.pendingVerifyCode = undefined
                        }
                        if (session.status !== 'scaned') {
                            this.log(`login scaned session=${session.sessionKey} user=${session.workspaceUserId}`)
                        }
                        session.status = 'scaned'
                        session.message = '已扫码，请在手机微信确认连接'
                        session.updatedAt = Date.now()
                        break

                    case 'scaned_but_redirect': {
                        const redirected = normalizeRedirectBaseUrl(resp.redirect_host)
                        if (redirected) {
                            session.currentApiBaseUrl = redirected
                            this.log(`login redirect session=${session.sessionKey} host=${redirected}`)
                        } else if (resp.redirect_host) {
                            this.logError(`login redirect rejected session=${session.sessionKey} host=${resp.redirect_host}`)
                        }
                        session.status = 'scaned'
                        session.message = '已扫码，正在完成区域路由确认…'
                        session.updatedAt = Date.now()
                        continue
                    }

                    case 'need_verifycode': {
                        const wrongRetry = Boolean(session.pendingVerifyCode)
                        this.log(`login need_verifycode session=${session.sessionKey} retry=${wrongRetry}`)
                        session.pendingVerifyCode = undefined
                        session.status = 'need_verifycode'
                        session.message = wrongRetry
                            ? '输入的数字不匹配，请重新输入手机微信显示的数字'
                            : '请输入手机微信显示的数字以继续连接'
                        session.updatedAt = Date.now()
                        const gotCode = await this.waitForVerifyCode(session, deadline)
                        if (!gotCode || session.abortController.signal.aborted) {
                            if (!session.abortController.signal.aborted) {
                                session.status = 'expired'
                                session.message = '等待输入配对码超时，请重新生成二维码'
                                session.updatedAt = Date.now()
                                this.log(`login verify_code timeout session=${session.sessionKey}`)
                            }
                            return
                        }
                        continue
                    }

                    case 'verify_code_blocked':
                    case 'expired': {
                        session.pendingVerifyCode = undefined
                        qrRefreshCount += 1
                        this.log(`login ${resp.status} session=${session.sessionKey} nextAttempt=${qrRefreshCount}/${MAX_QR_REFRESH_COUNT}`)
                        if (qrRefreshCount > MAX_QR_REFRESH_COUNT) {
                            session.status = 'expired'
                            session.message = resp.status === 'verify_code_blocked'
                                ? '配对码多次错误，连接流程已停止，请重新发起'
                                : '二维码多次失效，请重新生成'
                            session.updatedAt = Date.now()
                            return
                        }
                        const ok = await this.refreshQr(session, qrRefreshCount)
                        if (!ok) return
                        break
                    }

                    case 'binded_redirect': {
                        const existing = this.deps.store.weixin.getByWorkspaceUser(session.namespace, session.workspaceUserId)
                        this.log(`login binded_redirect session=${session.sessionKey} hasLocal=${Boolean(existing)}`)
                        if (existing) {
                            const reactivated = this.deps.store.weixin.setStatus(existing.id, 'active', null) ?? existing
                            session.bindingId = reactivated.id
                            session.status = 'already_connected'
                            session.message = '已连接过此 dugong 个人助手，无需重复连接'
                            session.updatedAt = Date.now()
                            await this.deps.onBound(reactivated)
                            return
                        }
                        session.status = 'failed'
                        session.message = '微信返回已绑定重定向，但本地未找到该用户凭据，请重新扫码'
                        session.updatedAt = Date.now()
                        return
                    }

                    case 'confirmed': {
                        if (!resp.ilink_bot_id || !resp.bot_token) {
                            session.status = 'failed'
                            session.message = '登录确认缺少必要字段（bot id / token）'
                            session.updatedAt = Date.now()
                            this.logError(`login confirmed missing fields session=${session.sessionKey} hasBotId=${Boolean(resp.ilink_bot_id)} hasToken=${Boolean(resp.bot_token)}`)
                            return
                        }
                        const ilinkUserId = resp.ilink_user_id?.trim() ?? ''
                        const resolvedBaseUrl = normalizeIlinkBaseUrl(resp.baseurl)
                        try {
                            const saved = this.deps.store.weixin.upsertBinding({
                                namespace: session.namespace,
                                workspaceUserId: session.workspaceUserId,
                                ilinkBotId: resp.ilink_bot_id,
                                ilinkUserId,
                                botToken: resp.bot_token,
                                baseUrl: resolvedBaseUrl,
                                cdnBaseUrl: DEFAULT_ILINK_CDN_BASE_URL
                            })
                            session.bindingId = saved.id
                            session.status = 'confirmed'
                            session.message = '已将微信连接到你的 dugong 个人助手，现在可以直接在微信发消息'
                            session.updatedAt = Date.now()
                            this.log(`login confirmed session=${session.sessionKey} user=${session.workspaceUserId} bot=${maskWeixinIdentifier(resp.ilink_bot_id)} wxUser=${ilinkUserId ? maskWeixinIdentifier(ilinkUserId) : '(pending-first-msg)'} baseUrl=${resolvedBaseUrl}`)
                            await this.deps.onBound(saved)
                        } catch (error) {
                            session.status = 'failed'
                            session.message = error instanceof WeixinBotAlreadyBoundError
                                ? error.message
                                : `保存微信绑定失败：${error instanceof Error ? error.message : String(error)}`
                            session.updatedAt = Date.now()
                            this.logError(`login save failed session=${session.sessionKey}`, error)
                        }
                        return
                    }
                }
            } catch (error) {
                if (session.abortController.signal.aborted) return
                session.status = 'failed'
                session.message = `扫码轮询失败：${error instanceof Error ? error.message : String(error)}`
                session.updatedAt = Date.now()
                this.logError(`login poll failed session=${session.sessionKey}`, error)
                return
            }

            await sleepAbortable(this.pollSleepMs, session.abortController.signal)
        }

        if (!session.abortController.signal.aborted && !isTerminalState(session.status)) {
            session.status = 'expired'
            session.message = '扫码超时，请重新生成二维码'
            session.updatedAt = Date.now()
        }
    }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) return Promise.resolve()
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort)
            resolve()
        }, ms)
        const onAbort = () => {
            clearTimeout(timer)
            resolve()
        }
        signal.addEventListener('abort', onAbort, { once: true })
    })
}
