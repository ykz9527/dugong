import {
    asString,
    assistantRequestToolId,
    extractAssistantPlainText,
    formatTaskErrorText,
    isAssistantAlwaysAskTool,
    isAssistantGrantableTool,
    isObject,
    isOwnedByWorkspaceUser,
    maskChannelIdentifier,
    stripNotifySummaryFooter,
    TaskPullRequestSchema,
    unwrapRoleWrappedRecordEnvelope,
    type AssistantChannelAlertType,
    type AssistantChannelBindingSummary,
    type AssistantChannelPlatform,
    type AssistantChannelTestMessageResponse,
    type BindAssistantChannelRequest,
    type SyncEvent,
    type TaskHandoff,
    type UpdateAssistantChannelConfigRequest
} from '@hapi/protocol'
import { extractMessageEventType } from '../notifications/eventParsing'
import { sessionPaths, sessionTargetScope } from '../notifications/notificationScope'
import { getSessionName } from '../notifications/sessionInfo'
import { formatToolArgumentsCompact } from '../notifications/toolArgs'
import {
    AssistantChannelBotAlreadyBoundError,
    formatWeixinDayKey,
    type Store,
    type StoredAssistantChannelBinding,
    type StoredAssistantQuestion,
    type StoredChannelCredentials,
    type StoredTask,
    type StoredTaskGoal,
    type StoredWorkspaceUser
} from '../store'
import { reworkPrompt, type AssistantService } from '../sync/assistantService'
import { isGoalAttentionKind, type GoalAttentionKind, type GoalAttentionNotice } from '../sync/goalLead'
import type { Session, SyncEngine } from '../sync/syncEngine'
import type { VisibilityTracker } from '../visibility/visibilityTracker'
import { parseWeixinCommand } from '../weixin/commands'
import { filterMarkdownForWeixin, splitWeixinText } from '../weixin/markdownFilter'
import { isWithinQuietHours } from '../weixin/service'
import { DingTalkChannelAdapter } from './dingtalkAdapter'
import { FeishuChannelAdapter } from './feishuAdapter'
import { QqChannelAdapter } from './qqAdapter'
import {
    ChannelAuthError,
    type ChannelAdapter,
    type ChannelReplyContext,
    type FetchLike,
    type InboundChannelMessage,
    type WebSocketFactory
} from './types'

const DEFAULT_TURN_TIMEOUT_MS = 30 * 60_000
const DEFAULT_PERMISSION_ALERT_DELAY_MS = 2 * 60_000
const DEFAULT_ALERT_AGGREGATION_MS = 30_000
const QUOTA_COOLDOWN_MS = 12 * 60 * 60_000

const PLATFORM_LABEL_ZH: Record<AssistantChannelPlatform, string> = {
    feishu: '飞书',
    qq: 'QQ',
    dingtalk: '钉钉'
}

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
    replyContext?: ChannelReplyContext
    timeoutTimer: ReturnType<typeof setTimeout> | null
    notifiedRequestIds: Set<string>
}

type QueuedAlert = {
    type: AssistantChannelAlertType
    dedupeKey: string
    title: string
    body: string
    urgent: boolean
    cooldownMs?: number
    taskId?: string
    handoffId?: string
    pendingPermission?: { sessionId: string; requestId: string }
    pendingQuestionId?: string
    signInKey?: string
    quotaAlertKind?: string
    goalTarget?: { goalId: string; kind: GoalAttentionKind; key: string }
}

type ResolvedAlertTarget =
    | { type: 'blocked'; taskId: string }
    | { type: 'review'; taskId: string; handoffId?: string }
    | { type: 'permission'; sessionId: string; requestId: string }
    | { type: 'question'; questionId: string }
    | { type: 'quota'; dedupeKey: string; signInKey?: string; alertKind?: string }
    | { type: 'goal'; goalId: string; kind: GoalAttentionKind; key: string }
    | { type: 'unknown' }

type MonitorHandle = {
    bindingId: string
    abortController: AbortController
    done: Promise<void>
}

type AssistantChannelServiceDeps = {
    store: Store
    getSyncEngine: () => SyncEngine | null
    getAssistantService: () => AssistantService | null
    publish: (event: SyncEvent) => void
    visibilityTracker?: VisibilityTracker | null
    suppressReady?: (sessionId: string) => boolean
    isSignInMuted?: (signInKey: string) => boolean
    adapters?: Partial<Record<AssistantChannelPlatform, ChannelAdapter>>
    fetchFn?: FetchLike
    webSocketFactory?: WebSocketFactory
    now?: () => number
    permissionAlertDelayMs?: number
    alertAggregationMs?: number
    turnTimeoutMs?: number
    log?: (message: string) => void
    logError?: (message: string, error?: unknown) => void
}

function alertTypeForGoalKind(kind: GoalAttentionKind): AssistantChannelAlertType {
    if (kind === 'paused' || kind === 'lead_disconnected') return 'blocked'
    if (kind === 'lead_permission') return 'permission'
    return 'question'
}

function formatGoalAlertDedupeKey(goalId: string, kind: GoalAttentionKind, key: string): string {
    const safeKey = key.trim() || kind
    return `goal:${goalId}:${kind}:${safeKey}`
}

function alertTypeForResolvedTarget(target: ResolvedAlertTarget): AssistantChannelAlertType | null {
    if (target.type === 'unknown') return null
    if (target.type === 'goal') return alertTypeForGoalKind(target.kind)
    return target.type
}

function parseQuotaDedupeKey(dedupeKey: string): { signInKey?: string; alertKind?: string } {
    if (!dedupeKey.startsWith('quota:')) return {}
    const rest = dedupeKey.slice('quota:'.length)
    const firstColon = rest.indexOf(':')
    if (firstColon <= 0) return {}
    const secondColon = rest.indexOf(':', firstColon + 1)
    if (secondColon === -1) {
        return rest.length > firstColon + 1 ? { signInKey: rest } : {}
    }
    const signInKey = rest.slice(0, secondColon)
    const alertKind = rest.slice(secondColon + 1) || undefined
    return { signInKey, alertKind }
}

function resolveAlertTargetFromDedupeKey(dedupeKey: string): ResolvedAlertTarget {
    const blockedMatch = dedupeKey.match(/^task:([^:]+):blocked$/)
    if (blockedMatch) return { type: 'blocked', taskId: blockedMatch[1] }

    const reviewMatch = dedupeKey.match(/^task:([^:]+):review(?::(.*))?$/)
    if (reviewMatch) {
        const suffix = reviewMatch[2]
        const firstSegment = suffix ? suffix.split(':')[0] : undefined
        return {
            type: 'review',
            taskId: reviewMatch[1],
            ...(firstSegment && firstSegment !== 'review' ? { handoffId: firstSegment } : {})
        }
    }

    const permMatch = dedupeKey.match(/^perm:([^:]+):(.+)$/)
    if (permMatch) return { type: 'permission', sessionId: permMatch[1], requestId: permMatch[2] }

    if (dedupeKey.startsWith('question:') && dedupeKey.length > 'question:'.length) {
        return { type: 'question', questionId: dedupeKey.slice('question:'.length) }
    }

    if (dedupeKey.startsWith('quota:')) {
        const parsed = parseQuotaDedupeKey(dedupeKey)
        return {
            type: 'quota',
            dedupeKey,
            ...(parsed.signInKey ? { signInKey: parsed.signInKey } : {}),
            ...(parsed.alertKind ? { alertKind: parsed.alertKind } : {})
        }
    }

    const goalMatch = dedupeKey.match(/^goal:([^:]+):([^:]+):(.+)$/)
    if (goalMatch && isGoalAttentionKind(goalMatch[2])) {
        return {
            type: 'goal',
            goalId: goalMatch[1],
            kind: goalMatch[2],
            key: goalMatch[3]
        }
    }

    return { type: 'unknown' }
}

const TASK_RUN_STATUS_ZH: Record<string, string> = {
    running: '运行中',
    succeeded: '成功',
    failed: '失败',
    canceled: '已取消',
    orphaned: '被中断',
    timed_out: '超时'
}

function buildBlockedAlertBody(task: StoredTask): string {
    const formattedError = formatTaskErrorText(task.lastError, 'zh-CN')
    if (formattedError) return formattedError.trim().slice(0, 160)
    if (task.lastRunStatus) return `最近运行状态：${TASK_RUN_STATUS_ZH[task.lastRunStatus] ?? task.lastRunStatus}`
    return '任务执行受阻，需要介入排查'
}

function buildReviewAlertBody(task: StoredTask, activeHandoff: TaskHandoff | null): string {
    const attentionChecks = (activeHandoff?.checks ?? []).filter(
        (c) => c.status === 'question' || c.status === 'fail'
    )
    if (attentionChecks.length > 0) {
        return attentionChecks
            .slice(0, 2)
            .map((c) => `${c.status === 'fail' ? '失败' : '待决'}：${c.text}`)
            .join('；')
    }
    const prParsed = task.pullRequest ? TaskPullRequestSchema.safeParse(task.pullRequest) : null
    const pr = prParsed?.success ? prParsed.data : null
    const prLabel = pr ? `PR #${pr.number}${pr.title.trim() ? ` ${pr.title.trim().slice(0, 80)}` : ''}` : null
    if (activeHandoff) {
        const passCount = activeHandoff.checks.filter((c) => c.status === 'pass').length
        const changeSummary = activeHandoff.changes
            .map((item) => item.trim())
            .filter(Boolean)
            .slice(0, 2)
            .join('；')
            .slice(0, 120)
        const checkNote = passCount > 0 ? `${passCount} 项核验通过` : ''
        if (prLabel) return `${prLabel}；${changeSummary || (checkNote ? `交付单${checkNote}` : '交付单已就绪')}`
        if (changeSummary) return `交付单已就绪：${changeSummary}`
        return checkNote ? `交付单 ${checkNote}，进入待审阅` : '交付单已提交，进入待审阅'
    }
    return prLabel ? `已关联 ${prLabel}，进入待审阅` : '任务已完成，进入待审阅'
}

function isUserTurnMessage(content: unknown): boolean {
    const record = unwrapRoleWrappedRecordEnvelope(content)
    if (!record) return false
    if (record.role === 'user') return true
    if (record.role === 'agent' && isObject(record.content) && record.content.type === 'output') {
        const data = isObject(record.content.data) ? record.content.data : null
        if (!data || data.type !== 'user') return false
        if (data.isMeta === true || data.isCompactSummary === true || data.isSidechain === true) return false
        const message = isObject(data.message) ? data.message : null
        const blocks = Array.isArray(message?.content) ? message.content : null
        if (blocks && blocks.some((b) => isObject(b) && b.type === 'tool_result')) return false
        return true
    }
    return false
}

function isTerminalTurnEventMessage(content: unknown): boolean {
    const record = unwrapRoleWrappedRecordEnvelope(content)
    if (record?.role === 'agent' && isObject(record.content)) {
        if (record.content.type === 'event' && isObject(record.content.data) && record.content.data.type === 'ready') {
            return true
        }
        if (
            record.content.type === 'output'
            && isObject(record.content.data)
            && record.content.data.type === 'result'
            && record.content.data.isMeta !== true
            && record.content.data.isSidechain !== true
        ) {
            return true
        }
    }
    return isObject(content) && content.type === 'event' && isObject(content.data) && content.data.type === 'ready'
}

function formatChannelHelpText(platform: AssistantChannelPlatform): string {
    const label = PLATFORM_LABEL_ZH[platform]
    return [
        `dugong 个人助手${label}指令：`,
        '• 直接发送文字消息：与你的个人助手对话并控制任务',
        '• /status 或 状态：查看阻塞、待处理与进行中任务概览',
        '• /pending 或 待处理：列出当前待审批权限与助手待答（带 #编号）',
        '• 批准 #1 / 允许并记住 #1 / 拒绝 #1：直接处理权限请求（仅 1 条时可省略编号）',
        '• 保持 #1 / 改选 #1 <答案或选项序号>：直接确认或改选助手待答决策',
        '• /mute 2h / /unmute：临时静音或恢复异常主动汇报'
    ].join('\n')
}

function normalizeCredentialsAndIdentity(request: BindAssistantChannelRequest): {
    credentials: StoredChannelCredentials
    botIdentity: string
    targetUserId: string
} {
    const targetUserId = request.targetUserId?.trim() ?? ''
    if (request.platform === 'feishu') {
        const domain = request.domain ?? 'feishu'
        return {
            credentials: {
                platform: 'feishu',
                appId: request.appId.trim(),
                appSecret: request.appSecret.trim(),
                domain
            },
            botIdentity: `${domain}:${request.appId.trim()}`,
            targetUserId
        }
    }
    if (request.platform === 'qq') {
        if (request.mode === 'onebot') {
            const parsed = new URL(request.wsUrl.trim())
            const normalizedUrl = `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, '')
            return {
                credentials: {
                    platform: 'qq',
                    mode: 'onebot',
                    wsUrl: request.wsUrl.trim(),
                    ...(request.accessToken?.trim() ? { accessToken: request.accessToken.trim() } : {})
                },
                botIdentity: `onebot:${normalizedUrl}:${targetUserId || '*'}`,
                targetUserId
            }
        }
        const sandbox = Boolean(request.sandbox)
        return {
            credentials: {
                platform: 'qq',
                mode: 'official',
                appId: request.appId.trim(),
                appSecret: request.appSecret.trim(),
                sandbox
            },
            botIdentity: `official:${sandbox ? 'sandbox' : 'prod'}:${request.appId.trim()}`,
            targetUserId
        }
    }
    return {
        credentials: {
            platform: 'dingtalk',
            appId: request.appId.trim(),
            appSecret: request.appSecret.trim()
        },
        botIdentity: request.appId.trim(),
        targetUserId
    }
}

function turnKey(sessionId: string, bindingId: string): string {
    return `${sessionId}::${bindingId}`
}

export class AssistantChannelService {
    private readonly adapters: Record<AssistantChannelPlatform, ChannelAdapter>
    private readonly monitors = new Map<string, MonitorHandle>()
    private readonly activeTurns = new Map<string, ActiveAssistantTurn>()
    private readonly pendingRefs = new Map<string, PendingRef[]>()
    private readonly seenTaskStates = new Map<string, { column: string; lastRunStatus: string | null }>()
    private readonly permissionTimers = new Map<string, ReturnType<typeof setTimeout>>()
    private readonly knownRequestKeys = new Set<string>()
    private readonly knownQuestionIds = new Set<string>()
    private readonly recoveredAuthSignIns = new Set<string>()
    private readonly alertBuffers = new Map<string, { items: QueuedAlert[]; timer: ReturnType<typeof setTimeout> }>()
    private readonly pendingDeliveries = new Set<Promise<void>>()
    private unsubscribeSync: (() => void) | null = null
    private started = false

    private readonly now: () => number
    private readonly permissionAlertDelayMs: number
    private readonly alertAggregationMs: number
    private readonly turnTimeoutMs: number
    private readonly log: (message: string) => void
    private readonly logError: (message: string, error?: unknown) => void

    constructor(private readonly deps: AssistantChannelServiceDeps) {
        this.now = deps.now ?? Date.now
        this.permissionAlertDelayMs = deps.permissionAlertDelayMs ?? DEFAULT_PERMISSION_ALERT_DELAY_MS
        this.alertAggregationMs = deps.alertAggregationMs ?? DEFAULT_ALERT_AGGREGATION_MS
        this.turnTimeoutMs = deps.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS
        this.log = deps.log ?? ((msg) => console.log(`[channels] ${msg}`))
        this.logError = deps.logError ?? ((msg, err) => console.error(`[channels] ${msg}`, err instanceof Error ? err.message : err ?? ''))

        const sharedOpts = {
            fetchFn: deps.fetchFn,
            webSocketFactory: deps.webSocketFactory,
            now: this.now
        }
        this.adapters = {
            feishu: deps.adapters?.feishu ?? new FeishuChannelAdapter(sharedOpts),
            qq: deps.adapters?.qq ?? new QqChannelAdapter(sharedOpts),
            dingtalk: deps.adapters?.dingtalk ?? new DingTalkChannelAdapter(sharedOpts)
        }
    }

    // --- Lifecycle ---

    start(): void {
        if (this.started) return
        this.started = true

        const activeBindings = this.deps.store.assistantChannels.listActive()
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

        this.restoreActiveTurns()

        const engine = this.deps.getSyncEngine()
        if (engine) {
            this.unsubscribeSync = engine.subscribe((event) => {
                this.handleSyncEvent(event)
            })
        }
    }

    async stop(): Promise<void> {
        this.started = false
        if (this.unsubscribeSync) {
            this.unsubscribeSync()
            this.unsubscribeSync = null
        }

        for (const timer of this.permissionTimers.values()) clearTimeout(timer)
        this.permissionTimers.clear()

        for (const buf of this.alertBuffers.values()) clearTimeout(buf.timer)
        this.alertBuffers.clear()

        for (const turn of this.activeTurns.values()) {
            if (turn.timeoutTimer) clearTimeout(turn.timeoutTimer)
        }
        this.activeTurns.clear()

        const stops: Promise<void>[] = [...this.pendingDeliveries]
        for (const bindingId of [...this.monitors.keys()]) {
            stops.push(this.stopMonitor(bindingId))
        }
        await Promise.allSettled(stops)
    }

    // --- Public API ---

    listBindingSummaries(namespace: string, workspaceUserId: string): AssistantChannelBindingSummary[] {
        const now = this.now()
        return this.deps.store.assistantChannels
            .listByWorkspaceUser(namespace, workspaceUserId)
            .map((binding) => this.deps.store.assistantChannels.toSummary(binding, now))
    }

    async bind(
        namespace: string,
        request: BindAssistantChannelRequest
    ): Promise<AssistantChannelBindingSummary> {
        const { credentials, botIdentity, targetUserId } = normalizeCredentialsAndIdentity(request)
        const adapter = this.adapters[request.platform]

        // Validate bot ownership before making external verification calls.
        const botOwner = this.deps.store.assistantChannels.getByBotIdentity(request.platform, botIdentity)
        if (
            botOwner
            && (botOwner.namespace !== namespace || botOwner.workspaceUserId !== request.workspaceUserId)
        ) {
            throw new AssistantChannelBotAlreadyBoundError()
        }

        const verified = await adapter.verifyCredentials(credentials)
        const binding = this.deps.store.assistantChannels.upsertBinding({
            namespace,
            workspaceUserId: request.workspaceUserId,
            platform: request.platform,
            botIdentity,
            botName: verified.botName ?? null,
            targetUserId,
            credentials
        })

        adapter.clearCache?.(binding.id)
        await this.restartMonitorForBinding(binding)
        this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId, binding.platform)
        return this.deps.store.assistantChannels.toSummary(binding, this.now())
    }

    updateConfig(
        namespace: string,
        workspaceUserId: string,
        platform: AssistantChannelPlatform,
        patch: Omit<UpdateAssistantChannelConfigRequest, 'workspaceUserId' | 'platform'>
    ): AssistantChannelBindingSummary | null {
        const updated = this.deps.store.assistantChannels.updateConfig(namespace, workspaceUserId, platform, patch)
        if (!updated) return null
        this.broadcastBindingUpdated(namespace, workspaceUserId, platform)
        return this.deps.store.assistantChannels.toSummary(updated, this.now())
    }

    async sendTestMessage(
        namespace: string,
        workspaceUserId: string,
        platform: AssistantChannelPlatform
    ): Promise<AssistantChannelTestMessageResponse> {
        const binding = this.deps.store.assistantChannels.getByWorkspaceUserAndPlatform(
            namespace,
            workspaceUserId,
            platform
        )
        const label = PLATFORM_LABEL_ZH[platform]
        if (!binding) {
            return { ok: false, error: `当前用户尚未绑定${label}` }
        }
        if (binding.status !== 'active') {
            return { ok: false, error: `${label}连接已失效，请重新配置并绑定` }
        }
        if (!binding.targetUserId.trim()) {
            return { ok: false, error: `尚未激活推送目标：请先在${label}私聊给机器人发一句任意消息（如“你好”）` }
        }
        const user = this.deps.store.workspaceUsers.get(workspaceUserId, namespace)
        const text = `【dugong 测试】${label}个人助手通道正常。\n绑定用户：${user?.name ?? workspaceUserId} (${namespace})`
        try {
            const result = await this.deliverText(binding, text)
            if (result.proactiveRejected) {
                return {
                    ok: false,
                    error: `${label}平台限制了主动推送额度，请先在${label}给机器人发一条消息再测试`
                }
            }
            return { ok: true, messageId: result.messageId }
        } catch (error) {
            return {
                ok: false,
                error: error instanceof Error ? error.message : String(error)
            }
        }
    }

    async unbind(
        namespace: string,
        workspaceUserId: string,
        platform: AssistantChannelPlatform
    ): Promise<boolean> {
        const existing = this.deps.store.assistantChannels.getByWorkspaceUserAndPlatform(
            namespace,
            workspaceUserId,
            platform
        )
        if (!existing) return false

        await this.stopMonitor(existing.id)
        this.clearBindingRuntimeState(existing.id)
        this.adapters[existing.platform].clearCache?.(existing.id)
        const removed = this.deps.store.assistantChannels.deleteByWorkspaceUserAndPlatform(
            namespace,
            workspaceUserId,
            platform
        )
        if (removed) {
            this.broadcastBindingUpdated(namespace, workspaceUserId, platform)
        }
        return removed
    }

    async onWorkspaceUserDeleted(namespace: string, workspaceUserId: string): Promise<void> {
        const bindings = this.deps.store.assistantChannels.listByWorkspaceUser(namespace, workspaceUserId)
        for (const binding of bindings) {
            await this.stopMonitor(binding.id)
            this.clearBindingRuntimeState(binding.id)
            this.adapters[binding.platform].clearCache?.(binding.id)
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
            const reason = buildBlockedAlertBody(task)
            for (const binding of bindings) {
                this.queueAlert(binding, {
                    type: 'blocked',
                    dedupeKey: `task:${task.id}:blocked`,
                    title: `[阻塞] ${task.title}`,
                    body: reason,
                    urgent: true,
                    taskId: task.id
                })
            }
            return
        }

        if (enteredReview) {
            if (this.deps.store.taskGoals.getByLeadTask(task.id) !== null) return
            const latestHandoff = this.deps.store.taskHandoffs.latest(task.id)
            const activeHandoff = latestHandoff && latestHandoff.decision === null ? latestHandoff : null
            const dedupeParts = [activeHandoff?.id, task.lastRunId].filter((part): part is string => Boolean(part))
            const dedupeSuffix = dedupeParts.length > 0 ? dedupeParts.join(':') : 'review'
            const detail = buildReviewAlertBody(task, activeHandoff)
            for (const binding of bindings) {
                this.queueAlert(binding, {
                    type: 'review',
                    dedupeKey: `task:${task.id}:review:${dedupeSuffix}`,
                    title: `[待审阅] ${task.title}`,
                    body: detail,
                    urgent: false,
                    taskId: task.id,
                    ...(activeHandoff ? { handoffId: activeHandoff.id } : {})
                })
            }
        }
    }

    reportGoalAlert(notice: GoalAttentionNotice): void {
        const { goal, kind, key, title, body, urgent } = notice
        if (goal.status === 'done') return
        const bindings = this.deps.store.assistantChannels
            .listByWorkspaceUser(goal.namespace, goal.workspaceUserId)
            .filter((b) => b.status === 'active')
        if (bindings.length === 0) return

        const dedupeKey = formatGoalAlertDedupeKey(goal.id, kind, key)
        const alertType = alertTypeForGoalKind(kind)
        let pendingPermission: { sessionId: string; requestId: string } | undefined
        if (kind === 'lead_permission') {
            const leadTask = this.deps.store.tasks.getByNamespace(goal.leadTaskId, goal.namespace)
            if (leadTask?.currentSessionId) {
                pendingPermission = { sessionId: leadTask.currentSessionId, requestId: key }
            }
        }

        const formattedTitle = title.startsWith('[目标]') ? title : `[目标] ${title}`
        for (const binding of bindings) {
            this.queueAlert(binding, {
                type: alertType,
                dedupeKey,
                title: formattedTitle,
                body,
                urgent,
                goalTarget: { goalId: goal.id, kind, key: key.trim() || kind },
                ...(pendingPermission ? { pendingPermission } : {})
            })
        }
    }

    onGoalChanged(goal: StoredTaskGoal): void {
        const bindings = this.deps.store.assistantChannels.listByWorkspaceUser(goal.namespace, goal.workspaceUserId)
        for (const binding of bindings) {
            const user = this.deps.store.workspaceUsers.get(binding.workspaceUserId, binding.namespace)
            if (!user) continue
            this.pruneAlertBuffer(binding.id, (item) => {
                const target = this.resolveQueuedAlertTarget(item)
                return target.type === 'goal'
                    && target.goalId === goal.id
                    && !this.isAlertTargetStillActive(binding, user, target)
            })
            const pending = this.deps.store.assistantChannels.listPendingAlerts(binding.id)
            const staleIds: string[] = []
            for (const item of pending) {
                const target = resolveAlertTargetFromDedupeKey(item.dedupeKey)
                if (
                    target.type === 'goal'
                    && target.goalId === goal.id
                    && !this.isAlertTargetStillActive(binding, user, target)
                ) {
                    staleIds.push(item.id)
                }
            }
            if (staleIds.length > 0) {
                this.deps.store.assistantChannels.deletePendingAlertsByIds(binding.id, staleIds)
                this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId, binding.platform)
            }
        }
    }

    reportQuotaAlert(
        namespace: string,
        accountKey: string,
        title: string,
        detail: string,
        signInKey?: string
    ): void {
        if (namespace !== 'default') return
        const dedupeKey = `quota:${accountKey}`
        const parsed = parseQuotaDedupeKey(dedupeKey)
        const resolvedSignInKey = signInKey?.trim() || parsed.signInKey
        if (resolvedSignInKey && this.deps.isSignInMuted?.(resolvedSignInKey)) return
        const isAuthAlert = parsed.alertKind === 'auth' || accountKey.endsWith(':auth')
        if (isAuthAlert && resolvedSignInKey) {
            this.recoveredAuthSignIns.delete(resolvedSignInKey)
        }
        const bindings = this.deps.store.assistantChannels
            .listByNamespace(namespace)
            .filter((b) => b.status === 'active')
        for (const binding of bindings) {
            this.queueAlert(binding, {
                type: 'quota',
                dedupeKey,
                title: `[配额] ${title}`,
                body: detail,
                urgent: false,
                cooldownMs: isAuthAlert ? Number.POSITIVE_INFINITY : QUOTA_COOLDOWN_MS,
                ...(resolvedSignInKey ? { signInKey: resolvedSignInKey } : {}),
                ...(isAuthAlert ? { quotaAlertKind: 'auth' } : {})
            })
        }
    }

    onQuotaAccountRecovered(namespace: string, signInKey: string): void {
        if (namespace !== 'default') return
        const trimmed = signInKey.trim()
        if (!trimmed) return
        this.recoveredAuthSignIns.add(trimmed)
        const authDedupeKey = `quota:${trimmed}:auth`
        for (const binding of this.deps.store.assistantChannels.listByNamespace(namespace)) {
            this.deps.store.assistantChannels.deleteAlertDedupe(binding.id, authDedupeKey)
            const removed = this.deps.store.assistantChannels.deletePendingAlertsByDedupeKey(binding.id, authDedupeKey)
            this.pruneAlertBuffer(binding.id, (item) => item.dedupeKey === authDedupeKey)
            if (removed > 0) {
                this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId, binding.platform)
            }
        }
    }

    onSignInsMuted(namespace: string, signInKeys: readonly string[]): void {
        if (namespace !== 'default' || signInKeys.length === 0) return
        const cleaned = [...new Set(signInKeys.map((k) => k.trim()).filter(Boolean))]
        if (cleaned.length === 0) return
        const keySet = new Set(cleaned)
        for (const binding of this.deps.store.assistantChannels.listByNamespace(namespace)) {
            let removed = 0
            for (const key of cleaned) {
                removed += this.deps.store.assistantChannels.deletePendingAlertsBySignInKey(binding.id, key)
            }
            this.pruneAlertBuffer(binding.id, (item) => {
                if (item.type !== 'quota') return false
                const target = this.resolveQueuedAlertTarget(item)
                return target.type === 'quota' && Boolean(target.signInKey && keySet.has(target.signInKey))
            })
            if (removed > 0) {
                this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId, binding.platform)
            }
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
        if (event.type === 'goals-updated' && event.goalId && event.namespace) {
            const goal = this.deps.store.taskGoals.getByNamespace(event.goalId, event.namespace)
            if (goal) this.onGoalChanged(goal)
        }
    }

    // --- Monitor lifecycle ---

    private async restartMonitorForBinding(binding: StoredAssistantChannelBinding): Promise<void> {
        await this.stopMonitor(binding.id)
        if (!this.started) return
        if (binding.status === 'active') {
            this.startMonitor(binding)
        }
    }

    private startMonitor(binding: StoredAssistantChannelBinding): void {
        if (this.monitors.has(binding.id)) return
        const abortController = new AbortController()
        const adapter = this.adapters[binding.platform]
        const done = adapter.runMonitor(
            binding.id,
            {
                getBinding: () => this.deps.store.assistantChannels.getById(binding.id),
                onInbound: async (msg) => {
                    await this.handleInboundMessage(binding.id, msg)
                },
                onStatus: (status, lastError) => {
                    this.deps.store.assistantChannels.setStatus(binding.id, status, lastError ?? null)
                    const current = this.deps.store.assistantChannels.getById(binding.id)
                    if (current) {
                        this.broadcastBindingUpdated(current.namespace, current.workspaceUserId, current.platform)
                    }
                },
                onBotName: (botName) => {
                    const current = this.deps.store.assistantChannels.getById(binding.id)
                    if (current && current.botName !== botName) {
                        this.deps.store.assistantChannels.setBotName(binding.id, botName)
                        this.broadcastBindingUpdated(current.namespace, current.workspaceUserId, current.platform)
                    }
                },
                log: this.log,
                logError: this.logError
            },
            abortController.signal
        ).finally(() => {
            const current = this.monitors.get(binding.id)
            if (current?.abortController === abortController) {
                this.monitors.delete(binding.id)
            }
        })
        this.monitors.set(binding.id, { bindingId: binding.id, abortController, done })
    }

    private async stopMonitor(bindingId: string): Promise<void> {
        const handle = this.monitors.get(bindingId)
        if (!handle) return
        this.monitors.delete(bindingId)
        handle.abortController.abort()
        await handle.done.catch(() => {})
    }

    private clearBindingRuntimeState(bindingId: string): void {
        this.pendingRefs.delete(bindingId)
        const buf = this.alertBuffers.get(bindingId)
        if (buf) {
            clearTimeout(buf.timer)
            this.alertBuffers.delete(bindingId)
        }
        for (const [key, turn] of this.activeTurns) {
            if (turn.bindingId === bindingId) {
                if (turn.timeoutTimer) clearTimeout(turn.timeoutTimer)
                this.activeTurns.delete(key)
            }
        }
        this.deps.store.assistantChannels.deleteActiveTurnsByBinding(bindingId)
    }

    // --- Inbound handling ---

    /** Exposed for deterministic unit testing and monitor dispatch. */
    async handleInboundMessage(bindingId: string, msg: InboundChannelMessage): Promise<void> {
        let binding = this.deps.store.assistantChannels.getById(bindingId)
        if (!binding || binding.status !== 'active') return

        const senderId = msg.senderId.trim()
        const text = msg.text.trim()
        if (!senderId || !text) return

        // Strict single-user isolation: pin targetUserId once on first inbound DM if unset.
        const wasUnactivated = !binding.targetUserId.trim()
        if (wasUnactivated) {
            binding = this.deps.store.assistantChannels.setTargetUserIdIfEmpty(binding.id, senderId) ?? binding
            this.log(`pinned target_user_id platform=${binding.platform} binding=${binding.id} user=${maskChannelIdentifier(senderId)}`)
            this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId, binding.platform)
        }
        if (senderId !== binding.targetUserId.trim()) {
            this.log(`inbound dropped (sender mismatch) platform=${binding.platform} binding=${binding.id} from=${maskChannelIdentifier(senderId)}`)
            return
        }

        const user = this.deps.store.workspaceUsers.get(binding.workspaceUserId, binding.namespace)
        if (!user) {
            await this.unbind(binding.namespace, binding.workspaceUserId, binding.platform)
            return
        }

        const updatedBinding = this.deps.store.assistantChannels.recordInbound(binding.id, this.now()) ?? binding
        await this.flushOfflinePendingAlerts(updatedBinding, msg.replyContext)

        // Fast-path zero-LLM commands.
        const command = parseWeixinCommand(text)
        if (command) {
            const handled = await this.executeCommand(updatedBinding, user, command, msg.replyContext)
            if (handled) return
        }

        await this.forwardToPersonalAssistant(updatedBinding, user, text, msg.replyContext)
    }

    private async flushOfflinePendingAlerts(
        binding: StoredAssistantChannelBinding,
        replyContext?: ChannelReplyContext
    ): Promise<void> {
        const pending = this.deps.store.assistantChannels.listPendingAlerts(binding.id)
        if (pending.length === 0) return
        const user = this.deps.store.workspaceUsers.get(binding.workspaceUserId, binding.namespace)
        if (!user) return

        const stillValid: typeof pending = []
        const staleIds: string[] = []
        for (const item of pending) {
            const target = resolveAlertTargetFromDedupeKey(item.dedupeKey)
            const requiredType = alertTypeForResolvedTarget(target)
            const typeAllowed = binding.config.alertsEnabled
                && (requiredType === null || binding.config.alertTypes.includes(requiredType))
            if (typeAllowed && this.isAlertTargetStillActive(binding, user, target)) {
                stillValid.push(this.refreshPendingAlertText(binding, target, item))
            } else {
                staleIds.push(item.id)
            }
        }

        if (staleIds.length > 0) {
            this.deps.store.assistantChannels.deletePendingAlertsByIds(binding.id, staleIds)
        }
        if (stillValid.length === 0) {
            if (staleIds.length > 0) {
                this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId, binding.platform)
            }
            return
        }

        const onlyReview = stillValid.every((item) => resolveAlertTargetFromDedupeKey(item.dedupeKey).type === 'review')
        const onlyGoal = stillValid.every((item) => resolveAlertTargetFromDedupeKey(item.dedupeKey).type === 'goal')
        const lines = [
            onlyGoal
                ? `【离线期间有 ${stillValid.length} 条目标提醒】`
                : onlyReview
                    ? `【离线期间有 ${stillValid.length} 条待审阅提醒】`
                    : `【离线期间有 ${stillValid.length} 条未读异常】`,
            ...stillValid.slice(-8).map((item, idx) => `${idx + 1}. ${item.title}\n   ${item.body}`)
        ]
        try {
            const res = await this.deliverText(binding, lines.join('\n'), replyContext)
            if (res.proactiveRejected) return
            const deliveredAt = this.now()
            for (const item of stillValid) {
                this.deps.store.assistantChannels.recordAlertSent(binding.id, item.dedupeKey, deliveredAt)
            }
            this.deps.store.assistantChannels.deletePendingAlertsByIds(binding.id, stillValid.map((item) => item.id))
            this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId, binding.platform)
        } catch {
            if (staleIds.length > 0) {
                this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId, binding.platform)
            }
        }
    }

    // --- Fast-path commands ---

    private collectPendingRefs(binding: StoredAssistantChannelBinding, user: StoredWorkspaceUser): PendingRef[] {
        const refs: PendingRef[] = []
        const engine = this.deps.getSyncEngine()
        const assistantSessionId = this.deps.store.assistant.getSessionId(user.id, user.namespace)

        if (engine) {
            const sessions = engine.getSessionsByNamespace(user.namespace).filter((s) => s.active)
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
        binding: StoredAssistantChannelBinding,
        user: StoredWorkspaceUser,
        cmd: NonNullable<ReturnType<typeof parseWeixinCommand>>,
        replyContext?: ChannelReplyContext
    ): Promise<boolean> {
        switch (cmd.kind) {
            case 'help':
                await this.safeSendText(binding, formatChannelHelpText(binding.platform), replyContext)
                return true

            case 'status': {
                const tasks = this.listUserTasks(user)
                const blocked = tasks.filter((t) => t.column === 'blocked')
                const running = tasks.filter((t) => t.column === 'running')
                const review = tasks.filter((t) => t.column === 'review')
                const refs = this.collectPendingRefs(binding, user)
                const permCount = refs.filter((r) => r.kind === 'permission').length
                const qCount = refs.filter((r) => r.kind === 'question').length
                const summary = this.deps.store.assistantChannels.toSummary(binding, this.now())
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
                        const formattedError = formatTaskErrorText(t.lastError, 'zh-CN')
                        lines.push(`• ${t.title}${formattedError ? `（${formattedError.trim().slice(0, 60)}）` : ''}`)
                    }
                }
                if (refs.length > 0) {
                    lines.push('', '发送 /pending 查看待处理编号并直接操作。')
                }
                await this.safeSendText(binding, lines.join('\n'), replyContext)
                return true
            }

            case 'pending': {
                const refs = this.collectPendingRefs(binding, user)
                if (refs.length === 0) {
                    await this.safeSendText(binding, '当前没有待审批权限或助手待答问题。', replyContext)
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
                await this.safeSendText(binding, lines.join('\n'), replyContext)
                return true
            }

            case 'mute': {
                const mutedUntil = this.now() + cmd.durationMs
                this.deps.store.assistantChannels.updateConfig(
                    binding.namespace,
                    binding.workspaceUserId,
                    binding.platform,
                    { mutedUntil }
                )
                this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId, binding.platform)
                await this.safeSendText(binding, `已静音异常主动汇报 ${cmd.label}（发送 /unmute 随时恢复）。`, replyContext)
                return true
            }

            case 'unmute': {
                this.deps.store.assistantChannels.updateConfig(
                    binding.namespace,
                    binding.workspaceUserId,
                    binding.platform,
                    { mutedUntil: null }
                )
                this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId, binding.platform)
                await this.safeSendText(binding, '已恢复异常主动汇报。', replyContext)
                return true
            }

            case 'approve':
            case 'deny': {
                const refs = this.resolveRefsForAction(binding, user)
                const permRefs = refs.filter((r): r is Extract<PendingRef, { kind: 'permission' }> => r.kind === 'permission')
                if (permRefs.length === 0) return false
                const target = cmd.index !== null
                    ? permRefs.find((r) => r.index === cmd.index)
                    : permRefs.length === 1 ? permRefs[0] : null
                if (!target) {
                    await this.safeSendText(
                        binding,
                        `当前有 ${permRefs.length} 条待审批权限，请指定编号（如“${cmd.kind === 'approve' ? '批准' : '拒绝'} #${permRefs[0].index}”），或发 /pending 查看。`,
                        replyContext
                    )
                    return true
                }
                await this.applyPermissionDecision(binding, user, target, cmd.kind === 'approve', cmd.kind === 'approve' && cmd.remember, replyContext)
                return true
            }

            case 'keep_question':
            case 'override_question': {
                const refs = this.resolveRefsForAction(binding, user)
                const qRefs = refs.filter((r): r is Extract<PendingRef, { kind: 'question' }> => r.kind === 'question')
                if (qRefs.length === 0) return false
                const target = cmd.index !== null
                    ? qRefs.find((r) => r.index === cmd.index)
                    : qRefs.length === 1 ? qRefs[0] : null
                if (!target) {
                    await this.safeSendText(
                        binding,
                        `当前有 ${qRefs.length} 条助手待答，请指定编号（如“保持 #${qRefs[0].index}”），或发 /pending 查看。`,
                        replyContext
                    )
                    return true
                }
                const question = this.deps.store.assistant.getQuestion(target.questionId, user.namespace)
                if (!question || question.workspaceUserId !== user.id || question.status !== 'open') {
                    await this.safeSendText(binding, `#${target.index} 该待答问题已处理。`, replyContext)
                    return true
                }
                let chosenAnswer = question.chosen
                if (cmd.kind === 'override_question') {
                    const numeric = Number.parseInt(cmd.answer, 10)
                    chosenAnswer = /^\d+$/.test(cmd.answer) && numeric >= 1 && numeric <= question.options.length
                        ? question.options[numeric - 1]
                        : cmd.answer
                }
                await this.applyQuestionAnswer(binding, user, question, target.index, chosenAnswer, replyContext)
                return true
            }

            case 'proposals':
            case 'approve_proposal':
            case 'reject_proposal':
                return false
        }
    }

    private resolveRefsForAction(binding: StoredAssistantChannelBinding, user: StoredWorkspaceUser): PendingRef[] {
        const cached = this.pendingRefs.get(binding.id)
        if (cached && cached.length > 0) return cached
        return this.collectPendingRefs(binding, user)
    }

    private async applyPermissionDecision(
        binding: StoredAssistantChannelBinding,
        user: StoredWorkspaceUser,
        target: Extract<PendingRef, { kind: 'permission' }>,
        approve: boolean,
        remember: boolean,
        replyContext?: ChannelReplyContext
    ): Promise<void> {
        const engine = this.deps.getSyncEngine()
        if (!engine) {
            await this.safeSendText(binding, 'Hub 正在启动，请稍后重试。', replyContext)
            return
        }
        const session = engine.getSessionByNamespace(target.sessionId, user.namespace)
        const request = session?.active ? session.agentState?.requests?.[target.requestId] : undefined
        if (!session || !request) {
            this.collectPendingRefs(binding, user)
            await this.safeSendText(binding, `#${target.index} 权限请求已过期或已在其他端处理。`, replyContext)
            return
        }

        try {
            if (!approve) {
                await engine.denyPermission(session.id, target.requestId, 'denied')
                this.collectPendingRefs(binding, user)
                await this.safeSendText(binding, `已拒绝 #${target.index}（${target.title} · ${target.tool}）。`, replyContext)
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

                const existing = this.activeTurns.get(turnKey(session.id, binding.id))
                const afterSeq = existing
                    ? existing.afterSeq
                    : (this.deps.store.messages.getMessages(session.id, 1)[0]?.seq ?? 0)
                this.registerActiveTurn(binding, session.id, afterSeq, replyContext)
            }

            await engine.approvePermission(session.id, target.requestId, undefined, undefined, decision)
            this.collectPendingRefs(binding, user)
            await this.safeSendText(
                binding,
                `已批准 #${target.index}（${target.title} · ${target.tool}）${extraNote}，智能体已继续执行。`,
                replyContext
            )
        } catch (error) {
            await this.safeSendText(
                binding,
                `处理 #${target.index} 失败：${error instanceof Error ? error.message : String(error)}`,
                replyContext
            )
        }
    }

    private async applyQuestionAnswer(
        binding: StoredAssistantChannelBinding,
        user: StoredWorkspaceUser,
        question: StoredAssistantQuestion,
        index: number,
        answer: string,
        replyContext?: ChannelReplyContext
    ): Promise<void> {
        const overridden = answer !== question.chosen
        if (overridden) {
            const assistantService = this.deps.getAssistantService()
            if (!assistantService) {
                await this.safeSendText(binding, '个人助手服务暂不可用，待答问题保留未关闭。', replyContext)
                return
            }
            const sent = await assistantService.send({
                namespace: user.namespace,
                workspaceUserId: user.id,
                text: reworkPrompt({ ...question, answer }),
                contextTaskId: question.taskId
            })
            if (sent.type === 'error') {
                await this.safeSendText(binding, `通知个人助手返工失败（${sent.message}），待答问题仍保留。`, replyContext)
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
            await this.safeSendText(binding, `#${index} 该待答问题已被处理。`, replyContext)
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
            replyContext
        )
    }

    // --- Personal assistant forwarding & reply delivery ---

    private async forwardToPersonalAssistant(
        binding: StoredAssistantChannelBinding,
        user: StoredWorkspaceUser,
        text: string,
        replyContext?: ChannelReplyContext
    ): Promise<void> {
        const assistantService = this.deps.getAssistantService()
        if (!assistantService) {
            await this.safeSendText(binding, 'Hub 正在启动个人助手服务，请稍后再试。', replyContext)
            return
        }

        const targetSessionId = assistantService.findSessionId(user.namespace, user.id)
        const preSendSeq = targetSessionId
            ? (this.deps.store.messages.getMessages(targetSessionId, 1)[0]?.seq ?? 0)
            : 0

        if (targetSessionId) {
            this.registerActiveTurn(binding, targetSessionId, preSendSeq, replyContext)
        }

        const result = await assistantService.send({
            namespace: user.namespace,
            workspaceUserId: user.id,
            text
        })

        if (result.type === 'error') {
            this.logError(`forward->assistant failed platform=${binding.platform} binding=${binding.id} err=${result.message}`)
            if (targetSessionId) {
                this.finishActiveTurn(targetSessionId, binding.id)
            }
            await this.safeSendText(binding, `无法送达个人助手：${result.message}`, replyContext)
            return
        }

        if (result.sessionId !== targetSessionId) {
            if (targetSessionId) {
                this.finishActiveTurn(targetSessionId, binding.id)
            }
            this.registerActiveTurn(binding, result.sessionId, 0, replyContext)
        }
    }

    private trackDelivery(promise: Promise<void>): void {
        this.pendingDeliveries.add(promise)
        void promise.finally(() => {
            this.pendingDeliveries.delete(promise)
        })
    }

    private registerActiveTurn(
        binding: StoredAssistantChannelBinding,
        sessionId: string,
        afterSeq: number,
        replyContext?: ChannelReplyContext,
        opts?: { createdAt?: number; persist?: boolean }
    ): void {
        const key = turnKey(sessionId, binding.id)
        const previous = this.activeTurns.get(key)
        if (previous?.timeoutTimer) clearTimeout(previous.timeoutTimer)

        const now = this.now()
        const createdAt = opts?.createdAt ?? now
        const remainingMs = Math.max(1, createdAt + this.turnTimeoutMs - now)

        const turn: ActiveAssistantTurn = {
            bindingId: binding.id,
            sessionId,
            afterSeq,
            createdAt,
            replyContext,
            timeoutTimer: null,
            notifiedRequestIds: new Set()
        }
        this.activeTurns.set(key, turn)

        if (opts?.persist !== false) {
            this.deps.store.assistantChannels.upsertActiveTurn({
                sessionId,
                bindingId: binding.id,
                afterSeq,
                createdAt
            })
        }

        turn.timeoutTimer = setTimeout(() => {
            if (this.activeTurns.get(key) !== turn) return
            const engine = this.deps.getSyncEngine()
            const session = engine?.getSession(sessionId)
            const hasPending = Boolean(
                session?.active && Object.keys(session.agentState?.requests ?? {}).length > 0
            )
            if (session?.active && (session.thinking || hasPending)) {
                turn.timeoutTimer = setTimeout(() => {
                    if (this.activeTurns.get(key) === turn) {
                        this.finishActiveTurn(sessionId, binding.id)
                    }
                }, this.turnTimeoutMs)
                turn.timeoutTimer.unref?.()
                return
            }
            const live = this.deps.store.assistantChannels.getById(binding.id)
            this.finishActiveTurn(sessionId, binding.id)
            if (live && live.status === 'active') {
                const reply = this.extractAssistantReplyText(sessionId, turn.afterSeq)
                const msg = reply || '个人助手处理时间较长，请在 dugong 网页端查看完整进展。'
                this.trackDelivery(this.safeSendText(live, msg, turn.replyContext))
            }
        }, remainingMs)
        turn.timeoutTimer.unref?.()
    }

    private finishActiveTurn(sessionId: string, bindingId: string): void {
        const key = turnKey(sessionId, bindingId)
        const turn = this.activeTurns.get(key)
        if (turn?.timeoutTimer) clearTimeout(turn.timeoutTimer)
        this.activeTurns.delete(key)
        this.deps.store.assistantChannels.deleteActiveTurn(sessionId, bindingId)
    }

    private restoreActiveTurns(): void {
        const now = this.now()
        this.deps.store.assistantChannels.deleteExpiredActiveTurns(now - this.turnTimeoutMs)

        const persisted = this.deps.store.assistantChannels.listActiveTurns()
        for (const row of persisted) {
            const binding = this.deps.store.assistantChannels.getById(row.bindingId)
            if (!binding || binding.status !== 'active') {
                this.deps.store.assistantChannels.deleteActiveTurn(row.sessionId, row.bindingId)
                continue
            }
            const user = this.deps.store.workspaceUsers.get(binding.workspaceUserId, binding.namespace)
            if (!user || !this.isStoredSessionOwnedByUser(row.sessionId, user)) {
                this.deps.store.assistantChannels.deleteActiveTurn(row.sessionId, row.bindingId)
                continue
            }

            const inspected = this.inspectCompletedTurnReply(row.sessionId, row.afterSeq)
            if (inspected.completed) {
                const claimed = this.deps.store.assistantChannels.deleteActiveTurn(row.sessionId, row.bindingId, {
                    afterSeq: row.afterSeq,
                    createdAt: row.createdAt
                })
                if (claimed && inspected.text) {
                    this.trackDelivery(this.safeSendText(binding, inspected.text))
                }
                continue
            }

            this.registerActiveTurn(binding, row.sessionId, row.afterSeq, undefined, {
                createdAt: row.createdAt,
                persist: false
            })
        }
    }

    private async handleSessionReady(sessionId: string): Promise<void> {
        const matchingTurns: ActiveAssistantTurn[] = []
        for (const turn of this.activeTurns.values()) {
            if (turn.sessionId === sessionId) matchingTurns.push(turn)
        }
        if (matchingTurns.length === 0) return

        const engine = this.deps.getSyncEngine()
        const session = engine?.getSession(sessionId)
        if (session?.active && Object.keys(session.agentState?.requests ?? {}).length > 0) return
        if (this.deps.suppressReady?.(sessionId)) return

        for (const turn of matchingTurns) {
            const binding = this.deps.store.assistantChannels.getById(turn.bindingId)
            this.finishActiveTurn(sessionId, turn.bindingId)
            if (!binding || binding.status !== 'active') continue
            const reply = this.extractAssistantReplyText(sessionId, turn.afterSeq)
            if (!reply) continue
            const delivery = this.safeSendText(binding, reply, turn.replyContext)
            this.trackDelivery(delivery)
            await delivery
        }
    }

    private inspectCompletedTurnReply(sessionId: string, afterSeq: number): {
        completed: boolean
        text: string
    } {
        const messages = this.deps.store.messages.getMessagesAfterSeq(sessionId, afterSeq)
        let sawUserTurn = false
        let terminalIndex = -1
        for (let i = 0; i < messages.length; i += 1) {
            const content = messages[i].content
            if (!sawUserTurn) {
                if (isUserTurnMessage(content)) sawUserTurn = true
                continue
            }
            if (isTerminalTurnEventMessage(content)) {
                terminalIndex = i
                break
            }
        }
        if (terminalIndex < 0) return { completed: false, text: '' }
        return {
            completed: true,
            text: this.extractTextFromMessages(messages.slice(0, terminalIndex))
        }
    }

    private extractAssistantReplyText(sessionId: string, afterSeq: number): string {
        const messages = this.deps.store.messages.getMessagesAfterSeq(sessionId, afterSeq)
        return this.extractTextFromMessages(messages)
    }

    private extractTextFromMessages(messages: ReadonlyArray<{ content: unknown }>): string {
        const parts: string[] = []
        for (const msg of messages) {
            const record = unwrapRoleWrappedRecordEnvelope(msg.content)
            if (record?.role !== 'agent') continue
            const plain = extractAssistantPlainText(record.content)
            if (plain) {
                const cleaned = stripNotifySummaryFooter(plain).trim()
                if (cleaned) parts.push(cleaned)
            }
        }
        return parts.join('\n\n').trim()
    }

    // --- Proactive alert pipeline ---

    private handleSessionUpdated(sessionId: string): void {
        const engine = this.deps.getSyncEngine()
        const session = engine?.getSession(sessionId)
        if (!session || !session.active) {
            this.clearSessionPermissionTimers(sessionId)
            return
        }

        const requests = session.agentState?.requests ?? {}
        const activeIds = new Set(Object.keys(requests))

        const prefix = `${sessionId}:`
        for (const [key, timer] of this.permissionTimers) {
            if (key.startsWith(prefix)) {
                const reqId = key.slice(prefix.length)
                if (!activeIds.has(reqId)) {
                    clearTimeout(timer)
                    this.permissionTimers.delete(key)
                    this.knownRequestKeys.delete(key)
                }
            }
        }

        // Immediate interactive prompt for any active IM turn waiting on assistant permission.
        for (const turn of this.activeTurns.values()) {
            if (turn.sessionId !== sessionId) continue
            const binding = this.deps.store.assistantChannels.getById(turn.bindingId)
            const user = binding ? this.deps.store.workspaceUsers.get(binding.workspaceUserId, binding.namespace) : null
            if (!binding || !user || binding.status !== 'active') continue
            for (const [requestId, req] of Object.entries(requests)) {
                if (turn.notifiedRequestIds.has(requestId)) continue
                turn.notifiedRequestIds.add(requestId)
                const refs = this.collectPendingRefs(binding, user)
                const ref = refs.find((r) => r.kind === 'permission' && r.sessionId === sessionId && r.requestId === requestId)
                const indexTag = ref ? `#${ref.index}` : ''
                const compact = formatToolArgumentsCompact(req.tool, req.arguments)
                const detail = compact ? `${req.tool}: ${compact}` : req.tool
                const prompt = [
                    `【个人助手待确认 ${indexTag}】`.trim(),
                    `请求操作：${detail}`,
                    indexTag
                        ? `回复“批准 ${indexTag}”“允许并记住 ${indexTag}”或“拒绝 ${indexTag}”。`
                        : '回复“批准”“允许并记住”或“拒绝”。'
                ].join('\n')
                void this.safeSendText(binding, prompt, turn.replyContext)
            }
        }

        for (const requestId of activeIds) {
            const key = `${sessionId}:${requestId}`
            if (this.knownRequestKeys.has(key)) continue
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
        const bindings = this.deps.store.assistantChannels
            .listByWorkspaceUser(namespace, workspaceUserId)
            .filter((b) => b.status === 'active')
        if (bindings.length === 0) return

        const openQuestions = this.deps.store.assistant
            .listQuestions(namespace, workspaceUserId)
            .filter((q) => q.status === 'open')

        for (const q of openQuestions) {
            if (this.knownQuestionIds.has(q.id)) continue
            this.knownQuestionIds.add(q.id)
            const task = q.taskId ? this.deps.store.tasks.getByNamespace(q.taskId, namespace) : null
            for (const binding of bindings) {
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
    }

    private queueAlert(binding: StoredAssistantChannelBinding, alert: QueuedAlert): void {
        const fresh = this.deps.store.assistantChannels.getById(binding.id)
        if (!fresh || fresh.status !== 'active') return
        if (!fresh.config.alertsEnabled) return
        if (!fresh.config.alertTypes.includes(alert.type)) return

        if (
            !alert.urgent
            && fresh.config.suppressWhenWebActive
            && this.deps.visibilityTracker?.hasVisibleConnection(fresh.namespace)
        ) {
            return
        }

        const now = this.now()
        const cooldownMs = alert.cooldownMs ?? fresh.config.cooldownMinutes * 60_000
        const lastSentAt = this.deps.store.assistantChannels.getLastAlertSentAt(fresh.id, alert.dedupeKey)
        if (lastSentAt !== null && now - lastSentAt < cooldownMs) return

        const existing = this.alertBuffers.get(fresh.id)
        if (existing) {
            const idx = existing.items.findIndex((item) => item.dedupeKey === alert.dedupeKey)
            if (idx >= 0) existing.items[idx] = alert
            else existing.items.push(alert)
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

    private pruneAlertBuffer(bindingId: string, predicate: (item: QueuedAlert) => boolean): void {
        const buf = this.alertBuffers.get(bindingId)
        if (!buf) return
        for (let i = buf.items.length - 1; i >= 0; i -= 1) {
            if (predicate(buf.items[i])) buf.items.splice(i, 1)
        }
        if (buf.items.length === 0) {
            clearTimeout(buf.timer)
            this.alertBuffers.delete(bindingId)
        }
    }

    private resolveQueuedAlertTarget(alert: QueuedAlert): ResolvedAlertTarget {
        if (alert.goalTarget) {
            return {
                type: 'goal',
                goalId: alert.goalTarget.goalId,
                kind: alert.goalTarget.kind,
                key: alert.goalTarget.key
            }
        }
        if (alert.type === 'blocked' && alert.taskId) return { type: 'blocked', taskId: alert.taskId }
        if (alert.type === 'review' && alert.taskId) {
            return {
                type: 'review',
                taskId: alert.taskId,
                ...(alert.handoffId ? { handoffId: alert.handoffId } : {})
            }
        }
        if (alert.type === 'permission' && alert.pendingPermission) {
            return {
                type: 'permission',
                sessionId: alert.pendingPermission.sessionId,
                requestId: alert.pendingPermission.requestId
            }
        }
        if (alert.type === 'question' && alert.pendingQuestionId) {
            return { type: 'question', questionId: alert.pendingQuestionId }
        }
        if (alert.type === 'quota') {
            const parsed = parseQuotaDedupeKey(alert.dedupeKey)
            const signInKey = alert.signInKey ?? parsed.signInKey
            const alertKind = alert.quotaAlertKind ?? parsed.alertKind
            return {
                type: 'quota',
                dedupeKey: alert.dedupeKey,
                ...(signInKey ? { signInKey } : {}),
                ...(alertKind ? { alertKind } : {})
            }
        }
        return resolveAlertTargetFromDedupeKey(alert.dedupeKey)
    }

    private isAlertTargetStillActive(
        binding: StoredAssistantChannelBinding,
        user: StoredWorkspaceUser,
        target: ResolvedAlertTarget
    ): boolean {
        switch (target.type) {
            case 'blocked': {
                const task = this.deps.store.tasks.getByNamespace(target.taskId, binding.namespace)
                return Boolean(
                    task
                    && task.archivedAt === null
                    && task.column === 'blocked'
                    && isOwnedByWorkspaceUser([task.workdir, task.worktreePath], user.paths)
                )
            }
            case 'review': {
                const task = this.deps.store.tasks.getByNamespace(target.taskId, binding.namespace)
                if (
                    !task
                    || task.archivedAt !== null
                    || task.column !== 'review'
                    || !isOwnedByWorkspaceUser([task.workdir, task.worktreePath], user.paths)
                ) {
                    return false
                }
                if (target.handoffId) {
                    const handoff = this.deps.store.taskHandoffs.get(target.handoffId)
                    if (handoff && handoff.taskId === task.id && handoff.decision !== null) return false
                }
                return true
            }
            case 'permission': {
                const engine = this.deps.getSyncEngine()
                const session = engine?.getSessionByNamespace(target.sessionId, binding.namespace)
                return Boolean(
                    session
                    && session.active
                    && this.isSessionOwnedByUser(session, user)
                    && session.agentState?.requests?.[target.requestId]
                )
            }
            case 'question': {
                const question = this.deps.store.assistant.getQuestion(target.questionId, binding.namespace)
                return Boolean(question && question.workspaceUserId === user.id && question.status === 'open')
            }
            case 'quota': {
                if (target.signInKey && this.deps.isSignInMuted?.(target.signInKey)) return false
                if (target.signInKey && target.alertKind === 'auth' && this.recoveredAuthSignIns.has(target.signInKey)) {
                    return false
                }
                return true
            }
            case 'goal':
                return this.isGoalAlertTargetStillActive(binding.namespace, user.id, target)
            case 'unknown':
                return true
        }
    }

    private isGoalAlertTargetStillActive(
        namespace: string,
        workspaceUserId: string,
        target: Extract<ResolvedAlertTarget, { type: 'goal' }>
    ): boolean {
        const goal = this.deps.store.taskGoals.getByNamespace(target.goalId, namespace)
        if (!goal || goal.workspaceUserId !== workspaceUserId || goal.status === 'done') return false
        if (target.kind === 'paused') return goal.status === 'paused'
        if (target.kind === 'review') return goal.status === 'review'
        if (target.kind === 'brief_draft') return goal.status === 'aligning' && goal.brief !== null && goal.briefConfirmedAt === null
        if (target.kind === 'brief_pending') return goal.pendingBrief !== null
        if (target.kind === 'ask' || target.kind === 'merge_ask' || target.kind === 'deploy_ask') {
            return goal.asks.some((a) => a.id === target.key)
        }
        return true
    }

    private refreshPendingAlertText<T extends { title: string; body: string }>(
        binding: StoredAssistantChannelBinding,
        target: ResolvedAlertTarget,
        item: T
    ): T {
        if (target.type === 'blocked') {
            const task = this.deps.store.tasks.getByNamespace(target.taskId, binding.namespace)
            if (task) return { ...item, title: `[阻塞] ${task.title}`, body: buildBlockedAlertBody(task) }
        } else if (target.type === 'review') {
            const task = this.deps.store.tasks.getByNamespace(target.taskId, binding.namespace)
            if (task) {
                const latestHandoff = this.deps.store.taskHandoffs.latest(task.id)
                const activeHandoff = latestHandoff && latestHandoff.decision === null ? latestHandoff : null
                return { ...item, title: `[待审阅] ${task.title}`, body: buildReviewAlertBody(task, activeHandoff) }
            }
        }
        return item
    }

    private async flushAlertBuffer(bindingId: string, items: QueuedAlert[]): Promise<void> {
        if (items.length === 0) return
        const binding = this.deps.store.assistantChannels.getById(bindingId)
        if (!binding || binding.status !== 'active' || !binding.config.alertsEnabled) return
        const user = this.deps.store.workspaceUsers.get(binding.workspaceUserId, binding.namespace)
        if (!user) return

        const now = this.now()
        const eligible = items
            .filter((item) => {
                if (!binding.config.alertTypes.includes(item.type)) return false
                if (
                    !item.urgent
                    && binding.config.suppressWhenWebActive
                    && this.deps.visibilityTracker?.hasVisibleConnection(binding.namespace)
                ) {
                    return false
                }
                const cooldownMs = item.cooldownMs ?? binding.config.cooldownMinutes * 60_000
                const lastSentAt = this.deps.store.assistantChannels.getLastAlertSentAt(binding.id, item.dedupeKey)
                if (lastSentAt !== null && now - lastSentAt < cooldownMs) return false
                return this.isAlertTargetStillActive(binding, user, this.resolveQueuedAlertTarget(item))
            })
            .map((item) => this.refreshPendingAlertText(binding, this.resolveQueuedAlertTarget(item), item))
        if (eligible.length === 0) return

        const isMuted = Boolean(binding.config.mutedUntil && binding.config.mutedUntil > now)
        const isQuiet = isWithinQuietHours(now, binding.config)
        const dayKey = formatWeixinDayKey(now, binding.config.timeZone)
        const sentToday = this.deps.store.assistantChannels.getDailyProactiveCount(binding.id, dayKey)
        const overDailyCap = sentToday >= binding.config.maxProactivePerDay
        const hasTarget = binding.targetUserId.trim().length > 0
        const canPushNow = !isMuted && !isQuiet && !overDailyCap && hasTarget

        if (!canPushNow) {
            for (const item of eligible) {
                this.deps.store.assistantChannels.enqueuePendingAlert(binding.id, {
                    dedupeKey: item.dedupeKey,
                    title: item.title,
                    body: item.body
                }, now)
            }
            this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId, binding.platform)
            return
        }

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
        const onlyReview = eligible.every((i) => i.type === 'review')
        const onlyGoal = eligible.every((i) => Boolean(i.goalTarget))
        const header = eligible.length === 1
            ? (onlyGoal ? '【dugong 目标提醒】' : onlyReview ? '【dugong 待审阅提醒】' : '【dugong 异常提醒】')
            : (onlyGoal ? `【dugong 目标提醒汇总 · ${eligible.length} 项】` : onlyReview ? `【dugong 待审阅汇总 · ${eligible.length} 项】` : `【dugong 异常汇总 · ${eligible.length} 项】`)
        const footer = hasActionable
            ? '\n回复“批准 #编号”“拒绝 #编号”“保持 #编号”，或直接发消息让个人助手排查。'
            : '\n直接回复消息可让个人助手继续排查。'
        const messageText = `${header}\n${formattedLines.join('\n')}${footer}`

        try {
            const res = await this.deliverText(binding, messageText)
            if (res.proactiveRejected) {
                for (const item of eligible) {
                    this.deps.store.assistantChannels.enqueuePendingAlert(binding.id, {
                        dedupeKey: item.dedupeKey,
                        title: item.title,
                        body: item.body
                    }, now)
                }
                this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId, binding.platform)
                return
            }
            for (const item of eligible) {
                this.deps.store.assistantChannels.recordAlertSent(binding.id, item.dedupeKey, now)
            }
            this.deps.store.assistantChannels.incrementDailyProactiveCount(binding.id, dayKey)
            this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId, binding.platform)
        } catch (error) {
            this.logError(`Failed to deliver proactive ${binding.platform} alert binding=${binding.id}`, error)
        }
    }

    // --- Outbound delivery ---

    private async deliverText(
        binding: StoredAssistantChannelBinding,
        rawText: string,
        replyContext?: ChannelReplyContext
    ): Promise<{ messageId?: string; proactiveRejected?: boolean }> {
        const filtered = filterMarkdownForWeixin(rawText)
        const chunks = splitWeixinText(filtered)
        if (chunks.length === 0) return {}

        const adapter = this.adapters[binding.platform]
        let lastResult: { messageId?: string; proactiveRejected?: boolean } = {}
        try {
            for (let i = 0; i < chunks.length; i += 1) {
                const res = await adapter.sendText(binding, chunks[i], replyContext)
                if (res.proactiveRejected) {
                    return { proactiveRejected: true }
                }
                lastResult = res
            }
            this.deps.store.assistantChannels.recordOutbound(binding.id, this.now())
            return lastResult
        } catch (error) {
            if (error instanceof ChannelAuthError) {
                this.deps.store.assistantChannels.setStatus(binding.id, 'expired', error.message)
                this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId, binding.platform)
                void this.stopMonitor(binding.id)
            }
            throw error
        }
    }

    private async safeSendText(
        binding: StoredAssistantChannelBinding,
        text: string,
        replyContext?: ChannelReplyContext
    ): Promise<void> {
        try {
            await this.deliverText(binding, text, replyContext)
        } catch (error) {
            this.logError(`Failed to send ${binding.platform} message binding=${binding.id}`, error)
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

    private isStoredSessionOwnedByUser(sessionId: string, user: StoredWorkspaceUser): boolean {
        const engineSession = this.deps.getSyncEngine()?.getSessionByNamespace(sessionId, user.namespace)
        if (engineSession) return this.isSessionOwnedByUser(engineSession, user)
        const stored = this.deps.store.sessions.getSessionByNamespace(sessionId, user.namespace)
        if (!stored) return false
        const assistantSessionId = this.deps.store.assistant.getSessionId(user.id, user.namespace)
        if (assistantSessionId && assistantSessionId === stored.id) return true
        if (isObject(stored.metadata)) {
            if (stored.metadata.role === 'assistant') return stored.metadata.workspaceUserId === user.id
            const path = asString(stored.metadata.path)
            if (path) return isOwnedByWorkspaceUser([path], user.paths)
        }
        return false
    }

    private findBindingsOwningPaths(
        namespace: string,
        paths: Array<string | null | undefined>
    ): StoredAssistantChannelBinding[] {
        const bindings = this.deps.store.assistantChannels
            .listByNamespace(namespace)
            .filter((b) => b.status === 'active')
        const matched: StoredAssistantChannelBinding[] = []
        for (const binding of bindings) {
            const user = this.deps.store.workspaceUsers.get(binding.workspaceUserId, namespace)
            if (user && isOwnedByWorkspaceUser(paths, user.paths)) {
                matched.push(binding)
            }
        }
        return matched
    }

    private findBindingsForSession(session: Session): StoredAssistantChannelBinding[] {
        const scope = sessionTargetScope(session)
        if ('workspaceUserId' in scope) {
            return this.deps.store.assistantChannels
                .listByWorkspaceUser(session.namespace, scope.workspaceUserId)
                .filter((b) => b.status === 'active')
        }
        return this.findBindingsOwningPaths(session.namespace, sessionPaths(session))
    }

    private broadcastBindingUpdated(
        namespace: string,
        workspaceUserId: string,
        platform: AssistantChannelPlatform
    ): void {
        this.deps.publish({
            type: 'assistant-channel-binding-updated',
            namespace,
            workspaceUserId,
            platform
        })
    }
}
