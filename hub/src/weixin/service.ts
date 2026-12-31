import { randomUUID } from 'node:crypto'
import {
    AGENT_MESSAGE_PAYLOAD_TYPE,
    asString,
    assistantRequestToolId,
    computeWeixinWindowState,
    DEFAULT_UPLOAD_CHUNK_BYTES,
    extractAssistantPlainText,
    formatTaskErrorText,
    isAssistantAlwaysAskTool,
    isAssistantGrantableTool,
    isObject,
    isOwnedByWorkspaceUser,
    maskWeixinIdentifier,
    RPC_TARGET_MISSING_ERROR_CODE,
    stripNotifySummaryFooter,
    TaskPullRequestSchema,
    unwrapRoleWrappedRecordEnvelope,
    UPLOAD_CHUNK_MAX_BYTES,
    type AssistantProposalKind,
    type AssistantProposalSeverity,
    type AttachmentMetadata,
    type SyncEvent,
    type TaskHandoff,
    type UpdateWeixinConfigRequest,
    type WeixinAlertType,
    type WeixinBindingSummary,
    type WeixinLoginStartResponse,
    type WeixinLoginStatusResponse,
    type WeixinTestMessageResponse
} from '@hapi/protocol'
import { readGeneratedMedia, saveGeneratedMedia, type GeneratedMedia } from '../generatedMedia/store'
import { extractMessageEventType } from '../notifications/eventParsing'
import { sessionPaths, sessionTargetScope } from '../notifications/notificationScope'
import { getSessionName } from '../notifications/sessionInfo'
import { formatToolArgumentsCompact } from '../notifications/toolArgs'
import { getHapiHomeDir } from '../scratchlistAttachments/storage'
import {
    formatWeixinDayKey,
    type Store,
    type StoredAssistantProposal,
    type StoredAssistantQuestion,
    type StoredMessage,
    type StoredTask,
    type StoredTaskGoal,
    type StoredWeixinBinding,
    type StoredWorkspaceUser
} from '../store'
import { reworkPrompt, type AssistantService } from '../sync/assistantService'
import { isGoalAttentionKind, type GoalAttentionKind, type GoalAttentionNotice } from '../sync/goalLead'
import type { ProactiveAssistantService } from '../sync/proactiveAssistant'
import { RpcTargetMissingError } from '../sync/rpcGateway'
import type { Session, SyncEngine } from '../sync/syncEngine'
import type { VisibilityTracker } from '../visibility/visibilityTracker'
import { formatWeixinHelpText, parseWeixinCommand } from './commands'
import {
    IlinkApiError,
    IlinkClient,
    IlinkMessageItemType,
    IlinkMessageType,
    IlinkTypingStatus,
    IlinkUploadMediaType,
    STALE_TOKEN_ERRCODE,
    type IlinkMessageItem,
    type IlinkUploadMediaTypeValue,
    type IlinkWeixinMessage
} from './ilinkClient'
import { WeixinLoginManager } from './loginManager'
import {
    extractSameSessionGeneratedImageRefs,
    filterMarkdownForWeixin,
    splitWeixinText
} from './markdownFilter'
import {
    aes128EcbPaddedSize,
    WeixinCdnSecurityError,
    WeixinMediaCryptoError,
    WeixinMediaTooLargeError
} from './mediaCrypto'
import {
    WeixinMediaStagingStore,
    WeixinQuoteCache,
    type CachedWeixinQuoteMedia
} from './mediaStore'
import {
    classifyOutboundWeixinMedia,
    formatMediaSize,
    getExtensionFromMime,
    getMimeFromFileName,
    isPreviewableImageMime,
    MAX_WEIXIN_INBOUND_FILE_BYTES,
    MAX_WEIXIN_INBOUND_IMAGE_BYTES,
    MAX_WEIXIN_INBOUND_MEDIA_PER_MESSAGE,
    MAX_WEIXIN_INBOUND_PREVIEW_BYTES,
    MAX_WEIXIN_INBOUND_VIDEO_BYTES,
    MAX_WEIXIN_OUTBOUND_FILE_BYTES,
    MAX_WEIXIN_OUTBOUND_IMAGE_BYTES,
    MAX_WEIXIN_OUTBOUND_MEDIA_PER_TURN,
    MAX_WEIXIN_OUTBOUND_VIDEO_BYTES,
    readWeixinImageDimensions,
    sanitizeWeixinFileName,
    sniffWeixinMediaMime
} from './mediaTypes'

const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000
const DEFAULT_TYPING_KEEPALIVE_MS = 5_000
const DEFAULT_TURN_TIMEOUT_MS = 30 * 60_000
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

type ProposalRef = {
    index: number
    proposalId: string
    title: string
    summary: string
    severity: AssistantProposalSeverity
    kind: AssistantProposalKind
    impact: string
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
    taskId?: string
    handoffId?: string
    pendingPermission?: { sessionId: string; requestId: string }
    pendingQuestionId?: string
    pendingProposalId?: string
    signInKey?: string
    quotaAlertKind?: string
    goalTarget?: { goalId: string; kind: GoalAttentionKind; key: string }
}

type ResolvedAlertTarget =
    | { type: 'blocked'; taskId: string }
    | { type: 'review'; taskId: string; handoffId?: string }
    | { type: 'permission'; sessionId: string; requestId: string }
    | { type: 'question'; questionId: string }
    | { type: 'proposal'; proposalId: string }
    | { type: 'quota'; dedupeKey: string; signInKey?: string; alertKind?: string }
    | { type: 'goal'; goalId: string; kind: GoalAttentionKind; key: string }
    | { type: 'unknown' }

function formatProposalImpactScope(proposal: Pick<StoredAssistantProposal, 'action'>): string {
    const { action } = proposal
    switch (action.type) {
        case 'batch_merge':
            return `影响范围：批量合并 ${action.taskIds.length} 个 PR${action.deploy ? ' 并触发部署检查' : ''}（高风险外部写操作）`
        case 'recover_stalled':
            return `影响范围：处理卡死任务（${action.mode === 'cancel' ? '停止任务' : action.mode === 'restart' ? '重启任务' : `转交至${action.targetFlavor ? ` ${action.targetFlavor}` : '可用智能体'}`}）`
        case 'recover_quota':
            return `影响范围：将配额/认证受阻任务转交至${action.targetFlavor ? ` ${action.targetFlavor}` : '可用异构智能体'}`
        case 'codify_correction':
            return action.target === 'memory'
                ? `影响范围：写入仓库记忆（${action.workdir}）`
                : `影响范围：在 ${action.workdir} 创建 ${action.target} 固化工作树任务${action.autoStart ? '并启动' : '（待办）'}`
        case 'gardener_fix':
            return `影响范围：在 ${action.workdir} 创建园丁修复任务${action.autoStart ? '并启动' : '（待办）'}`
        case 'create_goal':
            return `影响范围：在 ${action.workdir} 发起新目标`
        case 'custom':
            return '影响范围：向个人助手下发经你批准的执行指令'
    }
}

function weixinAlertTypeForGoalKind(kind: GoalAttentionKind): WeixinAlertType {
    if (kind === 'paused' || kind === 'lead_disconnected') return 'blocked'
    if (kind === 'lead_permission') return 'permission'
    return 'question'
}

function formatGoalAlertDedupeKey(goalId: string, kind: GoalAttentionKind, key: string): string {
    const safeKey = key.trim() || kind
    return `goal:${goalId}:${kind}:${safeKey}`
}

function alertTypeForResolvedTarget(target: ResolvedAlertTarget): WeixinAlertType | null {
    if (target.type === 'unknown') return null
    if (target.type === 'goal') return weixinAlertTypeForGoalKind(target.kind)
    if (target.type === 'proposal') return 'question'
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

    if (dedupeKey.startsWith('proposal:') && dedupeKey.length > 'proposal:'.length) {
        return { type: 'proposal', proposalId: dedupeKey.slice('proposal:'.length) }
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

function formatTaskRunStatusZh(status: string): string {
    return TASK_RUN_STATUS_ZH[status] ?? status
}

function buildBlockedAlertBody(task: StoredTask): string {
    const formattedError = formatTaskErrorText(task.lastError, 'zh-CN')
    if (formattedError) {
        return formattedError.trim().slice(0, 160)
    }
    if (task.lastRunStatus) {
        return `最近运行状态：${formatTaskRunStatusZh(task.lastRunStatus)}`
    }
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
    const prTitle = pr?.title.trim() ?? ''
    const prLabel = pr
        ? `PR #${pr.number}${prTitle ? ` ${prTitle.slice(0, 80)}` : ''}`
        : null

    if (activeHandoff) {
        const passCount = activeHandoff.checks.filter((c) => c.status === 'pass').length
        const changeSummary = activeHandoff.changes
            .map((item) => item.trim())
            .filter(Boolean)
            .slice(0, 2)
            .join('；')
            .slice(0, 120)
        const checkNote = passCount > 0 ? `${passCount} 项核验通过` : ''
        if (prLabel) {
            const extra = changeSummary || (checkNote ? `交付单${checkNote}` : '交付单已就绪')
            return `${prLabel}；${extra}`
        }
        if (changeSummary && checkNote) {
            return `交付单已就绪（${checkNote}）：${changeSummary}`
        }
        if (changeSummary) {
            return `交付单已就绪：${changeSummary}`
        }
        if (checkNote) {
            return `交付单 ${checkNote}，进入待审阅`
        }
        return '交付单已提交，进入待审阅'
    }

    if (prLabel) {
        return `已关联 ${prLabel}，进入待审阅`
    }

    return '任务已完成，进入待审阅'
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
        if (record.content.type === 'event' && isObject(record.content.data)) {
            if (record.content.data.type === 'ready') return true
        }
        if (record.content.type === 'output' && isObject(record.content.data)) {
            if (
                record.content.data.type === 'result'
                && record.content.data.isMeta !== true
                && record.content.data.isSidechain !== true
            ) {
                return true
            }
        }
    }
    if (isObject(content) && content.type === 'event' && isObject(content.data) && content.data.type === 'ready') {
        return true
    }
    return false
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
    getProactiveAssistant?: () => ProactiveAssistantService | null
    publish: (event: SyncEvent) => void
    visibilityTracker?: VisibilityTracker | null
    suppressReady?: (sessionId: string) => boolean
    isSignInMuted?: (signInKey: string) => boolean
    client?: IlinkClient
    now?: () => number
    longPollTimeoutMs?: number
    permissionAlertDelayMs?: number
    alertAggregationMs?: number
    turnTimeoutMs?: number
    typingKeepaliveMs?: number
    loginPollTimeoutMs?: number
    loginPollSleepMs?: number
    cdnTimeoutMs?: number
    generatedMediaHome?: string
    generatedMediaRetryDelayMs?: number
    mediaTempDir?: string
    mediaStagingStore?: WeixinMediaStagingStore
    maxInboundImageBytes?: number
    maxInboundVideoBytes?: number
    maxInboundFileBytes?: number
    maxInboundMediaPerMessage?: number
    maxOutboundImageBytes?: number
    maxOutboundVideoBytes?: number
    maxOutboundFileBytes?: number
    maxOutboundMediaPerTurn?: number
    chunkedUploadThresholdBytes?: number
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

type InboundMediaCandidate = {
    kind: 'image' | 'file' | 'video'
    item: IlinkMessageItem
    isQuoted: boolean
}

type ExtractedInboundMessage = {
    messageId?: string
    text: string | null
    isVoiceTranscript: boolean
    hasUntranscribedVoice: boolean
    hasUnavailableMedia: boolean
    mediaCandidates: InboundMediaCandidate[]
    quoteTitle?: string
    quoteText?: string
    quoteSvrId?: string
}

type OutboundGeneratedMediaRef = {
    imageId: string
    fileName: string
    mimeType?: string
    toolName?: string
}

type OutboundReplySegment =
    | { kind: 'text'; text: string }
    | { kind: 'media'; media: OutboundGeneratedMediaRef }

type DownloadedInboundMedia = {
    kind: 'image' | 'file' | 'video'
    fileName: string
    mimeType: string
    bytes: Buffer
    stagedId: string
    isQuoted: boolean
}

const GENERATED_MEDIA_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const DEFAULT_CDN_TIMEOUT_MS = 60_000
const DEFAULT_GENERATED_MEDIA_RETRY_DELAY_MS = 100

function hasCdnTarget(media?: { encrypt_query_param?: string; full_url?: string }): boolean {
    return Boolean(media?.encrypt_query_param?.trim() || media?.full_url?.trim())
}

function classifyInboundMediaItem(item: IlinkMessageItem): 'image' | 'file' | 'video' | 'unavailable' | null {
    if (item.type === IlinkMessageItemType.IMAGE) {
        return hasCdnTarget(item.image_item?.media) ? 'image' : 'unavailable'
    }
    if (item.type === IlinkMessageItemType.FILE) {
        return hasCdnTarget(item.file_item?.media) && Boolean(item.file_item?.media?.aes_key?.trim())
            ? 'file'
            : 'unavailable'
    }
    if (item.type === IlinkMessageItemType.VIDEO) {
        return hasCdnTarget(item.video_item?.media) && Boolean(item.video_item?.media?.aes_key?.trim())
            ? 'video'
            : 'unavailable'
    }
    return null
}

function describeMediaItemLabel(item: IlinkMessageItem): string {
    if (item.type === IlinkMessageItemType.IMAGE) return '[图片]'
    if (item.type === IlinkMessageItemType.VIDEO) return '[视频]'
    if (item.type === IlinkMessageItemType.FILE) {
        const name = item.file_item?.file_name?.trim()
        return name ? `[文件: ${name}]` : '[文件]'
    }
    if (item.type === IlinkMessageItemType.VOICE) {
        return item.voice_item?.text?.trim() || '[语音]'
    }
    if (item.type === IlinkMessageItemType.TEXT) {
        return item.text_item?.text?.trim() ?? ''
    }
    return ''
}

function extractInboundMessage(msg: IlinkWeixinMessage): ExtractedInboundMessage {
    const items = msg.item_list ?? []
    const textParts: string[] = []
    const mediaCandidates: InboundMediaCandidate[] = []
    let isVoiceTranscript = false
    let hasUntranscribedVoice = false
    let hasUnavailableMedia = false
    let quoteTitle: string | undefined
    let quoteText: string | undefined
    let quoteSvrId: string | undefined

    const messageId = msg.message_id?.trim()
        || items.find((item) => item.msg_id?.trim())?.msg_id?.trim()
        || undefined

    for (const item of items) {
        if (item.type === IlinkMessageItemType.TEXT && typeof item.text_item?.text === 'string') {
            const trimmed = item.text_item.text.trim()
            if (trimmed) textParts.push(trimmed)
        } else if (item.type === IlinkMessageItemType.VOICE) {
            const transcript = item.voice_item?.text?.trim()
            if (transcript) {
                textParts.push(transcript)
                isVoiceTranscript = true
            } else {
                hasUntranscribedVoice = true
            }
        } else {
            const mediaKind = classifyInboundMediaItem(item)
            if (mediaKind === 'unavailable') {
                hasUnavailableMedia = true
            } else if (mediaKind) {
                mediaCandidates.push({ kind: mediaKind, item, isQuoted: false })
            }
        }

        if (item.ref_msg && !quoteTitle && !quoteText && !quoteSvrId) {
            const ref = item.ref_msg
            if (ref.title?.trim()) quoteTitle = ref.title.trim()
            quoteSvrId = ref.svr_id?.trim() || ref.message_item?.msg_id?.trim() || undefined
            if (ref.message_item) {
                const refKind = classifyInboundMediaItem(ref.message_item)
                if (refKind === 'image' || refKind === 'file' || refKind === 'video') {
                    mediaCandidates.push({ kind: refKind, item: ref.message_item, isQuoted: true })
                }
                const label = describeMediaItemLabel(ref.message_item)
                if (label) quoteText = label
            }
        }
    }

    return {
        messageId,
        text: textParts.length > 0 ? textParts.join('\n') : null,
        isVoiceTranscript,
        hasUntranscribedVoice,
        hasUnavailableMedia,
        mediaCandidates,
        quoteTitle,
        quoteText,
        quoteSvrId
    }
}

function safeMediaErrorReason(error: unknown, fallbackMaxBytes?: number): string {
    if (error instanceof WeixinMediaTooLargeError) {
        const limit = formatMediaSize(error.maxBytes)
        return error.actualBytes !== undefined
            ? `文件过大（${formatMediaSize(error.actualBytes)}，上限 ${limit}）`
            : `文件超过大小上限（${limit}）`
    }
    if (error instanceof WeixinCdnSecurityError) {
        return 'CDN 地址未通过安全校验'
    }
    if (error instanceof WeixinMediaCryptoError) {
        return '媒体加解密校验失败'
    }
    if (error instanceof Error && error.name === 'AbortError') {
        return '媒体传输超时'
    }
    if (error instanceof IlinkApiError) {
        if (error.httpStatus) return `微信 CDN 返回 HTTP ${error.httpStatus}`
        return '微信接口返回错误'
    }
    if (fallbackMaxBytes !== undefined) {
        return `传输失败（上限 ${formatMediaSize(fallbackMaxBytes)}）`
    }
    return '媒体传输失败，请稍后重试'
}

function buildDefaultMediaPromptText(items: Array<{ kind: 'image' | 'file' | 'video'; fileName: string; isQuoted: boolean }>): string {
    if (items.length === 1) {
        const single = items[0]
        const label = single.kind === 'image' ? '图片' : single.kind === 'video' ? '视频' : '文件'
        return single.isQuoted
            ? `用户通过微信引用了${label}（${single.fileName}），请查看并回复。`
            : `用户通过微信发送了${label}（${single.fileName}），请查看并回复。`
    }
    const list = items.map((item) => item.fileName).join('、')
    return `用户通过微信发送了 ${items.length} 个附件（${list}），请查看并回复。`
}

function summarizeInboundForQuote(text: string | null, media: Array<{ kind: 'image' | 'file' | 'video'; fileName: string }>): string {
    if (text?.trim()) return text.trim().slice(0, 300)
    if (media.length === 1) {
        const m = media[0]
        if (m.kind === 'image') return '[图片]'
        if (m.kind === 'video') return '[视频]'
        return `[文件: ${m.fileName}]`
    }
    if (media.length > 1) {
        return `[${media.length} 个附件: ${media.map((m) => m.fileName).join('、')}]`
    }
    return ''
}

function extractGeneratedMediaRef(content: unknown): OutboundGeneratedMediaRef | null {
    if (!isObject(content) || content.type !== AGENT_MESSAGE_PAYLOAD_TYPE) return null
    const data = isObject(content.data) ? content.data : null
    if (!data || data.type !== 'generated-image') return null
    const imageId = asString(data.imageId ?? data.image_id)
    if (!imageId || !GENERATED_MEDIA_ID_RE.test(imageId)) return null
    const fileName = asString(data.fileName ?? data.file_name) ?? 'dugong-media'
    const mimeType = asString(data.mimeType ?? data.mime_type) ?? undefined
    const toolName = isObject(data.source) ? asString(data.source.toolName) ?? undefined : undefined
    return {
        imageId,
        fileName,
        ...(mimeType ? { mimeType } : {}),
        ...(toolName ? { toolName } : {})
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

export class WeixinService {
    readonly client: IlinkClient
    readonly loginManager: WeixinLoginManager
    readonly mediaStaging: WeixinMediaStagingStore

    private readonly monitors = new Map<string, MonitorHandle>()
    private readonly typingCache = new Map<string, CachedTypingTicket>()
    private readonly activeTurns = new Map<string, ActiveAssistantTurn>()
    private readonly pendingRefs = new Map<string, PendingRef[]>()
    private readonly proposalRefs = new Map<string, ProposalRef[]>()
    private readonly seenTaskStates = new Map<string, { column: string; lastRunStatus: string | null }>()
    private readonly permissionTimers = new Map<string, ReturnType<typeof setTimeout>>()
    private readonly knownRequestKeys = new Set<string>()
    private readonly knownQuestionIds = new Set<string>()
    private readonly recoveredAuthSignIns = new Set<string>()
    private readonly alertBuffers = new Map<string, { items: QueuedAlert[]; timer: ReturnType<typeof setTimeout> }>()
    private readonly pendingDeliveries = new Set<Promise<void>>()
    private readonly quoteCache: WeixinQuoteCache
    private unsubscribeSync: (() => void) | null = null
    private started = false

    private readonly now: () => number
    private readonly longPollTimeoutMs: number
    private readonly permissionAlertDelayMs: number
    private readonly alertAggregationMs: number
    private readonly turnTimeoutMs: number
    private readonly typingKeepaliveMs: number
    private readonly cdnTimeoutMs: number
    private readonly generatedMediaHome: string
    private readonly generatedMediaRetryDelayMs: number
    private readonly maxInboundImageBytes: number
    private readonly maxInboundVideoBytes: number
    private readonly maxInboundFileBytes: number
    private readonly maxInboundMediaPerMessage: number
    private readonly maxOutboundImageBytes: number
    private readonly maxOutboundVideoBytes: number
    private readonly maxOutboundFileBytes: number
    private readonly maxOutboundMediaPerTurn: number
    private readonly chunkedUploadThresholdBytes: number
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
        this.cdnTimeoutMs = deps.cdnTimeoutMs ?? DEFAULT_CDN_TIMEOUT_MS
        this.generatedMediaHome = deps.generatedMediaHome ?? getHapiHomeDir()
        this.generatedMediaRetryDelayMs = deps.generatedMediaRetryDelayMs ?? DEFAULT_GENERATED_MEDIA_RETRY_DELAY_MS
        this.maxInboundImageBytes = deps.maxInboundImageBytes ?? MAX_WEIXIN_INBOUND_IMAGE_BYTES
        this.maxInboundVideoBytes = deps.maxInboundVideoBytes ?? MAX_WEIXIN_INBOUND_VIDEO_BYTES
        this.maxInboundFileBytes = deps.maxInboundFileBytes ?? MAX_WEIXIN_INBOUND_FILE_BYTES
        this.maxInboundMediaPerMessage = deps.maxInboundMediaPerMessage ?? MAX_WEIXIN_INBOUND_MEDIA_PER_MESSAGE
        this.maxOutboundImageBytes = deps.maxOutboundImageBytes ?? MAX_WEIXIN_OUTBOUND_IMAGE_BYTES
        this.maxOutboundVideoBytes = deps.maxOutboundVideoBytes ?? MAX_WEIXIN_OUTBOUND_VIDEO_BYTES
        this.maxOutboundFileBytes = deps.maxOutboundFileBytes ?? MAX_WEIXIN_OUTBOUND_FILE_BYTES
        this.maxOutboundMediaPerTurn = deps.maxOutboundMediaPerTurn ?? MAX_WEIXIN_OUTBOUND_MEDIA_PER_TURN
        this.chunkedUploadThresholdBytes = deps.chunkedUploadThresholdBytes ?? UPLOAD_CHUNK_MAX_BYTES
        this.mediaStaging = deps.mediaStagingStore ?? new WeixinMediaStagingStore({
            rootDir: deps.mediaTempDir,
            now: this.now
        })
        this.quoteCache = new WeixinQuoteCache({ now: this.now })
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
        this.mediaStaging.startPeriodicSweep()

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

        // Recover any persisted in-flight Weixin -> assistant turns before attaching
        // the live sync listener so there is zero gap and zero duplicate delivery.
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
        this.loginManager.stop()
        this.mediaStaging.stop()
        this.quoteCache.clearAll()

        if (this.unsubscribeSync) {
            this.unsubscribeSync()
            this.unsubscribeSync = null
        }

        for (const timer of this.permissionTimers.values()) clearTimeout(timer)
        this.permissionTimers.clear()

        for (const buf of this.alertBuffers.values()) clearTimeout(buf.timer)
        this.alertBuffers.clear()

        // Keep persisted `weixin_active_turns` intact across hub restarts; only
        // release in-memory timers and references here.
        for (const turn of this.activeTurns.values()) {
            this.clearTurnTimers(turn)
        }
        this.activeTurns.clear()

        const stops: Promise<void>[] = [...this.pendingDeliveries]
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
        await this.mediaStaging.deleteUserData(namespace, workspaceUserId)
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
        await this.mediaStaging.deleteUserData(namespace, workspaceUserId)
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
            if (this.deps.store.taskGoals.getByLeadTask(task.id) !== null) {
                return
            }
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
        const binding = this.deps.store.weixin.getByWorkspaceUser(goal.namespace, goal.workspaceUserId)
        if (!binding || binding.status !== 'active') return

        const dedupeKey = formatGoalAlertDedupeKey(goal.id, kind, key)
        const alertType = weixinAlertTypeForGoalKind(kind)
        let pendingPermission: { sessionId: string; requestId: string } | undefined
        if (kind === 'lead_permission') {
            const leadTask = this.deps.store.tasks.getByNamespace(goal.leadTaskId, goal.namespace)
            if (leadTask?.currentSessionId) {
                pendingPermission = { sessionId: leadTask.currentSessionId, requestId: key }
            }
        }

        const formattedTitle = title.startsWith('[目标]') ? title : `[目标] ${title}`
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

    onGoalChanged(goal: StoredTaskGoal): void {
        const binding = this.deps.store.weixin.getByWorkspaceUser(goal.namespace, goal.workspaceUserId)
        if (!binding) return
        const user = this.deps.store.workspaceUsers.get(binding.workspaceUserId, binding.namespace)
        if (!user) return

        this.pruneAlertBuffer(binding.id, (item) => {
            const target = this.resolveQueuedAlertTarget(item)
            return target.type === 'goal'
                && target.goalId === goal.id
                && !this.isAlertTargetStillActive(binding, user, target)
        })

        const pending = this.deps.store.weixin.listPendingAlerts(binding.id)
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
            this.deps.store.weixin.deletePendingAlertsByIds(binding.id, staleIds)
            this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId)
        }
    }

    reportProposalAlert(proposal: StoredAssistantProposal): void {
        if (proposal.status !== 'open') return
        const now = this.now()
        if (proposal.expiresAt !== null && proposal.expiresAt <= now) return
        const binding = this.deps.store.weixin.getByWorkspaceUser(proposal.namespace, proposal.workspaceUserId)
        if (!binding || binding.status !== 'active') return

        const title = proposal.severity === 'urgent'
            ? `[副主厨建议·紧急] ${proposal.title}`
            : `[副主厨建议] ${proposal.title}`
        const summary = proposal.summary.replace(/\s+/g, ' ').trim().slice(0, 180)
        const impact = formatProposalImpactScope(proposal)
        this.queueAlert(binding, {
            type: 'question',
            dedupeKey: `proposal:${proposal.id}`,
            title,
            body: `${summary}\n   ${impact}`,
            urgent: false,
            cooldownMs: Number.POSITIVE_INFINITY,
            pendingProposalId: proposal.id
        })
    }

    onProposalChanged(namespace: string, workspaceUserId: string, proposalId?: string): void {
        const binding = this.deps.store.weixin.getByWorkspaceUser(namespace, workspaceUserId)
        if (!binding) return
        const user = this.deps.store.workspaceUsers.get(binding.workspaceUserId, binding.namespace)
        if (!user) return

        this.pruneAlertBuffer(binding.id, (item) => {
            const target = this.resolveQueuedAlertTarget(item)
            if (target.type !== 'proposal') return false
            if (proposalId && target.proposalId !== proposalId) return false
            return !this.isAlertTargetStillActive(binding, user, target)
        })

        const pending = this.deps.store.weixin.listPendingAlerts(binding.id)
        const staleIds: string[] = []
        for (const item of pending) {
            const target = resolveAlertTargetFromDedupeKey(item.dedupeKey)
            if (target.type !== 'proposal') continue
            if (proposalId && target.proposalId !== proposalId) continue
            if (!this.isAlertTargetStillActive(binding, user, target)) {
                staleIds.push(item.id)
            }
        }
        if (staleIds.length > 0) {
            this.deps.store.weixin.deletePendingAlertsByIds(binding.id, staleIds)
            this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId)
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
        if (resolvedSignInKey && this.deps.isSignInMuted?.(resolvedSignInKey)) {
            return
        }
        const isAuthAlert = parsed.alertKind === 'auth' || accountKey.endsWith(':auth')
        if (isAuthAlert && resolvedSignInKey) {
            this.recoveredAuthSignIns.delete(resolvedSignInKey)
        }
        const bindings = this.deps.store.weixin.listByNamespace(namespace)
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
        const bindings = this.deps.store.weixin.listByNamespace(namespace)
        for (const binding of bindings) {
            this.deps.store.weixin.deleteAlertDedupe(binding.id, authDedupeKey)
            const removedPending = this.deps.store.weixin.deletePendingAlertsByDedupeKey(binding.id, authDedupeKey)
            this.pruneAlertBuffer(binding.id, (item) => item.dedupeKey === authDedupeKey)
            if (removedPending > 0) {
                this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId)
            }
        }
    }

    onSignInsMuted(namespace: string, signInKeys: readonly string[]): void {
        if (namespace !== 'default' || signInKeys.length === 0) return
        const cleaned = [...new Set(signInKeys.map((key) => key.trim()).filter(Boolean))]
        if (cleaned.length === 0) return
        const keySet = new Set(cleaned)
        const bindings = this.deps.store.weixin.listByNamespace(namespace)
        for (const binding of bindings) {
            let removedPending = 0
            for (const signInKey of cleaned) {
                removedPending += this.deps.store.weixin.deletePendingAlertsBySignInKey(binding.id, signInKey)
            }
            this.pruneAlertBuffer(binding.id, (item) => {
                if (item.type !== 'quota') return false
                const target = this.resolveQueuedAlertTarget(item)
                return target.type === 'quota' && Boolean(target.signInKey && keySet.has(target.signInKey))
            })
            if (removedPending > 0) {
                this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId)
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
        if (event.type === 'assistant-proposals-updated' && event.namespace) {
            this.onProposalChanged(event.namespace, event.workspaceUserId, event.proposalId)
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
        this.proposalRefs.delete(bindingId)
        this.quoteCache.clearBinding(bindingId)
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
        this.deps.store.weixin.deleteActiveTurnsByBinding(bindingId)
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
                        await this.handleInboundMessage(binding.id, msg, signal)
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
    async handleInboundMessage(
        bindingId: string,
        msg: IlinkWeixinMessage,
        abortSignal?: AbortSignal
    ): Promise<void> {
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

        const extracted = extractInboundMessage(msg)
        const cachedQuote = extracted.quoteSvrId
            ? this.quoteCache.get(updatedBinding.id, extracted.quoteSvrId)
            : null
        const hasInlineMedia = extracted.mediaCandidates.length > 0
        const hasCachedQuotedMedia = !hasInlineMedia && Boolean(cachedQuote?.media?.length)
        const hasAnyMedia = hasInlineMedia || hasCachedQuotedMedia

        this.log(
            `inbound binding=${binding.id} user=${user.id} items=[${itemTypes}] hasCtx=${Boolean(contextToken)} textLen=${extracted.text?.length ?? 0} voice=${extracted.isVoiceTranscript} media=${extracted.mediaCandidates.length} cachedQuoteMedia=${cachedQuote?.media?.length ?? 0}`
        )

        if (!extracted.text && !hasAnyMedia) {
            if (extracted.hasUntranscribedVoice) {
                await this.safeSendText(
                    updatedBinding,
                    '收到语音消息，但微信未返回转文字内容，请在微信长按将语音转为文字后重试，或直接发送文字、图片、文件。',
                    contextToken
                )
            } else if (extracted.hasUnavailableMedia) {
                await this.safeSendText(
                    updatedBinding,
                    '该媒体消息缺少下载凭据，暂无法读取，请重新发送图片、文件或视频。',
                    contextToken
                )
            }
            return
        }

        // Fast-path commands only intercept pure text/voice messages without media or quotes.
        if (extracted.text && !hasAnyMedia && !extracted.quoteTitle && !extracted.quoteText && !cachedQuote) {
            const command = parseWeixinCommand(extracted.text)
            if (command) {
                const handled = await this.executeCommand(updatedBinding, user, command, contextToken)
                if (handled) return
            }
        }

        const downloadedMedia: DownloadedInboundMedia[] = []
        const downloadErrors: string[] = []
        let expiredQuotedNote: string | null = null
        let omittedMediaCount = 0

        if (hasInlineMedia) {
            const limited = extracted.mediaCandidates.slice(0, this.maxInboundMediaPerMessage)
            omittedMediaCount = Math.max(0, extracted.mediaCandidates.length - limited.length)
            for (const candidate of limited) {
                if (abortSignal?.aborted) return
                const res = await this.downloadAndStageInboundMedia(updatedBinding, user, candidate, abortSignal)
                if (res.ok) {
                    downloadedMedia.push(res.media)
                } else {
                    downloadErrors.push(res.error)
                }
            }
        } else if (cachedQuote?.media?.length) {
            const limited = cachedQuote.media.slice(0, this.maxInboundMediaPerMessage)
            const expiredNames: string[] = []
            const maxCachedBytes = Math.max(
                this.maxInboundImageBytes,
                this.maxInboundVideoBytes,
                this.maxInboundFileBytes
            )
            for (const ref of limited) {
                const loaded = await this.mediaStaging.read(
                    user.namespace,
                    user.id,
                    ref.stagedId,
                    maxCachedBytes
                )
                if (loaded) {
                    const kind = ref.mimeType.startsWith('image/')
                        ? 'image'
                        : ref.mimeType.startsWith('video/')
                            ? 'video'
                            : 'file'
                    downloadedMedia.push({
                        kind,
                        fileName: ref.fileName,
                        mimeType: ref.mimeType,
                        bytes: loaded.bytes,
                        stagedId: ref.stagedId,
                        isQuoted: true
                    })
                } else {
                    expiredNames.push(ref.fileName)
                }
            }
            if (expiredNames.length > 0) {
                expiredQuotedNote = `[引用的附件已过期: ${expiredNames.join('、')}]`
            }
        }

        if (extracted.messageId) {
            const directMedia = downloadedMedia.filter((m) => !m.isQuoted)
            const quoteMediaEntries: CachedWeixinQuoteMedia[] = directMedia.map((m) => ({
                stagedId: m.stagedId,
                fileName: m.fileName,
                mimeType: m.mimeType,
                size: m.bytes.byteLength
            }))
            const summary = summarizeInboundForQuote(extracted.text, directMedia)
            if (summary || quoteMediaEntries.length > 0) {
                this.quoteCache.put(updatedBinding.id, {
                    messageId: extracted.messageId,
                    summary,
                    ...(quoteMediaEntries.length > 0 ? { media: quoteMediaEntries } : {})
                })
            }
        }

        // If every media item failed and there is no text to forward, notify clearly and stop.
        if (!extracted.text && downloadedMedia.length === 0) {
            const reasons = downloadErrors.length > 0
                ? downloadErrors.map((err) => `• ${err}`).join('\n')
                : expiredQuotedNote ?? '媒体下载或解密失败，请稍后重试。'
            await this.safeSendText(
                updatedBinding,
                `⚠️ 未能接收你发送的媒体文件：\n${reasons}`,
                contextToken
            )
            return
        }

        // Report partial media failures or excess items immediately so nothing is silently dropped.
        const inboundNotices: string[] = [...downloadErrors]
        if (omittedMediaCount > 0) {
            inboundNotices.push(`单条消息最多处理 ${this.maxInboundMediaPerMessage} 个附件，其余 ${omittedMediaCount} 个已跳过`)
        }
        if (inboundNotices.length > 0) {
            await this.safeSendText(
                updatedBinding,
                `⚠️ 部分附件未成功接收：\n${inboundNotices.map((n) => `• ${n}`).join('\n')}`,
                contextToken
            )
        }

        const quoteParts: string[] = []
        if (extracted.quoteTitle) quoteParts.push(extracted.quoteTitle)
        const resolvedQuoteBody = extracted.quoteText || cachedQuote?.summary
        if (resolvedQuoteBody && resolvedQuoteBody !== extracted.quoteTitle) {
            quoteParts.push(resolvedQuoteBody)
        }
        if (expiredQuotedNote) quoteParts.push(expiredQuotedNote)

        const baseText = extracted.text
            ?? buildDefaultMediaPromptText(downloadedMedia)
        const promptLines: string[] = []
        if (quoteParts.length > 0) {
            promptLines.push(`[引用消息: ${quoteParts.join(' | ')}]`)
        }
        promptLines.push(baseText)
        if (downloadErrors.length > 0) {
            promptLines.push(`[注意：同条微信消息中另有 ${downloadErrors.length} 个附件未能下载成功]`)
        }

        await this.forwardToPersonalAssistant(
            updatedBinding,
            user,
            promptLines.join('\n'),
            contextToken,
            downloadedMedia,
            Boolean(extracted.text)
        )
    }

    private async downloadAndStageInboundMedia(
        binding: StoredWeixinBinding,
        user: StoredWorkspaceUser,
        candidate: InboundMediaCandidate,
        abortSignal?: AbortSignal
    ): Promise<{ ok: true; media: DownloadedInboundMedia } | { ok: false; error: string }> {
        const shortId = randomUUID().slice(0, 8)
        let maxBytes: number
        let displayLabel: string
        let encryptedQueryParam: string | undefined
        let fullUrl: string | undefined
        let aesKeyHex: string | undefined
        let aesKeyBase64: string | undefined
        let rawFileName: string | undefined

        if (candidate.kind === 'image') {
            const img = candidate.item.image_item
            maxBytes = this.maxInboundImageBytes
            displayLabel = '图片'
            encryptedQueryParam = img?.media?.encrypt_query_param
            fullUrl = img?.media?.full_url
            aesKeyHex = img?.aeskey
            aesKeyBase64 = img?.media?.aes_key
        } else if (candidate.kind === 'video') {
            const vid = candidate.item.video_item
            maxBytes = this.maxInboundVideoBytes
            displayLabel = '视频'
            encryptedQueryParam = vid?.media?.encrypt_query_param
            fullUrl = vid?.media?.full_url
            aesKeyBase64 = vid?.media?.aes_key
            if (typeof vid?.video_size === 'number' && vid.video_size > aes128EcbPaddedSize(maxBytes)) {
                return {
                    ok: false,
                    error: `视频超过大小上限（${formatMediaSize(vid.video_size)}，上限 ${formatMediaSize(maxBytes)}）`
                }
            }
        } else {
            const file = candidate.item.file_item
            maxBytes = this.maxInboundFileBytes
            rawFileName = file?.file_name?.trim()
            displayLabel = rawFileName ? `文件「${sanitizeWeixinFileName(rawFileName, 'weixin-file')}」` : '文件'
            encryptedQueryParam = file?.media?.encrypt_query_param
            fullUrl = file?.media?.full_url
            aesKeyBase64 = file?.media?.aes_key
            if (file?.len) {
                const declared = Number.parseInt(file.len, 10)
                if (Number.isFinite(declared) && declared > maxBytes) {
                    return {
                        ok: false,
                        error: `${displayLabel}超过大小上限（${formatMediaSize(declared)}，上限 ${formatMediaSize(maxBytes)}）`
                    }
                }
            }
        }

        try {
            const bytes = await this.client.downloadCdnMedia({
                cdnBaseUrl: binding.cdnBaseUrl,
                encryptedQueryParam,
                fullUrl,
                aesKeyHex,
                aesKeyBase64,
                maxBytes,
                timeoutMs: this.cdnTimeoutMs,
                abortSignal
            })

            if (bytes.byteLength === 0) {
                return { ok: false, error: `${displayLabel}内容为空，无法转发给个人助手` }
            }

            const sniffed = sniffWeixinMediaMime(bytes)
            let mimeType: string
            let fileName: string

            if (candidate.kind === 'image') {
                mimeType = sniffed && sniffed.startsWith('image/') ? sniffed : 'application/octet-stream'
                const ext = getExtensionFromMime(mimeType)
                fileName = sanitizeWeixinFileName(undefined, `weixin-image-${shortId}`, ext)
            } else if (candidate.kind === 'video') {
                mimeType = sniffed && sniffed.startsWith('video/') ? sniffed : 'video/mp4'
                const ext = getExtensionFromMime(mimeType)
                fileName = sanitizeWeixinFileName(undefined, `weixin-video-${shortId}`, ext)
            } else {
                const fromName = getMimeFromFileName(rawFileName)
                if (sniffed && !(sniffed === 'application/zip' && fromName !== 'application/octet-stream')) {
                    mimeType = sniffed === 'video/mp4' && fromName === 'audio/mp4' ? 'audio/mp4' : sniffed
                } else {
                    mimeType = fromName
                }
                const ext = getExtensionFromMime(mimeType)
                fileName = sanitizeWeixinFileName(rawFileName, `weixin-file-${shortId}`, ext)
            }

            const staged = await this.mediaStaging.stage({
                namespace: user.namespace,
                workspaceUserId: user.id,
                fileName,
                mimeType,
                bytes
            })

            return {
                ok: true,
                media: {
                    kind: candidate.kind,
                    fileName: staged.fileName,
                    mimeType: staged.mimeType,
                    bytes,
                    stagedId: staged.id,
                    isQuoted: candidate.isQuoted
                }
            }
        } catch (error) {
            this.logError(`inbound media download failed binding=${binding.id} kind=${candidate.kind}`, error)
            return {
                ok: false,
                error: `${displayLabel}下载失败：${safeMediaErrorReason(error, maxBytes)}`
            }
        }
    }

    private async flushOfflinePendingAlerts(binding: StoredWeixinBinding, contextToken?: string): Promise<void> {
        const pending = this.deps.store.weixin.listPendingAlerts(binding.id)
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
            this.deps.store.weixin.deletePendingAlertsByIds(binding.id, staleIds)
        }

        if (stillValid.length === 0) {
            if (staleIds.length > 0) {
                this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId)
            }
            return
        }

        const onlyReview = stillValid.every(
            (item) => resolveAlertTargetFromDedupeKey(item.dedupeKey).type === 'review'
        )
        const onlyGoal = stillValid.every(
            (item) => resolveAlertTargetFromDedupeKey(item.dedupeKey).type === 'goal'
        )
        const onlyProposal = stillValid.every(
            (item) => resolveAlertTargetFromDedupeKey(item.dedupeKey).type === 'proposal'
        )
        const hasProposal = stillValid.some(
            (item) => resolveAlertTargetFromDedupeKey(item.dedupeKey).type === 'proposal'
        )
        const proposalRefs = hasProposal ? this.collectProposalRefs(binding, user) : []
        const lines = [
            onlyProposal
                ? `【离线期间有 ${stillValid.length} 条副主厨建议】`
                : onlyGoal
                    ? `【离线期间有 ${stillValid.length} 条目标提醒】`
                    : onlyReview
                        ? `【离线期间有 ${stillValid.length} 条待审阅提醒】`
                        : `【离线期间有 ${stillValid.length} 条未读异常】`,
            ...stillValid.slice(-8).map((item, idx) => {
                const target = resolveAlertTargetFromDedupeKey(item.dedupeKey)
                const ref = target.type === 'proposal'
                    ? proposalRefs.find((r) => r.proposalId === target.proposalId)
                    : undefined
                const tag = ref ? `（提案 #${ref.index}）` : ''
                return `${idx + 1}. ${item.title}${tag}\n   ${item.body}`
            })
        ]
        if (hasProposal) {
            lines.push('', '回复“批准提案 #1”一键执行，或“驳回提案 #1 [原因]”驳回（发 /proposals 查看最新编号）。')
        }
        try {
            await this.deliverText(binding, lines.join('\n'), contextToken)
            const deliveredAt = this.now()
            for (const item of stillValid) {
                this.deps.store.weixin.recordAlertSent(binding.id, item.dedupeKey, deliveredAt)
            }
            this.deps.store.weixin.deletePendingAlertsByIds(binding.id, stillValid.map((item) => item.id))
            this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId)
        } catch {
            // Keep still-valid pending alerts intact for next attempt; broadcast if stale rows were pruned.
            if (staleIds.length > 0) {
                this.broadcastBindingUpdated(binding.namespace, binding.workspaceUserId)
            }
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

    private collectProposalRefs(binding: StoredWeixinBinding, user: StoredWorkspaceUser): ProposalRef[] {
        const openProposals = this.deps.store.assistantProposals.listByUser(user.namespace, user.id, {
            status: 'open',
            limit: 20,
            now: this.now()
        })
        const refs: ProposalRef[] = openProposals.map((proposal, idx) => ({
            index: idx + 1,
            proposalId: proposal.id,
            title: proposal.title,
            summary: proposal.summary.replace(/\s+/g, ' ').trim(),
            severity: proposal.severity,
            kind: proposal.kind,
            impact: formatProposalImpactScope(proposal)
        }))
        this.proposalRefs.set(binding.id, refs)
        return refs
    }

    private resolveProposalRefsForAction(binding: StoredWeixinBinding, user: StoredWorkspaceUser): ProposalRef[] {
        const cached = this.proposalRefs.get(binding.id)
        if (cached && cached.length > 0) return cached
        return this.collectProposalRefs(binding, user)
    }

    private async executeStatusCommand(
        binding: StoredWeixinBinding,
        user: StoredWorkspaceUser,
        contextToken?: string
    ): Promise<boolean> {
        const tasks = this.listUserTasks(user)
        const blocked = tasks.filter((t) => t.column === 'blocked')
        const running = tasks.filter((t) => t.column === 'running')
        const review = tasks.filter((t) => t.column === 'review')
        const refs = this.collectPendingRefs(binding, user)
        const proposalRefs = this.collectProposalRefs(binding, user)
        const permCount = refs.filter((r) => r.kind === 'permission').length
        const qCount = refs.filter((r) => r.kind === 'question').length
        const goalStatus = this.summarizeUserGoals(user)
        const summary = this.deps.store.weixin.toSummary(binding, this.now())
        const muteLine = binding.config.mutedUntil && binding.config.mutedUntil > this.now()
            ? `汇报：已静音至 ${new Date(binding.config.mutedUntil).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', timeZone: binding.config.timeZone })}`
            : `汇报：${binding.config.alertsEnabled ? '开启' : '关闭'}（今日主动 ${summary.proactiveTodayCount}/${binding.config.maxProactivePerDay}）`

        const lines = [
            `【dugong 状态 · ${user.name}】`,
            `阻塞/失败：${blocked.length} · 进行中：${running.length} · 待审阅：${review.length}`,
            `待审批权限：${permCount} · 助手待答：${qCount} · 主动提案：${proposalRefs.length}`
        ]
        if (goalStatus.summaryLine) {
            lines.push(goalStatus.summaryLine)
        }
        lines.push(muteLine)
        if (proposalRefs.length > 0) {
            lines.push('', '待拍板主动提案：')
            for (const p of proposalRefs.slice(0, 3)) {
                lines.push(`• 提案 #${p.index}${p.severity === 'urgent' ? ' [紧急]' : ''} ${p.title}`)
            }
        }
        if (goalStatus.attentionGoals.length > 0) {
            lines.push('', '待介入目标：')
            for (const g of goalStatus.attentionGoals.slice(0, 4)) {
                lines.push(`• ${g.title}（${g.reason}）`)
            }
        }
        if (blocked.length > 0) {
            lines.push('', '阻塞任务：')
            for (const t of blocked.slice(0, 4)) {
                const formattedError = formatTaskErrorText(t.lastError, 'zh-CN')
                lines.push(`• ${t.title}${formattedError ? `（${formattedError.trim().slice(0, 60)}）` : ''}`)
            }
        }
        if (refs.length > 0 || proposalRefs.length > 0) {
            const hints: string[] = []
            if (refs.length > 0) hints.push('/pending 查看待审批权限与待答')
            if (proposalRefs.length > 0) hints.push('/proposals 查看主动提案并一键批复')
            lines.push('', `发送 ${hints.join('，或 ')}。`)
        }
        await this.safeSendText(binding, lines.join('\n'), contextToken)
        return true
    }

    private async executePendingCommand(
        binding: StoredWeixinBinding,
        user: StoredWorkspaceUser,
        contextToken?: string
    ): Promise<boolean> {
        const refs = this.collectPendingRefs(binding, user)
        const proposalRefs = this.collectProposalRefs(binding, user)
        const total = refs.length + proposalRefs.length
        if (total === 0) {
            await this.safeSendText(binding, '当前没有待审批权限、助手待答或副主厨主动提案。', contextToken)
            return true
        }
        const lines = [`【待处理事项 · 共 ${total} 项】`]
        if (refs.length > 0) {
            lines.push('', '待审批权限与助手待答：')
            for (const ref of refs.slice(0, 10)) {
                if (ref.kind === 'permission') {
                    lines.push(`#${ref.index} [权限] ${ref.title}\n   ${ref.detail}`)
                } else {
                    const optsText = ref.options.map((o, i) => `${i + 1}.${o}`).join(' / ')
                    lines.push(`#${ref.index} [待答] ${ref.title}\n   ${ref.question}\n   助手暂选：${ref.chosen}（选项：${optsText}）`)
                }
            }
        }
        if (proposalRefs.length > 0) {
            lines.push('', '副主厨主动提案（独立编号，与上方权限编号互不混淆）：')
            for (const p of proposalRefs.slice(0, 10)) {
                lines.push(`提案 #${p.index}${p.severity === 'urgent' ? ' [紧急]' : ''} ${p.title}\n   ${p.summary}\n   ${p.impact}`)
            }
        }
        const replyHints: string[] = []
        if (refs.length > 0) replyHints.push('“批准 #1”“拒绝 #1”“允许并记住 #1”或“保持 #1”“改选 #1 <答案>”')
        if (proposalRefs.length > 0) replyHints.push('“批准提案 #1”或“驳回提案 #1 [原因]”')
        lines.push('', `回复${replyHints.join('；')}。`)
        await this.safeSendText(binding, lines.join('\n'), contextToken)
        return true
    }

    private async executeProposalsCommand(
        binding: StoredWeixinBinding,
        user: StoredWorkspaceUser,
        contextToken?: string
    ): Promise<boolean> {
        const proposalRefs = this.collectProposalRefs(binding, user)
        if (proposalRefs.length === 0) {
            await this.safeSendText(binding, '当前没有待处理的副主厨主动提案。', contextToken)
            return true
        }
        const lines = [`【副主厨主动提案 · 共 ${proposalRefs.length} 项】`]
        for (const p of proposalRefs.slice(0, 10)) {
            lines.push(`提案 #${p.index}${p.severity === 'urgent' ? ' [紧急]' : ''} ${p.title}\n   ${p.summary}\n   ${p.impact}`)
        }
        lines.push('', '回复“批准提案 #1”一键执行，或“驳回提案 #1 [原因]”驳回（仅 1 条时可省略编号）。')
        await this.safeSendText(binding, lines.join('\n'), contextToken)
        return true
    }

    private async tryHintProposalsWhenNoPermission(
        binding: StoredWeixinBinding,
        user: StoredWorkspaceUser,
        cmd: Extract<NonNullable<ReturnType<typeof parseWeixinCommand>>, { kind: 'approve' | 'deny' }>,
        contextToken?: string
    ): Promise<boolean> {
        if (cmd.index !== null) return false
        const openProposals = this.collectProposalRefs(binding, user)
        if (openProposals.length === 1) {
            const only = openProposals[0]
            const hint = cmd.kind === 'approve' && cmd.remember
                ? `当前没有待审批权限，但有 1 条待拍板提案：提案 #${only.index}「${only.title}」（主动提案不支持永久免确认）。请回复“批准提案 #${only.index}”执行，或“驳回提案 #${only.index} [原因]”驳回。`
                : `当前没有待审批权限，但有 1 条待拍板提案：提案 #${only.index}「${only.title}」。为避免与权限审批冲突或误触发，请回复“批准提案”一键执行，或“驳回提案 [原因]”驳回（发 /proposals 查看详情）。`
            await this.safeSendText(binding, hint, contextToken)
            return true
        }
        if (openProposals.length > 1) {
            await this.safeSendText(
                binding,
                `当前没有待审批权限，但有 ${openProposals.length} 条待拍板提案。请发 /proposals 查看编号，并回复“批准提案 #1”或“驳回提案 #1 [原因]”。`,
                contextToken
            )
            return true
        }
        return false
    }

    private async executeProposalActionCommand(
        binding: StoredWeixinBinding,
        user: StoredWorkspaceUser,
        cmd: Extract<NonNullable<ReturnType<typeof parseWeixinCommand>>, { kind: 'approve_proposal' | 'reject_proposal' }>,
        contextToken?: string
    ): Promise<boolean> {
        const target = this.selectProposalTarget(binding, user, cmd.index)
        if (target.kind === 'none') {
            await this.safeSendText(binding, '当前没有待处理的副主厨主动提案。', contextToken)
            return true
        }
        if (target.kind === 'ambiguous') {
            const verb = cmd.kind === 'approve_proposal' ? '批准提案' : '驳回提案'
            await this.safeSendText(
                binding,
                `当前有 ${target.count} 条待处理主动提案，请指定编号（如“${verb} #1”），或发 /proposals 查看。`,
                contextToken
            )
            return true
        }
        if (target.kind === 'not_found') {
            await this.safeSendText(
                binding,
                `未找到提案 #${cmd.index}，请发 /proposals 查看当前有效编号。`,
                contextToken
            )
            return true
        }
        if (cmd.kind === 'approve_proposal') {
            await this.applyProposalApproval(binding, user, target.ref, contextToken)
        } else {
            await this.applyProposalRejection(binding, user, target.ref, cmd.note, contextToken)
        }
        return true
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

            case 'status':
                return await this.executeStatusCommand(binding, user, contextToken)

            case 'pending':
                return await this.executePendingCommand(binding, user, contextToken)

            case 'proposals':
                return await this.executeProposalsCommand(binding, user, contextToken)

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
                    return await this.tryHintProposalsWhenNoPermission(binding, user, cmd, contextToken)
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

            case 'approve_proposal':
            case 'reject_proposal':
                return await this.executeProposalActionCommand(binding, user, cmd, contextToken)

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

    private selectProposalTarget(
        binding: StoredWeixinBinding,
        user: StoredWorkspaceUser,
        index: number | null
    ):
        | { kind: 'found'; ref: ProposalRef }
        | { kind: 'none' }
        | { kind: 'ambiguous'; count: number }
        | { kind: 'not_found' } {
        if (index === null) {
            const live = this.collectProposalRefs(binding, user)
            if (live.length === 0) return { kind: 'none' }
            if (live.length > 1) return { kind: 'ambiguous', count: live.length }
            return { kind: 'found', ref: live[0] }
        }
        const refs = this.resolveProposalRefsForAction(binding, user)
        const matched = refs.find((r) => r.index === index)
        if (matched) return { kind: 'found', ref: matched }
        const refreshed = this.collectProposalRefs(binding, user)
        if (refreshed.length === 0) return { kind: 'none' }
        return { kind: 'not_found' }
    }

    private async applyProposalApproval(
        binding: StoredWeixinBinding,
        user: StoredWorkspaceUser,
        target: ProposalRef,
        contextToken?: string
    ): Promise<void> {
        const proactive = this.deps.getProactiveAssistant?.() ?? null
        if (!proactive) {
            await this.safeSendText(binding, '副主厨服务暂不可用，请稍后重试。', contextToken)
            return
        }

        const existing = this.deps.store.assistantProposals.get(target.proposalId, user.namespace)
        if (!existing || existing.workspaceUserId !== user.id) {
            this.collectProposalRefs(binding, user)
            await this.safeSendText(binding, `提案 #${target.index} 不存在或无权操作。`, contextToken)
            return
        }

        const outcome = await proactive.approveProposal(user.namespace, target.proposalId, user.id)
        this.collectProposalRefs(binding, user)
        if (!outcome.ok) {
            if (outcome.status === 403 || outcome.status === 404) {
                await this.safeSendText(binding, `提案 #${target.index} 不存在或无权操作。`, contextToken)
                return
            }
            if (outcome.status === 409) {
                await this.safeSendText(
                    binding,
                    `提案 #${target.index}「${target.title}」已处理或已过期（${outcome.error}），发 /proposals 查看最新列表。`,
                    contextToken
                )
                return
            }
            await this.safeSendText(binding, `批准提案 #${target.index} 失败：${outcome.error}`, contextToken)
            return
        }

        const detailLines = (outcome.result.details ?? []).slice(0, 6).map((line) => `• ${line}`)
        if (outcome.result.ok) {
            const lines = [
                `已批准并执行提案 #${target.index}「${outcome.proposal.title}」`,
                `结果：${outcome.result.summary}`,
                ...detailLines
            ]
            await this.safeSendText(binding, lines.join('\n'), contextToken)
            return
        }
        const failLines = [
            `提案 #${target.index}「${outcome.proposal.title}」执行失败`,
            `原因：${outcome.result.summary || outcome.result.error || '未知错误'}`,
            ...detailLines
        ]
        await this.safeSendText(binding, failLines.join('\n'), contextToken)
    }

    private async applyProposalRejection(
        binding: StoredWeixinBinding,
        user: StoredWorkspaceUser,
        target: ProposalRef,
        note: string | null,
        contextToken?: string
    ): Promise<void> {
        const existing = this.deps.store.assistantProposals.get(target.proposalId, user.namespace)
        if (!existing || existing.workspaceUserId !== user.id) {
            this.collectProposalRefs(binding, user)
            await this.safeSendText(binding, `提案 #${target.index} 不存在或无权操作。`, contextToken)
            return
        }

        const proactive = this.deps.getProactiveAssistant?.() ?? null
        if (proactive) {
            const outcome = proactive.rejectProposal(user.namespace, target.proposalId, {
                note: note ?? undefined,
                callerWorkspaceUserId: user.id
            })
            this.collectProposalRefs(binding, user)
            if (!outcome.ok) {
                if (outcome.status === 403 || outcome.status === 404) {
                    await this.safeSendText(binding, `提案 #${target.index} 不存在或无权操作。`, contextToken)
                    return
                }
                await this.safeSendText(
                    binding,
                    `提案 #${target.index}「${target.title}」已处理或已过期（${outcome.error}）。`,
                    contextToken
                )
                return
            }
            const noteSuffix = note ? `（原因：${note}）` : ''
            await this.safeSendText(
                binding,
                `已驳回提案 #${target.index}「${outcome.proposal.title}」${noteSuffix}，已记录冷却避免近期重复提醒。`,
                contextToken
            )
            return
        }

        const updated = this.deps.store.assistantProposals.updateDecision(target.proposalId, user.namespace, 'rejected', {
            decisionNote: note,
            now: this.now()
        })
        this.collectProposalRefs(binding, user)
        if (!updated) {
            await this.safeSendText(binding, `提案 #${target.index}「${target.title}」已处理或已过期。`, contextToken)
            return
        }
        this.deps.publish({
            type: 'assistant-proposals-updated',
            namespace: user.namespace,
            workspaceUserId: user.id,
            proposalId: updated.id
        })
        const noteSuffix = note ? `（原因：${note}）` : ''
        await this.safeSendText(
            binding,
            `已驳回提案 #${target.index}「${updated.title}」${noteSuffix}，已记录冷却避免近期重复提醒。`,
            contextToken
        )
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
        contextToken?: string,
        inboundMedia: DownloadedInboundMedia[] = [],
        hasUserText = true
    ): Promise<void> {
        const assistantService = this.deps.getAssistantService()
        if (!assistantService) {
            await this.safeSendText(binding, 'Hub 正在启动个人助手服务，请稍后再试。', contextToken)
            return
        }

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

        let targetSessionId = assistantService.findSessionId(user.namespace, user.id)
        const attachments: AttachmentMetadata[] = []
        const uploadErrors: string[] = []
        const engine = this.deps.getSyncEngine()

        if (inboundMedia.length > 0) {
            if (!engine) {
                this.cancelTypingBestEffort(binding, typingTicket)
                await this.safeSendText(binding, 'Hub 同步引擎暂不可用，无法上传附件给个人助手，请稍后重试。', contextToken)
                return
            }

            const opened = await assistantService.open({
                namespace: user.namespace,
                workspaceUserId: user.id
            })
            if (opened.type === 'error') {
                this.cancelTypingBestEffort(binding, typingTicket)
                await this.safeSendText(binding, `无法启动个人助手以接收附件：${opened.message}`, contextToken)
                return
            }

            targetSessionId = opened.sessionId
            const session = engine.getSessionByNamespace(targetSessionId, user.namespace)
            if (!session || !this.isSessionOwnedByUser(session, user)) {
                this.cancelTypingBestEffort(binding, typingTicket)
                await this.safeSendText(binding, '个人助手会话归属校验失败，已拒绝上传附件。', contextToken)
                return
            }

            for (const media of inboundMedia) {
                const uploaded = await this.uploadBufferToSession(engine, targetSessionId, media)
                if (uploaded.ok) {
                    const previewUrl = isPreviewableImageMime(media.mimeType)
                        && media.bytes.byteLength <= MAX_WEIXIN_INBOUND_PREVIEW_BYTES
                        ? `data:${media.mimeType};base64,${media.bytes.toString('base64')}`
                        : undefined
                    attachments.push({
                        id: randomUUID(),
                        filename: media.fileName,
                        mimeType: media.mimeType,
                        size: media.bytes.byteLength,
                        path: uploaded.path,
                        ...(previewUrl ? { previewUrl } : {})
                    })
                } else {
                    uploadErrors.push(`${media.fileName}：${uploaded.error}`)
                }
            }

            if (attachments.length === 0 && !hasUserText) {
                this.cancelTypingBestEffort(binding, typingTicket)
                await this.safeSendText(
                    binding,
                    `⚠️ 附件上传到个人助手失败：\n${uploadErrors.map((e) => `• ${e}`).join('\n')}`,
                    contextToken
                )
                return
            }

            if (uploadErrors.length > 0) {
                await this.safeSendText(
                    binding,
                    `⚠️ 部分附件上传到个人助手失败：\n${uploadErrors.map((e) => `• ${e}`).join('\n')}`,
                    contextToken
                )
            }
        }

        const preSendSeq = targetSessionId
            ? (this.deps.store.messages.getMessages(targetSessionId, 1)[0]?.seq ?? 0)
            : 0

        // Pre-register turn when session already exists so an ultra-fast ready event is never missed.
        if (targetSessionId) {
            this.registerActiveTurn(binding, targetSessionId, preSendSeq, typingTicket)
        }

        const result = await assistantService.send({
            namespace: user.namespace,
            workspaceUserId: user.id,
            text,
            ...(attachments.length > 0 ? { attachments } : {})
        })

        if (result.type === 'error') {
            this.logError(`forward->assistant failed binding=${binding.id} user=${user.id} err=${result.message}`)
            if (targetSessionId) {
                this.finishActiveTurn(targetSessionId, binding)
                if (engine && attachments.length > 0) {
                    for (const att of attachments) {
                        void engine.deleteUploadFile?.(targetSessionId, att.path).catch(() => {})
                    }
                }
            } else {
                this.cancelTypingBestEffort(binding, typingTicket)
            }
            await this.safeSendText(binding, `无法送达个人助手：${result.message}`, contextToken)
            return
        }

        this.log(
            `forward->assistant sent binding=${binding.id} user=${user.id} session=${result.sessionId} afterSeq=${result.sessionId === targetSessionId ? preSendSeq : 0} attachments=${attachments.length}`
        )
        if (result.sessionId !== targetSessionId) {
            if (targetSessionId) {
                this.finishActiveTurn(targetSessionId, binding)
            }
            this.registerActiveTurn(binding, result.sessionId, 0, typingTicket)
        }
    }

    private async uploadBufferToSession(
        engine: SyncEngine,
        sessionId: string,
        media: { fileName: string; mimeType: string; bytes: Buffer }
    ): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
        const useChunked = media.bytes.byteLength > this.chunkedUploadThresholdBytes
            && typeof engine.initChunkedUpload === 'function'
            && typeof engine.uploadFileChunk === 'function'
            && typeof engine.finalizeChunkedUpload === 'function'

        if (useChunked) {
            let uploadId: string | undefined
            let finalized = false
            try {
                const init = await engine.initChunkedUpload(sessionId, {
                    filename: media.fileName,
                    size: media.bytes.byteLength,
                    mimeType: media.mimeType
                })
                if (!init.success) {
                    if (init.code === RPC_TARGET_MISSING_ERROR_CODE) {
                        return await this.uploadBufferSingleRpc(engine, sessionId, media)
                    }
                    return { ok: false, error: init.error ?? '初始化分片上传失败' }
                }
                if (!init.uploadId) {
                    return { ok: false, error: '分片上传缺少 uploadId' }
                }
                uploadId = init.uploadId
                const chunkSize = Math.min(
                    Math.max(1, init.chunkSize ?? DEFAULT_UPLOAD_CHUNK_BYTES),
                    UPLOAD_CHUNK_MAX_BYTES
                )
                const totalChunks = Math.ceil(media.bytes.byteLength / chunkSize)
                for (let index = 0; index < totalChunks; index += 1) {
                    const start = index * chunkSize
                    const end = Math.min(start + chunkSize, media.bytes.byteLength)
                    const slice = media.bytes.subarray(start, end)
                    const chunkRes = await engine.uploadFileChunk(
                        sessionId,
                        uploadId,
                        index,
                        slice.toString('base64')
                    )
                    if (!chunkRes.success) {
                        await engine.abortChunkedUpload?.(sessionId, uploadId).catch(() => {})
                        return { ok: false, error: chunkRes.error ?? `分片 ${index} 上传失败` }
                    }
                }
                const finalRes = await engine.finalizeChunkedUpload(sessionId, uploadId)
                finalized = true
                if (!finalRes.success || !finalRes.path) {
                    return { ok: false, error: finalRes.error ?? '合并分片上传失败' }
                }
                return { ok: true, path: finalRes.path }
            } catch (error) {
                if (uploadId && !finalized) {
                    await engine.abortChunkedUpload?.(sessionId, uploadId).catch(() => {})
                }
                if (error instanceof RpcTargetMissingError) {
                    return await this.uploadBufferSingleRpc(engine, sessionId, media)
                }
                return { ok: false, error: error instanceof Error ? error.message : '分片上传异常' }
            }
        }

        return await this.uploadBufferSingleRpc(engine, sessionId, media)
    }

    private async uploadBufferSingleRpc(
        engine: SyncEngine,
        sessionId: string,
        media: { fileName: string; mimeType: string; bytes: Buffer }
    ): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
        try {
            const res = await engine.uploadFile(
                sessionId,
                media.fileName,
                media.bytes.toString('base64'),
                media.mimeType
            )
            if (!res.success || !res.path) {
                return { ok: false, error: res.error ?? '会话文件上传失败' }
            }
            return { ok: true, path: res.path }
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : '会话文件上传异常' }
        }
    }

    private cancelTypingBestEffort(binding: StoredWeixinBinding | null, typingTicket: string | null): void {
        if (!typingTicket || !binding || binding.status !== 'active') return
        void this.client.sendTyping({
            baseUrl: binding.baseUrl,
            token: binding.botToken,
            ilinkUserId: binding.ilinkUserId,
            typingTicket,
            status: IlinkTypingStatus.CANCEL
        }).catch(() => {})
    }

    private trackDelivery(promise: Promise<void>): void {
        this.pendingDeliveries.add(promise)
        void promise.finally(() => {
            this.pendingDeliveries.delete(promise)
        })
    }

    private registerActiveTurn(
        binding: StoredWeixinBinding,
        sessionId: string,
        afterSeq: number,
        typingTicket: string | null,
        opts?: { createdAt?: number; persist?: boolean }
    ): void {
        const previous = this.activeTurns.get(sessionId)
        if (previous) {
            this.clearTurnTimers(previous)
        }

        const now = this.now()
        const createdAt = opts?.createdAt ?? now
        const remainingMs = Math.max(1, createdAt + this.turnTimeoutMs - now)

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

        const turn: ActiveAssistantTurn = {
            bindingId: binding.id,
            sessionId,
            afterSeq,
            createdAt,
            typingTimer,
            timeoutTimer: null,
            typingTicket,
            notifiedRequestIds: new Set()
        }
        this.activeTurns.set(sessionId, turn)
        this.scheduleTurnTimeout(turn, remainingMs)

        if (opts?.persist !== false) {
            this.deps.store.weixin.upsertActiveTurn({
                sessionId,
                bindingId: binding.id,
                afterSeq,
                createdAt
            })
        }
    }

    private scheduleTurnTimeout(turn: ActiveAssistantTurn, delayMs: number): void {
        if (turn.timeoutTimer) {
            clearTimeout(turn.timeoutTimer)
            turn.timeoutTimer = null
        }
        const timer = setTimeout(() => {
            if (this.activeTurns.get(turn.sessionId) !== turn) return
            const live = this.deps.store.weixin.getById(turn.bindingId)
            const now = this.now()
            const hardDeadline = turn.createdAt + this.turnTimeoutMs * 2
            if (live && live.status === 'active' && now < hardDeadline) {
                const engine = this.deps.getSyncEngine()
                const session = engine?.getSessionByNamespace(turn.sessionId, live.namespace)
                const stillBusy = Boolean(session?.thinking)
                    || Boolean(this.deps.store.messages.getLiveToolWork(turn.sessionId))
                if (stillBusy) {
                    const nextDelay = Math.max(1, Math.min(this.turnTimeoutMs, hardDeadline - now))
                    this.log(`active turn still busy; extending timeout binding=${live.id} session=${turn.sessionId} nextDelayMs=${nextDelay}`)
                    this.scheduleTurnTimeout(turn, nextDelay)
                    return
                }
            }
            this.finishActiveTurn(turn.sessionId, live)
            if (live && live.status === 'active') {
                this.log(`active turn timed out binding=${live.id} session=${turn.sessionId}`)
                void this.safeSendText(
                    live,
                    '本轮处理耗时较长，已超过微信等待时长，后续结果请到 dugong 网页端查看。',
                    live.contextToken ?? undefined
                )
            }
        }, Math.max(1, delayMs))
        timer.unref?.()
        turn.timeoutTimer = timer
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
        this.deps.store.weixin.deleteActiveTurn(sessionId, {
            bindingId: turn.bindingId,
            afterSeq: turn.afterSeq,
            createdAt: turn.createdAt
        })
        this.cancelTypingBestEffort(binding, turn.typingTicket)
    }

    private restoreActiveTurns(): void {
        const now = this.now()
        const cutoff = now - this.turnTimeoutMs
        this.deps.store.weixin.deleteExpiredActiveTurns(cutoff)

        const persisted = this.deps.store.weixin.listActiveTurns()
        if (persisted.length === 0) return

        const engine = this.deps.getSyncEngine()
        for (const row of persisted) {
            const match = {
                bindingId: row.bindingId,
                afterSeq: row.afterSeq,
                createdAt: row.createdAt
            }
            if (row.createdAt + this.turnTimeoutMs <= now) {
                this.deps.store.weixin.deleteActiveTurn(row.sessionId, match)
                continue
            }

            const binding = this.deps.store.weixin.getById(row.bindingId)
            const user = binding
                ? this.deps.store.workspaceUsers.get(binding.workspaceUserId, binding.namespace)
                : null
            if (
                !binding
                || binding.status !== 'active'
                || !user
                || !this.isStoredSessionOwnedByUser(row.sessionId, user)
            ) {
                this.deps.store.weixin.deleteActiveTurn(row.sessionId, match)
                continue
            }

            const session = engine?.getSessionByNamespace(row.sessionId, binding.namespace)
            const stillThinking = Boolean(session?.thinking)
            const hasOpenToolWork = this.deps.store.messages.getLiveToolWork(row.sessionId)
            const readySuppressed = Boolean(this.deps.suppressReady?.(row.sessionId))

            if (!stillThinking && !hasOpenToolWork && !readySuppressed) {
                const terminal = this.inspectCompletedTurnReply(row.sessionId, row.afterSeq)
                if (terminal.completed) {
                    // Claim atomically before async delivery so a subsequent restart or
                    // duplicate ready frame can never re-send this turn.
                    const claimed = this.deps.store.weixin.deleteActiveTurn(row.sessionId, match)
                    if (!claimed) continue

                    if (terminal.segments.length === 0) {
                        this.log(
                            `recovery->weixin skipped (no text or media) binding=${binding.id} session=${row.sessionId} afterSeq=${row.afterSeq}`
                        )
                        continue
                    }

                    const mediaCount = terminal.segments.filter((s) => s.kind === 'media').length
                    const textLen = terminal.segments.reduce((sum, s) => sum + (s.kind === 'text' ? s.text.length : 0), 0)
                    this.log(
                        `recovery->weixin sending binding=${binding.id} session=${row.sessionId} textLen=${textLen} mediaCount=${mediaCount}`
                    )
                    this.trackDelivery(
                        this.deliverTurnSegments(binding, row.sessionId, terminal.segments, binding.contextToken ?? undefined)
                    )
                    continue
                }
            }

            this.log(`restored active turn binding=${binding.id} session=${row.sessionId} afterSeq=${row.afterSeq}`)
            this.registerActiveTurn(binding, row.sessionId, row.afterSeq, null, {
                createdAt: row.createdAt,
                persist: false
            })
        }
    }

    private async handleSessionReady(sessionId: string): Promise<void> {
        if (this.deps.suppressReady?.(sessionId)) return
        const turn = this.activeTurns.get(sessionId)
        if (!turn) return

        // Claim the turn synchronously in memory and SQLite so duplicate ready
        // frames or restart recovery cannot double-deliver.
        this.clearTurnTimers(turn)
        this.activeTurns.delete(sessionId)
        const claimed = this.deps.store.weixin.deleteActiveTurn(sessionId, {
            bindingId: turn.bindingId,
            afterSeq: turn.afterSeq,
            createdAt: turn.createdAt
        })

        const binding = this.deps.store.weixin.getById(turn.bindingId)
        if (!claimed) {
            this.cancelTypingBestEffort(binding, turn.typingTicket)
            return
        }

        const delivery = (async () => {
            try {
                if (!binding || binding.status !== 'active') return
                const user = this.deps.store.workspaceUsers.get(binding.workspaceUserId, binding.namespace)
                if (!user || !this.isStoredSessionOwnedByUser(sessionId, user)) return

                const segments = this.extractAssistantTurnReply(sessionId, turn.afterSeq)
                if (segments.length === 0) {
                    this.log(`ready->weixin skipped (no text or media) binding=${binding.id} session=${sessionId} afterSeq=${turn.afterSeq}`)
                    return
                }

                const mediaCount = segments.filter((s) => s.kind === 'media').length
                const textLen = segments.reduce((sum, s) => sum + (s.kind === 'text' ? s.text.length : 0), 0)
                this.log(`ready->weixin sending binding=${binding.id} session=${sessionId} textLen=${textLen} mediaCount=${mediaCount}`)
                await this.deliverTurnSegments(binding, sessionId, segments, binding.contextToken ?? undefined)
            } finally {
                this.cancelTypingBestEffort(binding, turn.typingTicket)
            }
        })()
        this.trackDelivery(delivery)
        await delivery
    }

    private inspectCompletedTurnReply(
        sessionId: string,
        afterSeq: number
    ): { completed: true; segments: OutboundReplySegment[] } | { completed: false } {
        const allAfter = this.deps.store.messages.getMessagesAfterSeq(sessionId, afterSeq)
        if (allAfter.length === 0) return { completed: false }

        let firstUserIdx = -1
        for (let i = 0; i < allAfter.length; i += 1) {
            if (isUserTurnMessage(allAfter[i].content)) {
                firstUserIdx = i
                break
            }
        }

        const searchStart = firstUserIdx >= 0 ? firstUserIdx + 1 : 0
        let terminalEndIdx = -1
        for (let i = searchStart; i < allAfter.length; i += 1) {
            if (terminalEndIdx >= 0 && isUserTurnMessage(allAfter[i].content)) {
                break
            }
            if (isTerminalTurnEventMessage(allAfter[i].content)) {
                terminalEndIdx = i
            }
        }

        if (terminalEndIdx < 0) return { completed: false }

        const turnSlice = allAfter.slice(searchStart, terminalEndIdx + 1)
        const capped = turnSlice.length > 500 ? turnSlice.slice(-500) : turnSlice
        return {
            completed: true,
            segments: this.extractSegmentsFromMessages(sessionId, capped)
        }
    }

    private extractAssistantTurnReply(sessionId: string, afterSeq: number): OutboundReplySegment[] {
        const allAfter = this.deps.store.messages.getMessagesAfterSeq(sessionId, afterSeq)
        const messages = allAfter.length > 500 ? allAfter.slice(-500) : allAfter
        return this.extractSegmentsFromMessages(sessionId, messages)
    }

    private extractSegmentsFromMessages(sessionId: string, messages: readonly StoredMessage[]): OutboundReplySegment[] {
        const segments: OutboundReplySegment[] = []
        const seenImageIds = new Set<string>()
        const pendingTextParts: string[] = []

        const flushPendingText = () => {
            if (pendingTextParts.length === 0) return
            segments.push({ kind: 'text', text: pendingTextParts.join('\n\n') })
            pendingTextParts.length = 0
        }

        for (const msg of messages) {
            const record = unwrapRoleWrappedRecordEnvelope(msg.content)
            if (record?.role !== 'agent') continue

            const generated = extractGeneratedMediaRef(record.content)
            if (generated) {
                if (!seenImageIds.has(generated.imageId)) {
                    flushPendingText()
                    seenImageIds.add(generated.imageId)
                    segments.push({ kind: 'media', media: generated })
                }
                continue
            }

            const text = extractAssistantPlainText(record.content)
            if (!text) continue
            const cleaned = stripNotifySummaryFooter(text).trim()
            if (!cleaned) continue

            pendingTextParts.push(cleaned)

            const inlineRefs = extractSameSessionGeneratedImageRefs(cleaned, sessionId)
                .filter((ref) => !seenImageIds.has(ref.imageId))
            if (inlineRefs.length > 0) {
                flushPendingText()
                for (const ref of inlineRefs) {
                    seenImageIds.add(ref.imageId)
                    segments.push({
                        kind: 'media',
                        media: { imageId: ref.imageId, fileName: ref.fileName }
                    })
                }
            }
        }

        flushPendingText()
        return segments
    }

    private async deliverTurnSegments(
        binding: StoredWeixinBinding,
        sessionId: string,
        segments: OutboundReplySegment[],
        contextToken?: string
    ): Promise<void> {
        let mediaAttempted = 0
        let omittedMediaCount = 0
        const fallbackNotices: string[] = []
        let stopSending = false

        for (const segment of segments) {
            if (stopSending) break

            if (segment.kind === 'text') {
                try {
                    await this.deliverText(binding, segment.text, contextToken)
                } catch (error) {
                    this.logError(`Failed to send Weixin text segment for binding=${binding.id}`, error)
                    if (error instanceof IlinkApiError && (error.isStaleToken || error.isContextWindowError)) {
                        stopSending = true
                    }
                }
                continue
            }

            if (mediaAttempted >= this.maxOutboundMediaPerTurn) {
                omittedMediaCount += 1
                continue
            }
            mediaAttempted += 1

            const outcome = await this.deliverOutboundMedia(binding, sessionId, segment.media, contextToken)
            if (outcome.kind === 'abort') {
                stopSending = true
            } else if (outcome.kind === 'fallback') {
                fallbackNotices.push(outcome.notice)
            }
        }

        if (stopSending) return

        if (omittedMediaCount > 0) {
            fallbackNotices.push(
                `本轮另有 ${omittedMediaCount} 个附件未通过微信发送（单轮上限 ${this.maxOutboundMediaPerTurn} 个），请在 dugong 网页端查看。`
            )
        }
        if (fallbackNotices.length > 0) {
            await this.safeSendText(
                binding,
                fallbackNotices.map((line) => `⚠️ ${line}`).join('\n'),
                contextToken
            )
        }
    }

    private async resolveGeneratedMediaBytes(
        namespace: string,
        sessionId: string,
        imageId: string
    ): Promise<GeneratedMedia | null> {
        const cached = await readGeneratedMedia(this.generatedMediaHome, namespace, imageId)
        if (cached) return cached

        const engine = this.deps.getSyncEngine()
        if (engine && typeof engine.readGeneratedImage === 'function') {
            try {
                const rpcRes = await engine.readGeneratedImage(sessionId, imageId)
                if (rpcRes.success && rpcRes.content) {
                    const media: GeneratedMedia = {
                        bytes: Buffer.from(rpcRes.content, 'base64'),
                        mimeType: rpcRes.mimeType ?? 'application/octet-stream',
                        fileName: rpcRes.fileName ?? 'dugong-media'
                    }
                    await saveGeneratedMedia(this.generatedMediaHome, namespace, imageId, media).catch(() => {})
                    return media
                }
            } catch (error) {
                this.logError(`readGeneratedImage RPC failed session=${sessionId} imageId=${imageId}`, error)
            }
        }

        // Cover the tiny async disk write race if CLI pushed `generated-media` right before disconnecting.
        if (this.generatedMediaRetryDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.generatedMediaRetryDelayMs))
            return await readGeneratedMedia(this.generatedMediaHome, namespace, imageId)
        }
        return null
    }

    private async deliverOutboundMedia(
        binding: StoredWeixinBinding,
        sessionId: string,
        ref: OutboundGeneratedMediaRef,
        contextToken?: string
    ): Promise<{ kind: 'sent' } | { kind: 'fallback'; notice: string } | { kind: 'abort' }> {
        const media = await this.resolveGeneratedMediaBytes(binding.namespace, sessionId, ref.imageId)
        if (!media) {
            return {
                kind: 'fallback',
                notice: `附件发送失败（${ref.fileName}）：媒体内容已过期或无法读取，请在 dugong 网页端查看。`
            }
        }

        const classified = classifyOutboundWeixinMedia({
            bytes: media.bytes,
            declaredMimeType: ref.mimeType ?? media.mimeType,
            fileName: ref.fileName || media.fileName,
            limits: {
                maxImageBytes: this.maxOutboundImageBytes,
                maxVideoBytes: this.maxOutboundVideoBytes,
                maxFileBytes: this.maxOutboundFileBytes
            }
        })

        if (classified.kind === 'empty') {
            return {
                kind: 'fallback',
                notice: `附件「${classified.fileName}」内容为空，未通过微信发送。`
            }
        }

        if (classified.kind === 'too_large') {
            return {
                kind: 'fallback',
                notice: `附件过大未通过微信发送：${classified.fileName}（${formatMediaSize(classified.actualBytes)}，微信通道上限 ${formatMediaSize(classified.maxBytes)}），请在 dugong 网页端查看。`
            }
        }

        const uploadMediaType: IlinkUploadMediaTypeValue = classified.kind === 'image'
            ? IlinkUploadMediaType.IMAGE
            : classified.kind === 'video'
                ? IlinkUploadMediaType.VIDEO
                : IlinkUploadMediaType.FILE

        try {
            const uploaded = await this.client.uploadEncryptedMedia({
                baseUrl: binding.baseUrl,
                token: binding.botToken,
                cdnBaseUrl: binding.cdnBaseUrl,
                toUserId: binding.ilinkUserId,
                mediaType: uploadMediaType,
                plaintext: media.bytes,
                cdnTimeoutMs: this.cdnTimeoutMs
            })

            if (classified.kind === 'image') {
                const dims = readWeixinImageDimensions(media.bytes)
                await this.client.sendImageMessage({
                    baseUrl: binding.baseUrl,
                    token: binding.botToken,
                    toUserId: binding.ilinkUserId,
                    uploaded,
                    contextToken,
                    ...(dims ? { width: dims.width, height: dims.height } : {})
                })
            } else if (classified.kind === 'video') {
                await this.client.sendVideoMessage({
                    baseUrl: binding.baseUrl,
                    token: binding.botToken,
                    toUserId: binding.ilinkUserId,
                    uploaded,
                    contextToken
                })
            } else {
                await this.client.sendFileMessage({
                    baseUrl: binding.baseUrl,
                    token: binding.botToken,
                    toUserId: binding.ilinkUserId,
                    fileName: classified.fileName,
                    uploaded,
                    contextToken
                })
            }

            this.deps.store.weixin.recordOutbound(binding.id, this.now())
            this.log(
                `outbound media sent binding=${binding.id} kind=${classified.kind} downgraded=${classified.downgradedToFile} size=${media.bytes.byteLength}`
            )
            return { kind: 'sent' }
        } catch (error) {
            if (error instanceof IlinkApiError && error.isStaleToken) {
                this.markBindingExpired(binding, '微信登录凭证已过期 (-14)，请重新扫码连接')
                void this.stopMonitor(binding.id, false)
                return { kind: 'abort' }
            }
            if (error instanceof IlinkApiError && error.isContextWindowError) {
                return { kind: 'abort' }
            }
            this.logError(`Failed to deliver outbound Weixin media binding=${binding.id} kind=${classified.kind}`, error)
            return {
                kind: 'fallback',
                notice: `附件发送失败（${classified.fileName}）：${safeMediaErrorReason(error)}，请在 dugong 网页端查看。`
            }
        }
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
        const liveLeadGoal = this.findLiveGoalForLeadSession(sessionId)
        if (!session || !session.active) {
            this.clearSessionPermissionTimers(sessionId)
            if (liveLeadGoal) this.onGoalChanged(liveLeadGoal)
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

        if (liveLeadGoal) {
            this.onGoalChanged(liveLeadGoal)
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

        // Goal lead permissions are already reported via `GoalLead.onLeadSessionUpdated` -> `reportGoalAlert`.
        if (liveLeadGoal) {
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
            const idx = existing.items.findIndex((item) => item.dedupeKey === alert.dedupeKey)
            if (idx >= 0) {
                existing.items[idx] = alert
            } else {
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

    private pruneAlertBuffer(bindingId: string, predicate: (item: QueuedAlert) => boolean): void {
        const buf = this.alertBuffers.get(bindingId)
        if (!buf) return
        for (let i = buf.items.length - 1; i >= 0; i -= 1) {
            if (predicate(buf.items[i])) {
                buf.items.splice(i, 1)
            }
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
        if (alert.type === 'question' && alert.pendingProposalId) {
            return { type: 'proposal', proposalId: alert.pendingProposalId }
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

    private isProposalAlertStillActive(
        binding: StoredWeixinBinding,
        user: StoredWorkspaceUser,
        proposalId: string
    ): boolean {
        const proposal = this.deps.store.assistantProposals.get(proposalId, binding.namespace)
        if (!proposal || proposal.workspaceUserId !== user.id || proposal.status !== 'open') {
            return false
        }
        return proposal.expiresAt === null || proposal.expiresAt > this.now()
    }

    private isAlertTargetStillActive(
        binding: StoredWeixinBinding,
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
                    if (handoff && handoff.taskId === task.id && handoff.decision !== null) {
                        return false
                    }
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
            case 'proposal':
                return this.isProposalAlertStillActive(binding, user, target.proposalId)
            case 'quota': {
                if (target.signInKey && this.deps.isSignInMuted?.(target.signInKey)) {
                    return false
                }
                if (target.signInKey && target.alertKind === 'auth' && this.recoveredAuthSignIns.has(target.signInKey)) {
                    return false
                }
                return true
            }
            case 'goal': {
                const goal = this.deps.store.taskGoals.getByNamespace(target.goalId, binding.namespace)
                if (!goal || goal.workspaceUserId !== user.id || goal.status === 'done') {
                    return false
                }
                switch (target.kind) {
                    case 'brief_draft':
                        return goal.status === 'aligning' && goal.brief !== null && goal.briefConfirmedAt === null
                    case 'brief_pending':
                        return goal.pendingBrief !== null
                    case 'ask':
                    case 'merge_ask':
                    case 'deploy_ask':
                        return goal.asks.some((ask) => ask.id === target.key)
                    case 'paused':
                        return goal.status === 'paused'
                    case 'review':
                        return goal.status === 'review'
                    case 'lead_disconnected': {
                        if (goal.status === 'paused') return false
                        const leadTask = this.deps.store.tasks.getByNamespace(goal.leadTaskId, binding.namespace)
                        const leadSession = leadTask?.currentSessionId
                            ? this.deps.getSyncEngine()?.getSessionByNamespace(leadTask.currentSessionId, binding.namespace) ?? null
                            : null
                        return !leadSession?.active
                    }
                    case 'lead_permission': {
                        const leadTask = this.deps.store.tasks.getByNamespace(goal.leadTaskId, binding.namespace)
                        const leadSession = leadTask?.currentSessionId
                            ? this.deps.getSyncEngine()?.getSessionByNamespace(leadTask.currentSessionId, binding.namespace) ?? null
                            : null
                        return Boolean(leadSession?.active && leadSession.agentState?.requests?.[target.key])
                    }
                    case 'lead_reply': {
                        if (goal.status !== 'aligning' || goal.brief !== null) return false
                        const leadTask = this.deps.store.tasks.getByNamespace(goal.leadTaskId, binding.namespace)
                        const leadSessionId = leadTask?.currentSessionId ?? null
                        const leadSession = leadSessionId
                            ? this.deps.getSyncEngine()?.getSessionByNamespace(leadSessionId, binding.namespace) ?? null
                            : null
                        if (leadSession?.thinking === true) return false
                        if (leadSessionId) {
                            const afterSeq = Number.parseInt(target.key, 10)
                            if (Number.isFinite(afterSeq) && afterSeq >= 0) {
                                const newer = this.deps.store.messages.getMessagesAfterSeq(leadSessionId, afterSeq)
                                if (newer.some((msg) => isUserTurnMessage(msg.content))) return false
                            }
                        }
                        return true
                    }
                    default:
                        return false
                }
            }
            case 'unknown':
                return true
        }
    }

    private refreshPendingAlertText<T extends { title: string; body: string }>(
        binding: StoredWeixinBinding,
        target: ResolvedAlertTarget,
        item: T
    ): T {
        if (target.type === 'blocked') {
            const task = this.deps.store.tasks.getByNamespace(target.taskId, binding.namespace)
            if (task) {
                return {
                    ...item,
                    title: `[阻塞] ${task.title}`,
                    body: buildBlockedAlertBody(task)
                }
            }
        } else if (target.type === 'review') {
            const task = this.deps.store.tasks.getByNamespace(target.taskId, binding.namespace)
            if (task) {
                const latestHandoff = this.deps.store.taskHandoffs.latest(task.id)
                const activeHandoff = latestHandoff && latestHandoff.decision === null ? latestHandoff : null
                return {
                    ...item,
                    title: `[待审阅] ${task.title}`,
                    body: buildReviewAlertBody(task, activeHandoff)
                }
            }
        }
        return item
    }

    private refreshQueuedAlert(binding: StoredWeixinBinding, item: QueuedAlert): QueuedAlert {
        return this.refreshPendingAlertText(binding, this.resolveQueuedAlertTarget(item), item)
    }

    private async flushAlertBuffer(bindingId: string, items: QueuedAlert[]): Promise<void> {
        if (items.length === 0) return
        const binding = this.deps.store.weixin.getById(bindingId)
        if (!binding || binding.status !== 'active' || !binding.config.alertsEnabled) return
        const user = this.deps.store.workspaceUsers.get(binding.workspaceUserId, binding.namespace)
        if (!user) return

        const now = this.now()
        // Re-check alert type enablement, web suppression, cooldown, AND live entity
        // state before delivery so recovered/resolved alerts are discarded without
        // consuming daily quota or writing dedupe records.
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
                const lastSentAt = this.deps.store.weixin.getLastAlertSentAt(binding.id, item.dedupeKey)
                if (lastSentAt !== null && now - lastSentAt < cooldownMs) return false
                return this.isAlertTargetStillActive(binding, user, this.resolveQueuedAlertTarget(item))
            })
            .map((item) => this.refreshQueuedAlert(binding, item))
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

        // Refresh numbered pending refs so permission/question/proposal alerts include actionable #N tags.
        const refs = this.collectPendingRefs(binding, user)
        const hasProposal = eligible.some((i) => Boolean(i.pendingProposalId))
        const proposalRefs = hasProposal ? this.collectProposalRefs(binding, user) : []
        let singleProposalIndex: number | null = null
        const formattedLines = eligible.map((item, idx) => {
            let tag = ''
            if (item.pendingPermission) {
                const ref = refs.find((r) =>
                    r.kind === 'permission'
                    && r.sessionId === item.pendingPermission!.sessionId
                    && r.requestId === item.pendingPermission!.requestId
                )
                if (ref) tag = ` #${ref.index}`
            } else if (item.pendingProposalId) {
                const ref = proposalRefs.find((r) => r.proposalId === item.pendingProposalId)
                if (ref) {
                    tag = `（提案 #${ref.index}）`
                    if (eligible.length === 1) singleProposalIndex = ref.index
                }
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
        const onlyProposal = eligible.every((i) => Boolean(i.pendingProposalId))
        const header = eligible.length === 1
            ? (onlyProposal
                ? '【dugong 副主厨建议】'
                : onlyGoal
                    ? '【dugong 目标提醒】'
                    : onlyReview
                        ? '【dugong 待审阅提醒】'
                        : '【dugong 异常提醒】')
            : (onlyProposal
                ? `【dugong 副主厨建议汇总 · ${eligible.length} 项】`
                : onlyGoal
                    ? `【dugong 目标提醒汇总 · ${eligible.length} 项】`
                    : onlyReview
                        ? `【dugong 待审阅汇总 · ${eligible.length} 项】`
                        : `【dugong 异常汇总 · ${eligible.length} 项】`)
        const footer = onlyProposal
            ? (singleProposalIndex !== null
                ? `\n回复“批准提案 #${singleProposalIndex}”一键执行，或“驳回提案 #${singleProposalIndex} [原因]”驳回（仅 1 条时可省略编号）。`
                : '\n回复“批准提案 #编号”执行，或“驳回提案 #编号 [原因]”驳回；发 /proposals 查看详情。')
            : hasActionable && hasProposal
                ? '\n回复“批准 #编号”“拒绝 #编号”“保持 #编号”，或“批准提案 #编号”“驳回提案 #编号 [原因]”。'
                : hasActionable
                    ? '\n回复“批准 #编号”“拒绝 #编号”“保持 #编号”，或直接发消息让个人助手排查。'
                    : hasProposal
                        ? '\n回复“批准提案 #编号”或“驳回提案 #编号 [原因]”（发 /proposals 查看详情），也可直接发消息让个人助手协助。'
                        : onlyGoal
                            ? '\n可在 dugong 目标页查看处理，或直接回复消息让个人助手协助。'
                            : onlyReview
                                ? '\n可在 dugong 查看审阅，或直接回复消息让个人助手处理。'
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

    private findLiveGoalForLeadSession(sessionId: string): StoredTaskGoal | null {
        const task = this.deps.store.tasks.getBySession(sessionId)
        if (!task || task.currentSessionId !== sessionId) return null
        const goal = this.deps.store.taskGoals.getByLeadTask(task.id)
        return goal && goal.status !== 'done' ? goal : null
    }

    private summarizeUserGoals(user: StoredWorkspaceUser): {
        summaryLine: string | null
        attentionGoals: Array<{ title: string; reason: string }>
    } {
        const liveGoals = this.deps.store.taskGoals
            .list(user.namespace, user.id)
            .filter((goal) => goal.status !== 'done')
        if (liveGoals.length === 0) {
            return { summaryLine: null, attentionGoals: [] }
        }

        const engine = this.deps.getSyncEngine()
        let attentionCount = 0
        let workingCount = 0
        let idleCount = 0
        const attentionGoals: Array<{ title: string; reason: string }> = []

        for (const goal of liveGoals) {
            const leadTask = this.deps.store.tasks.getByNamespace(goal.leadTaskId, user.namespace)
            const leadSession = leadTask?.currentSessionId
                ? engine?.getSessionByNamespace(leadTask.currentSessionId, user.namespace) ?? null
                : null
            const leadPending = leadSession?.active
                ? Object.keys(leadSession.agentState?.requests ?? {}).length
                : 0
            const leadThinking = Boolean(leadSession?.active && leadSession.thinking)
            const runningCards = goal.taskIds.filter((taskId) => {
                const task = this.deps.store.tasks.getByNamespace(taskId, user.namespace)
                return Boolean(task && task.archivedAt === null && task.column === 'running')
            }).length

            const needsAttention = goal.status === 'paused'
                || goal.status === 'review'
                || goal.pendingBrief !== null
                || goal.asks.length > 0
                || (goal.status === 'aligning' && goal.brief !== null)
                || leadPending > 0

            if (needsAttention) {
                attentionCount += 1
                const reason = goal.status === 'paused'
                    ? (goal.pauseReason ? `暂停：${goal.pauseReason}` : '已暂停')
                    : goal.status === 'review'
                        ? '待验收'
                        : goal.status === 'aligning' && goal.brief !== null
                            ? '说明待确认'
                            : goal.pendingBrief !== null
                                ? '说明修改待确认'
                                : goal.asks.length > 0
                                    ? `${goal.asks.length} 项待处理`
                                    : '主对话待审批'
                attentionGoals.push({ title: goal.title, reason })
            } else if (leadThinking || leadTask?.column === 'running' || runningCards > 0) {
                workingCount += 1
            } else {
                idleCount += 1
            }
        }

        const parts: string[] = []
        if (attentionCount > 0) parts.push(`${attentionCount} 个待你确认`)
        if (workingCount > 0) parts.push(`${workingCount} 个推进中`)
        if (parts.length === 0 && idleCount > 0) parts.push(`${idleCount} 个对齐中`)

        return {
            summaryLine: parts.length > 0 ? `目标：${parts.join(' · ')}` : null,
            attentionGoals
        }
    }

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
        if (engineSession) {
            return this.isSessionOwnedByUser(engineSession, user)
        }
        const stored = this.deps.store.sessions.getSessionByNamespace(sessionId, user.namespace)
        if (!stored) return false
        const assistantSessionId = this.deps.store.assistant.getSessionId(user.id, user.namespace)
        if (assistantSessionId && assistantSessionId === stored.id) return true
        if (isObject(stored.metadata)) {
            if (stored.metadata.role === 'assistant') {
                return stored.metadata.workspaceUserId === user.id
            }
            const path = asString(stored.metadata.path)
            if (path) return isOwnedByWorkspaceUser([path], user.paths)
        }
        return false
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
