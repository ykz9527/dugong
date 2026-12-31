import { z } from 'zod'
import { assistantRepoKey } from './assistant'
import type { WorkGraphEvent } from './workGraph'

/**
 * Unified dugong domain event protocol persisted in the `events` (work-graph) ledger.
 *
 * Every domain signal emitted by hub services carries a typed `event_type`,
 * structured `payload_json`, normalized `severity`, and ownership tags
 * (`user:<workspaceUserId>`, `repo:<normalizedRepo>`) so downstream consumers
 * (proactive personal assistant, command console, digests) share one contract.
 */

export const HUB_DOMAIN_EVENT_TYPES = [
    'task.review_ready',
    'task.blocked',
    'task.stalled',
    'task.ci_escalated',
    'task.pr_mergeable',
    'task.handoff_rejected',
    'task.correction_detected',
    'gardener.new_findings',
    'goal.needs_owner',
    'deploy.state_changed'
] as const

export type HubDomainEventType = (typeof HUB_DOMAIN_EVENT_TYPES)[number]
export const HubDomainEventTypeSchema = z.enum(HUB_DOMAIN_EVENT_TYPES)

export const HUB_DOMAIN_EVENT = {
    TASK_REVIEW_READY: 'task.review_ready',
    TASK_BLOCKED: 'task.blocked',
    TASK_STALLED: 'task.stalled',
    TASK_CI_ESCALATED: 'task.ci_escalated',
    TASK_PR_MERGEABLE: 'task.pr_mergeable',
    TASK_HANDOFF_REJECTED: 'task.handoff_rejected',
    TASK_CORRECTION_DETECTED: 'task.correction_detected',
    GARDENER_NEW_FINDINGS: 'gardener.new_findings',
    GOAL_NEEDS_OWNER: 'goal.needs_owner',
    DEPLOY_STATE_CHANGED: 'deploy.state_changed'
} as const satisfies Record<string, HubDomainEventType>

export const HUB_DOMAIN_EVENT_SEVERITIES = ['info', 'attention', 'urgent'] as const
export type HubDomainEventSeverity = (typeof HUB_DOMAIN_EVENT_SEVERITIES)[number]
export const HubDomainEventSeveritySchema = z.enum(HUB_DOMAIN_EVENT_SEVERITIES)

export const DEPLOY_EVENT_STATES = ['ready', 'done', 'failed', 'rolled_back'] as const
export type DeployEventState = (typeof DEPLOY_EVENT_STATES)[number]
export const DeployEventStateSchema = z.enum(DEPLOY_EVENT_STATES)

// ---- Structured payload schemas -------------------------------------------

export const TaskReviewReadyPayloadSchema = z.object({
    taskId: z.string().min(1),
    workdir: z.string().min(1),
    title: z.string().nullable().optional(),
    sessionId: z.string().nullable().optional(),
    hasOpenPull: z.boolean(),
    hasHandoff: z.boolean(),
    evidenceCount: z.number().int().nonnegative(),
    questionCount: z.number().int().nonnegative().optional(),
    prNumber: z.number().int().positive().nullable().optional(),
    prUrl: z.string().nullable().optional()
})
export type TaskReviewReadyPayload = z.infer<typeof TaskReviewReadyPayloadSchema>

export const TaskBlockedPayloadSchema = z.object({
    taskId: z.string().min(1),
    workdir: z.string().min(1),
    title: z.string().nullable().optional(),
    sessionId: z.string().nullable().optional(),
    lastRunStatus: z.string().nullable().optional(),
    error: z.string().nullable().optional(),
    quotaOrAuthUnavailable: z.boolean(),
    quotaOrAuthReason: z.string().nullable().optional()
})
export type TaskBlockedPayload = z.infer<typeof TaskBlockedPayloadSchema>

export const TaskStalledPayloadSchema = z.object({
    taskId: z.string().min(1),
    sessionId: z.string().min(1),
    workdir: z.string().min(1),
    title: z.string().nullable().optional(),
    runId: z.string().nullable().optional(),
    silentMinutes: z.number().int().nonnegative(),
    lastActivityAt: z.number().optional()
})
export type TaskStalledPayload = z.infer<typeof TaskStalledPayloadSchema>

export const TaskCiEscalatedPayloadSchema = z.object({
    taskId: z.string().min(1),
    workdir: z.string().min(1),
    title: z.string().nullable().optional(),
    sessionId: z.string().nullable().optional(),
    kind: z.enum(['ci', 'autoreview', 'unknown']).optional(),
    reason: z.string().min(1),
    prNumber: z.number().int().positive().nullable().optional(),
    prUrl: z.string().nullable().optional()
})
export type TaskCiEscalatedPayload = z.infer<typeof TaskCiEscalatedPayloadSchema>

export const TaskPrMergeablePayloadSchema = z.object({
    taskId: z.string().min(1),
    workdir: z.string().min(1),
    title: z.string().nullable().optional(),
    sessionId: z.string().nullable().optional(),
    prNumber: z.number().int().positive(),
    prUrl: z.string().min(1),
    repoName: z.string().min(1),
    headSha: z.string().nullable().optional(),
    baseBranch: z.string().nullable().optional()
})
export type TaskPrMergeablePayload = z.infer<typeof TaskPrMergeablePayloadSchema>

export const TaskHandoffRejectedPayloadSchema = z.object({
    taskId: z.string().min(1),
    workdir: z.string().min(1),
    title: z.string().nullable().optional(),
    sessionId: z.string().nullable().optional(),
    handoffId: z.string().nullable().optional(),
    handoffVersion: z.number().int().positive().nullable().optional(),
    reason: z.string().min(1),
    recentRepoCount: z.number().int().positive().optional()
})
export type TaskHandoffRejectedPayload = z.infer<typeof TaskHandoffRejectedPayloadSchema>

export const TaskCorrectionDetectedPayloadSchema = z.object({
    sessionId: z.string().min(1),
    workdir: z.string().min(1),
    taskId: z.string().nullable().optional(),
    summary: z.string().min(1),
    messageId: z.string().nullable().optional(),
    messageSeq: z.number().int().nullable().optional(),
    signals: z.array(z.string()).optional(),
    recentRepoCount: z.number().int().positive().optional(),
    target: z.enum(['lint', 'rule', 'skill', 'memory']).optional(),
    captureSource: z.enum(['chat_signal', 'auto_memory', 'manual_apply']).optional()
})
export type TaskCorrectionDetectedPayload = z.infer<typeof TaskCorrectionDetectedPayloadSchema>

export const GardenerNewFindingsPayloadSchema = z.object({
    configId: z.string().min(1),
    configName: z.string().nullable().optional(),
    reportId: z.string().nullable().optional(),
    workdir: z.string().min(1),
    newFindings: z.number().int().nonnegative(),
    totalFindings: z.number().int().nonnegative().optional(),
    guiRegressionCount: z.number().int().nonnegative(),
    summary: z.string().nullable().optional()
})
export type GardenerNewFindingsPayload = z.infer<typeof GardenerNewFindingsPayloadSchema>

export const GoalNeedsOwnerPayloadSchema = z.object({
    goalId: z.string().min(1),
    title: z.string().nullable().optional(),
    workdir: z.string().min(1),
    phase: z.string().min(1),
    askCount: z.number().int().nonnegative(),
    reason: z.string().min(1),
    status: z.string().nullable().optional()
})
export type GoalNeedsOwnerPayload = z.infer<typeof GoalNeedsOwnerPayloadSchema>

export const DeployStateChangedPayloadSchema = z.object({
    runId: z.string().min(1),
    status: DeployEventStateSchema,
    pulls: z.array(z.object({
        number: z.number().int().positive(),
        url: z.string().min(1),
        title: z.string().nullable().optional()
    })).default([]),
    scope: z.enum(['web', 'hub', 'cli']).nullable().optional(),
    error: z.string().nullable().optional(),
    commit: z.string().nullable().optional()
})
export type DeployStateChangedPayload = z.infer<typeof DeployStateChangedPayloadSchema>

export const HUB_DOMAIN_EVENT_PAYLOAD_SCHEMAS = {
    'task.review_ready': TaskReviewReadyPayloadSchema,
    'task.blocked': TaskBlockedPayloadSchema,
    'task.stalled': TaskStalledPayloadSchema,
    'task.ci_escalated': TaskCiEscalatedPayloadSchema,
    'task.pr_mergeable': TaskPrMergeablePayloadSchema,
    'task.handoff_rejected': TaskHandoffRejectedPayloadSchema,
    'task.correction_detected': TaskCorrectionDetectedPayloadSchema,
    'gardener.new_findings': GardenerNewFindingsPayloadSchema,
    'goal.needs_owner': GoalNeedsOwnerPayloadSchema,
    'deploy.state_changed': DeployStateChangedPayloadSchema
} as const

export type HubDomainEventPayloadByType = {
    'task.review_ready': TaskReviewReadyPayload
    'task.blocked': TaskBlockedPayload
    'task.stalled': TaskStalledPayload
    'task.ci_escalated': TaskCiEscalatedPayload
    'task.pr_mergeable': TaskPrMergeablePayload
    'task.handoff_rejected': TaskHandoffRejectedPayload
    'task.correction_detected': TaskCorrectionDetectedPayload
    'gardener.new_findings': GardenerNewFindingsPayload
    'goal.needs_owner': GoalNeedsOwnerPayload
    'deploy.state_changed': DeployStateChangedPayload
}

export type HubDomainEventPayload = HubDomainEventPayloadByType[HubDomainEventType]

const HUB_DOMAIN_EVENT_TYPE_SET = new Set<string>(HUB_DOMAIN_EVENT_TYPES)

export function isHubDomainEventType(value: string): value is HubDomainEventType {
    return HUB_DOMAIN_EVENT_TYPE_SET.has(value)
}

export function normalizeHubEventSeverity(value: string | null | undefined): HubDomainEventSeverity {
    if (value === 'urgent' || value === 'attention' || value === 'info') {
        return value
    }
    return 'info'
}

export function parseHubDomainEventPayload<T extends HubDomainEventType>(
    eventType: T,
    payload: unknown
): HubDomainEventPayloadByType[T] | null {
    const schema = HUB_DOMAIN_EVENT_PAYLOAD_SCHEMAS[eventType]
    const parsed = schema.safeParse(payload)
    return parsed.success ? (parsed.data as HubDomainEventPayloadByType[T]) : null
}

// ---- Frontend / assistant summary types -----------------------------------

export const HubDomainEventSummarySchema = z.object({
    id: z.string(),
    ts: z.number(),
    eventType: z.string(),
    severity: HubDomainEventSeveritySchema,
    summary: z.string(),
    sourceKind: z.string(),
    sourceRef: z.string(),
    relatedSessionId: z.string().nullable(),
    tags: z.array(z.string()),
    dedupeKey: z.string().nullable(),
    payload: z.unknown().nullable()
})
export type HubDomainEventSummary = z.infer<typeof HubDomainEventSummarySchema>

export type WorkGraphEventsResponse = {
    events: WorkGraphEvent[]
    summaries: HubDomainEventSummary[]
}

export function toHubDomainEventSummary(event: WorkGraphEvent): HubDomainEventSummary {
    return {
        id: event.id,
        ts: event.ts,
        eventType: event.eventType,
        severity: normalizeHubEventSeverity(event.severity),
        summary: event.summary ?? event.eventType,
        sourceKind: event.sourceKind,
        sourceRef: event.sourceRef,
        relatedSessionId: event.relatedSessionId,
        tags: event.tags,
        dedupeKey: event.dedupeKey,
        payload: event.payloadJson
    }
}

export type HubUserEventDigest = {
    namespace: string
    workspaceUserId: string
    sinceTs: number
    generatedAt: number
    totalEvents: number
    countsByType: Record<string, number>
    countsBySeverity: Record<HubDomainEventSeverity, number>
    mergeablePrs: Array<{
        eventId: string
        ts: number
        taskId: string
        workdir: string
        title: string | null
        prNumber: number
        prUrl: string
        repoName: string
    }>
    stalledTasks: Array<{
        eventId: string
        ts: number
        taskId: string
        sessionId: string
        workdir: string
        title: string | null
        silentMinutes: number
    }>
    blockedTasks: Array<{
        eventId: string
        ts: number
        taskId: string
        workdir: string
        title: string | null
        sessionId: string | null
        quotaOrAuthUnavailable: boolean
        error: string | null
    }>
    quotaBlockedTasks: Array<{
        eventId: string
        ts: number
        taskId: string
        workdir: string
        title: string | null
        sessionId: string | null
        error: string | null
    }>
    escalatedTasks: Array<{
        eventId: string
        ts: number
        taskId: string
        workdir: string
        title: string | null
        reason: string
        prNumber: number | null
        prUrl: string | null
    }>
    correctionClusters: Array<{
        repo: string
        rejectionCount: number
        correctionCount: number
        totalCount: number
        distinctTaskCount: number
        latestTs: number
        recentSummaries: string[]
    }>
    gardenerFindings: Array<{
        eventId: string
        ts: number
        configId: string
        configName: string | null
        workdir: string
        newFindings: number
        guiRegressionCount: number
        summary: string
    }>
    goalsNeedingOwner: Array<{
        eventId: string
        ts: number
        goalId: string
        title: string | null
        workdir: string
        phase: string
        askCount: number
        reason: string
    }>
    deployChanges: Array<{
        eventId: string
        ts: number
        runId: string
        status: DeployEventState
        summary: string
        error: string | null
    }>
    recentEvents: HubDomainEventSummary[]
}

// ---- Shared provider quota / auth detection -------------------------------

export const PROVIDER_QUOTA_OR_AUTH_PATTERNS: readonly RegExp[] = [
    /\byou(?:'ve| have)\s+hit\s+your\b[\s\S]{0,60}\blimit\b/i,
    /\busage\s+limit\s+(?:reached|exceeded)\b/i,
    /\b(?:weekly|daily|hourly|session)\s+limit\b[\s\S]{0,60}\b(?:resets?|reached|exceeded)\b/i,
    /\b(?:rate[_ ]?limit(?:ed)?\s+(?:exceeded|reached|hit|error)|hit\s+(?:the\s+|a\s+)?rate[_ ]?limit|too\s+many\s+requests|(?:http|status|error|code)\s*[:=]?\s*429\b|429\s+(?:too\s+many\s+requests|rate[_ ]?limit|resource[_ ]?exhausted)|quota\s+(?:exceeded|exhausted|reached|limit)|insufficient_quota|resource_exhausted|credit\s+balance\s+is\s+too\s+low|overloaded_error)\b/i,
    /\b(?:not\s+logged\s+in|please\s+(?:log\s?in|sign\s?in)|sign[- ]?in\s+failed|login\s+(?:failed|required|expired)|authentication\s+failed|invalid\s+api\s+key|oauth\s+token\s+(?:expired|invalid|not\s+found)|token\s+expired|unauthorized\s*\(?(?:401|http\s*401)\)?|http\s*401\b)\b/i,
    /(?:额度|配额)(?:已用完|不足|耗尽|超限)|登录(?:已失效|过期|失败)|认证失败|请重新登录/
]

export type QuotaOrAuthDetectionResult = {
    matched: boolean
    reason: string | null
}

/**
 * Detect provider quota exhaustion, rate limiting (429), or login/auth failures
 * in error messages or short agent replies.
 */
export function detectQuotaOrAuthUnavailable(
    text: string | null | undefined,
    options?: { maxChars?: number }
): QuotaOrAuthDetectionResult {
    if (!text) return { matched: false, reason: null }
    const trimmed = text.trim()
    if (!trimmed) return { matched: false, reason: null }
    const maxChars = options?.maxChars ?? 2_000
    if (trimmed.length > maxChars) return { matched: false, reason: null }
    for (const pattern of PROVIDER_QUOTA_OR_AUTH_PATTERNS) {
        if (pattern.test(trimmed)) {
            const firstLine = trimmed.split(/\r?\n/)[0]?.trim() ?? trimmed
            return { matched: true, reason: firstLine.slice(0, 200) }
        }
    }
    return { matched: false, reason: null }
}

export function isQuotaOrAuthUnavailableText(
    text: string | null | undefined,
    options?: { maxChars?: number }
): boolean {
    return detectQuotaOrAuthUnavailable(text, options).matched
}

// ---- Shared correction / durable convention signal detection --------------

const CORRECTION_SIGNAL_RULES: ReadonlyArray<{ id: string; pattern: RegExp }> = [
    {
        id: 'zh_durable_convention',
        pattern: /(?:以后|今后|下次|记住|切记)(?:都|请|要|别|不要|统一|一律|务必|必须|改用)/
    },
    {
        id: 'zh_forbid_repeat',
        pattern: /(?:不要再|别再|千万别再|千万别|禁止再|严禁|不能再|以后别|下次别)/
    },
    {
        id: 'zh_persist_rule',
        pattern: /(?:记住|记下来|写进|写入|加到|补充到)\s*(?:规则|规范|记忆|AGENTS\.md|skill|lint|约定|习惯)/i
    },
    {
        id: 'zh_direct_correction',
        pattern: /(?:这不是我要的|你搞错了|方向错了|改错了|理解错了|不应该这样|不要这么做|别这么写|一律用|统一用)/
    },
    {
        id: 'en_durable_convention',
        pattern: /\b(?:from now on|next time|going forward|always remember|remember to|please always|please never|must always)\b/i
    },
    {
        id: 'en_forbid_repeat',
        pattern: /\b(?:never use|do not use|don't use|stop using|always use)\b/i
    },
    {
        id: 'en_persist_rule',
        pattern: /\b(?:add (?:this )?to (?:agents\.md|rules|memory|lint)|make this a rule|wrong approach|that's not what i asked)\b/i
    }
]

const MIN_CORRECTION_CHARS = 6
const MAX_CORRECTION_CHARS = 2_000

export type CorrectionSignalDetectionResult = {
    matched: boolean
    signals: string[]
    summary: string
}

/**
 * Lightweight deterministic detector for user correction or long-term convention
 * messages in a session. Intended to surface candidate corrections into the
 * domain event ledger for downstream cross-task clustering and learning.
 */
export function detectCorrectionSignal(text: string | null | undefined): CorrectionSignalDetectionResult {
    if (!text) return { matched: false, signals: [], summary: '' }
    const collapsed = text.replace(/\s+/g, ' ').trim()
    if (collapsed.length < MIN_CORRECTION_CHARS || collapsed.length > MAX_CORRECTION_CHARS) {
        return { matched: false, signals: [], summary: '' }
    }
    const signals: string[] = []
    for (const rule of CORRECTION_SIGNAL_RULES) {
        if (rule.pattern.test(collapsed)) {
            signals.push(rule.id)
        }
    }
    if (signals.length === 0) {
        return { matched: false, signals: [], summary: '' }
    }
    const summary = collapsed.length > 240 ? `${collapsed.slice(0, 239).trimEnd()}…` : collapsed
    return { matched: true, signals, summary }
}

/** Derive a concise `owner/repo` or directory basename for event payloads. */
export function extractRepoNameFromPullOrWorkdir(
    pullUrl?: string | null,
    workdir?: string | null
): string {
    if (pullUrl) {
        try {
            const parsed = new URL(pullUrl)
            const segments = parsed.pathname.split('/').filter(Boolean)
            const pullIdx = segments.indexOf('pull')
            if (pullIdx >= 2) {
                return `${segments[pullIdx - 2]}/${segments[pullIdx - 1]}`
            }
        } catch {
            // Fall through to workdir basename.
        }
    }
    if (workdir) {
        const normalized = assistantRepoKey(workdir)
        const parts = normalized.split('/').filter(Boolean)
        return parts.at(-1) ?? normalized
    }
    return 'unknown'
}
