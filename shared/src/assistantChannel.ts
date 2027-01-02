import { z } from 'zod'
import {
    WEIXIN_ALERT_TYPES,
    WeixinAlertTypeSchema,
    WeixinReportConfigSchema,
    maskWeixinIdentifier,
    normalizeWeixinReportConfig,
    type WeixinAlertType,
    type WeixinReportConfig
} from './weixin'

/**
 * Multi-platform personal-assistant IM channel contract shared across hub and web.
 *
 * Covers Feishu/Lark (WebSocket long-connection), QQ (Official Bot Gateway WebSocket
 * and OneBot v11 WebSocket), and DingTalk (Stream Mode WebSocket).
 *
 * Security invariant: `appSecret`, `accessToken`, and `sessionWebhook` stay strictly
 * inside hub SQLite and NEVER appear in any summary schema returned to clients.
 */

const ASSISTANT_CHANNEL_PLATFORMS = ['feishu', 'qq', 'dingtalk'] as const
export const AssistantChannelPlatformSchema = z.enum(ASSISTANT_CHANNEL_PLATFORMS)
export type AssistantChannelPlatform = z.infer<typeof AssistantChannelPlatformSchema>

export const ASSISTANT_CHANNEL_ALL_PLATFORMS = ['weixin', ...ASSISTANT_CHANNEL_PLATFORMS] as const
const AssistantChannelAllPlatformSchema = z.enum(ASSISTANT_CHANNEL_ALL_PLATFORMS)
export type AssistantChannelAllPlatform = z.infer<typeof AssistantChannelAllPlatformSchema>

export const ASSISTANT_CHANNEL_ALERT_TYPES = WEIXIN_ALERT_TYPES
const AssistantChannelAlertTypeSchema = WeixinAlertTypeSchema
export type AssistantChannelAlertType = WeixinAlertType

const AssistantChannelReportConfigSchema = WeixinReportConfigSchema
export type AssistantChannelReportConfig = WeixinReportConfig
export const normalizeAssistantChannelReportConfig = normalizeWeixinReportConfig
export const maskChannelIdentifier = maskWeixinIdentifier

const FEISHU_DOMAINS = ['feishu', 'lark'] as const
const FeishuDomainSchema = z.enum(FEISHU_DOMAINS)
export type FeishuDomain = z.infer<typeof FeishuDomainSchema>

const QQ_CHANNEL_MODES = ['official', 'onebot'] as const
const QqChannelModeSchema = z.enum(QQ_CHANNEL_MODES)
export type QqChannelMode = z.infer<typeof QqChannelModeSchema>

const ASSISTANT_CHANNEL_BINDING_STATUSES = [
    'active',
    'expired',
    'error',
    'paused',
    'disconnected'
] as const
const AssistantChannelBindingStatusSchema = z.enum(ASSISTANT_CHANNEL_BINDING_STATUSES)
export type AssistantChannelBindingStatus = z.infer<typeof AssistantChannelBindingStatusSchema>

/**
 * Activation state for outbound delivery:
 * - `unactivated`: bot credentials are valid and connected, waiting for the user's
 *   first DM (or manual target user ID) to pin single-user ownership.
 * - `active`: target user ID is pinned; conversation and proactive alerts are ready.
 */
const ASSISTANT_CHANNEL_WINDOW_STATES = ['unactivated', 'active'] as const
const AssistantChannelWindowStateSchema = z.enum(ASSISTANT_CHANNEL_WINDOW_STATES)
type AssistantChannelWindowState = z.infer<typeof AssistantChannelWindowStateSchema>

export function computeAssistantChannelWindowState(targetUserId: string | null | undefined): AssistantChannelWindowState {
    return targetUserId && targetUserId.trim().length > 0 ? 'active' : 'unactivated'
}

const HH_MM_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/

const optionalTrimmedId = z.string().trim().max(200).optional()

const wsUrlSchema = z.string()
    .trim()
    .min(1, 'WebSocket URL is required')
    .max(512)
    .refine((value) => {
        try {
            const parsed = new URL(value)
            return parsed.protocol === 'ws:' || parsed.protocol === 'wss:'
        } catch {
            return false
        }
    }, 'Expected a ws:// or wss:// URL')

const BindFeishuChannelRequestSchema = z.object({
    workspaceUserId: z.string().min(1),
    platform: z.literal('feishu'),
    appId: z.string().trim().min(1, 'App ID is required').max(128),
    appSecret: z.string().trim().min(1, 'App Secret is required').max(256),
    domain: FeishuDomainSchema.default('feishu'),
    targetUserId: optionalTrimmedId
})

const BindQqOfficialChannelRequestSchema = z.object({
    workspaceUserId: z.string().min(1),
    platform: z.literal('qq'),
    mode: z.literal('official').default('official'),
    appId: z.string().trim().min(1, 'App ID is required').max(128),
    appSecret: z.string().trim().min(1, 'App Secret is required').max(256),
    sandbox: z.boolean().default(false),
    targetUserId: optionalTrimmedId
})

const BindQqOneBotChannelRequestSchema = z.object({
    workspaceUserId: z.string().min(1),
    platform: z.literal('qq'),
    mode: z.literal('onebot'),
    wsUrl: wsUrlSchema,
    accessToken: z.string().trim().max(256).optional(),
    targetUserId: optionalTrimmedId
})

const BindDingTalkChannelRequestSchema = z.object({
    workspaceUserId: z.string().min(1),
    platform: z.literal('dingtalk'),
    appId: z.string().trim().min(1, 'Client ID is required').max(128),
    appSecret: z.string().trim().min(1, 'Client Secret is required').max(256),
    targetUserId: optionalTrimmedId
})

export const BindAssistantChannelRequestSchema = z.union([
    BindFeishuChannelRequestSchema,
    BindQqOfficialChannelRequestSchema,
    BindQqOneBotChannelRequestSchema,
    BindDingTalkChannelRequestSchema
])
export type BindAssistantChannelRequest = z.infer<typeof BindAssistantChannelRequestSchema>

export const UpdateAssistantChannelConfigRequestSchema = z.object({
    workspaceUserId: z.string().min(1),
    platform: AssistantChannelPlatformSchema,
    alertsEnabled: z.boolean().optional(),
    alertTypes: z.array(AssistantChannelAlertTypeSchema).optional(),
    suppressWhenWebActive: z.boolean().optional(),
    quietHoursEnabled: z.boolean().optional(),
    quietHoursStart: z.string().regex(HH_MM_PATTERN, 'Expected HH:mm').optional(),
    quietHoursEnd: z.string().regex(HH_MM_PATTERN, 'Expected HH:mm').optional(),
    timeZone: z.string().trim().min(1).max(100).optional(),
    cooldownMinutes: z.number().int().min(1).max(1440).optional(),
    maxProactivePerDay: z.number().int().min(1).max(50).optional(),
    mutedUntil: z.number().int().nullable().optional()
})
export type UpdateAssistantChannelConfigRequest = z.infer<typeof UpdateAssistantChannelConfigRequestSchema>

export const AssistantChannelTestMessageRequestSchema = z.object({
    workspaceUserId: z.string().min(1),
    platform: AssistantChannelPlatformSchema
})

export type AssistantChannelTestMessageResponse = {
    ok: boolean
    messageId?: string
    error?: string
}

const AssistantChannelSafeMetaSchema = z.object({
    domain: FeishuDomainSchema.optional(),
    mode: QqChannelModeSchema.optional(),
    sandbox: z.boolean().optional(),
    wsUrlMasked: z.string().optional()
})
export type AssistantChannelSafeMeta = z.infer<typeof AssistantChannelSafeMetaSchema>

const AssistantChannelBindingSummarySchema = z.object({
    id: z.string(),
    namespace: z.string(),
    workspaceUserId: z.string(),
    platform: AssistantChannelPlatformSchema,
    status: AssistantChannelBindingStatusSchema,
    botIdMasked: z.string(),
    userIdMasked: z.string(),
    botName: z.string().nullable(),
    windowState: AssistantChannelWindowStateSchema,
    meta: AssistantChannelSafeMetaSchema,
    lastInboundAt: z.number().nullable(),
    lastOutboundAt: z.number().nullable(),
    proactiveTodayCount: z.number().int().min(0),
    pendingOfflineAlertsCount: z.number().int().min(0),
    lastError: z.string().nullable(),
    config: AssistantChannelReportConfigSchema,
    createdAt: z.number(),
    updatedAt: z.number()
})
export type AssistantChannelBindingSummary = z.infer<typeof AssistantChannelBindingSummarySchema>

export type AssistantChannelBindingsResponse = {
    bindings: AssistantChannelBindingSummary[]
}

export type AssistantChannelBindingResponse = {
    binding: AssistantChannelBindingSummary | null
}

export function maskWsUrl(rawUrl: string): string {
    try {
        const parsed = new URL(rawUrl)
        const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : ''
        return `${parsed.protocol}//${parsed.host}${path}`
    } catch {
        return 'ws://***'
    }
}
