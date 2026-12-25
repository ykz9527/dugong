import { z } from 'zod'

/**
 * Weixin iLink personal-assistant channel contract shared across hub, cli and web.
 *
 * Sensitive credentials (`botToken`, `contextToken`) stay strictly on the hub
 * inside SQLite and never appear in any public schema here.
 */

export const WEIXIN_ALERT_TYPES = ['blocked', 'permission', 'question', 'review', 'quota'] as const
export const WeixinAlertTypeSchema = z.enum(WEIXIN_ALERT_TYPES)
export type WeixinAlertType = z.infer<typeof WeixinAlertTypeSchema>

export const DEFAULT_WEIXIN_ALERT_TYPES: readonly WeixinAlertType[] = [
    'blocked',
    'permission',
    'question',
    'quota'
]

export const WEIXIN_CONTEXT_WINDOW_MS = 24 * 60 * 60 * 1000

const HH_MM_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/

export const WeixinReportConfigSchema = z.object({
    alertsEnabled: z.boolean().default(true),
    alertTypes: z.array(WeixinAlertTypeSchema).default([...DEFAULT_WEIXIN_ALERT_TYPES]),
    suppressWhenWebActive: z.boolean().default(true),
    quietHoursEnabled: z.boolean().default(true),
    quietHoursStart: z.string().regex(HH_MM_PATTERN, 'Expected HH:mm').default('23:00'),
    quietHoursEnd: z.string().regex(HH_MM_PATTERN, 'Expected HH:mm').default('08:00'),
    timeZone: z.string().trim().min(1).max(100).default('Asia/Shanghai'),
    cooldownMinutes: z.number().int().min(1).max(1440).default(15),
    maxProactivePerDay: z.number().int().min(1).max(50).default(8),
    mutedUntil: z.number().int().nullable().default(null)
})
export type WeixinReportConfig = z.infer<typeof WeixinReportConfigSchema>

export function defaultWeixinReportConfig(): WeixinReportConfig {
    return WeixinReportConfigSchema.parse({})
}

export function normalizeWeixinReportConfig(raw: unknown): WeixinReportConfig {
    const parsed = WeixinReportConfigSchema.safeParse(raw ?? {})
    if (parsed.success) {
        const uniqueAlerts = Array.from(new Set(parsed.data.alertTypes))
        return { ...parsed.data, alertTypes: uniqueAlerts }
    }
    return defaultWeixinReportConfig()
}

export const UpdateWeixinConfigRequestSchema = z.object({
    workspaceUserId: z.string().min(1),
    alertsEnabled: z.boolean().optional(),
    alertTypes: z.array(WeixinAlertTypeSchema).optional(),
    suppressWhenWebActive: z.boolean().optional(),
    quietHoursEnabled: z.boolean().optional(),
    quietHoursStart: z.string().regex(HH_MM_PATTERN, 'Expected HH:mm').optional(),
    quietHoursEnd: z.string().regex(HH_MM_PATTERN, 'Expected HH:mm').optional(),
    timeZone: z.string().trim().min(1).max(100).optional(),
    cooldownMinutes: z.number().int().min(1).max(1440).optional(),
    maxProactivePerDay: z.number().int().min(1).max(50).optional(),
    mutedUntil: z.number().int().nullable().optional()
})
export type UpdateWeixinConfigRequest = z.infer<typeof UpdateWeixinConfigRequestSchema>

export const WEIXIN_BINDING_STATUSES = ['active', 'expired', 'paused', 'disconnected'] as const
export const WeixinBindingStatusSchema = z.enum(WEIXIN_BINDING_STATUSES)
export type WeixinBindingStatus = z.infer<typeof WeixinBindingStatusSchema>

/**
 * Proactive push window state governed by Weixin iLink's `context_token` rule:
 * - `unactivated`: QR login succeeded, waiting for the user's first Weixin message
 * - `active`: a context token was received within the last 24 hours
 * - `stale`: over 24 hours since last inbound message; proactive sends may be rejected
 */
export const WEIXIN_WINDOW_STATES = ['unactivated', 'active', 'stale'] as const
export const WeixinWindowStateSchema = z.enum(WEIXIN_WINDOW_STATES)
export type WeixinWindowState = z.infer<typeof WeixinWindowStateSchema>

export function computeWeixinWindowState(contextTokenAt: number | null, now = Date.now()): WeixinWindowState {
    if (!contextTokenAt || contextTokenAt <= 0) return 'unactivated'
    return now - contextTokenAt < WEIXIN_CONTEXT_WINDOW_MS ? 'active' : 'stale'
}

export function maskWeixinIdentifier(raw: string): string {
    const trimmed = raw.trim()
    if (!trimmed) return '***'
    const atIndex = trimmed.indexOf('@')
    const local = atIndex >= 0 ? trimmed.slice(0, atIndex) : trimmed
    const suffix = atIndex >= 0 ? trimmed.slice(atIndex) : ''
    const tail = local.length > 4 ? local.slice(-4) : local
    return `***${tail}${suffix}`
}

export const WeixinBindingSummarySchema = z.object({
    id: z.string(),
    namespace: z.string(),
    workspaceUserId: z.string(),
    status: WeixinBindingStatusSchema,
    botIdMasked: z.string(),
    userIdMasked: z.string(),
    windowState: WeixinWindowStateSchema,
    lastInboundAt: z.number().nullable(),
    lastOutboundAt: z.number().nullable(),
    contextTokenAt: z.number().nullable(),
    proactiveTodayCount: z.number().int().min(0),
    pendingOfflineAlertsCount: z.number().int().min(0),
    lastError: z.string().nullable(),
    config: WeixinReportConfigSchema,
    createdAt: z.number(),
    updatedAt: z.number()
})
export type WeixinBindingSummary = z.infer<typeof WeixinBindingSummarySchema>

export type WeixinBindingResponse = {
    binding: WeixinBindingSummary | null
}

export const WEIXIN_QR_LOGIN_STATES = [
    'wait',
    'scaned',
    'need_verifycode',
    'confirmed',
    'already_connected',
    'expired',
    'failed'
] as const
export const WeixinQrLoginStateSchema = z.enum(WEIXIN_QR_LOGIN_STATES)
export type WeixinQrLoginState = z.infer<typeof WeixinQrLoginStateSchema>

export const WeixinLoginStartRequestSchema = z.object({
    workspaceUserId: z.string().min(1),
    force: z.boolean().optional()
})
export type WeixinLoginStartRequest = z.infer<typeof WeixinLoginStartRequestSchema>

export type WeixinLoginStartResponse = {
    sessionKey: string
    qrcodeUrl: string
    qrcodeTerminal?: string
    status: WeixinQrLoginState
    message: string
}

export type WeixinLoginStatusResponse = {
    sessionKey: string
    status: WeixinQrLoginState
    message: string
    qrcodeUrl?: string
    qrcodeTerminal?: string
    binding?: WeixinBindingSummary | null
}

export const WeixinLoginVerifyRequestSchema = z.object({
    workspaceUserId: z.string().min(1),
    sessionKey: z.string().min(1),
    verifyCode: z.string().trim().min(1).max(32)
})
export type WeixinLoginVerifyRequest = z.infer<typeof WeixinLoginVerifyRequestSchema>

export const WeixinTestMessageRequestSchema = z.object({
    workspaceUserId: z.string().min(1)
})
export type WeixinTestMessageRequest = z.infer<typeof WeixinTestMessageRequestSchema>

export type WeixinTestMessageResponse = {
    ok: boolean
    messageId?: string
    error?: string
}
