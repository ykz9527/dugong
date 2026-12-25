import {
    assistantRequestToolId,
    computeWeixinWindowState,
    extractAssistantPlainText,
    isAssistantAlwaysAskTool,
    isAssistantGrantableTool,
    isOwnedByWorkspaceUser,
    maskWeixinIdentifier,
    stripNotifySummaryFooter,
    unwrapRoleWrappedRecordEnvelope,
    type SyncEvent,
    type UpdateWeixinConfigRequest,
    type WeixinAlertType,
    type WeixinBindingSummary,
    type WeixinLoginStartResponse,
    type WeixinLoginStatusResponse,
    type WeixinTestMessageResponse
} from '@hapi/protocol'
import { extractMessageEventType } from '../notifications/eventParsing'
import { sessionPaths, sessionTargetScope } from '../notifications/notificationScope'
import { getSessionName } from '../notifications/sessionInfo'
import { formatToolArgumentsCompact } from '../notifications/toolArgs'
import {
    formatWeixinDayKey,
    type Store,
    type StoredAssistantQuestion,
    type StoredTask,
    type StoredWeixinBinding,
    type StoredWorkspaceUser
} from '../store'
import { reworkPrompt, type AssistantService } from '../sync/assistantService'
import type { Session, SyncEngine } from '../sync/syncEngine'
import type { VisibilityTracker } from '../visibility/visibilityTracker'
import { formatWeixinHelpText, parseWeixinCommand } from './commands'
import {
    IlinkApiError,
    IlinkClient,
    IlinkMessageItemType,
    IlinkMessageType,
    IlinkTypingStatus,
    STALE_TOKEN_ERRCODE,
    type IlinkWeixinMessage
} from './ilinkClient'
import { WeixinLoginManager } from './loginManager'
import { filterMarkdownForWeixin, splitWeixinText } from './markdownFilter'

const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000
const DEFAULT_TYPING_KEEPALIVE_MS = 5_000
const DEFAULT_TURN_TIMEOUT_MS = 5 * 60_000
const DEFAULT_PERMISSION_ALERT_DELAY_MS = 2 * 60_000
const DEFAULT_ALERT_AGGREGATION_MS = 30_000
const CONFIG_CACHE_TTL_MS = 24 * 60 * 60_000
const MAX_CONSECUTIVE_POLL_FAILURES = 3
const POLL_RETRY_DELAY_MS = 2_000
const POLL_BACKOFF_DELAY_MS = 30_000
const QUOTA_COOLDOWN_MS = 12 * 60 * 60_000

type PendingRef =
    | {
        index: number
        kind: 'permission'
        sessionId: string
        requestId: string
        isAssistant: boolean
        title: string
        tool: string
        detail: string
    }
    | {
        index: number
        kind: 'question'
        questionId: string
        title: string
        question: string
        options: string[]
        chosen: string
    }

type ActiveAssistantTurn = {
    bindingId: string
    sessionId: string
    afterSeq: number
    createdAt: number
    typingTimer: ReturnType<typeof setInterval> | null
    timeoutTimer: ReturnType<typeof setTimeout> | null
    typingTicket: string | null
    notifiedRequestIds: Set<string>
}

type QueuedAlert = {
    type: WeixinAlertType
    dedupeKey: string
    title: string
    body: string
    urgent: boolean
    cooldownMs?: number
    pendingPermission?: { sessionId: string; requestId: string }
    pendingQuestionId?: string
}

type MonitorHandle = {
    bindingId: string
    abortController: AbortController
    done: Promise<void>
}

type CachedTypingTicket = {
    ticket: string
    expiresAt: number
}

export type WeixinServiceDeps = {
    store: Store
    getSyncEngine: () => SyncEngine | null
    getAssistantService: () => AssistantService | null
    publish: (event: SyncEvent) => void
    visibilityTracker?: VisibilityTracker | null
    suppressReady?: (sessionId: string) => boolean
    client?: IlinkClient
    now?: () => number
    longPollTimeoutMs?: number
    permissionAlertDelayMs?: number
    alertAggregationMs?: number
    turnTimeoutMs?: number
    typingKeepaliveMs?: number
    loginPollTimeoutMs?: number
    loginPollSleepMs?: number
    generateTerminalQr?: (url: string) => Promise<string | undefined>
    log?: (message: string) => void
    logError?: (message: string, error?: unknown) => void
}

function parseMinutesOfDay(hhmm: string): number | null {
    const match = hhmm.match(/^(\d{2}):(\d{2})$/)
    if (!match) return null
    const hours = Number.parseInt(match[1], 10)
    const minutes = Number.parseInt(match[2], 10)
    if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null
    return hours * 60 + minutes
}

export function isWithinQuietHours(
    now: number,
    config: { quietHoursEnabled: boolean; quietHoursStart: string; quietHoursEnd: string; timeZone: string }
): boolean {
    if (!config.quietHoursEnabled) return false
    const startMin = parseMinutesOfDay(config.quietHoursStart)
    const endMin = parseMinutesOfDay(config.quietHoursEnd)
    if (startMin === null || endMin === null || startMin === endMin) return false

    let currentMin: number
    try {
        const parts = new Intl.DateTimeFormat('en-GB', {
            timeZone: config.timeZone,
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        }).formatToParts(new Date(now))
        const h = Number.parseInt(parts.find((p) => p.type === 'hour')?.value ?? '', 10)
        const m = Number.parseInt(parts.find((p) => p.type === 'minute')?.value ?? '', 10)
        if (!Number.isFinite(h) || !Number.isFinite(m)) return false
        currentMin = (h % 24) * 60 + m
    } catch {
        const d = new Date(now)
        currentMin = d.getUTCHours() * 60 + d.getUTCMinutes()
    }

    if (startMin < endMin) {
        return currentMin >= startMin && currentMin < endMin
    }
    // Overnight range such as 23:00 -> 08:00.
    return currentMin >= startMin || currentMin < endMin
}

function extractInboundText(msg: IlinkWeixinMessage): {
    text: string | null
    isVoiceTranscript: boolean
    hasUnsupportedMediaOnly: boolean
} {
    const items = msg.item_list ?? []
    let hasMedia = false
    for (const item of items) {
        if (item.type === IlinkMessageItemType.TEXT && typeof item.text_item?.text === 'string') {
            const trimmed = item.text_item.text.trim()
            if (trimmed) {
                return { text: trimmed, isVoiceTranscript: false, hasUnsupportedMediaOnly: false }
            }
        }
        if (item.type === IlinkMessageItemType.VOICE) {
            const transcript = item.voice_item?.text?.trim()
            if (transcript) {
                return { text: transcript, isVoiceTranscript: true, hasUnsupportedMediaOnly: false }
            }
            hasMedia = true
        }
        if (
            item.type === IlinkMessageItemType.IMAGE
            || item.type === IlinkMessageItemType.FILE
            || item.type === IlinkMessageItemType.VIDEO
        ) {
            hasMedia = true
        }
    }
    return { text: null, isVoiceTranscript: false, hasUnsupportedMediaOnly: hasMedia }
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

export class WeixinService {
    readonly client: IlinkClient
    readonly loginManager: WeixinLoginManager

    private readonly monitors = new Map<string, MonitorHandle>()
    private readonly typingCache = new Map<string, CachedTypingTicket>()
    private readonly activeTurns = new Map<string, ActiveAssistantTurn>()
    private readonly pendingRefs = new Map<string, PendingRef[]>()
    private readonly seenTaskStates = new Map<string, { column: string; lastRunStatus: string | null }>()
    private readonly permissionTimers = new Map<string, ReturnType<typeof setTimeout>>()
    private readonly knownRequestKeys = new Set<string>()
    private readonly knownQuestionIds = new Set<string>()
    private readonly alertBuffers = new Map<string, { items: QueuedAlert[]; timer: ReturnType<typeof setTimeout> }>()
    private unsubscribeSync: (() => void) | null = null
    private started = false

    private readonly now: () => number
    private readonly longPollTimeoutMs: number
    private readonly permissionAlertDelayMs: number
    private readonly alertAggregationMs: number
    private readonly turnTimeoutMs: number
    private readonly typingKeepaliveMs: number
    private readonly log: (message: string) => void
    private readonly logError: (message: string, error?: unknown) => void

    constructor(private readonly deps: WeixinServiceDeps) {
        this.client = deps.client ?? new IlinkClient()
        this.now = deps.now ?? Date.now
        this.longPollTimeoutMs = deps.longPollTimeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS
        this.permissionAlertDelayMs = deps.permissionAlertDelayMs ?? DEFAULT_PERMISSION_ALERT_DELAY_MS
        this.alertAggregationMs = deps.alertAggregationMs ?? DEFAULT_ALERT_AGGREGATION_MS
        this.turnTimeoutMs = deps.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS
        this.typingKeepaliveMs = deps.typingKeepaliveMs ?? DEFAULT_TYPING_KEEPALIVE_MS
        this.log = deps.log ?? ((msg) => console.log(`[weixin] ${msg}`))
        this.logError = deps.logError ?? ((msg, err) => console.error(`[weixin] ${msg}`, err instanceof Error ? err.message : err ?? ''))

        this.loginManager = new WeixinLoginManager({
            store: deps.store,
            client: this.client,
            pollTimeoutMs: deps.loginPollTimeoutMs,
            pollSleepMs: deps.loginPollSleepMs,
            generateTerminalQr: deps.generateTerminalQr,
            log: this.log,
            logError: this.logError,
            onBound: async (binding) => {
                await this.restartMonitorForBinding(binding)
                this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId)
            }
        })
    }

    // --- Lifecycle ---

    start(): void {
        if (this.started) return
        this.started = true

        // Snapshot currently open questions and tasks so a hub restart does not
        // re-alert pre-existing backlog items immediately on boot.
        const activeBindings = this.deps.store.weixin.listActive()
        const seenNamespaces = new Set<string>()
        for (const binding of activeBindings) {
            if (!seenNamespaces.has(binding.namespace)) {
                seenNamespaces.add(binding.namespace)
                for (const task of this.deps.store.tasks.list(binding.namespace)) {
                    this.seenTaskStates.set(task.id, { column: task.column, lastRunStatus: task.lastRunStatus })
                }
            }
            for (const q of this.deps.store.assistant.listQuestions(binding.namespace, binding.workspaceUserId)) {
                if (q.status === 'open') this.knownQuestionIds.add(q.id)
            }
            this.startMonitor(binding)
        }

        const engine = this.deps.getSyncEngine()
        if (engine) {
            this.unsubscribeSync = engine.subscribe((event) => {
                this.handleSyncEvent(event)
            })
        }
    }

    async stop(): Promise<void> {
        this.started = false
        this.loginManager.stop()

        if (this.unsubscribeSync) {
            this.unsubscribeSync()
            this.unsubscribeSync = null
        }

        for (const timer of this.permissionTimers.values()) clearTimeout(timer)
        this.permissionTimers.clear()

        for (const buf of this.alertBuffers.values()) clearTimeout(buf.timer)
        this.alertBuffers.clear()

        for (const turn of this.activeTurns.values()) {
            this.clearTurnTimers(turn)
        }
        this.activeTurns.clear()

        const stops: Promise<void>[] = []
        for (const bindingId of [...this.monitors.keys()]) {
            stops.push(this.stopMonitor(bindingId, true))
        }
        await Promise.allSettled(stops)
    }

    // --- Public API (Web & CLI routes) ---

    getBindingSummary(namespace: string, workspaceUserId: string): WeixinBindingSummary | null {
        const binding = this.deps.store.weixin.getByWorkspaceUser(namespace, workspaceUserId)
        return binding ? this.deps.store.weixin.toSummary(binding, this.now()) : null
    }

    async startLogin(
        namespace: string,
        workspaceUserId: string,
        opts?: { force?: boolean }
    ): Promise<WeixinLoginStartResponse> {
        return await this.loginManager.startLogin(namespace, workspaceUserId, opts)
    }

    getLoginStatus(namespace: string, workspaceUserId: string, sessionKey: string): WeixinLoginStatusResponse | null {
        return this.loginManager.getStatus(namespace, workspaceUserId, sessionKey)
    }

    submitVerifyCode(
        namespace: string,
        workspaceUserId: string,
        sessionKey: string,
        verifyCode: string
    ) {
        return this.loginManager.submitVerifyCode(namespace, workspaceUserId, sessionKey, verifyCode)
    }

    updateConfig(
        namespace: string,
        workspaceUserId: string,
        patch: Omit<UpdateWeixinConfigRequest, 'workspaceUserId'>
    ): WeixinBindingSummary | null {
        const updated = this.deps.store.weixin.updateConfig(namespace, workspaceUserId, patch)
        if (!updated) return null
        this.broadcastBindingUpdated(namespace, workspaceUserId)
        return this.deps.store.weixin.toSummary(updated, this.now())
    }

    async sendTestMessage(namespace: string, workspaceUserId: string): Promise<WeixinTestMessageResponse> {
        const binding = this.deps.store.weixin.getByWorkspaceUser(namespace, workspaceUserId)
        if (!binding) {
            return { ok: false, error: '当前用户尚未绑定微信' }
        }
        if (binding.status !== 'active') {
            return { ok: false, error: '微信连接已失效，请重新扫码绑定' }
        }
        if (!binding.contextToken) {
            return { ok: false, error: '尚未激活推送上下文：请先在微信给助手发一句任意消息（如“你好”）' }
        }
        const user = this.deps.store.workspaceUsers.get(workspaceUserId, namespace)
        const text = `【dugong 测试】微信主动汇报通路正常。\n绑定用户：${user?.name ?? workspaceUserId} (${namespace})`
        try {
            const result = await this.deliverText(binding, text, binding.contextToken)
            return { ok: true, messageId: result.serverMessageId ?? result.clientId }
        } catch (error) {
            return {
                ok: false,
                error: error instanceof IlinkApiError && error.isContextWindowError
                    ? '微信 24 小时推送窗口已休眠，请先在微信给助手发任意一句话再重试'
                    : error instanceof Error ? error.message : String(error)
            }
        }
    }

    async unbind(namespace: string, workspaceUserId: string): Promise<boolean> {
        this.loginManager.cancelForUser(namespace, workspaceUserId)
        const existing = this.deps.store.weixin.getByWorkspaceUser(namespace, workspaceUserId)
        if (!existing) return false

        await this.stopMonitor(existing.id, true)
        this.clearBindingRuntimeState(existing.id)
        const removed = this.deps.store.weixin.deleteByWorkspaceUser(namespace, workspaceUserId)
        if (removed) {
            this.broadcastBindingUpdated(namespace, workspaceUserId)
        }
        return removed
    }

    async onWorkspaceUserDeleted(namespace: string, workspaceUserId: string): Promise<void> {
        this.loginManager.cancelForUser(namespace, workspaceUserId)
        const existing = this.deps.store.weixin.getByWorkspaceUser(namespace, workspaceUserId)
        if (existing) {
            await this.stopMonitor(existing.id, true)
            this.clearBindingRuntimeState(existing.id)
        }
    }

    // --- Event hooks ---

    onTaskChanged(task: StoredTask): void {
        const prev = this.seenTaskStates.get(task.id)
        this.seenTaskStates.set(task.id, { column: task.column, lastRunStatus: task.lastRunStatus })
        if (task.archivedAt !== null) return

        const enteredBlocked = task.column === 'blocked' && prev?.column !== 'blocked'
        const enteredReview = task.column === 'review' && prev?.column !== 'review'
        if (!enteredBlocked && !enteredReview) return

        const bindings = this.findBindingsOwningPaths(task.namespace, [task.workdir, task.worktreePath])
        if (bindings.length === 0) return

        if (enteredBlocked) {
            const reason = task.lastError?.trim()
                ? task.lastError.trim().slice(0, 160)
                : task.lastRunStatus
                    ? `最近运行状态：${task.lastRunStatus}`
                    : '任务执行受阻，需要介入排查'
            for (const binding of bindings) {
                this.queueAlert(binding, {
                    type: 'blocked',
                    dedupeKey: `task:${task.id}:blocked`,
                    title: `[阻塞] ${task.title}`,
                    body: reason,
                    urgent: true
                })
            }
            return
        }

        if (enteredReview) {
            const handoff = this.deps.store.taskHandoffs.latest(task.id)
            const attentionChecks = (handoff?.checks ?? []).filter((c) => c.status === 'question' || c.status === 'fail')
            if (attentionChecks.length === 0) return
            const detail = attentionChecks
                .slice(0, 2)
                .map((c) => `${c.status === 'fail' ? '失败' : '待决'}：${c.text}`)
                .join('；')
            for (const binding of bindings) {
                this.queueAlert(binding, {
                    type: 'review',
                    dedupeKey: `task:${task.id}:review:${handoff?.id ?? 'latest'}`,
                    title: `[待审阅] ${task.title}`,
                    body: detail,
                    urgent: false
                })
            }
        }
    }

    reportQuotaAlert(namespace: string, accountKey: string, title: string, detail: string): void {
        if (namespace !== 'default') return
        const bindings = this.deps.store.weixin.listByNamespace(namespace)
            .filter((b) => b.status === 'active')
        for (const binding of bindings) {
            this.queueAlert(binding, {
                type: 'quota',
                dedupeKey: `quota:${accountKey}`,
                title: `[配额] ${title}`,
                body: detail,
                urgent: true,
                cooldownMs: QUOTA_COOLDOWN_MS
            })
        }
    }

    handleSyncEvent(event: SyncEvent): void {
        if (event.type === 'session-updated' && event.sessionId) {
            this.handleSessionUpdated(event.sessionId)
            return
        }
        if (event.type === 'session-removed' && event.sessionId) {
            this.clearSessionPermissionTimers(event.sessionId)
            return
        }
        if (event.type === 'message-received' && event.sessionId) {
            if (extractMessageEventType(event) === 'ready') {
                void this.handleSessionReady(event.sessionId)
            }
            return
        }
        if (event.type === 'assistant-questions-updated' && event.namespace) {
            this.handleAssistantQuestionsUpdated(event.namespace, event.workspaceUserId)
            return
        }
        if (event.type === 'task-updated' && event.taskId && event.namespace) {
            const task = this.deps.store.tasks.getByNamespace(event.taskId, event.namespace)
            if (task) this.onTaskChanged(task)
            return
        }
    }

    // --- Monitor management ---

    private async restartMonitorForBinding(binding: StoredWeixinBinding): Promise<void> {
        await this.stopMonitor(binding.id, false)
        if (!this.started) return
        if (binding.status === 'active') {
            this.startMonitor(binding)
        }
    }

    private startMonitor(binding: StoredWeixinBinding): void {
        if (this.monitors.has(binding.id)) return
        const abortController = new AbortController()
        const done = this.runMonitorLoop(binding.id, abortController.signal).finally(() => {
            const current = this.monitors.get(binding.id)
            if (current?.abortController === abortController) {
                this.monitors.delete(binding.id)
            }
        })
        this.monitors.set(binding.id, { bindingId: binding.id, abortController, done })
    }

    private async stopMonitor(bindingId: string, sendNotifyStop: boolean): Promise<void> {
        const handle = this.monitors.get(bindingId)
        if (handle) {
            this.monitors.delete(bindingId)
            handle.abortController.abort()
            await handle.done.catch(() => {})
        }
        if (sendNotifyStop) {
            const binding = this.deps.store.weixin.getById(bindingId)
            if (binding && binding.botToken) {
                await this.client.notifyStop({
                    baseUrl: binding.baseUrl,
                    token: binding.botToken
                }).catch(() => {})
            }
        }
    }

    private clearBindingRuntimeState(bindingId: string): void {
        this.typingCache.delete(bindingId)
        this.pendingRefs.delete(bindingId)
        const buf = this.alertBuffers.get(bindingId)
        if (buf) {
            clearTimeout(buf.timer)
            this.alertBuffers.delete(bindingId)
        }
        for (const [sessionId, turn] of this.activeTurns) {
            if (turn.bindingId === bindingId) {
                this.clearTurnTimers(turn)
                this.activeTurns.delete(sessionId)
            }
        }
    }

    private async runMonitorLoop(bindingId: string, signal: AbortSignal): Promise<void> {
        const initial = this.deps.store.weixin.getById(bindingId)
        if (!initial || initial.status !== 'active') return

        this.log(`monitor started binding=${bindingId} user=${initial.workspaceUserId} baseUrl=${initial.baseUrl}`)
        await this.client.notifyStart({
            baseUrl: initial.baseUrl,
            token: initial.botToken,
            abortSignal: signal
        }).catch(() => {})

        let getUpdatesBuf = initial.getUpdatesBuf
        let nextTimeoutMs = this.longPollTimeoutMs
        let consecutiveFailures = 0

        try {
            while (!signal.aborted) {
                const binding = this.deps.store.weixin.getById(bindingId)
                if (!binding || binding.status !== 'active') return

                try {
                    const resp = await this.client.getUpdates({
                        baseUrl: binding.baseUrl,
                        token: binding.botToken,
                        getUpdatesBuf,
                        timeoutMs: nextTimeoutMs,
                        abortSignal: signal
                    })

                    if (signal.aborted) return

                    if (resp.longpolling_timeout_ms && resp.longpolling_timeout_ms > 0) {
                        nextTimeoutMs = resp.longpolling_timeout_ms
                    }

                    const hasApiError =
                        (resp.ret !== undefined && resp.ret !== 0)
                        || (resp.errcode !== undefined && resp.errcode !== 0)

                    if (hasApiError) {
                        if (resp.errcode === STALE_TOKEN_ERRCODE || resp.ret === STALE_TOKEN_ERRCODE) {
                            this.markBindingExpired(binding, '微信登录凭证已过期 (-14)，请重新扫码连接')
                            return
                        }
                        consecutiveFailures += 1
                        this.logError(`getUpdates failed for binding=${binding.id} ret=${resp.ret} errcode=${resp.errcode}`)
                        const delay = consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES
                            ? POLL_BACKOFF_DELAY_MS
                            : POLL_RETRY_DELAY_MS
                        if (consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES) consecutiveFailures = 0
                        await sleepAbortable(delay, signal)
                        continue
                    }

                    consecutiveFailures = 0
                    if (resp.get_updates_buf && resp.get_updates_buf !== getUpdatesBuf) {
                        getUpdatesBuf = resp.get_updates_buf
                        this.deps.store.weixin.updateUpdatesBuf(binding.id, getUpdatesBuf)
                    }

                    for (const msg of resp.msgs ?? []) {
                        if (signal.aborted) return
                        await this.handleInboundMessage(binding.id, msg)
                    }
                } catch (error) {
                    if (signal.aborted) return
                    if (error instanceof IlinkApiError && error.isStaleToken) {
                        this.markBindingExpired(binding, '微信登录凭证已过期 (-14)，请重新扫码连接')
                        return
                    }
                    consecutiveFailures += 1
                    this.logError(`getUpdates transport error for binding=${binding.id}`, error)
                    const delay = consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES
                        ? POLL_BACKOFF_DELAY_MS
                        : POLL_RETRY_DELAY_MS
                    if (consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES) consecutiveFailures = 0
                    await sleepAbortable(delay, signal)
                }
            }
        } finally {
            this.log(`monitor stopped binding=${bindingId}`)
        }
    }

    private markBindingExpired(binding: StoredWeixinBinding, reason: string): void {
        this.deps.store.weixin.setStatus(binding.id, 'expired', reason)
        this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId)
        this.log(`binding=${binding.id} marked expired`)
    }

    // --- Inbound handling ---

    /** Exposed for deterministic unit testing and monitor dispatch. */
    async handleInboundMessage(bindingId: string, msg: IlinkWeixinMessage): Promise<void> {
        let binding = this.deps.store.weixin.getById(bindingId)
        if (!binding || binding.status !== 'active') return

        // Ignore bot echo frames.
        if (msg.message_type === IlinkMessageType.BOT) return

        // Strict single-user isolation: drop any message not sent by the person who scanned the QR code.
        // If QR confirm omitted `ilink_user_id`, pin it once on the very first inbound user message.
        const fromUserId = msg.from_user_id?.trim() ?? ''
        const itemTypes = (msg.item_list ?? []).map((i) => i.type ?? 0).join(',')
        if (!fromUserId) {
            this.log(`inbound dropped (missing from_user_id) binding=${binding.id} items=[${itemTypes}]`)
            return
        }
        if (!binding.ilinkUserId) {
            binding = this.deps.store.weixin.setIlinkUserIdIfEmpty(binding.id, fromUserId) ?? binding
            this.log(`inbound pinned ilink_user_id binding=${binding.id} wxUser=${maskWeixinIdentifier(fromUserId)}`)
            this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId)
        }
        if (fromUserId !== binding.ilinkUserId) {
            this.log(`inbound dropped (sender mismatch) binding=${binding.id} from=${maskWeixinIdentifier(fromUserId)} expected=${maskWeixinIdentifier(binding.ilinkUserId)}`)
            return
        }

        const user = this.deps.store.workspaceUsers.get(binding.workspaceUserId, binding.namespace)
        if (!user) {
            await this.unbind(binding.namespace, binding.workspaceUserId)
            return
        }

        const wasUnactivated = !binding.contextToken
        const updatedBinding = this.deps.store.weixin.recordInbound(binding.id, msg.context_token, this.now()) ?? binding
        const contextToken = msg.context_token?.trim() || updatedBinding.contextToken || undefined

        if (wasUnactivated && contextToken) {
            this.broadcastBindingUpdated(updatedBinding.namespace, updatedBinding.workspaceUserId)
        }

        // Flush any offline alerts cached while the 24h push window was asleep or in quiet hours.
        await this.flushOfflinePendingAlerts(updatedBinding, contextToken)

        const extracted = extractInboundText(msg)
        this.log(`inbound binding=${binding.id} user=${user.id} items=[${itemTypes}] hasCtx=${Boolean(contextToken)} textLen=${extracted.text?.length ?? 0} voice=${extracted.isVoiceTranscript}`)
        if (!extracted.text) {
            if (extracted.hasUnsupportedMediaOnly) {
                await this.safeSendText(
                    updatedBinding,
                    '首版暂仅支持文字与微信语音转文字，请发送文字或在微信将语音转为文字后重试。',
                    contextToken
                )
            }
            return
        }

        const command = parseWeixinCommand(extracted.text)
        if (command) {
            const handled = await this.executeCommand(updatedBinding, user, command, contextToken)
            if (handled) return
        }

        await this.forwardToPersonalAssistant(updatedBinding, user, extracted.text, contextToken)
    }

    private async flushOfflinePendingAlerts(binding: StoredWeixinBinding, contextToken?: string): Promise<void> {
        const pending = this.deps.store.weixin.listPendingAlerts(binding.id)
        if (pending.length === 0) return

        const lines = [
            `【离线期间有 ${pending.length} 条未读异常】`,
            ...pending.slice(-8).map((item, idx) => `${idx + 1}. ${item.title}\n   ${item.body}`)
        ]
        try {
            await this.deliverText(binding, lines.join('\n'), contextToken)
            this.deps.store.weixin.clearPendingAlerts(binding.id)
            this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId)
        } catch {
            // Keep pending alerts intact for next attempt.
        }
    }

    // --- Fast-path commands ---

    private collectPendingRefs(binding: StoredWeixinBinding, user: StoredWorkspaceUser): PendingRef[] {
        const refs: PendingRef[] = []
        const engine = this.deps.getSyncEngine()
        const assistantSessionId = this.deps.store.assistant.getSessionId(user.id, user.namespace)

        if (engine) {
            const sessions = engine.getSessionsByNamespace(user.namespace).filter((s) => s.active)
            // Sort assistant session first so its interactive confirmation gets #1.
            sessions.sort((a, b) => Number(b.id === assistantSessionId) - Number(a.id === assistantSessionId))
            for (const session of sessions) {
                if (!this.isSessionOwnedByUser(session, user)) continue
                const requests = session.agentState?.requests
                if (!requests) continue
                const isAssistant = session.metadata?.role === 'assistant' && session.metadata.workspaceUserId === user.id
                const sessionTitle = isAssistant ? '个人助手' : getSessionName(session)
                for (const [requestId, req] of Object.entries(requests)) {
                    const compact = formatToolArgumentsCompact(req.tool, req.arguments)
                    refs.push({
                        index: refs.length + 1,
                        kind: 'permission',
                        sessionId: session.id,
                        requestId,
                        isAssistant,
                        title: sessionTitle,
                        tool: req.tool,
                        detail: compact ? `${req.tool}: ${compact}` : req.tool
                    })
                }
            }
        }

        const openQuestions = this.deps.store.assistant
            .listQuestions(user.namespace, user.id)
            .filter((q) => q.status === 'open')
        for (const q of openQuestions) {
            const task = q.taskId ? this.deps.store.tasks.getByNamespace(q.taskId, user.namespace) : null
            refs.push({
                index: refs.length + 1,
                kind: 'question',
                questionId: q.id,
                title: task?.title ?? '个人助手待答',
                question: q.question,
                options: q.options,
                chosen: q.chosen
            })
        }

        this.pendingRefs.set(binding.id, refs)
        return refs
    }

    private async executeCommand(
        binding: StoredWeixinBinding,
        user: StoredWorkspaceUser,
        cmd: NonNullable<ReturnType<typeof parseWeixinCommand>>,
        contextToken?: string
    ): Promise<boolean> {
        switch (cmd.kind) {
            case 'help':
                await this.safeSendText(binding, formatWeixinHelpText(), contextToken)
                return true

            case 'status': {
                const tasks = this.listUserTasks(user)
                const blocked = tasks.filter((t) => t.column === 'blocked')
                const running = tasks.filter((t) => t.column === 'running')
                const review = tasks.filter((t) => t.column === 'review')
                const refs = this.collectPendingRefs(binding, user)
                const permCount = refs.filter((r) => r.kind === 'permission').length
                const qCount = refs.filter((r) => r.kind === 'question').length
                const summary = this.deps.store.weixin.toSummary(binding, this.now())
                const muteLine = binding.config.mutedUntil && binding.config.mutedUntil > this.now()
                    ? `汇报：已静音至 ${new Date(binding.config.mutedUntil).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', timeZone: binding.config.timeZone })}`
                    : `汇报：${binding.config.alertsEnabled ? '开启' : '关闭'}（今日主动 ${summary.proactiveTodayCount}/${binding.config.maxProactivePerDay}）`

                const lines = [
                    `【dugong 状态 · ${user.name}】`,
                    `阻塞/失败：${blocked.length} · 进行中：${running.length} · 待审阅：${review.length}`,
                    `待审批权限：${permCount} · 助手待答：${qCount}`,
                    muteLine
                ]
                if (blocked.length > 0) {
                    lines.push('', '阻塞任务：')
                    for (const t of blocked.slice(0, 4)) {
                        lines.push(`• ${t.title}${t.lastError ? `（${t.lastError.slice(0, 60)}）` : ''}`)
                    }
                }
                if (refs.length > 0) {
                    lines.push('', '发送 /pending 查看待处理编号并直接操作。')
                }
                await this.safeSendText(binding, lines.join('\n'), contextToken)
                return true
            }

            case 'pending': {
                const refs = this.collectPendingRefs(binding, user)
                if (refs.length === 0) {
                    await this.safeSendText(binding, '当前没有待审批权限或助手待答问题。', contextToken)
                    return true
                }
                const lines = [`【待处理事项 · 共 ${refs.length} 项】`]
                for (const ref of refs.slice(0, 10)) {
                    if (ref.kind === 'permission') {
                        lines.push(`#${ref.index} [权限] ${ref.title}\n   ${ref.detail}`)
                    } else {
                        const optsText = ref.options.map((o, i) => `${i + 1}.${o}`).join(' / ')
                        lines.push(`#${ref.index} [待答] ${ref.title}\n   ${ref.question}\n   助手暂选：${ref.chosen}（选项：${optsText}）`)
                    }
                }
                lines.push('', '回复“批准 #1”“拒绝 #1”“允许并记住 #1”或“保持 #1”“改选 #1 <答案>”。')
                await this.safeSendText(binding, lines.join('\n'), contextToken)
                return true
            }

            case 'mute': {
                const mutedUntil = this.now() + cmd.durationMs
                this.deps.store.weixin.updateConfig(binding.namespace, binding.workspaceUserId, { mutedUntil })
                this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId)
                await this.safeSendText(binding, `已静音异常主动汇报 ${cmd.label}（发送 /unmute 随时恢复）。`, contextToken)
                return true
            }

            case 'unmute': {
                this.deps.store.weixin.updateConfig(binding.namespace, binding.workspaceUserId, { mutedUntil: null })
                this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId)
                await this.safeSendText(binding, '已恢复异常主动汇报。', contextToken)
                return true
            }

            case 'approve':
            case 'deny': {
                const refs = this.resolveRefsForAction(binding, user)
                const permRefs = refs.filter((r): r is Extract<PendingRef, { kind: 'permission' }> => r.kind === 'permission')
                if (permRefs.length === 0) {
                    // Let natural language flow to the assistant if no pending permission exists.
                    return false
                }
                const target = cmd.index !== null
                    ? permRefs.find((r) => r.index === cmd.index)
                    : permRefs.length === 1
                        ? permRefs[0]
                        : null
                if (!target) {
                    await this.safeSendText(
                        binding,
                        `当前有 ${permRefs.length} 条待审批权限，请指定编号（如“${cmd.kind === 'approve' ? '批准' : '拒绝'} #${permRefs[0].index}”），或发 /pending 查看。`,
                        contextToken
                    )
                    return true
                }
                await this.applyPermissionDecision(binding, user, target, cmd.kind === 'approve', cmd.kind === 'approve' && cmd.remember, contextToken)
                return true
            }

            case 'keep_question':
            case 'override_question': {
                const refs = this.resolveRefsForAction(binding, user)
                const qRefs = refs.filter((r): r is Extract<PendingRef, { kind: 'question' }> => r.kind === 'question')
                if (qRefs.length === 0) return false
                const target = cmd.index !== null
                    ? qRefs.find((r) => r.index === cmd.index)
                    : qRefs.length === 1
                        ? qRefs[0]
                        : null
                if (!target) {
                    await this.safeSendText(
                        binding,
                        `当前有 ${qRefs.length} 条助手待答，请指定编号（如“保持 #${qRefs[0].index}”），或发 /pending 查看。`,
                        contextToken
                    )
                    return true
                }
                const question = this.deps.store.assistant.getQuestion(target.questionId, user.namespace)
                if (!question || question.workspaceUserId !== user.id || question.status !== 'open') {
                    await this.safeSendText(binding, `#${target.index} 该待答问题已处理。`, contextToken)
                    return true
                }
                let chosenAnswer = question.chosen
                if (cmd.kind === 'override_question') {
                    const numeric = Number.parseInt(cmd.answer, 10)
                    if (/^\d+$/.test(cmd.answer) && numeric >= 1 && numeric <= question.options.length) {
                        chosenAnswer = question.options[numeric - 1]
                    } else {
                        chosenAnswer = cmd.answer
                    }
                }
                await this.applyQuestionAnswer(binding, user, question, target.index, chosenAnswer, contextToken)
                return true
            }
        }
    }

    private resolveRefsForAction(binding: StoredWeixinBinding, user: StoredWorkspaceUser): PendingRef[] {
        const cached = this.pendingRefs.get(binding.id)
        if (cached && cached.length > 0) return cached
        return this.collectPendingRefs(binding, user)
    }

    private async applyPermissionDecision(
        binding: StoredWeixinBinding,
        user: StoredWorkspaceUser,
        target: Extract<PendingRef, { kind: 'permission' }>,
        approve: boolean,
        remember: boolean,
        contextToken?: string
    ): Promise<void> {
        const engine = this.deps.getSyncEngine()
        if (!engine) {
            await this.safeSendText(binding, 'Hub 正在启动，请稍后重试。', contextToken)
            return
        }
        const session = engine.getSessionByNamespace(target.sessionId, user.namespace)
        const request = session?.active ? session.agentState?.requests?.[target.requestId] : undefined
        if (!session || !request) {
            this.collectPendingRefs(binding, user)
            await this.safeSendText(binding, `#${target.index} 权限请求已过期或已在其他端处理。`, contextToken)
            return
        }

        try {
            if (!approve) {
                await engine.denyPermission(session.id, target.requestId, 'denied')
                this.collectPendingRefs(binding, user)
                await this.safeSendText(binding, `已拒绝 #${target.index}（${target.title} · ${target.tool}）。`, contextToken)
                return
            }

            let decision: 'approved' | 'approved_for_session' = remember ? 'approved_for_session' : 'approved'
            let extraNote = ''
            if (target.isAssistant) {
                const requestTool = assistantRequestToolId(request.tool, request.arguments)
                if (remember && requestTool) {
                    if (isAssistantGrantableTool(requestTool)) {
                        if (this.deps.store.assistant.getSessionId(user.id, user.namespace) === session.id) {
                            this.deps.store.assistant.addGrant(user.id, requestTool)
                            this.deps.publish({
                                type: 'assistant-grants-updated',
                                namespace: user.namespace,
                                workspaceUserId: user.id
                            })
                            extraNote = '（已记录永久免确认授权）'
                        }
                    } else if (isAssistantAlwaysAskTool(requestTool)) {
                        extraNote = '（该操作不支持永久免确认，已按单次批准放行）'
                    }
                    decision = 'approved'
                }
            }

            if (target.isAssistant) {
                // Keep or re-arm the active Weixin turn so the assistant's post-approval
                // reply still delivers even if the user took >5 minutes to approve.
                const existingTurn = this.activeTurns.get(session.id)
                const afterSeq = existingTurn
                    ? existingTurn.afterSeq
                    : (this.deps.store.messages.getMessages(session.id, 1)[0]?.seq ?? 0)
                this.registerActiveTurn(binding, session.id, afterSeq, existingTurn?.typingTicket ?? null)
            }

            await engine.approvePermission(session.id, target.requestId, undefined, undefined, decision)
            this.collectPendingRefs(binding, user)
            await this.safeSendText(
                binding,
                `已批准 #${target.index}（${target.title} · ${target.tool}）${extraNote}，智能体已继续执行。`,
                contextToken
            )
        } catch (error) {
            await this.safeSendText(
                binding,
                `处理 #${target.index} 失败：${error instanceof Error ? error.message : String(error)}`,
                contextToken
            )
        }
    }

    private async applyQuestionAnswer(
        binding: StoredWeixinBinding,
        user: StoredWorkspaceUser,
        question: StoredAssistantQuestion,
        index: number,
        answer: string,
        contextToken?: string
    ): Promise<void> {
        const overridden = answer !== question.chosen
        if (overridden) {
            const assistantService = this.deps.getAssistantService()
            if (!assistantService) {
                await this.safeSendText(binding, '个人助手服务暂不可用，待答问题保留未关闭。', contextToken)
                return
            }
            const sent = await assistantService.send({
                namespace: user.namespace,
                workspaceUserId: user.id,
                text: reworkPrompt({ ...question, answer }),
                contextTaskId: question.taskId
            })
            if (sent.type === 'error') {
                await this.safeSendText(binding, `通知个人助手返工失败（${sent.message}），待答问题仍保留。`, contextToken)
                return
            }
        }

        const closed = this.deps.store.assistant.closeQuestion(
            question.id,
            user.namespace,
            overridden ? 'overridden' : 'confirmed',
            answer
        )
        if (!closed) {
            await this.safeSendText(binding, `#${index} 该待答问题已被处理。`, contextToken)
            return
        }
        this.deps.publish({
            type: 'assistant-questions-updated',
            namespace: user.namespace,
            workspaceUserId: user.id
        })
        this.collectPendingRefs(binding, user)
        await this.safeSendText(
            binding,
            overridden
                ? `已改选 #${index} 为「${answer}」，并已通知个人助手按新方案调整。`
                : `已确认 #${index} 保持「${answer}」，待答问题已关闭。`,
            contextToken
        )
    }

    // --- Personal assistant forwarding & reply delivery ---

    private async forwardToPersonalAssistant(
        binding: StoredWeixinBinding,
        user: StoredWorkspaceUser,
        text: string,
        contextToken?: string
    ): Promise<void> {
        const assistantService = this.deps.getAssistantService()
        if (!assistantService) {
            await this.safeSendText(binding, 'Hub 正在启动个人助手服务，请稍后再试。', contextToken)
            return
        }

        const existingSessionId = assistantService.findSessionId(user.namespace, user.id)
        const preSendSeq = existingSessionId
            ? (this.deps.store.messages.getMessages(existingSessionId, 1)[0]?.seq ?? 0)
            : 0

        const typingTicket = await this.getTypingTicket(binding, contextToken)
        if (typingTicket) {
            void this.client.sendTyping({
                baseUrl: binding.baseUrl,
                token: binding.botToken,
                ilinkUserId: binding.ilinkUserId,
                typingTicket,
                status: IlinkTypingStatus.TYPING
            }).catch(() => {})
        }

        // Pre-register turn when session already exists so an ultra-fast ready event is never missed.
        if (existingSessionId) {
            this.registerActiveTurn(binding, existingSessionId, preSendSeq, typingTicket)
        }

        const result = await assistantService.send({
            namespace: user.namespace,
            workspaceUserId: user.id,
            text
        })

        if (result.type === 'error') {
            this.logError(`forward->assistant failed binding=${binding.id} user=${user.id} err=${result.message}`)
            if (existingSessionId) {
                this.finishActiveTurn(existingSessionId, binding)
            } else if (typingTicket) {
                void this.client.sendTyping({
                    baseUrl: binding.baseUrl,
                    token: binding.botToken,
                    ilinkUserId: binding.ilinkUserId,
                    typingTicket,
                    status: IlinkTypingStatus.CANCEL
                }).catch(() => {})
            }
            await this.safeSendText(binding, `无法送达个人助手：${result.message}`, contextToken)
            return
        }

        this.log(`forward->assistant sent binding=${binding.id} user=${user.id} session=${result.sessionId} afterSeq=${result.sessionId === existingSessionId ? preSendSeq : 0}`)
        if (result.sessionId !== existingSessionId) {
            if (existingSessionId) {
                this.finishActiveTurn(existingSessionId, binding)
            }
            this.registerActiveTurn(binding, result.sessionId, 0, typingTicket)
        }
    }

    private registerActiveTurn(
        binding: StoredWeixinBinding,
        sessionId: string,
        afterSeq: number,
        typingTicket: string | null
    ): void {
        const previous = this.activeTurns.get(sessionId)
        if (previous) {
            this.clearTurnTimers(previous)
        }

        const typingTimer = typingTicket
            ? setInterval(() => {
                const live = this.deps.store.weixin.getById(binding.id)
                if (!live || live.status !== 'active') return
                void this.client.sendTyping({
                    baseUrl: live.baseUrl,
                    token: live.botToken,
                    ilinkUserId: live.ilinkUserId,
                    typingTicket,
                    status: IlinkTypingStatus.TYPING
                }).catch(() => {})
            }, this.typingKeepaliveMs)
            : null
        typingTimer?.unref?.()

        const timeoutTimer = setTimeout(() => {
            const live = this.deps.store.weixin.getById(binding.id)
            this.finishActiveTurn(sessionId, live)
        }, this.turnTimeoutMs)
        timeoutTimer.unref?.()

        this.activeTurns.set(sessionId, {
            bindingId: binding.id,
            sessionId,
            afterSeq,
            createdAt: this.now(),
            typingTimer,
            timeoutTimer,
            typingTicket,
            notifiedRequestIds: new Set()
        })
    }

    private clearTurnTimers(turn: ActiveAssistantTurn): void {
        if (turn.typingTimer) clearInterval(turn.typingTimer)
        if (turn.timeoutTimer) clearTimeout(turn.timeoutTimer)
        turn.typingTimer = null
        turn.timeoutTimer = null
    }

    private finishActiveTurn(sessionId: string, binding: StoredWeixinBinding | null): void {
        const turn = this.activeTurns.get(sessionId)
        if (!turn) return
        this.clearTurnTimers(turn)
        this.activeTurns.delete(sessionId)
        if (turn.typingTicket && binding && binding.status === 'active') {
            void this.client.sendTyping({
                baseUrl: binding.baseUrl,
                token: binding.botToken,
                ilinkUserId: binding.ilinkUserId,
                typingTicket: turn.typingTicket,
                status: IlinkTypingStatus.CANCEL
            }).catch(() => {})
        }
    }

    private async handleSessionReady(sessionId: string): Promise<void> {
        if (this.deps.suppressReady?.(sessionId)) return
        const turn = this.activeTurns.get(sessionId)
        if (!turn) return

        const binding = this.deps.store.weixin.getById(turn.bindingId)
        this.finishActiveTurn(sessionId, binding)
        if (!binding || binding.status !== 'active') return

        const reply = this.extractAssistantReplyAfter(sessionId, turn.afterSeq)
        if (!reply) {
            this.log(`ready->weixin skipped (no text) binding=${binding.id} session=${sessionId} afterSeq=${turn.afterSeq}`)
            return
        }

        this.log(`ready->weixin sending binding=${binding.id} session=${sessionId} replyLen=${reply.length}`)
        await this.safeSendText(binding, reply, binding.contextToken ?? undefined)
    }

    private extractAssistantReplyAfter(sessionId: string, afterSeq: number): string | null {
        const allAfter = this.deps.store.messages.getMessagesAfterSeq(sessionId, afterSeq)
        const messages = allAfter.length > 200 ? allAfter.slice(-200) : allAfter
        const parts: string[] = []
        for (const msg of messages) {
            const record = unwrapRoleWrappedRecordEnvelope(msg.content)
            if (record?.role !== 'agent') continue
            const text = extractAssistantPlainText(record.content)
            if (!text) continue
            const cleaned = stripNotifySummaryFooter(text).trim()
            if (cleaned) parts.push(cleaned)
        }
        if (parts.length === 0) return null
        return parts.join('\n\n')
    }

    private async getTypingTicket(binding: StoredWeixinBinding, contextToken?: string): Promise<string | null> {
        const cached = this.typingCache.get(binding.id)
        const now = this.now()
        if (cached && cached.expiresAt > now) {
            return cached.ticket || null
        }
        try {
            const resp = await this.client.getConfig({
                baseUrl: binding.baseUrl,
                token: binding.botToken,
                ilinkUserId: binding.ilinkUserId,
                contextToken
            })
            const ticket = resp.ret === 0 || resp.ret === undefined ? (resp.typing_ticket ?? '') : ''
            this.typingCache.set(binding.id, {
                ticket,
                expiresAt: now + CONFIG_CACHE_TTL_MS
            })
            return ticket || null
        } catch {
            return null
        }
    }

    // --- Event-driven anomaly alerting (with anti-spam guardrails) ---

    private handleSessionUpdated(sessionId: string): void {
        const engine = this.deps.getSyncEngine()
        const session = engine?.getSession(sessionId)
        if (!session || !session.active) {
            this.clearSessionPermissionTimers(sessionId)
            return
        }

        const requests = session.agentState?.requests
        const activeKeys = new Set<string>()
        if (requests) {
            for (const requestId of Object.keys(requests)) {
                activeKeys.add(`${sessionId}:${requestId}`)
            }
        }

        // Clean timers for resolved requests on this session.
        for (const key of [...this.permissionTimers.keys()]) {
            if (key.startsWith(`${sessionId}:`) && !activeKeys.has(key)) {
                clearTimeout(this.permissionTimers.get(key)!)
                this.permissionTimers.delete(key)
                this.knownRequestKeys.delete(key)
            }
        }

        if (!requests) return

        // If this is the user's personal assistant currently answering a Weixin turn,
        // forward its confirm-first permission immediately (no 2-min delay).
        const activeTurn = this.activeTurns.get(sessionId)
        if (activeTurn) {
            const binding = this.deps.store.weixin.getById(activeTurn.bindingId)
            const user = binding ? this.deps.store.workspaceUsers.get(binding.workspaceUserId, binding.namespace) : null
            if (binding && user && binding.status === 'active') {
                for (const [requestId, req] of Object.entries(requests)) {
                    if (activeTurn.notifiedRequestIds.has(requestId)) continue
                    activeTurn.notifiedRequestIds.add(requestId)
                    this.knownRequestKeys.add(`${sessionId}:${requestId}`)
                    const refs = this.collectPendingRefs(binding, user)
                    const ref = refs.find((r) => r.kind === 'permission' && r.sessionId === sessionId && r.requestId === requestId)
                    const num = ref ? `#${ref.index}` : ''
                    const compact = formatToolArgumentsCompact(req.tool, req.arguments)
                    const toolLine = compact ? `${req.tool}: ${compact}` : req.tool
                    const requestTool = assistantRequestToolId(req.tool, req.arguments)
                    const grantHint = requestTool && isAssistantGrantableTool(requestTool)
                        ? `回复“批准 ${num}”、“允许并记住 ${num}”或“拒绝 ${num}”。`
                        : `回复“批准 ${num}”或“拒绝 ${num}”。`
                    void this.safeSendText(
                        binding,
                        `【个人助手请求确认 ${num}】\n工具：${toolLine}\n${grantHint.replace(/\s+/g, ' ').trim()}`,
                        binding.contextToken ?? undefined
                    )
                }
            }
            return
        }

        // Otherwise schedule delayed stuck-permission alerts (default 2 minutes).
        for (const requestId of Object.keys(requests)) {
            const key = `${sessionId}:${requestId}`
            if (this.knownRequestKeys.has(key) || this.permissionTimers.has(key)) continue
            this.knownRequestKeys.add(key)

            const timer = setTimeout(() => {
                this.permissionTimers.delete(key)
                this.onPermissionStuck(sessionId, requestId)
            }, this.permissionAlertDelayMs)
            timer.unref?.()
            this.permissionTimers.set(key, timer)
        }
    }

    private clearSessionPermissionTimers(sessionId: string): void {
        const prefix = `${sessionId}:`
        for (const [key, timer] of this.permissionTimers) {
            if (key.startsWith(prefix)) {
                clearTimeout(timer)
                this.permissionTimers.delete(key)
            }
        }
        for (const key of [...this.knownRequestKeys]) {
            if (key.startsWith(prefix)) this.knownRequestKeys.delete(key)
        }
    }

    private onPermissionStuck(sessionId: string, requestId: string): void {
        const engine = this.deps.getSyncEngine()
        const session = engine?.getSession(sessionId)
        const request = session?.active ? session.agentState?.requests?.[requestId] : undefined
        if (!session || !request) return

        const bindings = this.findBindingsForSession(session)
        if (bindings.length === 0) return

        const sessionName = session.metadata?.role === 'assistant' ? '个人助手' : getSessionName(session)
        const compact = formatToolArgumentsCompact(request.tool, request.arguments)
        const toolLine = compact ? `${request.tool}: ${compact}` : request.tool

        for (const binding of bindings) {
            this.queueAlert(binding, {
                type: 'permission',
                dedupeKey: `perm:${sessionId}:${requestId}`,
                title: `[权限卡住] ${sessionName}`,
                body: `工具：${toolLine}`,
                urgent: false,
                pendingPermission: { sessionId, requestId }
            })
        }
    }

    private handleAssistantQuestionsUpdated(namespace: string, workspaceUserId: string): void {
        const binding = this.deps.store.weixin.getByWorkspaceUser(namespace, workspaceUserId)
        if (!binding || binding.status !== 'active') return

        const openQuestions = this.deps.store.assistant
            .listQuestions(namespace, workspaceUserId)
            .filter((q) => q.status === 'open')

        for (const q of openQuestions) {
            if (this.knownQuestionIds.has(q.id)) continue
            this.knownQuestionIds.add(q.id)
            const task = q.taskId ? this.deps.store.tasks.getByNamespace(q.taskId, namespace) : null
            this.queueAlert(binding, {
                type: 'question',
                dedupeKey: `question:${q.id}`,
                title: `[助手待答] ${task?.title ?? '个人助手决策'}`,
                body: `${q.question}（助手暂选：${q.chosen}）`,
                urgent: false,
                pendingQuestionId: q.id
            })
        }
    }

    private queueAlert(binding: StoredWeixinBinding, alert: QueuedAlert): void {
        const fresh = this.deps.store.weixin.getById(binding.id)
        if (!fresh || fresh.status !== 'active') return
        if (!fresh.config.alertsEnabled) return
        if (!fresh.config.alertTypes.includes(alert.type)) return

        // Valve 1: Suppress routine stalls when user has Web UI actively visible.
        if (
            !alert.urgent
            && fresh.config.suppressWhenWebActive
            && this.deps.visibilityTracker?.hasVisibleConnection(fresh.namespace)
        ) {
            return
        }

        // Valve 2: Fingerprint cooldown.
        const now = this.now()
        const cooldownMs = alert.cooldownMs ?? fresh.config.cooldownMinutes * 60_000
        const lastSentAt = this.deps.store.weixin.getLastAlertSentAt(fresh.id, alert.dedupeKey)
        if (lastSentAt !== null && now - lastSentAt < cooldownMs) {
            return
        }

        // Valve 3: Aggregation window (default 30s) to coalesce bursty alerts.
        const existing = this.alertBuffers.get(fresh.id)
        if (existing) {
            if (!existing.items.some((item) => item.dedupeKey === alert.dedupeKey)) {
                existing.items.push(alert)
            }
            return
        }

        const items = [alert]
        const timer = setTimeout(() => {
            this.alertBuffers.delete(fresh.id)
            void this.flushAlertBuffer(fresh.id, items)
        }, this.alertAggregationMs)
        timer.unref?.()
        this.alertBuffers.set(fresh.id, { items, timer })
    }

    private async flushAlertBuffer(bindingId: string, items: QueuedAlert[]): Promise<void> {
        if (items.length === 0) return
        const binding = this.deps.store.weixin.getById(bindingId)
        if (!binding || binding.status !== 'active' || !binding.config.alertsEnabled) return
        const user = this.deps.store.workspaceUsers.get(binding.workspaceUserId, binding.namespace)
        if (!user) return

        const now = this.now()
        // Re-check cooldown before sending (protects against duplicate queuing).
        const eligible = items.filter((item) => {
            const cooldownMs = item.cooldownMs ?? binding.config.cooldownMinutes * 60_000
            const lastSentAt = this.deps.store.weixin.getLastAlertSentAt(binding.id, item.dedupeKey)
            return lastSentAt === null || now - lastSentAt >= cooldownMs
        })
        if (eligible.length === 0) return

        // Valve 4: Quiet hours, temporary mute, daily proactive cap, and 24h context window.
        const isMuted = Boolean(binding.config.mutedUntil && binding.config.mutedUntil > now)
        const isQuiet = isWithinQuietHours(now, binding.config)
        const dayKey = formatWeixinDayKey(now, binding.config.timeZone)
        const sentToday = this.deps.store.weixin.getDailyProactiveCount(binding.id, dayKey)
        const overDailyCap = sentToday >= binding.config.maxProactivePerDay
        const windowState = computeWeixinWindowState(binding.contextTokenAt, now)
        const canPushNow = !isMuted && !isQuiet && !overDailyCap && Boolean(binding.contextToken) && windowState === 'active'

        if (!canPushNow) {
            for (const item of eligible) {
                this.deps.store.weixin.enqueuePendingAlert(binding.id, {
                    dedupeKey: item.dedupeKey,
                    title: item.title,
                    body: item.body
                }, now)
            }
            this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId)
            return
        }

        // Refresh numbered pending refs so permission/question alerts include actionable #N tags.
        const refs = this.collectPendingRefs(binding, user)
        const formattedLines = eligible.map((item, idx) => {
            let tag = ''
            if (item.pendingPermission) {
                const ref = refs.find((r) =>
                    r.kind === 'permission'
                    && r.sessionId === item.pendingPermission!.sessionId
                    && r.requestId === item.pendingPermission!.requestId
                )
                if (ref) tag = ` #${ref.index}`
            } else if (item.pendingQuestionId) {
                const ref = refs.find((r) => r.kind === 'question' && r.questionId === item.pendingQuestionId)
                if (ref) tag = ` #${ref.index}`
            }
            const prefix = eligible.length > 1 ? `${idx + 1}. ` : ''
            return `${prefix}${item.title}${tag}\n   ${item.body}`
        })

        const hasActionable = eligible.some((i) => i.pendingPermission || i.pendingQuestionId)
        const header = eligible.length === 1
            ? '【dugong 异常提醒】'
            : `【dugong 异常汇总 · ${eligible.length} 项】`
        const footer = hasActionable
            ? '\n回复“批准 #编号”“拒绝 #编号”“保持 #编号”，或直接发消息让个人助手排查。'
            : '\n直接回复消息可让个人助手继续排查。'
        const messageText = `${header}\n${formattedLines.join('\n')}${footer}`

        try {
            await this.deliverText(binding, messageText, binding.contextToken ?? undefined)
            for (const item of eligible) {
                this.deps.store.weixin.recordAlertSent(binding.id, item.dedupeKey, now)
            }
            this.deps.store.weixin.incrementDailyProactiveCount(binding.id, dayKey)
            this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId)
        } catch (error) {
            if (error instanceof IlinkApiError && error.isContextWindowError) {
                for (const item of eligible) {
                    this.deps.store.weixin.enqueuePendingAlert(binding.id, {
                        dedupeKey: item.dedupeKey,
                        title: item.title,
                        body: item.body
                    }, now)
                }
                this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId)
                return
            }
            this.logError(`Failed to deliver proactive Weixin alert for binding=${binding.id}`, error)
        }
    }

    // --- Outbound transport ---

    private async deliverText(
        binding: StoredWeixinBinding,
        rawText: string,
        contextToken?: string
    ): Promise<{ clientId: string; serverMessageId?: string }> {
        const filtered = filterMarkdownForWeixin(rawText)
        const chunks = splitWeixinText(filtered)
        if (chunks.length === 0) {
            return { clientId: 'empty' }
        }
        let lastResult: { clientId: string; serverMessageId?: string } = { clientId: 'empty' }
        try {
            for (const chunk of chunks) {
                lastResult = await this.client.sendTextMessage({
                    baseUrl: binding.baseUrl,
                    token: binding.botToken,
                    toUserId: binding.ilinkUserId,
                    text: chunk,
                    contextToken
                })
            }
            this.deps.store.weixin.recordOutbound(binding.id, this.now())
            return lastResult
        } catch (error) {
            if (error instanceof IlinkApiError && error.isStaleToken) {
                this.markBindingExpired(binding, '微信登录凭证已过期 (-14)，请重新扫码连接')
                void this.stopMonitor(binding.id, false)
            }
            throw error
        }
    }

    private async safeSendText(
        binding: StoredWeixinBinding,
        text: string,
        contextToken?: string
    ): Promise<void> {
        try {
            await this.deliverText(binding, text, contextToken)
        } catch (error) {
            this.logError(`Failed to send Weixin message for binding=${binding.id}`, error)
        }
    }

    // --- Ownership helpers ---

    private listUserTasks(user: StoredWorkspaceUser): StoredTask[] {
        return this.deps.store.tasks
            .list(user.namespace)
            .filter((t) => t.archivedAt === null && isOwnedByWorkspaceUser([t.workdir, t.worktreePath], user.paths))
    }

    private isSessionOwnedByUser(session: Session, user: StoredWorkspaceUser): boolean {
        if (session.namespace !== user.namespace) return false
        const scope = sessionTargetScope(session)
        if ('workspaceUserId' in scope) {
            return scope.workspaceUserId === user.id
        }
        return scope.length > 0 && isOwnedByWorkspaceUser(scope, user.paths)
    }

    private findBindingsOwningPaths(namespace: string, paths: Array<string | null | undefined>): StoredWeixinBinding[] {
        const bindings = this.deps.store.weixin.listByNamespace(namespace).filter((b) => b.status === 'active')
        const matched: StoredWeixinBinding[] = []
        for (const binding of bindings) {
            const user = this.deps.store.workspaceUsers.get(binding.workspaceUserId, namespace)
            if (user && isOwnedByWorkspaceUser(paths, user.paths)) {
                matched.push(binding)
            }
        }
        return matched
    }

    private findBindingsForSession(session: Session): StoredWeixinBinding[] {
        const scope = sessionTargetScope(session)
        if ('workspaceUserId' in scope) {
            const binding = this.deps.store.weixin.getByWorkspaceUser(session.namespace, scope.workspaceUserId)
            return binding && binding.status === 'active' ? [binding] : []
        }
        return this.findBindingsOwningPaths(session.namespace, sessionPaths(session))
    }

    private broadcastBindingUpdated(namespace: string, workspaceUserId: string): void {
        this.deps.publish({
            type: 'weixin-binding-updated',
            namespace,
            workspaceUserId
        })
    }
}
