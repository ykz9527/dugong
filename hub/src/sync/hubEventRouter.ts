import { createHash } from 'node:crypto'
import {
    assistantRepoKey,
    assistantSystemNoticeKind,
    DEPLOY_EVENT_STATES,
    detectCorrectionSignal,
    detectQuotaOrAuthUnavailable,
    extractAssistantPlainText,
    extractRepoNameFromPullOrWorkdir,
    formatTaskErrorText,
    GOAL_EVENT_MARKER,
    GOAL_KICKOFF_MARKER,
    HUB_DOMAIN_EVENT,
    HUB_DOMAIN_EVENT_PAYLOAD_SCHEMAS,
    isObject,
    isOwnedByWorkspaceUser,
    normalizeHubEventSeverity,
    parseHubDomainEventPayload,
    taskGoalPhase,
    taskGoalWantsOwner,
    toHubDomainEventSummary,
    unwrapRoleWrappedRecordEnvelope,
    WORK_GRAPH_MAX_SUMMARY,
    WORK_GRAPH_MAX_TAGS,
    type DeployEventState,
    type GardenerConfig,
    type GardenerReport,
    type HubDomainEventPayloadByType,
    type HubDomainEventSeverity,
    type HubDomainEventType,
    type HubUserEventDigest,
    type Session,
    type SyncEvent,
    type WorkGraphArtifactRef,
    type WorkGraphEvent,
    type WorkGraphEventCreate
} from '@hapi/protocol'
import { GIT_HOST_OWNER_NAMESPACE } from '../gitHost'
import type { Store, StoredSession, StoredTask, StoredTaskGoal } from '../store'
import type { StoredDeployRun } from '../store/deployRunStore'
import { readStoredPull } from './taskReview'

/**
 * Unified domain event router for dugong (`events` work-graph ledger).
 *
 * Bridges scattered hub lifecycle callbacks (task moves, PR/CI escalation,
 * handoff rejection, session corrections, gardener findings, goal owner asks,
 * deploy transitions, and silent-stall watchdog scans) into one normalized,
 * deduplicated, member-tagged event stream with both real-time listeners and
 * per-user debounced batch consumers.
 */

export const HUB_EVENT_ROUTER_SERVICE_ID = 'hub-event-router'
export const DEFAULT_STALL_THRESHOLD_MINUTES = 30
export const DEFAULT_WATCHDOG_INTERVAL_MS = 60_000
export const DEFAULT_EVENT_COOLDOWN_MS = 5 * 60_000
export const DEFAULT_EVENT_TTL_MS = 14 * 24 * 60 * 60_000
export const DEFAULT_DIGEST_WINDOW_MS = 24 * 60 * 60_000

const MAX_TAG_LENGTH = 256
const USER_TAG_PREFIX = 'user:'
const REPO_TAG_PREFIX = 'repo:'
const AGENT_QUOTA_BANNER_MAX_CHARS = 600
const REVIEW_READY_COOLDOWN_MS = 30 * 60_000
const BLOCKED_COOLDOWN_MS = 15 * 60_000
const QUOTA_REPLY_COOLDOWN_MS = 30 * 60_000
const CI_ESCALATED_COOLDOWN_MS = 60 * 60_000
const PR_MERGEABLE_COOLDOWN_MS = 6 * 60 * 60_000
const CORRECTION_COOLDOWN_MS = 10 * 60_000
const GOAL_NEEDS_OWNER_COOLDOWN_MS = 30 * 60_000
const DEPLOY_STATE_COOLDOWN_MS = 10 * 60_000

export function readStallThresholdMs(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.DUGONG_STALL_THRESHOLD_MINUTES
    const parsed = raw !== undefined ? Number(raw) : Number.NaN
    const minutes = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_STALL_THRESHOLD_MINUTES
    return Math.round(minutes * 60_000)
}

export type HubEventRouterDeps = {
    store: Store
    getOwnerUserId: () => string | number
    getSession?: (sessionId: string) => Session | undefined
    isTaskAutoReviewing?: (taskId: string) => boolean
    dryRunMode?: boolean
    stallThresholdMs?: number
    watchdogIntervalMs?: number
    defaultCooldownMs?: number
    defaultTtlMs?: number
    now?: () => number
    log?: (message: string) => void
}

export type HubEventEmitInput<T extends HubDomainEventType = HubDomainEventType> = {
    namespace: string
    eventType: T
    sourceKind: string
    sourceRef: string
    summary: string
    payload: HubDomainEventPayloadByType[T]
    severity?: HubDomainEventSeverity
    workdir?: string | null
    worktreePath?: string | null
    workspaceUserId?: string | null
    workspaceUserIds?: readonly string[]
    relatedSessionId?: string | null
    relatedEventId?: string | null
    artifactRefs?: WorkGraphArtifactRef[]
    tags?: readonly string[]
    dedupeKey?: string | null
    /** Window dedupe in ms; 0 disables window dedupe; Infinity dedupes forever across ledger history. */
    cooldownMs?: number
    idempotencyKey?: string | null
    /** Explicit null disables expiration; omitted uses router default TTL. */
    ttlMs?: number | null
    provenance?: string
    ts?: number
}

export type HubEventEmitResult = {
    event: WorkGraphEvent | null
    inserted: boolean
    deduped: boolean
}

export type HubEventListener = (event: WorkGraphEvent) => void

export type UserBatchSubscriptionOptions = {
    debounceMs: number
    maxBatchSize?: number
    filter?: (event: WorkGraphEvent) => boolean
}

export type UserBatchHandler = (
    workspaceUserId: string,
    namespace: string,
    events: WorkGraphEvent[]
) => Promise<void> | void

export type HubUserEventDigestOptions = {
    sinceTs?: number
    windowMs?: number
    limit?: number
    now?: number
}

type BatchBucket = {
    namespace: string
    workspaceUserId: string
    pending: WorkGraphEvent[]
    timer: ReturnType<typeof setTimeout> | null
    inFlight: boolean
    flushDue: boolean
}

type UserBatchSubscription = {
    id: number
    options: UserBatchSubscriptionOptions
    handler: UserBatchHandler
    buckets: Map<string, BatchBucket>
    disposed: boolean
}

function clampText(text: string, maxChars: number): string {
    const trimmed = text.trim()
    if (trimmed.length <= maxChars) return trimmed
    return `${trimmed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function shortDigest(text: string): string {
    return createHash('sha256').update(text).digest('hex').slice(0, 12)
}

function isDeployEventState(status: string): status is DeployEventState {
    return (DEPLOY_EVENT_STATES as readonly string[]).includes(status)
}

function defaultSeverityFor<T extends HubDomainEventType>(
    eventType: T,
    payload: HubDomainEventPayloadByType[T]
): HubDomainEventSeverity {
    switch (eventType) {
        case HUB_DOMAIN_EVENT.TASK_BLOCKED:
            return (payload as HubDomainEventPayloadByType['task.blocked']).quotaOrAuthUnavailable
                ? 'urgent'
                : 'attention'
        case HUB_DOMAIN_EVENT.TASK_CI_ESCALATED:
            return 'urgent'
        case HUB_DOMAIN_EVENT.TASK_STALLED:
        case HUB_DOMAIN_EVENT.TASK_HANDOFF_REJECTED:
        case HUB_DOMAIN_EVENT.GOAL_NEEDS_OWNER:
            return 'attention'
        case HUB_DOMAIN_EVENT.GARDENER_NEW_FINDINGS:
            return (payload as HubDomainEventPayloadByType['gardener.new_findings']).guiRegressionCount > 0
                ? 'urgent'
                : 'attention'
        case HUB_DOMAIN_EVENT.DEPLOY_STATE_CHANGED: {
            const status = (payload as HubDomainEventPayloadByType['deploy.state_changed']).status
            if (status === 'failed' || status === 'rolled_back') return 'urgent'
            if (status === 'ready') return 'attention'
            return 'info'
        }
        case HUB_DOMAIN_EVENT.TASK_REVIEW_READY:
        case HUB_DOMAIN_EVENT.TASK_PR_MERGEABLE:
        case HUB_DOMAIN_EVENT.TASK_CORRECTION_DETECTED:
            return 'info'
    }
}

function readSessionMetadataPaths(metadata: unknown): string[] {
    if (!isObject(metadata)) return []
    const worktree = isObject(metadata.worktree) ? metadata.worktree : null
    return [metadata.path, worktree?.basePath, worktree?.worktreePath]
        .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
}

function readAssistantWorkspaceUserId(metadata: unknown): string | null {
    if (!isObject(metadata)) return null
    if (metadata.role !== 'assistant') return null
    return typeof metadata.workspaceUserId === 'string' && metadata.workspaceUserId.trim().length > 0
        ? metadata.workspaceUserId.trim()
        : null
}

function hasPendingRequestsInAgentState(agentState: unknown): boolean {
    if (!isObject(agentState)) return false
    if (!isObject(agentState.requests)) return false
    return Object.keys(agentState.requests).length > 0
}

function extractTextFromContentField(value: unknown): string | null {
    if (typeof value === 'string') {
        const trimmed = value.trim()
        return trimmed.length > 0 ? trimmed : null
    }
    if (Array.isArray(value)) {
        const parts: string[] = []
        for (const block of value) {
            if (isObject(block) && block.type === 'text' && typeof block.text === 'string') {
                parts.push(block.text)
            }
        }
        const joined = parts.join('\n').trim()
        return joined.length > 0 ? joined : null
    }
    if (isObject(value) && value.type === 'text' && typeof value.text === 'string') {
        const trimmed = value.text.trim()
        return trimmed.length > 0 ? trimmed : null
    }
    return null
}

/**
 * Extract human-authored text from an inbound message envelope, ignoring
 * automation prompts, transcript echoes, handoff rejection injections, and
 * internal hub system notices.
 */
function extractHumanUserMessageText(content: unknown): string | null {
    const record = unwrapRoleWrappedRecordEnvelope(content)
    if (!record) return null

    if (record.role === 'user') {
        const meta = isObject(record.meta) ? record.meta : null
        if (meta?.sentFrom === 'automation') return null
        if (meta?.isTranscriptEcho === true) return null
        if (meta?.handoffAction === 'reject') return null
        const text = extractTextFromContentField(record.content)
        if (!text) return null
        if (assistantSystemNoticeKind(text) !== null) return null
        if (text.startsWith(GOAL_EVENT_MARKER) || text.startsWith(GOAL_KICKOFF_MARKER)) return null
        if (text.startsWith('验收打回（')) return null
        return text
    }

    if (record.role === 'agent' && isObject(record.content) && record.content.type === 'output') {
        const data = isObject(record.content.data) ? record.content.data : null
        if (!data || data.type !== 'user') return null
        if (data.isMeta === true || data.isCompactSummary === true || data.isSidechain === true) return null
        const message = isObject(data.message) ? data.message : null
        const blocks = Array.isArray(message?.content) ? message.content : null
        if (blocks && blocks.some((item) => isObject(item) && item.type === 'tool_result')) return null
        const text = extractTextFromContentField(message?.content)
        if (!text) return null
        if (assistantSystemNoticeKind(text) !== null) return null
        if (text.startsWith(GOAL_EVENT_MARKER) || text.startsWith(GOAL_KICKOFF_MARKER)) return null
        if (text.startsWith('验收打回（')) return null
        return text
    }

    return null
}

function extractAgentReplyText(content: unknown): string | null {
    const record = unwrapRoleWrappedRecordEnvelope(content)
    const inner = record ? record.content : content
    if (record?.role === 'user') return null
    if (isObject(inner) && inner.type === 'output') {
        const data = isObject(inner.data) ? inner.data : null
        if (data?.type === 'user') return null
        if (data?.type === 'result' && typeof data.result === 'string' && data.result.trim()) {
            return data.result
        }
    }
    const plain = extractAssistantPlainText(inner) ?? extractAssistantPlainText(content)
    if (plain) return plain
    if (isObject(inner)) {
        if (inner.type === 'text' && typeof inner.text === 'string' && inner.text.trim()) {
            return inner.text
        }
        if (inner.type === 'event' && isObject(inner.data)) {
            const msg = typeof inner.data.message === 'string'
                ? inner.data.message
                : typeof inner.data.error === 'string'
                    ? inner.data.error
                    : null
            if (msg && msg.trim()) return msg
        }
    }
    return null
}

function extractUserIdsFromTags(tags: readonly string[]): string[] {
    const ids: string[] = []
    for (const tag of tags) {
        if (tag.startsWith(USER_TAG_PREFIX) && tag.length > USER_TAG_PREFIX.length) {
            ids.push(tag.slice(USER_TAG_PREFIX.length))
        }
    }
    return ids
}

function extractRepoFromTags(tags: readonly string[]): string | null {
    for (const tag of tags) {
        if (tag.startsWith(REPO_TAG_PREFIX) && tag.length > REPO_TAG_PREFIX.length) {
            return tag.slice(REPO_TAG_PREFIX.length)
        }
    }
    return null
}

export class HubEventRouter {
    private readonly deps: HubEventRouterDeps
    private readonly stallThresholdMs: number
    private readonly watchdogIntervalMs: number
    private readonly defaultCooldownMs: number
    private readonly defaultTtlMs: number
    private readonly listeners = new Set<HubEventListener>()
    private readonly batchSubscriptions = new Map<number, UserBatchSubscription>()
    private nextSubscriptionId = 1
    private watchdogTimer: ReturnType<typeof setInterval> | null = null

    constructor(deps: HubEventRouterDeps) {
        this.deps = deps
        this.stallThresholdMs = deps.stallThresholdMs ?? readStallThresholdMs()
        this.watchdogIntervalMs = deps.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS
        this.defaultCooldownMs = deps.defaultCooldownMs ?? DEFAULT_EVENT_COOLDOWN_MS
        this.defaultTtlMs = deps.defaultTtlMs ?? DEFAULT_EVENT_TTL_MS
    }

    private now(): number {
        return this.deps.now?.() ?? Date.now()
    }

    private log(message: string): void {
        (this.deps.log ?? console.warn)(`[HubEventRouter] ${message}`)
    }

    /** Start periodic stall watchdog (skipped in dry-run mode). */
    start(): void {
        if (this.deps.dryRunMode || this.watchdogTimer) return
        this.watchdogTimer = setInterval(() => {
            try {
                this.scanStalledTasks()
            } catch (error) {
                this.log(`stall watchdog scan failed: ${error instanceof Error ? error.message : String(error)}`)
            }
        }, this.watchdogIntervalMs)
        this.watchdogTimer.unref?.()
    }

    /** Stop watchdog and cancel all pending debounced batch timers. */
    stop(): void {
        if (this.watchdogTimer) {
            clearInterval(this.watchdogTimer)
            this.watchdogTimer = null
        }
        for (const sub of this.batchSubscriptions.values()) {
            sub.disposed = true
            for (const bucket of sub.buckets.values()) {
                if (bucket.timer) {
                    clearTimeout(bucket.timer)
                    bucket.timer = null
                }
                bucket.pending.length = 0
            }
            sub.buckets.clear()
        }
        this.batchSubscriptions.clear()
        this.listeners.clear()
    }

    /** Real-time single-event subscriber. Returns an unsubscribe handle. */
    subscribe(listener: HubEventListener): () => void {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    /**
     * Subscribe to burst-coalesced events grouped by `(namespace, workspaceUserId)`.
     * Enforces per-user concurrency mutex and isolates handler exceptions.
     */
    subscribeUserBatch(
        options: UserBatchSubscriptionOptions,
        handler: UserBatchHandler
    ): () => void {
        const id = this.nextSubscriptionId++
        const sub: UserBatchSubscription = {
            id,
            options,
            handler,
            buckets: new Map(),
            disposed: false
        }
        this.batchSubscriptions.set(id, sub)
        return () => {
            sub.disposed = true
            for (const bucket of sub.buckets.values()) {
                if (bucket.timer) {
                    clearTimeout(bucket.timer)
                    bucket.timer = null
                }
                bucket.pending.length = 0
            }
            sub.buckets.clear()
            this.batchSubscriptions.delete(id)
        }
    }

    /** Emit a normalized domain event into the work-graph ledger and dispatch to subscribers. */
    emit<T extends HubDomainEventType>(input: HubEventEmitInput<T>): HubEventEmitResult {
        const now = input.ts ?? this.now()
        const dedupeKey = input.dedupeKey?.trim() || undefined
        const cooldownMs = input.cooldownMs ?? this.defaultCooldownMs

        if (dedupeKey && cooldownMs > 0) {
            const sinceTs = Number.isFinite(cooldownMs) ? now - cooldownMs : 0
            if (this.deps.store.workGraph.hasRecentDedupeKey(input.namespace, dedupeKey, sinceTs)) {
                return { event: null, inserted: false, deduped: true }
            }
        }

        const payloadSchema = HUB_DOMAIN_EVENT_PAYLOAD_SCHEMAS[input.eventType]
        const parsedPayload = payloadSchema.safeParse(input.payload)
        if (!parsedPayload.success) {
            throw new Error(
                `Invalid payload for ${input.eventType}: ${parsedPayload.error.issues[0]?.message ?? 'validation failed'}`
            )
        }

        const tags = this.buildTags(input)
        const severity = input.severity ?? defaultSeverityFor(input.eventType, input.payload)
        const rawOwner = String(this.deps.getOwnerUserId() ?? '').trim()
        const ownerUserId = rawOwner.length > 0 ? rawOwner : '1'
        const expiresAt = input.ttlMs === null
            ? undefined
            : now + (input.ttlMs ?? this.defaultTtlMs)

        const createInput: WorkGraphEventCreate = {
            source_kind: input.sourceKind,
            source_ref: input.sourceRef,
            event_type: input.eventType,
            summary: clampText(input.summary, WORK_GRAPH_MAX_SUMMARY),
            payload_json: parsedPayload.data,
            ...(input.artifactRefs && input.artifactRefs.length > 0 ? { artifact_refs: input.artifactRefs } : {}),
            tags,
            ...(input.relatedSessionId ? { related_session_id: input.relatedSessionId } : {}),
            ...(input.relatedEventId ? { related_event_id: input.relatedEventId } : {}),
            provenance: input.provenance ?? HUB_EVENT_ROUTER_SERVICE_ID,
            ...(input.idempotencyKey ? { idempotency_key: input.idempotencyKey } : {}),
            ...(dedupeKey ? { dedupe_key: dedupeKey } : {}),
            severity,
            ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
            principal: {
                kind: 'service',
                id: HUB_EVENT_ROUTER_SERVICE_ID,
                on_behalf_of: ownerUserId
            }
        }

        const result = this.deps.store.workGraph.insertEvent(input.namespace, createInput, { ts: now })
        if (result.inserted) {
            this.dispatchEvent(result.event)
        }
        return {
            event: result.event,
            inserted: result.inserted,
            deduped: !result.inserted
        }
    }

    /**
     * Scan all unarchived `running` tasks and emit a single `task.stalled` event
     * per `(taskId, runId)` when silent beyond `stallThresholdMs` and not waiting
     * on pending approvals or user confirmations.
     */
    scanStalledTasks(now = this.now()): WorkGraphEvent[] {
        const emitted: WorkGraphEvent[] = []
        const runningTasks = this.deps.store.tasks.listRunningTasks()

        for (const task of runningTasks) {
            try {
                const activeRun = this.deps.store.tasks.getActiveRun(task.id)
                const sessionId = task.currentSessionId ?? activeRun?.sessionId ?? null
                if (!sessionId) continue

                const liveSession = this.deps.getSession?.(sessionId)
                const storedSession = this.deps.store.sessions.getSession(sessionId)

                // Assistant sessions are conversational workbenches, not running task cards.
                if (
                    readAssistantWorkspaceUserId(liveSession?.metadata) !== null
                    || readAssistantWorkspaceUserId(storedSession?.metadata) !== null
                ) {
                    continue
                }

                // Waiting on permission prompt or AskUserQuestion is not stalled.
                if (
                    hasPendingRequestsInAgentState(liveSession?.agentState)
                    || hasPendingRequestsInAgentState(storedSession?.agentState)
                ) {
                    continue
                }

                // A goal lead waiting for owner confirmation/asks is waiting on the human, not stalled.
                const leadGoal = this.deps.store.taskGoals.getByLeadTask(task.id)
                if (leadGoal && taskGoalWantsOwner(taskGoalPhase(leadGoal))) {
                    continue
                }

                const sessionUpdatedAt = liveSession?.updatedAt ?? storedSession?.updatedAt ?? 0
                const lastActivityAt = Math.max(sessionUpdatedAt, task.updatedAt)
                const silentMs = now - lastActivityAt
                if (silentMs < this.stallThresholdMs) continue

                const silentMinutes = Math.floor(silentMs / 60_000)
                const runId = activeRun?.id ?? task.lastRunId ?? 'none'
                const dedupeKey = `stalled:${task.id}:${runId}`

                const result = this.emit({
                    namespace: task.namespace,
                    eventType: HUB_DOMAIN_EVENT.TASK_STALLED,
                    sourceKind: 'watchdog',
                    sourceRef: task.id,
                    summary: `任务「${task.title}」已静默 ${silentMinutes} 分钟无进展`,
                    payload: {
                        taskId: task.id,
                        sessionId,
                        workdir: task.workdir,
                        title: task.title,
                        runId,
                        silentMinutes,
                        lastActivityAt
                    },
                    workdir: task.workdir,
                    worktreePath: task.worktreePath,
                    relatedSessionId: sessionId,
                    dedupeKey,
                    idempotencyKey: dedupeKey,
                    cooldownMs: Number.POSITIVE_INFINITY,
                    ts: now
                })
                if (result.inserted && result.event) {
                    emitted.push(result.event)
                }
            } catch (error) {
                this.log(`stall check for task ${task.id} failed: ${error instanceof Error ? error.message : String(error)}`)
            }
        }

        return emitted
    }

    /**
     * Domain adapter: react to task state changes (`task.review_ready`,
     * `task.blocked`, and `task.pr_mergeable`). Safe against exceptions.
     */
    onTaskChanged(task: StoredTask): WorkGraphEvent[] {
        if (task.archivedAt !== null) return []
        const emitted: WorkGraphEvent[] = []
        const pull = readStoredPull(task)

        try {
            if (task.column === 'review') {
                const latestHandoff = this.deps.store.taskHandoffs.latest(task.id)
                const activeHandoff = latestHandoff && latestHandoff.decision === null ? latestHandoff : null
                const hasOpenPull = pull?.state === 'open'
                const hasHandoff = activeHandoff !== null
                const evidenceCount = activeHandoff?.evidence.length ?? 0
                const questionCount = activeHandoff?.checks.filter((check) => check.status === 'question').length ?? 0
                const dedupeKey = `review_ready:${task.id}:${activeHandoff?.id ?? task.lastRunId ?? 'none'}`
                const res = this.emit({
                    namespace: task.namespace,
                    eventType: HUB_DOMAIN_EVENT.TASK_REVIEW_READY,
                    sourceKind: 'task',
                    sourceRef: task.id,
                    summary: hasHandoff
                        ? `任务「${task.title}」已提交交付单（${evidenceCount} 项证据），待审阅`
                        : hasOpenPull && pull
                            ? `任务「${task.title}」已关联 PR #${pull.number}，进入待审阅`
                            : `任务「${task.title}」已进入待审阅`,
                    payload: {
                        taskId: task.id,
                        workdir: task.workdir,
                        title: task.title,
                        sessionId: task.currentSessionId,
                        hasOpenPull,
                        hasHandoff,
                        evidenceCount,
                        questionCount,
                        prNumber: hasOpenPull && pull ? pull.number : null,
                        prUrl: hasOpenPull && pull ? pull.url : null
                    },
                    workdir: task.workdir,
                    worktreePath: task.worktreePath,
                    relatedSessionId: task.currentSessionId,
                    dedupeKey,
                    cooldownMs: REVIEW_READY_COOLDOWN_MS
                })
                if (res.inserted && res.event) emitted.push(res.event)
            }
        } catch (error) {
            this.log(`onTaskChanged(review_ready) failed for ${task.id}: ${error instanceof Error ? error.message : String(error)}`)
        }

        try {
            if (task.column === 'blocked') {
                const formattedError = formatTaskErrorText(task.lastError, 'zh-CN')
                const quotaDetection = this.detectTaskQuotaOrAuthFailure(task, formattedError)
                const dedupeKey = `blocked:${task.id}:${task.lastRunId ?? 'none'}:${quotaDetection.matched ? 'quota' : 'other'}`
                const summary = quotaDetection.matched
                    ? `任务「${task.title}」受阻（配额或登录不可用）：${quotaDetection.reason ?? formattedError ?? '需要切换账号或重新登录'}`
                    : `任务「${task.title}」执行受阻${formattedError ? `：${clampText(formattedError, 160)}` : ''}`
                const res = this.emit({
                    namespace: task.namespace,
                    eventType: HUB_DOMAIN_EVENT.TASK_BLOCKED,
                    sourceKind: 'task',
                    sourceRef: task.id,
                    summary,
                    payload: {
                        taskId: task.id,
                        workdir: task.workdir,
                        title: task.title,
                        sessionId: task.currentSessionId,
                        lastRunStatus: task.lastRunStatus,
                        error: formattedError ?? task.lastError ?? null,
                        quotaOrAuthUnavailable: quotaDetection.matched,
                        quotaOrAuthReason: quotaDetection.reason
                    },
                    workdir: task.workdir,
                    worktreePath: task.worktreePath,
                    relatedSessionId: task.currentSessionId,
                    dedupeKey,
                    cooldownMs: BLOCKED_COOLDOWN_MS
                })
                if (res.inserted && res.event) emitted.push(res.event)
            }
        } catch (error) {
            this.log(`onTaskChanged(blocked) failed for ${task.id}: ${error instanceof Error ? error.message : String(error)}`)
        }

        try {
            if (task.column !== 'done' && pull && pull.state === 'open' && !pull.isDraft) {
                const isCleanMergeState = pull.mergeState !== 'dirty'
                    && pull.mergeState !== 'blocked'
                    && pull.mergeState !== 'behind'
                const isGreenMergeable = pull.checks === 'passing'
                    && pull.mergeable === true
                    && isCleanMergeState
                    && pull.reviewDecision !== 'changes_requested'

                if (isGreenMergeable && this.deps.isTaskAutoReviewing?.(task.id) !== true) {
                    const review = pull.headSha
                        ? this.deps.store.taskAutoReviews.get(task.id, pull.headSha)
                        : (this.deps.store.taskAutoReviews.list(task.id)[0] ?? null)
                    const hasMajor = review
                        ? review.findings.some((finding) => finding.severity === 'major')
                        : false
                    if (!hasMajor) {
                        const repoName = extractRepoNameFromPullOrWorkdir(pull.url, task.workdir)
                        const dedupeKey = `pr_mergeable:${task.id}:${pull.number}:${pull.headSha ?? 'head'}`
                        const res = this.emit({
                            namespace: task.namespace,
                            eventType: HUB_DOMAIN_EVENT.TASK_PR_MERGEABLE,
                            sourceKind: 'pr',
                            sourceRef: pull.url,
                            summary: `${repoName} PR #${pull.number} 绿灯可合（任务「${task.title}」）`,
                            payload: {
                                taskId: task.id,
                                workdir: task.workdir,
                                title: task.title,
                                sessionId: task.currentSessionId,
                                prNumber: pull.number,
                                prUrl: pull.url,
                                repoName,
                                headSha: pull.headSha ?? null,
                                baseBranch: pull.baseBranch
                            },
                            workdir: task.workdir,
                            worktreePath: task.worktreePath,
                            relatedSessionId: task.currentSessionId,
                            dedupeKey,
                            cooldownMs: PR_MERGEABLE_COOLDOWN_MS
                        })
                        if (res.inserted && res.event) emitted.push(res.event)
                    }
                }
            }
        } catch (error) {
            this.log(`onTaskChanged(pr_mergeable) failed for ${task.id}: ${error instanceof Error ? error.message : String(error)}`)
        }

        return emitted
    }

    /** Domain adapter: CI or automatic review rework hit its retry ceiling and requires human intervention. */
    onCiEscalated(task: StoredTask, message: string): WorkGraphEvent | null {
        try {
            const pull = readStoredPull(task)
            const kind = /automatic review/i.test(message)
                ? 'autoreview' as const
                : /\bci\b/i.test(message)
                    ? 'ci' as const
                    : 'unknown' as const
            const dedupeKey = `ci_escalated:${task.id}:${kind}:${pull?.headSha ?? pull?.number ?? 'none'}`
            const res = this.emit({
                namespace: task.namespace,
                eventType: HUB_DOMAIN_EVENT.TASK_CI_ESCALATED,
                sourceKind: 'pr',
                sourceRef: pull?.url ?? task.id,
                summary: `任务「${task.title}」自动返工达到上限需人工介入：${clampText(message, 200)}`,
                payload: {
                    taskId: task.id,
                    workdir: task.workdir,
                    title: task.title,
                    sessionId: task.currentSessionId,
                    kind,
                    reason: clampText(message, 600),
                    prNumber: pull?.number ?? null,
                    prUrl: pull?.url ?? null
                },
                workdir: task.workdir,
                worktreePath: task.worktreePath,
                relatedSessionId: task.currentSessionId,
                dedupeKey,
                cooldownMs: CI_ESCALATED_COOLDOWN_MS
            })
            return res.inserted ? res.event : null
        } catch (error) {
            this.log(`onCiEscalated failed for ${task.id}: ${error instanceof Error ? error.message : String(error)}`)
            return null
        }
    }

    /** Domain adapter: a task's handoff was rejected with human feedback. */
    onHandoffRejected(input: {
        task: StoredTask
        reason: string
        handoffId?: string | null
        handoffVersion?: number | null
        workspaceUserId?: string | null
    }): WorkGraphEvent | null {
        try {
            const { task } = input
            const now = this.now()
            const reasonSummary = clampText(input.reason, 400)
            const normalizedRepo = assistantRepoKey(task.workdir) || task.workdir
            const dedupeKey = `handoff_rejected:${normalizedRepo}:${task.id}:${input.handoffId ?? shortDigest(reasonSummary)}`
            const recentRepoCount = this.countRecentRepoCorrectionSignals(task.namespace, normalizedRepo, now)
            const countSuffix = recentRepoCount >= 2 ? `（近期同仓第 ${recentRepoCount} 次）` : ''
            const res = this.emit({
                namespace: task.namespace,
                eventType: HUB_DOMAIN_EVENT.TASK_HANDOFF_REJECTED,
                sourceKind: 'handoff',
                sourceRef: input.handoffId ?? task.id,
                summary: `任务「${task.title}」交付被打回${countSuffix}：${clampText(reasonSummary, 160)}`,
                payload: {
                    taskId: task.id,
                    workdir: task.workdir,
                    title: task.title,
                    sessionId: task.currentSessionId,
                    handoffId: input.handoffId ?? null,
                    handoffVersion: input.handoffVersion ?? null,
                    reason: reasonSummary,
                    recentRepoCount
                },
                workdir: task.workdir,
                worktreePath: task.worktreePath,
                workspaceUserId: input.workspaceUserId ?? undefined,
                relatedSessionId: task.currentSessionId,
                dedupeKey,
                cooldownMs: 60_000,
                ts: now
            })
            return res.inserted ? res.event : null
        } catch (error) {
            this.log(`onHandoffRejected failed for ${input.task.id}: ${error instanceof Error ? error.message : String(error)}`)
            return null
        }
    }

    /**
     * Domain adapter: a repo correction or feedback memory was persisted
     * (either silently via auto-memory or manually via `POST /api/corrections/apply`).
     * Emits a normalized `task.correction_detected` event carrying `repo:<workdir>`
     * and the recent same-repo signal count for cross-task clustering.
     */
    onCorrectionRecorded(input: {
        namespace: string
        workspaceUserId: string
        sessionId: string
        workdir: string | null
        taskId?: string | null
        summary: string
        target: 'lint' | 'rule' | 'skill' | 'memory'
        captureSource: 'auto_memory' | 'manual_apply'
        messageSeq?: number | null
        signals?: readonly string[]
    }): WorkGraphEvent | null {
        try {
            const rawWorkdir = input.workdir?.trim() ?? ''
            if (!rawWorkdir) return null
            const now = this.now()
            const normalizedRepo = assistantRepoKey(rawWorkdir) || rawWorkdir
            const normalizedSummary = clampText(input.summary.replace(/\s+/g, ' '), 240)
            if (!normalizedSummary) return null

            const dedupeKey = `correction:${normalizedRepo}:${input.sessionId}:${shortDigest(normalizedSummary)}`
            const recentRepoCount = this.countRecentRepoCorrectionSignals(input.namespace, normalizedRepo, now)
            const countSuffix = recentRepoCount >= 2 ? `（近期同仓第 ${recentRepoCount} 次）` : ''
            const summaryPrefix = input.captureSource === 'auto_memory'
                ? `已静默沉淀仓库纠偏${countSuffix}：`
                : `已记录仓库纠偏（${input.target}）${countSuffix}：`

            const res = this.emit({
                namespace: input.namespace,
                eventType: HUB_DOMAIN_EVENT.TASK_CORRECTION_DETECTED,
                sourceKind: 'correction',
                sourceRef: input.sessionId,
                summary: `${summaryPrefix}${clampText(normalizedSummary, 160)}`,
                payload: {
                    sessionId: input.sessionId,
                    workdir: rawWorkdir,
                    taskId: input.taskId ?? null,
                    summary: normalizedSummary,
                    messageSeq: input.messageSeq ?? null,
                    signals: input.signals && input.signals.length > 0 ? [...input.signals] : [input.captureSource],
                    recentRepoCount,
                    target: input.target,
                    captureSource: input.captureSource
                },
                workdir: rawWorkdir,
                workspaceUserId: input.workspaceUserId,
                relatedSessionId: input.sessionId,
                dedupeKey,
                cooldownMs: CORRECTION_COOLDOWN_MS,
                ts: now
            })
            return res.inserted ? res.event : null
        } catch (error) {
            this.log(`onCorrectionRecorded failed for ${input.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
            return null
        }
    }

    /**
     * Domain adapter: inspect inbound session messages for
     * (1) user correction / durable convention signals (`task.correction_detected`)
     * (2) short agent quota/auth failure banners (`task.blocked` with `quotaOrAuthUnavailable: true`).
     */
    handleSyncEvent(event: SyncEvent): WorkGraphEvent | null {
        if (event.type !== 'message-received' || !event.sessionId || !('message' in event) || !event.message) {
            return null
        }
        try {
            const sessionId = event.sessionId
            const liveSession = this.deps.getSession?.(sessionId)
            const storedSession = this.deps.store.sessions.getSession(sessionId)
            const namespace = liveSession?.namespace ?? storedSession?.namespace ?? null
            if (!namespace) return null

            const task = this.deps.store.tasks.getBySession(sessionId)
            const sessionPaths = readSessionMetadataPaths(liveSession?.metadata ?? storedSession?.metadata)
            const workdir = task?.workdir ?? sessionPaths[0] ?? null

            // 1. User correction / durable convention signal detection.
            const userText = extractHumanUserMessageText(event.message.content)
            if (userText && workdir) {
                const detection = detectCorrectionSignal(userText)
                if (detection.matched) {
                    const normalizedRepo = assistantRepoKey(workdir) || workdir
                    const dedupeKey = `correction:${normalizedRepo}:${sessionId}:${shortDigest(detection.summary)}`
                    const ts = event.message.createdAt || this.now()
                    const recentRepoCount = this.countRecentRepoCorrectionSignals(namespace, normalizedRepo, ts)
                    const countSuffix = recentRepoCount >= 2 ? `（近期同仓第 ${recentRepoCount} 次）` : ''
                    const res = this.emit({
                        namespace,
                        eventType: HUB_DOMAIN_EVENT.TASK_CORRECTION_DETECTED,
                        sourceKind: 'session',
                        sourceRef: sessionId,
                        summary: `会话检测到纠偏/长期约定信号${countSuffix}：${clampText(detection.summary, 160)}`,
                        payload: {
                            sessionId,
                            workdir,
                            taskId: task?.id ?? null,
                            summary: detection.summary,
                            messageId: event.message.id,
                            messageSeq: event.message.seq,
                            signals: detection.signals,
                            recentRepoCount,
                            captureSource: 'chat_signal'
                        },
                        workdir,
                        worktreePath: task?.worktreePath ?? null,
                        relatedSessionId: sessionId,
                        dedupeKey,
                        cooldownMs: CORRECTION_COOLDOWN_MS,
                        ts: event.message.createdAt || undefined
                    })
                    return res.inserted ? res.event : null
                }
            }

            // 2. Agent plain-text quota/auth unavailability banner on a task session.
            if (task && task.archivedAt === null) {
                const agentText = extractAgentReplyText(event.message.content)
                const quota = detectQuotaOrAuthUnavailable(agentText, { maxChars: AGENT_QUOTA_BANNER_MAX_CHARS })
                if (quota.matched) {
                    const dedupeKey = `blocked_quota:${task.id}:${task.lastRunId ?? sessionId}`
                    const res = this.emit({
                        namespace: task.namespace,
                        eventType: HUB_DOMAIN_EVENT.TASK_BLOCKED,
                        sourceKind: 'session',
                        sourceRef: sessionId,
                        summary: `任务「${task.title}」命中配额或认证故障：${quota.reason ?? '账号不可用'}`,
                        payload: {
                            taskId: task.id,
                            workdir: task.workdir,
                            title: task.title,
                            sessionId,
                            lastRunStatus: task.lastRunStatus,
                            error: quota.reason,
                            quotaOrAuthUnavailable: true,
                            quotaOrAuthReason: quota.reason
                        },
                        workdir: task.workdir,
                        worktreePath: task.worktreePath,
                        relatedSessionId: sessionId,
                        dedupeKey,
                        cooldownMs: QUOTA_REPLY_COOLDOWN_MS,
                        ts: event.message.createdAt || undefined
                    })
                    return res.inserted ? res.event : null
                }
            }
        } catch (error) {
            this.log(`handleSyncEvent failed: ${error instanceof Error ? error.message : String(error)}`)
        }
        return null
    }

    /** Domain adapter: repository gardener completed a scan with newly discovered findings. */
    onGardenerNewFindings(input: {
        config: GardenerConfig
        report: GardenerReport
        newGuiRegressionCount?: number
    }): WorkGraphEvent | null {
        try {
            const { config, report } = input
            if (report.status !== 'ok' || report.newFindings <= 0) return null
            const guiRegressionCount = input.newGuiRegressionCount
                ?? report.findings.filter((item) => item.check === 'gui_regression' && item.trend === 'new').length
            const dedupeKey = `gardener:${config.id}:${report.id}`
            const summary = guiRegressionCount > 0
                ? `园丁巡检 ${config.name} 发现 ${report.newFindings} 项新问题（含 ${guiRegressionCount} 项 GUI 回归）`
                : `园丁巡检 ${config.name} 发现 ${report.newFindings} 项新卫生问题`
            const res = this.emit({
                namespace: config.namespace,
                eventType: HUB_DOMAIN_EVENT.GARDENER_NEW_FINDINGS,
                sourceKind: 'gardener',
                sourceRef: config.id,
                summary,
                payload: {
                    configId: config.id,
                    configName: config.name,
                    reportId: report.id,
                    workdir: config.workdir,
                    newFindings: report.newFindings,
                    totalFindings: report.totalFindings,
                    guiRegressionCount,
                    summary: report.summary
                },
                workdir: config.workdir,
                workspaceUserId: config.workspaceUserId,
                dedupeKey,
                idempotencyKey: dedupeKey,
                cooldownMs: Number.POSITIVE_INFINITY
            })
            return res.inserted ? res.event : null
        } catch (error) {
            this.log(`onGardenerNewFindings failed: ${error instanceof Error ? error.message : String(error)}`)
            return null
        }
    }

    /** Domain adapter: goal entered a phase requiring owner action (`confirm` / `needs-you` / `review`). */
    onGoalChanged(goal: StoredTaskGoal): WorkGraphEvent | null {
        try {
            const phase = taskGoalPhase(goal)
            if (!taskGoalWantsOwner(phase)) return null

            const reason = phase === 'confirm'
                ? '目标简报已生成，等待确认后启动推进'
                : phase === 'review'
                    ? '目标阶段成果已就绪，等待主人验收'
                    : goal.asks.length > 0
                        ? goal.asks.slice(0, 2).map((ask) => ask.title).join('；')
                        : '目标简报有待确认的调整'
            const askFingerprint = goal.asks.map((ask) => ask.id).sort().join(',')
            const dedupeKey = `goal_needs_owner:${goal.id}:${phase}:${askFingerprint}:${goal.pendingBrief ? 'pb' : 'no'}`

            const res = this.emit({
                namespace: goal.namespace,
                eventType: HUB_DOMAIN_EVENT.GOAL_NEEDS_OWNER,
                sourceKind: 'goal',
                sourceRef: goal.id,
                summary: `目标「${goal.title}」需要主人介入（${phase}）：${clampText(reason, 160)}`,
                payload: {
                    goalId: goal.id,
                    title: goal.title,
                    workdir: goal.workdir,
                    phase,
                    askCount: goal.asks.length,
                    reason: clampText(reason, 400),
                    status: goal.status
                },
                workdir: goal.workdir,
                workspaceUserId: goal.workspaceUserId,
                dedupeKey,
                cooldownMs: GOAL_NEEDS_OWNER_COOLDOWN_MS
            })
            return res.inserted ? res.event : null
        } catch (error) {
            this.log(`onGoalChanged failed for ${goal.id}: ${error instanceof Error ? error.message : String(error)}`)
            return null
        }
    }

    /** Domain adapter: deploy run reached `ready`, `done`, `failed`, or `rolled_back`. */
    onDeployStateChanged(
        run: StoredDeployRun,
        options?: {
            namespace?: string
            workdir?: string | null
            workspaceUserIds?: readonly string[]
        }
    ): WorkGraphEvent | null {
        try {
            if (!isDeployEventState(run.status)) return null
            const namespace = options?.namespace ?? GIT_HOST_OWNER_NAMESPACE
            const pullsLabel = run.pulls.length > 0
                ? run.pulls.map((pull) => `#${pull.number}`).join('、')
                : run.id.slice(0, 8)
            const stateLabels: Record<DeployEventState, string> = {
                ready: '检查通过，待确认部署',
                done: '已上线完成',
                failed: '检查或部署失败',
                rolled_back: '已自动回滚'
            }
            const errorNote = run.error ? `：${clampText(run.error.split('\n')[0] ?? run.error, 140)}` : ''
            const dedupeKey = `deploy:${run.id}:${run.status}`
            const res = this.emit({
                namespace,
                eventType: HUB_DOMAIN_EVENT.DEPLOY_STATE_CHANGED,
                sourceKind: 'deploy',
                sourceRef: run.id,
                summary: `部署单 ${pullsLabel} ${stateLabels[run.status]}${errorNote}`,
                payload: {
                    runId: run.id,
                    status: run.status,
                    pulls: run.pulls.map((pull) => ({
                        number: pull.number,
                        url: pull.url,
                        title: pull.title ?? null
                    })),
                    scope: run.scope,
                    error: run.error,
                    commit: run.commit
                },
                workdir: options?.workdir ?? null,
                workspaceUserIds: options?.workspaceUserIds,
                dedupeKey,
                cooldownMs: DEPLOY_STATE_COOLDOWN_MS
            })
            return res.inserted ? res.event : null
        } catch (error) {
            this.log(`onDeployStateChanged failed for ${run.id}: ${error instanceof Error ? error.message : String(error)}`)
            return null
        }
    }

    /**
     * Build a fast per-member digest snapshot of recent domain events for
     * proactive personal assistant patrols and the command console.
     */
    getUserEventDigest(
        namespace: string,
        workspaceUserId: string,
        options?: HubUserEventDigestOptions
    ): HubUserEventDigest {
        const now = options?.now ?? this.now()
        const windowMs = options?.windowMs ?? DEFAULT_DIGEST_WINDOW_MS
        const sinceTs = options?.sinceTs ?? (now - windowMs)
        const limit = options?.limit ?? 200

        const events = this.deps.store.workGraph.listByTagSince(
            namespace,
            `${USER_TAG_PREFIX}${workspaceUserId}`,
            sinceTs,
            { limit, excludeExpired: true, now }
        )

        const countsByType: Record<string, number> = {}
        const countsBySeverity: Record<HubDomainEventSeverity, number> = {
            info: 0,
            attention: 0,
            urgent: 0
        }

        const mergeablePrs: HubUserEventDigest['mergeablePrs'] = []
        const seenMergeable = new Set<string>()

        const stalledTasks: HubUserEventDigest['stalledTasks'] = []
        const seenStalled = new Set<string>()

        const blockedTasks: HubUserEventDigest['blockedTasks'] = []
        const quotaBlockedTasks: HubUserEventDigest['quotaBlockedTasks'] = []
        const seenBlocked = new Set<string>()

        const escalatedTasks: HubUserEventDigest['escalatedTasks'] = []
        const seenEscalated = new Set<string>()

        const gardenerFindings: HubUserEventDigest['gardenerFindings'] = []
        const seenGardener = new Set<string>()

        const goalsNeedingOwner: HubUserEventDigest['goalsNeedingOwner'] = []
        const seenGoals = new Set<string>()

        const deployChanges: HubUserEventDigest['deployChanges'] = []
        const seenDeploys = new Set<string>()

        const clusterMap = new Map<string, {
            repo: string
            rejectionCount: number
            correctionCount: number
            taskIds: Set<string>
            latestTs: number
            recentSummaries: string[]
        }>()

        for (const event of events) {
            countsByType[event.eventType] = (countsByType[event.eventType] ?? 0) + 1
            const severity = normalizeHubEventSeverity(event.severity)
            countsBySeverity[severity] += 1

            switch (event.eventType) {
                case HUB_DOMAIN_EVENT.TASK_PR_MERGEABLE: {
                    const payload = parseHubDomainEventPayload(HUB_DOMAIN_EVENT.TASK_PR_MERGEABLE, event.payloadJson)
                    if (!payload) break
                    const key = `${payload.taskId}:${payload.prNumber}`
                    if (seenMergeable.has(key)) break
                    seenMergeable.add(key)
                    mergeablePrs.push({
                        eventId: event.id,
                        ts: event.ts,
                        taskId: payload.taskId,
                        workdir: payload.workdir,
                        title: payload.title ?? null,
                        prNumber: payload.prNumber,
                        prUrl: payload.prUrl,
                        repoName: payload.repoName
                    })
                    break
                }
                case HUB_DOMAIN_EVENT.TASK_STALLED: {
                    const payload = parseHubDomainEventPayload(HUB_DOMAIN_EVENT.TASK_STALLED, event.payloadJson)
                    if (!payload || seenStalled.has(payload.taskId)) break
                    seenStalled.add(payload.taskId)
                    stalledTasks.push({
                        eventId: event.id,
                        ts: event.ts,
                        taskId: payload.taskId,
                        sessionId: payload.sessionId,
                        workdir: payload.workdir,
                        title: payload.title ?? null,
                        silentMinutes: payload.silentMinutes
                    })
                    break
                }
                case HUB_DOMAIN_EVENT.TASK_BLOCKED: {
                    const payload = parseHubDomainEventPayload(HUB_DOMAIN_EVENT.TASK_BLOCKED, event.payloadJson)
                    if (!payload || seenBlocked.has(payload.taskId)) break
                    seenBlocked.add(payload.taskId)
                    const item = {
                        eventId: event.id,
                        ts: event.ts,
                        taskId: payload.taskId,
                        workdir: payload.workdir,
                        title: payload.title ?? null,
                        sessionId: payload.sessionId ?? null,
                        quotaOrAuthUnavailable: payload.quotaOrAuthUnavailable,
                        error: payload.error ?? payload.quotaOrAuthReason ?? null
                    }
                    blockedTasks.push(item)
                    if (payload.quotaOrAuthUnavailable) {
                        quotaBlockedTasks.push({
                            eventId: item.eventId,
                            ts: item.ts,
                            taskId: item.taskId,
                            workdir: item.workdir,
                            title: item.title,
                            sessionId: item.sessionId,
                            error: item.error
                        })
                    }
                    break
                }
                case HUB_DOMAIN_EVENT.TASK_CI_ESCALATED: {
                    const payload = parseHubDomainEventPayload(HUB_DOMAIN_EVENT.TASK_CI_ESCALATED, event.payloadJson)
                    if (!payload || seenEscalated.has(payload.taskId)) break
                    seenEscalated.add(payload.taskId)
                    escalatedTasks.push({
                        eventId: event.id,
                        ts: event.ts,
                        taskId: payload.taskId,
                        workdir: payload.workdir,
                        title: payload.title ?? null,
                        reason: payload.reason,
                        prNumber: payload.prNumber ?? null,
                        prUrl: payload.prUrl ?? null
                    })
                    break
                }
                case HUB_DOMAIN_EVENT.TASK_HANDOFF_REJECTED: {
                    const payload = parseHubDomainEventPayload(HUB_DOMAIN_EVENT.TASK_HANDOFF_REJECTED, event.payloadJson)
                    if (!payload) break
                    const repo = extractRepoFromTags(event.tags) ?? assistantRepoKey(payload.workdir) ?? payload.workdir
                    const cluster = clusterMap.get(repo) ?? {
                        repo,
                        rejectionCount: 0,
                        correctionCount: 0,
                        taskIds: new Set<string>(),
                        latestTs: event.ts,
                        recentSummaries: []
                    }
                    cluster.rejectionCount += 1
                    cluster.taskIds.add(payload.taskId)
                    cluster.latestTs = Math.max(cluster.latestTs, event.ts)
                    if (cluster.recentSummaries.length < 5) {
                        cluster.recentSummaries.push(payload.reason)
                    }
                    clusterMap.set(repo, cluster)
                    break
                }
                case HUB_DOMAIN_EVENT.TASK_CORRECTION_DETECTED: {
                    const payload = parseHubDomainEventPayload(HUB_DOMAIN_EVENT.TASK_CORRECTION_DETECTED, event.payloadJson)
                    if (!payload) break
                    const repo = extractRepoFromTags(event.tags) ?? assistantRepoKey(payload.workdir) ?? payload.workdir
                    const cluster = clusterMap.get(repo) ?? {
                        repo,
                        rejectionCount: 0,
                        correctionCount: 0,
                        taskIds: new Set<string>(),
                        latestTs: event.ts,
                        recentSummaries: []
                    }
                    cluster.correctionCount += 1
                    cluster.taskIds.add(payload.taskId ?? payload.sessionId)
                    cluster.latestTs = Math.max(cluster.latestTs, event.ts)
                    if (cluster.recentSummaries.length < 5) {
                        cluster.recentSummaries.push(payload.summary)
                    }
                    clusterMap.set(repo, cluster)
                    break
                }
                case HUB_DOMAIN_EVENT.GARDENER_NEW_FINDINGS: {
                    const payload = parseHubDomainEventPayload(HUB_DOMAIN_EVENT.GARDENER_NEW_FINDINGS, event.payloadJson)
                    if (!payload || seenGardener.has(payload.configId)) break
                    seenGardener.add(payload.configId)
                    gardenerFindings.push({
                        eventId: event.id,
                        ts: event.ts,
                        configId: payload.configId,
                        configName: payload.configName ?? null,
                        workdir: payload.workdir,
                        newFindings: payload.newFindings,
                        guiRegressionCount: payload.guiRegressionCount,
                        summary: event.summary ?? payload.summary ?? `${payload.newFindings} new findings`
                    })
                    break
                }
                case HUB_DOMAIN_EVENT.GOAL_NEEDS_OWNER: {
                    const payload = parseHubDomainEventPayload(HUB_DOMAIN_EVENT.GOAL_NEEDS_OWNER, event.payloadJson)
                    if (!payload || seenGoals.has(payload.goalId)) break
                    seenGoals.add(payload.goalId)
                    goalsNeedingOwner.push({
                        eventId: event.id,
                        ts: event.ts,
                        goalId: payload.goalId,
                        title: payload.title ?? null,
                        workdir: payload.workdir,
                        phase: payload.phase,
                        askCount: payload.askCount,
                        reason: payload.reason
                    })
                    break
                }
                case HUB_DOMAIN_EVENT.DEPLOY_STATE_CHANGED: {
                    const payload = parseHubDomainEventPayload(HUB_DOMAIN_EVENT.DEPLOY_STATE_CHANGED, event.payloadJson)
                    if (!payload || seenDeploys.has(payload.runId)) break
                    seenDeploys.add(payload.runId)
                    deployChanges.push({
                        eventId: event.id,
                        ts: event.ts,
                        runId: payload.runId,
                        status: payload.status,
                        summary: event.summary ?? `deploy ${payload.status}`,
                        error: payload.error ?? null
                    })
                    break
                }
            }
        }

        const correctionClusters = Array.from(clusterMap.values())
            .map((entry) => ({
                repo: entry.repo,
                rejectionCount: entry.rejectionCount,
                correctionCount: entry.correctionCount,
                totalCount: entry.rejectionCount + entry.correctionCount,
                distinctTaskCount: entry.taskIds.size,
                latestTs: entry.latestTs,
                recentSummaries: entry.recentSummaries
            }))
            .sort((a, b) => (b.totalCount - a.totalCount) || (b.latestTs - a.latestTs))

        return {
            namespace,
            workspaceUserId,
            sinceTs,
            generatedAt: now,
            totalEvents: events.length,
            countsByType,
            countsBySeverity,
            mergeablePrs,
            stalledTasks,
            blockedTasks,
            quotaBlockedTasks,
            escalatedTasks,
            correctionClusters,
            gardenerFindings,
            goalsNeedingOwner,
            deployChanges,
            recentEvents: events.map(toHubDomainEventSummary)
        }
    }

    // ---- Internal helpers -------------------------------------------------

    private countRecentRepoCorrectionSignals(namespace: string, normalizedRepo: string, now: number): number {
        const sinceTs = Math.max(0, now - this.defaultTtlMs)
        const existing = this.deps.store.workGraph.listByTagSince(
            namespace,
            `${REPO_TAG_PREFIX}${normalizedRepo}`,
            sinceTs,
            {
                eventTypes: [
                    HUB_DOMAIN_EVENT.TASK_CORRECTION_DETECTED,
                    HUB_DOMAIN_EVENT.TASK_HANDOFF_REJECTED
                ],
                excludeExpired: true,
                now,
                limit: 100
            }
        )
        return existing.length + 1
    }

    private detectTaskQuotaOrAuthFailure(
        task: StoredTask,
        formattedError: string | null
    ): { matched: boolean; reason: string | null } {
        const fromFormatted = detectQuotaOrAuthUnavailable(formattedError)
        if (fromFormatted.matched) return fromFormatted

        const fromRaw = detectQuotaOrAuthUnavailable(task.lastError)
        if (fromRaw.matched) return fromRaw

        if (task.currentSessionId) {
            const recent = this.deps.store.messages.getMessages(task.currentSessionId, 5)
            for (const msg of recent) {
                const text = extractAgentReplyText(msg.content)
                const detected = detectQuotaOrAuthUnavailable(text, { maxChars: AGENT_QUOTA_BANNER_MAX_CHARS })
                if (detected.matched) return detected
            }
        }

        return { matched: false, reason: null }
    }

    private buildTags<T extends HubDomainEventType>(input: HubEventEmitInput<T>): string[] {
        const userIds = new Set<string>()
        if (input.workspaceUserId?.trim()) {
            userIds.add(input.workspaceUserId.trim())
        }
        if (input.workspaceUserIds) {
            for (const id of input.workspaceUserIds) {
                if (id.trim()) userIds.add(id.trim())
            }
        }

        const candidatePaths: Array<string | null | undefined> = [input.workdir, input.worktreePath]
        if (input.relatedSessionId) {
            const live = this.deps.getSession?.(input.relatedSessionId)
            const stored: StoredSession | null = live
                ? null
                : this.deps.store.sessions.getSession(input.relatedSessionId)
            const metadata = live?.metadata ?? stored?.metadata
            const assistantUserId = readAssistantWorkspaceUserId(metadata)
            if (assistantUserId) {
                userIds.add(assistantUserId)
            }
            candidatePaths.push(...readSessionMetadataPaths(metadata))
        }

        if (userIds.size === 0 && candidatePaths.some((path) => Boolean(path && path.trim().length > 0))) {
            const users = this.deps.store.workspaceUsers.list(input.namespace)
            for (const user of users) {
                if (isOwnedByWorkspaceUser(candidatePaths, user.paths)) {
                    userIds.add(user.id)
                }
            }
        }

        const tags: string[] = []
        const seen = new Set<string>()
        const pushTag = (raw: string) => {
            const trimmed = raw.trim().slice(0, MAX_TAG_LENGTH)
            if (!trimmed || seen.has(trimmed) || tags.length >= WORK_GRAPH_MAX_TAGS) return
            seen.add(trimmed)
            tags.push(trimmed)
        }

        for (const userId of userIds) {
            pushTag(`${USER_TAG_PREFIX}${userId}`)
        }

        if (input.workdir?.trim()) {
            const normalizedRepo = assistantRepoKey(input.workdir) || input.workdir.trim()
            pushTag(`${REPO_TAG_PREFIX}${normalizedRepo}`)
        }

        if (input.tags) {
            for (const tag of input.tags) {
                pushTag(tag)
            }
        }

        return tags
    }

    private dispatchEvent(event: WorkGraphEvent): void {
        for (const listener of this.listeners) {
            try {
                listener(event)
            } catch (error) {
                this.log(`real-time listener error: ${error instanceof Error ? error.message : String(error)}`)
            }
        }

        if (this.batchSubscriptions.size === 0) return
        const userIds = extractUserIdsFromTags(event.tags)
        if (userIds.length === 0) return

        for (const sub of this.batchSubscriptions.values()) {
            if (sub.disposed) continue
            if (sub.options.filter) {
                let matched = false
                try {
                    matched = sub.options.filter(event)
                } catch (error) {
                    this.log(`batch filter error: ${error instanceof Error ? error.message : String(error)}`)
                    continue
                }
                if (!matched) continue
            }
            for (const workspaceUserId of userIds) {
                this.enqueueForUserBatch(sub, event.namespace, workspaceUserId, event)
            }
        }
    }

    private enqueueForUserBatch(
        sub: UserBatchSubscription,
        namespace: string,
        workspaceUserId: string,
        event: WorkGraphEvent
    ): void {
        const key = `${namespace}\0${workspaceUserId}`
        let bucket = sub.buckets.get(key)
        if (!bucket) {
            bucket = {
                namespace,
                workspaceUserId,
                pending: [],
                timer: null,
                inFlight: false,
                flushDue: false
            }
            sub.buckets.set(key, bucket)
        }

        bucket.pending.push(event)

        const maxBatchSize = sub.options.maxBatchSize
        if (maxBatchSize !== undefined && maxBatchSize > 0 && bucket.pending.length >= maxBatchSize) {
            if (bucket.timer) {
                clearTimeout(bucket.timer)
                bucket.timer = null
            }
            void this.flushBucket(sub, key, bucket)
            return
        }

        if (bucket.timer) {
            clearTimeout(bucket.timer)
        }
        const delayMs = Math.max(0, sub.options.debounceMs)
        bucket.timer = setTimeout(() => {
            bucket.timer = null
            void this.flushBucket(sub, key, bucket)
        }, delayMs)
        bucket.timer.unref?.()
    }

    private async flushBucket(
        sub: UserBatchSubscription,
        key: string,
        bucket: BatchBucket
    ): Promise<void> {
        if (sub.disposed) return
        if (bucket.inFlight) {
            bucket.flushDue = true
            return
        }

        bucket.inFlight = true
        try {
            const maxBatchSize = sub.options.maxBatchSize && sub.options.maxBatchSize > 0
                ? sub.options.maxBatchSize
                : Number.POSITIVE_INFINITY

            while (!sub.disposed && bucket.pending.length > 0) {
                bucket.flushDue = false
                const batch = bucket.pending.splice(0, maxBatchSize)
                if (batch.length === 0) break

                try {
                    await sub.handler(bucket.workspaceUserId, bucket.namespace, batch)
                } catch (error) {
                    this.log(
                        `user batch handler error for ${bucket.namespace}/${bucket.workspaceUserId}: ${
                            error instanceof Error ? error.message : String(error)
                        }`
                    )
                }

                // If more items remain and neither a flush is already due nor maxBatchSize reached,
                // let the debounce timer govern the next batch.
                if (
                    bucket.pending.length > 0
                    && !bucket.flushDue
                    && bucket.pending.length < maxBatchSize
                    && bucket.timer !== null
                ) {
                    break
                }
            }
        } finally {
            bucket.inFlight = false
            if (bucket.pending.length === 0 && bucket.timer === null) {
                sub.buckets.delete(key)
            }
        }
    }
}
