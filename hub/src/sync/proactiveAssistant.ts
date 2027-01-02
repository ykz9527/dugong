import {
    ASSISTANT_HEARTBEAT_OK_TOKEN,
    ASSISTANT_MEMORY_NAME_MAX_LENGTH,
    ASSISTANT_PROACTIVE_MARKER,
    CreatableAgentFlavorSchema,
    DEFAULT_AGY_PERMISSION_MODE,
    DEFAULT_CLAUDE_PERMISSION_MODE,
    DEFAULT_CODEX_PERMISSION_MODE,
    HUB_DOMAIN_EVENT,
    assistantRepoKey,
    extractAssistantPlainText,
    getDefaultPermissionModeForFlavor,
    getPermissionModesForFlavor,
    isGoalLeadFlavor,
    isObject,
    isOwnedByWorkspaceUser,
    isProactiveHeartbeatSilentReply,
    normalizeWorkspacePath,
    unwrapRoleWrappedRecordEnvelope,
    type AssistantProposalAction,
    type AssistantProposalExecutionResult,
    type AssistantProposalKind,
    type AssistantProposalSeverity,
    type CreatableAgentFlavor,
    type HubUserEventDigest,
    type TaskSpawnConfig,
    type WorkGraphEvent
} from '@hapi/protocol'
import { buildCorrectionTaskPrompt } from '../corrections/suggest'
import { extractMessageEventType } from '../notifications/eventParsing'
import {
    AssistantMemoryNameTakenError,
    DEFAULT_PROPOSAL_REJECT_COOLDOWN_MS,
    DEFAULT_PROPOSAL_TTL_MS,
    formatAssistantProactiveDayKey,
    type Store,
    type StoredAssistantMemory,
    type StoredAssistantProposal,
    type StoredTask,
    type StoredWorkspaceUser
} from '../store'
import { createAndStartTask } from '../tasks/createAndStartTask'
import type { AssistantService } from './assistantService'
import type { GoalLead } from './goalLead'
import type { HubEventRouter } from './hubEventRouter'
import { selectMachineForHub } from './machineSelection'
import type { Session, SyncEngine, SyncEvent } from './syncEngine'
import type { TaskOrchestrator } from './taskOrchestrator'
import type { TaskReviewService } from './taskReview'

/**
 * Proactive personal assistant engine ("sous-chef" dual-track wakeup +
 * pre-execution proposal lifecycle).
 *
 * Track 1 (Event debounce): subscribes to high-value domain events from
 * `HubEventRouter` coalesced per `(namespace, workspaceUserId)`.
 *
 * Track 2 (Periodic heartbeat): runs a zero-LLM-cost pre-filter over each
 * member's `HubUserEventDigest`; skips members with no actionable signals.
 *
 * Guardrails: persistent per-user daily wake cap, busy/offline skips, compact
 * `[dugong:proactive-pulse]` prompt with open/rejected proposal context, and
 * `HEARTBEAT_OK` quiet-ready suppression coordinated with `NotificationHub`.
 */

export const DEFAULT_PROACTIVE_EVENT_DEBOUNCE_MS = 10 * 60_000
export const DEFAULT_PROACTIVE_HEARTBEAT_MINUTES = 90
export const DEFAULT_PROACTIVE_DAILY_WAKE_CAP = 12
export const DEFAULT_PROACTIVE_DIGEST_WINDOW_MS = 24 * 60 * 60_000

const IN_FLIGHT_PULSE_MAX_AGE_MS = 15 * 60_000
const RECENT_SUPPRESSED_READY_TTL_MS = 5_000

export const PROACTIVE_HIGH_VALUE_EVENT_TYPES = new Set<string>([
    HUB_DOMAIN_EVENT.TASK_STALLED,
    HUB_DOMAIN_EVENT.TASK_BLOCKED,
    HUB_DOMAIN_EVENT.TASK_CI_ESCALATED,
    HUB_DOMAIN_EVENT.TASK_PR_MERGEABLE,
    HUB_DOMAIN_EVENT.TASK_HANDOFF_REJECTED,
    HUB_DOMAIN_EVENT.TASK_CORRECTION_DETECTED,
    HUB_DOMAIN_EVENT.GARDENER_NEW_FINDINGS,
    HUB_DOMAIN_EVENT.GOAL_NEEDS_OWNER
])

export function readProactiveEventDebounceMs(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.DUGONG_PROACTIVE_EVENT_DEBOUNCE_MS
    const parsed = raw !== undefined ? Number(raw) : Number.NaN
    return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : DEFAULT_PROACTIVE_EVENT_DEBOUNCE_MS
}

export function readProactiveHeartbeatIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.DUGONG_PROACTIVE_HEARTBEAT_MINUTES
    const parsed = raw !== undefined ? Number(raw) : Number.NaN
    if (Number.isFinite(parsed) && parsed <= 0) return 0
    const minutes = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_PROACTIVE_HEARTBEAT_MINUTES
    return Math.round(minutes * 60_000)
}

export function readProactiveDailyWakeCap(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.DUGONG_PROACTIVE_DAILY_WAKE_CAP
    const parsed = raw !== undefined ? Number(raw) : Number.NaN
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_PROACTIVE_DAILY_WAKE_CAP
}

export function isHighValueProactiveEvent(event: Pick<WorkGraphEvent, 'eventType'>): boolean {
    return PROACTIVE_HIGH_VALUE_EVENT_TYPES.has(event.eventType)
}

/**
 * Zero-LLM-cost pre-filter for periodic heartbeats.
 * Returns true only when there is a concrete signal worth assistant judgment:
 * stalled tasks, quota-blocked tasks, CI escalations, >=2 mergeable PRs,
 * >=2 repeated rejections/corrections in a repo, gardener findings, or goals
 * waiting on the owner.
 */
export function hasActionableHeartbeatDigest(digest: HubUserEventDigest): boolean {
    if (digest.stalledTasks.length > 0) return true
    if (digest.quotaBlockedTasks.length > 0) return true
    if (digest.escalatedTasks.length > 0) return true
    if (digest.mergeablePrs.length >= 2) return true
    if (digest.correctionClusters.some((cluster) => cluster.totalCount >= 2)) return true
    if (digest.gardenerFindings.length > 0) return true
    if (digest.goalsNeedingOwner.length > 0) return true
    return false
}

export type ProactiveDeployer = {
    matchesPullUrl: (url: string) => boolean
    startCheckForPull: (pull: {
        url: string
        number: number
        mergeCommit: string
        title?: string | null
        taskTitle?: string | null
        sessionId?: string | null
    }) => Promise<
        | { ok: true; queued?: boolean; message?: string; run?: { id: string } }
        | { ok: false; error: string }
    >
}

export type ProactiveAssistantDeps = {
    store: Store
    hubEventRouter: HubEventRouter
    getAssistantService: () => AssistantService | null
    getSyncEngine: () => SyncEngine | null
    getTaskOrchestrator: () => TaskOrchestrator | null
    getTaskReview: () => TaskReviewService | null
    getGoalLead?: () => GoalLead | null
    getDeployer?: () => ProactiveDeployer | null
    isReviewing?: (taskId: string) => boolean
    publish: (event: SyncEvent) => void
    /** Optional hook invoked when a new proposal is persisted (for push / Weixin channels). */
    onProposalCreated?: (proposal: StoredAssistantProposal) => void
    /** Optional hook invoked when an owner rejects a proposal with a reason. */
    onProposalRejected?: (proposal: StoredAssistantProposal, note: string) => void
    dryRunMode?: boolean
    eventDebounceMs?: number
    heartbeatIntervalMs?: number
    dailyWakeCap?: number
    digestWindowMs?: number
    proposalTtlMs?: number
    rejectCooldownMs?: number
    now?: () => number
    log?: (message: string) => void
}

export type ProactiveWakeOutcome =
    | { woke: true; sessionId: string; wakesToday: number }
    | {
        woke: false
        reason:
            | 'no_actionable_signals'
            | 'user_not_found'
            | 'assistant_unavailable'
            | 'no_online_machine'
            | 'pinned_machine_offline'
            | 'no_assistant_eligible'
            | 'assistant_busy'
            | 'pulse_in_flight'
            | 'daily_wake_cap_reached'
            | 'send_failed'
        detail?: string
    }

export type CreateProposalServiceInput = {
    namespace: string
    workspaceUserId: string
    kind?: AssistantProposalKind
    severity?: AssistantProposalSeverity
    title: string
    summary: string
    rationale: string
    action: AssistantProposalAction
    dedupeKey?: string | null
    expiresInHours?: number
    sourceTrigger?: string | null
    callingSessionId?: string | null
}

export type CreateProposalServiceResult =
    | {
        ok: true
        proposal: StoredAssistantProposal
        created: boolean
        deduped: boolean
        dedupeReason?: 'open' | 'rejected'
    }
    | { ok: false; status: 400 | 403 | 404; error: string }

export type ApproveProposalResult =
    | {
        ok: true
        proposal: StoredAssistantProposal
        result: AssistantProposalExecutionResult
    }
    | {
        ok: false
        status: 403 | 404 | 409 | 503
        error: string
        proposal?: StoredAssistantProposal | null
    }

export type RejectProposalResult =
    | { ok: true; proposal: StoredAssistantProposal }
    | { ok: false; status: 403 | 404 | 409; error: string; proposal?: StoredAssistantProposal | null }

type InFlightPulse = {
    namespace: string
    workspaceUserId: string
    startedAt: number
    proposalCreatedCount: number
    lastReplyText: string | null
}

function clampInline(text: string, maxChars: number): string {
    const collapsed = text.replace(/\s+/g, ' ').trim()
    if (collapsed.length <= maxChars) return collapsed
    return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function extractAgentReplyText(content: unknown): string | null {
    const record = unwrapRoleWrappedRecordEnvelope(content)
    if (record?.role === 'user') return null
    const inner = record ? record.content : content
    if (isObject(inner) && inner.type === 'output') {
        const data = isObject(inner.data) ? inner.data : null
        if (data?.type === 'user') return null
        if (data?.type === 'result' && typeof data.result === 'string' && data.result.trim()) {
            return data.result
        }
    }
    const plain = extractAssistantPlainText(inner) ?? extractAssistantPlainText(content)
    if (plain) return plain
    if (isObject(inner) && inner.type === 'text' && typeof inner.text === 'string' && inner.text.trim()) {
        return inner.text
    }
    return null
}

function isHumanUserMessage(content: unknown): boolean {
    const record = unwrapRoleWrappedRecordEnvelope(content)
    if (!record || record.role !== 'user') return false
    const inner = record.content
    const text = typeof inner === 'string'
        ? inner
        : isObject(inner) && typeof inner.text === 'string'
            ? inner.text
            : ''
    return !text.trim().startsWith(ASSISTANT_PROACTIVE_MARKER)
}

function slugifyMemoryName(title: string): string {
    const ascii = title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, ASSISTANT_MEMORY_NAME_MAX_LENGTH)
    return ascii || `lesson-${Date.now().toString(36)}`
}

function pickAlternativeFlavor(current: string | null | undefined): CreatableAgentFlavor {
    if (current === 'claude') return 'codex'
    if (current === 'codex') return 'claude'
    if (current === 'agy') return 'claude'
    return 'claude'
}

function ensureAutonomousPermissionMode(spawn: TaskSpawnConfig): TaskSpawnConfig {
    if (
        spawn.permissionMode
        && spawn.permissionMode !== 'default'
        && spawn.permissionMode !== 'plan'
        && spawn.permissionMode !== 'request-review'
    ) {
        return spawn
    }
    if (spawn.flavor === 'agy') return { ...spawn, permissionMode: DEFAULT_AGY_PERMISSION_MODE }
    if (spawn.flavor === 'claude') return { ...spawn, permissionMode: DEFAULT_CLAUDE_PERMISSION_MODE }
    if (spawn.flavor === 'codex') return { ...spawn, permissionMode: DEFAULT_CODEX_PERMISSION_MODE }
    const allowed = getPermissionModesForFlavor(spawn.flavor)
    return allowed.length > 0
        ? { ...spawn, permissionMode: getDefaultPermissionModeForFlavor(spawn.flavor) }
        : spawn
}

export class ProactiveAssistantService {
    private readonly deps: ProactiveAssistantDeps
    private readonly eventDebounceMs: number
    private readonly heartbeatIntervalMs: number
    private readonly dailyWakeCap: number
    private readonly digestWindowMs: number
    private readonly proposalTtlMs: number
    private readonly rejectCooldownMs: number
    private unsubscribeBatch: (() => void) | null = null
    private heartbeatTimer: ReturnType<typeof setInterval> | null = null
    private readonly wakingUsers = new Set<string>()
    private readonly executingProposals = new Set<string>()
    private readonly inFlightPulses = new Map<string, InFlightPulse>()
    private readonly recentlySuppressedReady = new Map<string, number>()

    constructor(deps: ProactiveAssistantDeps) {
        this.deps = deps
        this.eventDebounceMs = deps.eventDebounceMs ?? readProactiveEventDebounceMs()
        this.heartbeatIntervalMs = deps.heartbeatIntervalMs ?? readProactiveHeartbeatIntervalMs()
        this.dailyWakeCap = deps.dailyWakeCap ?? readProactiveDailyWakeCap()
        this.digestWindowMs = deps.digestWindowMs ?? DEFAULT_PROACTIVE_DIGEST_WINDOW_MS
        this.proposalTtlMs = deps.proposalTtlMs ?? DEFAULT_PROPOSAL_TTL_MS
        this.rejectCooldownMs = deps.rejectCooldownMs ?? DEFAULT_PROPOSAL_REJECT_COOLDOWN_MS
    }

    private now(): number {
        return this.deps.now?.() ?? Date.now()
    }

    private log(message: string): void {
        (this.deps.log ?? console.warn)(`[ProactiveAssistant] ${message}`)
    }

    /** Start event debounce subscription and periodic heartbeat timer (skipped in dry-run). */
    start(): void {
        if (!this.unsubscribeBatch) {
            this.unsubscribeBatch = this.deps.hubEventRouter.subscribeUserBatch(
                {
                    debounceMs: this.eventDebounceMs,
                    filter: (event) => isHighValueProactiveEvent(event)
                },
                async (workspaceUserId, namespace, events) => {
                    if (this.deps.dryRunMode) return
                    await this.handleEventBatch(workspaceUserId, namespace, events)
                }
            )
        }

        if (!this.deps.dryRunMode && this.heartbeatIntervalMs > 0 && !this.heartbeatTimer) {
            this.heartbeatTimer = setInterval(() => {
                void this.runHeartbeatSweep().catch((error) => {
                    this.log(`heartbeat sweep failed: ${error instanceof Error ? error.message : String(error)}`)
                })
            }, this.heartbeatIntervalMs)
            this.heartbeatTimer.unref?.()
        }
    }

    stop(): void {
        if (this.unsubscribeBatch) {
            this.unsubscribeBatch()
            this.unsubscribeBatch = null
        }
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer)
            this.heartbeatTimer = null
        }
        this.inFlightPulses.clear()
        this.recentlySuppressedReady.clear()
        this.wakingUsers.clear()
    }

    // ---- Track 1: Debounced high-value event wake -------------------------

    async handleEventBatch(
        workspaceUserId: string,
        namespace: string,
        events: readonly WorkGraphEvent[]
    ): Promise<ProactiveWakeOutcome> {
        const highValue = events.filter((event) => isHighValueProactiveEvent(event))
        if (highValue.length === 0) {
            return { woke: false, reason: 'no_actionable_signals' }
        }
        const now = this.now()
        const digest = this.deps.hubEventRouter.getUserEventDigest(namespace, workspaceUserId, {
            windowMs: this.digestWindowMs,
            now
        })
        return await this.wakeUser({
            namespace,
            workspaceUserId,
            trigger: 'event',
            events: highValue,
            digest,
            now
        })
    }

    // ---- Track 2: Periodic zero-cost pre-filtered heartbeat ---------------

    async runHeartbeatSweep(now = this.now()): Promise<Array<{ namespace: string; workspaceUserId: string; outcome: ProactiveWakeOutcome }>> {
        const users = this.deps.store.workspaceUsers.listAll()
        const results: Array<{ namespace: string; workspaceUserId: string; outcome: ProactiveWakeOutcome }> = []
        for (const user of users) {
            try {
                const outcome = await this.runHeartbeatForUser(user.namespace, user.id, now)
                results.push({ namespace: user.namespace, workspaceUserId: user.id, outcome })
            } catch (error) {
                this.log(`heartbeat for ${user.namespace}/${user.id} failed: ${error instanceof Error ? error.message : String(error)}`)
            }
        }
        return results
    }

    async runHeartbeatForUser(
        namespace: string,
        workspaceUserId: string,
        now = this.now()
    ): Promise<ProactiveWakeOutcome> {
        const user = this.deps.store.workspaceUsers.get(workspaceUserId, namespace)
        if (!user) return { woke: false, reason: 'user_not_found' }

        // Zero-LLM-cost pre-filter before touching assistant sessions or daily wake budget.
        const digest = this.deps.hubEventRouter.getUserEventDigest(namespace, workspaceUserId, {
            windowMs: this.digestWindowMs,
            now
        })
        if (!hasActionableHeartbeatDigest(digest)) {
            return { woke: false, reason: 'no_actionable_signals' }
        }

        return await this.wakeUser({
            namespace,
            workspaceUserId,
            trigger: 'heartbeat',
            events: [],
            digest,
            now
        })
    }

    // ---- SyncEvent listener & silent HEARTBEAT_OK suppression -------------

    handleSyncEvent(event: SyncEvent): void {
        if (event.type === 'session-ended' || event.type === 'session-removed') {
            this.inFlightPulses.delete(event.sessionId)
            return
        }
        if (event.type !== 'message-received' || !event.sessionId) return

        const pulse = this.inFlightPulses.get(event.sessionId)
        if (!pulse) return

        const now = this.now()
        if (now - pulse.startedAt > IN_FLIGHT_PULSE_MAX_AGE_MS) {
            this.inFlightPulses.delete(event.sessionId)
            return
        }

        if (isHumanUserMessage(event.message.content)) {
            // The owner joined the conversation; do not suppress their turn.
            this.inFlightPulses.delete(event.sessionId)
            return
        }

        const eventType = extractMessageEventType(event)
        if (eventType === 'ready') {
            return
        }

        const reply = extractAgentReplyText(event.message.content)
        if (reply) {
            pulse.lastReplyText = reply
        }
    }

    /**
     * Called once per `ready` event by `NotificationHub`.
     * Consumes the in-flight proactive pulse and returns true to suppress
     * push notifications when the turn created no proposal and replied with a
     * silent `HEARTBEAT_OK` confirmation (or empty reply).
     */
    consumeQuietReady(sessionId: string): boolean {
        const pulse = this.inFlightPulses.get(sessionId)
        if (!pulse) return false
        this.inFlightPulses.delete(sessionId)

        const now = this.now()
        if (now - pulse.startedAt > IN_FLIGHT_PULSE_MAX_AGE_MS) {
            return false
        }

        const shouldSuppress = this.isSilentPulse(sessionId, pulse)
        if (shouldSuppress) {
            this.recentlySuppressedReady.set(sessionId, now)
        }
        return shouldSuppress
    }

    /** Non-destructive check for secondary listeners (e.g. WeixinService). */
    isQuietPulseInFlight(sessionId: string): boolean {
        const now = this.now()
        const suppressedAt = this.recentlySuppressedReady.get(sessionId)
        if (suppressedAt !== undefined) {
            if (now - suppressedAt <= RECENT_SUPPRESSED_READY_TTL_MS) {
                return true
            }
            this.recentlySuppressedReady.delete(sessionId)
        }

        const pulse = this.inFlightPulses.get(sessionId)
        if (!pulse) return false
        if (now - pulse.startedAt > IN_FLIGHT_PULSE_MAX_AGE_MS) {
            this.inFlightPulses.delete(sessionId)
            return false
        }
        return this.isSilentPulse(sessionId, pulse)
    }

    noteProposalCreatedForSession(sessionId: string): void {
        const pulse = this.inFlightPulses.get(sessionId)
        if (pulse) {
            pulse.proposalCreatedCount += 1
        }
    }

    private isSilentPulse(sessionId: string, pulse: InFlightPulse): boolean {
        if (pulse.proposalCreatedCount > 0) return false
        let replyText = pulse.lastReplyText
        if (replyText === null) {
            const recent = this.deps.store.messages.getMessages(sessionId, 5)
            for (const msg of recent) {
                const extracted = extractAgentReplyText(msg.content)
                if (extracted) {
                    replyText = extracted
                    break
                }
            }
        }
        if (replyText === null) return true
        return isProactiveHeartbeatSilentReply(replyText)
    }

    // ---- Proposal creation, approval execution, and rejection -------------

    createProposal(input: CreateProposalServiceInput): CreateProposalServiceResult {
        const user = this.deps.store.workspaceUsers.get(input.workspaceUserId, input.namespace)
        if (!user) {
            return { ok: false, status: 404, error: 'Workspace user not found' }
        }

        const scopeCheck = this.validateActionScope(input.namespace, user, input.action)
        if (scopeCheck) return scopeCheck

        const now = this.now()
        const expiresAt = input.expiresInHours !== undefined
            ? now + Math.round(input.expiresInHours * 60 * 60_000)
            : now + this.proposalTtlMs

        const result = this.deps.store.assistantProposals.create({
            namespace: input.namespace,
            workspaceUserId: user.id,
            kind: input.kind ?? input.action.type,
            severity: input.severity ?? 'attention',
            title: input.title,
            summary: input.summary,
            rationale: input.rationale,
            action: input.action,
            dedupeKey: input.dedupeKey,
            sourceTrigger: input.sourceTrigger ?? (input.callingSessionId && this.inFlightPulses.has(input.callingSessionId) ? 'proactive' : 'assistant'),
            expiresAt,
            rejectCooldownMs: this.rejectCooldownMs,
            now
        })

        if (result.created) {
            if (input.callingSessionId) {
                this.noteProposalCreatedForSession(input.callingSessionId)
            }
            this.deps.publish({
                type: 'assistant-proposals-updated',
                namespace: input.namespace,
                workspaceUserId: user.id,
                proposalId: result.proposal.id
            })
            if (this.deps.onProposalCreated) {
                try {
                    this.deps.onProposalCreated(result.proposal)
                } catch (error) {
                    this.log(`onProposalCreated hook failed: ${error instanceof Error ? error.message : String(error)}`)
                }
            }
        }

        return {
            ok: true,
            proposal: result.proposal,
            created: result.created,
            deduped: result.deduped,
            dedupeReason: result.dedupeReason
        }
    }

    async approveProposal(
        namespace: string,
        proposalId: string,
        callerWorkspaceUserId?: string
    ): Promise<ApproveProposalResult> {
        const current = this.deps.store.assistantProposals.get(proposalId, namespace)
        if (!current) {
            return { ok: false, status: 404, error: 'Proposal not found' }
        }
        if (callerWorkspaceUserId && current.workspaceUserId !== callerWorkspaceUserId) {
            return { ok: false, status: 403, error: 'Access denied' }
        }
        if (this.executingProposals.has(current.id)) {
            return { ok: false, status: 409, error: 'Proposal is already executing', proposal: current }
        }

        const now = this.now()
        const claimed = this.deps.store.assistantProposals.updateDecision(current.id, namespace, 'approved', { now })
        if (!claimed) {
            const latest = this.deps.store.assistantProposals.get(current.id, namespace)
            return {
                ok: false,
                status: 409,
                error: latest?.status === 'expired' ? 'Proposal has expired' : 'Proposal is no longer open',
                proposal: latest
            }
        }

        this.executingProposals.add(claimed.id)
        try {
            const user = this.deps.store.workspaceUsers.get(claimed.workspaceUserId, namespace)
            let execResult: AssistantProposalExecutionResult
            if (!user) {
                execResult = {
                    ok: false,
                    summary: 'Workspace user not found',
                    error: 'Workspace user not found'
                }
            } else {
                const scopeCheck = this.validateActionScope(namespace, user, claimed.action)
                if (scopeCheck) {
                    execResult = {
                        ok: false,
                        summary: scopeCheck.error,
                        error: scopeCheck.error
                    }
                } else {
                    try {
                        execResult = await this.executeAction(namespace, user, claimed)
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error)
                        execResult = {
                            ok: false,
                            summary: `执行失败：${message}`,
                            error: message
                        }
                    }
                }
            }

            const finishedAt = this.now()
            const finalRow = (execResult.ok
                ? this.deps.store.assistantProposals.markExecuted(claimed.id, namespace, execResult, finishedAt)
                : this.deps.store.assistantProposals.markFailed(claimed.id, namespace, execResult, finishedAt))
                ?? this.deps.store.assistantProposals.get(claimed.id, namespace)
                ?? claimed

            this.deps.publish({
                type: 'assistant-proposals-updated',
                namespace,
                workspaceUserId: finalRow.workspaceUserId,
                proposalId: finalRow.id
            })
            return { ok: true, proposal: finalRow, result: execResult }
        } finally {
            this.executingProposals.delete(claimed.id)
        }
    }

    rejectProposal(
        namespace: string,
        proposalId: string,
        options?: { note?: string; callerWorkspaceUserId?: string }
    ): RejectProposalResult {
        const current = this.deps.store.assistantProposals.get(proposalId, namespace)
        if (!current) {
            return { ok: false, status: 404, error: 'Proposal not found' }
        }
        if (options?.callerWorkspaceUserId && current.workspaceUserId !== options.callerWorkspaceUserId) {
            return { ok: false, status: 403, error: 'Access denied' }
        }

        const note = options?.note?.trim() || null
        const updated = this.deps.store.assistantProposals.updateDecision(current.id, namespace, 'rejected', {
            decisionNote: note,
            now: this.now()
        })
        if (!updated) {
            const latest = this.deps.store.assistantProposals.get(current.id, namespace)
            return {
                ok: false,
                status: 409,
                error: latest?.status === 'expired' ? 'Proposal has expired' : 'Proposal is no longer open',
                proposal: latest
            }
        }

        this.deps.publish({
            type: 'assistant-proposals-updated',
            namespace,
            workspaceUserId: updated.workspaceUserId,
            proposalId: updated.id
        })

        if (note && this.deps.onProposalRejected) {
            try {
                this.deps.onProposalRejected(updated, note)
            } catch (error) {
                this.log(`onProposalRejected hook failed: ${error instanceof Error ? error.message : String(error)}`)
            }
        }

        return { ok: true, proposal: updated }
    }

    // ---- Internal wakeup & prompt builder ---------------------------------

    private async wakeUser(input: {
        namespace: string
        workspaceUserId: string
        trigger: 'event' | 'heartbeat'
        events: readonly WorkGraphEvent[]
        digest: HubUserEventDigest
        now: number
    }): Promise<ProactiveWakeOutcome> {
        const { namespace, workspaceUserId, trigger, events, digest, now } = input
        const userKey = `${namespace}\0${workspaceUserId}`
        if (this.wakingUsers.has(userKey)) {
            return { woke: false, reason: 'pulse_in_flight' }
        }

        const user = this.deps.store.workspaceUsers.get(workspaceUserId, namespace)
        if (!user) {
            return { woke: false, reason: 'user_not_found' }
        }

        const assistantService = this.deps.getAssistantService()
        const engine = this.deps.getSyncEngine()
        if (!assistantService || !engine) {
            return { woke: false, reason: 'assistant_unavailable' }
        }

        const onlineMachines = engine.getOnlineMachinesByNamespace(namespace).map((machine) => machine.id)
        if (onlineMachines.length === 0) {
            return { woke: false, reason: 'no_online_machine' }
        }

        const pinnedMachine = assistantService.getMachineId(namespace, workspaceUserId)
        if (pinnedMachine && !onlineMachines.includes(pinnedMachine)) {
            return { woke: false, reason: 'pinned_machine_offline' }
        }

        const existingSessionId = assistantService.findSessionId(namespace, workspaceUserId)
        if (!existingSessionId && user.paths.length === 0) {
            return { woke: false, reason: 'no_assistant_eligible' }
        }

        if (existingSessionId) {
            const existingSession = engine.getSessionByNamespace(existingSessionId, namespace)
            if (existingSession && this.isSessionBusy(existingSession)) {
                return { woke: false, reason: 'assistant_busy' }
            }
            const existingPulse = this.inFlightPulses.get(existingSessionId)
            if (existingPulse && now - existingPulse.startedAt <= IN_FLIGHT_PULSE_MAX_AGE_MS) {
                return { woke: false, reason: 'pulse_in_flight' }
            }
        }

        const dayKey = formatAssistantProactiveDayKey(now)
        const budget = this.deps.store.assistantProposals.tryConsumeWake(
            namespace,
            workspaceUserId,
            this.dailyWakeCap,
            dayKey,
            trigger,
            now
        )
        if (!budget.allowed) {
            return { woke: false, reason: 'daily_wake_cap_reached' }
        }

        const openProposals = this.deps.store.assistantProposals.listByUser(namespace, workspaceUserId, {
            status: 'open',
            limit: 20,
            now
        })
        const recentRejected = this.deps.store.assistantProposals.listByUser(namespace, workspaceUserId, {
            status: 'rejected',
            limit: 5,
            now
        }).filter((item) => (item.decidedAt ?? item.updatedAt) > now - this.rejectCooldownMs)

        const prompt = buildProactivePulsePrompt({
            trigger,
            events,
            digest,
            openProposals,
            recentRejected
        })

        this.wakingUsers.add(userKey)
        if (existingSessionId) {
            this.inFlightPulses.set(existingSessionId, {
                namespace,
                workspaceUserId,
                startedAt: now,
                proposalCreatedCount: 0,
                lastReplyText: null
            })
        }

        try {
            const sent = await assistantService.send({
                namespace,
                workspaceUserId,
                text: prompt
            })
            if (sent.type === 'error') {
                if (existingSessionId) this.inFlightPulses.delete(existingSessionId)
                return { woke: false, reason: 'send_failed', detail: sent.message }
            }
            if (existingSessionId && existingSessionId !== sent.sessionId) {
                this.inFlightPulses.delete(existingSessionId)
            }
            if (!this.inFlightPulses.has(sent.sessionId)) {
                this.inFlightPulses.set(sent.sessionId, {
                    namespace,
                    workspaceUserId,
                    startedAt: now,
                    proposalCreatedCount: 0,
                    lastReplyText: null
                })
            }
            return {
                woke: true,
                sessionId: sent.sessionId,
                wakesToday: budget.state.wakesToday
            }
        } catch (error) {
            if (existingSessionId) this.inFlightPulses.delete(existingSessionId)
            return {
                woke: false,
                reason: 'send_failed',
                detail: error instanceof Error ? error.message : String(error)
            }
        } finally {
            this.wakingUsers.delete(userKey)
        }
    }

    private isSessionBusy(session: Session): boolean {
        if (!session.active) return false
        if (session.thinking) return true
        if ((session.backgroundAgentCount ?? 0) > 0) return true
        if ((session.backgroundAwaitedCount ?? 0) > 0) return true
        return false
    }

    // ---- Ownership / scope validation -------------------------------------

    private ownsTask(user: StoredWorkspaceUser, task: StoredTask): boolean {
        return isOwnedByWorkspaceUser([task.workdir, task.worktreePath], user.paths)
    }

    private validateAllowedWorkdir(
        user: StoredWorkspaceUser,
        rawWorkdir: string
    ): { ok: true; workdir: string } | { ok: false; status: 400 | 403; error: string } {
        const normalized = normalizeWorkspacePath(rawWorkdir)
        if (!normalized || !normalized.startsWith('/')) {
            return { ok: false, status: 400, error: 'workdir must be an absolute path' }
        }
        const allowedRoots = user.paths
            .map((root) => normalizeWorkspacePath(root))
            .filter((root) => root.startsWith('/'))
        if (!isOwnedByWorkspaceUser([normalized], allowedRoots)) {
            return { ok: false, status: 403, error: 'Directory is outside this person\'s assigned workspace paths' }
        }
        return { ok: true, workdir: normalized }
    }

    private validateActionScope(
        namespace: string,
        user: StoredWorkspaceUser,
        action: AssistantProposalAction
    ): { ok: false; status: 400 | 403 | 404; error: string } | null {
        switch (action.type) {
            case 'batch_merge': {
                for (const taskId of action.taskIds) {
                    const task = this.deps.store.tasks.getByNamespace(taskId, namespace)
                    if (!task || !this.ownsTask(user, task)) {
                        return { ok: false, status: 404, error: `Task ${taskId} not found among this person's tasks` }
                    }
                }
                return null
            }
            case 'recover_stalled':
            case 'recover_quota': {
                const task = this.deps.store.tasks.getByNamespace(action.taskId, namespace)
                if (!task || !this.ownsTask(user, task)) {
                    return { ok: false, status: 404, error: `Task ${action.taskId} not found among this person's tasks` }
                }
                return null
            }
            case 'codify_correction':
            case 'create_goal': {
                const checked = this.validateAllowedWorkdir(user, action.workdir)
                return checked.ok ? null : checked
            }
            case 'gardener_fix': {
                const checked = this.validateAllowedWorkdir(user, action.workdir)
                if (!checked.ok) return checked
                if (action.configId) {
                    const config = this.deps.store.gardener.get(action.configId, namespace)
                    if (config && config.workspaceUserId !== user.id) {
                        return { ok: false, status: 403, error: 'Gardener config belongs to another user' }
                    }
                }
                return null
            }
            case 'custom':
                return null
        }
    }

    // ---- Safe action executors --------------------------------------------

    private resolveDefaultFlavor(namespace: string, user: StoredWorkspaceUser): CreatableAgentFlavor {
        const preferred = this.deps.store.workspaceUsers.getPreferences(user.id, namespace)?.preferences.lastFlavor
        const parsed = CreatableAgentFlavorSchema.safeParse(preferred)
        if (parsed.success) return parsed.data
        return this.deps.store.assistant.getAgent(user.id, namespace)
    }

    private async executeAction(
        namespace: string,
        user: StoredWorkspaceUser,
        proposal: StoredAssistantProposal
    ): Promise<AssistantProposalExecutionResult> {
        const { action } = proposal
        switch (action.type) {
            case 'batch_merge':
                return await this.executeBatchMerge(namespace, user, action)
            case 'recover_stalled':
                return await this.executeRecoverStalled(namespace, user, action)
            case 'recover_quota':
                return await this.executeRecoverQuota(namespace, user, action)
            case 'codify_correction':
                return await this.executeCodifyCorrection(namespace, user, action)
            case 'gardener_fix':
                return await this.executeGardenerFix(namespace, user, action)
            case 'create_goal':
                return await this.executeCreateGoal(namespace, user, action)
            case 'custom':
                return await this.executeCustom(namespace, user, action)
        }
    }

    private async executeBatchMerge(
        namespace: string,
        user: StoredWorkspaceUser,
        action: Extract<AssistantProposalAction, { type: 'batch_merge' }>
    ): Promise<AssistantProposalExecutionResult> {
        const review = this.deps.getTaskReview()
        if (!review) {
            return { ok: false, summary: 'PR 评审服务暂不可用', error: 'TaskReviewService unavailable' }
        }

        const uniqueTaskIds = Array.from(new Set(action.taskIds))
        const mergedTaskIds: string[] = []
        const failedItems: Array<{ id: string; error: string }> = []
        const details: string[] = []
        const deployer = action.deploy ? (this.deps.getDeployer?.() ?? null) : null

        for (const taskId of uniqueTaskIds) {
            const task = this.deps.store.tasks.getByNamespace(taskId, namespace)
            if (!task || !this.ownsTask(user, task)) {
                failedItems.push({ id: taskId, error: 'Task not found or access denied' })
                continue
            }

            const merged = await review.mergePullRequest(task.id, namespace, { method: 'squash' })
            if (merged.outcome !== 'ok') {
                const errText = 'message' in merged && typeof merged.message === 'string'
                    ? merged.message
                    : merged.outcome
                failedItems.push({ id: task.id, error: errText })
                details.push(`${task.title}：合并失败（${errText}）`)
                continue
            }

            mergedTaskIds.push(task.id)
            let line = `${task.title}：PR #${merged.value.number} 已合并`
            if (deployer && deployer.matchesPullUrl(merged.value.url) && merged.value.mergeCommitSha) {
                const dep = await deployer.startCheckForPull({
                    url: merged.value.url,
                    number: merged.value.number,
                    mergeCommit: merged.value.mergeCommitSha,
                    title: merged.value.title ?? null,
                    taskTitle: task.title,
                    sessionId: task.currentSessionId ?? null
                }).catch((error: unknown) => ({
                    ok: false as const,
                    error: error instanceof Error ? error.message : String(error)
                }))
                if (dep.ok) {
                    line += dep.queued ? '（已加入部署队列）' : '（已触发部署检查）'
                } else {
                    line += `（部署触发失败：${dep.error}）`
                }
            }
            details.push(line)
        }

        const ok = mergedTaskIds.length > 0 && failedItems.length === 0
        const summary = failedItems.length === 0
            ? `已合并 ${mergedTaskIds.length} 个 PR`
            : `已合并 ${mergedTaskIds.length}/${uniqueTaskIds.length} 个 PR，${failedItems.length} 个失败`
        return {
            ok,
            summary,
            details,
            mergedTaskIds,
            ...(failedItems.length > 0 ? { failedItems, error: failedItems.map((item) => `${item.id}: ${item.error}`).join('; ') } : {})
        }
    }

    private async executeRecoverStalled(
        namespace: string,
        user: StoredWorkspaceUser,
        action: Extract<AssistantProposalAction, { type: 'recover_stalled' }>
    ): Promise<AssistantProposalExecutionResult> {
        const task = this.deps.store.tasks.getByNamespace(action.taskId, namespace)
        if (!task || !this.ownsTask(user, task)) {
            return { ok: false, summary: '任务不存在或无权操作', error: 'Task not found or access denied' }
        }

        const orchestrator = this.deps.getTaskOrchestrator()
        if (action.mode === 'cancel') {
            if (!orchestrator) return { ok: false, summary: '任务编排服务暂不可用', error: 'TaskOrchestrator unavailable' }
            const canceled = await orchestrator.cancelTask(task.id, namespace)
            if (canceled.outcome === 'canceled' || canceled.outcome === 'not-running') {
                return {
                    ok: true,
                    summary: canceled.outcome === 'canceled' ? `已停止卡死任务「${task.title}」` : `任务「${task.title}」已处于停止状态`
                }
            }
            return { ok: false, summary: `停止任务失败：${canceled.outcome}`, error: canceled.outcome }
        }

        if (action.mode === 'restart') {
            if (!orchestrator) return { ok: false, summary: '任务编排服务暂不可用', error: 'TaskOrchestrator unavailable' }
            await orchestrator.cancelTask(task.id, namespace).catch(() => {})
            const started = await orchestrator.startTask(task.id, namespace, { origin: 'user' })
            if (started.outcome === 'started') {
                return {
                    ok: true,
                    summary: `已重启任务「${task.title}」`,
                    createdSessionId: started.sessionId
                }
            }
            const errText = 'message' in started ? started.message : started.outcome
            return { ok: false, summary: `重启任务失败：${errText}`, error: errText }
        }

        // mode === 'handoff'
        return await this.handoffTaskSession(
            namespace,
            task,
            action.targetFlavor,
            'The previous agent run stalled without progress. Inspect the workspace and continue from where it left off.'
        )
    }

    private async executeRecoverQuota(
        namespace: string,
        user: StoredWorkspaceUser,
        action: Extract<AssistantProposalAction, { type: 'recover_quota' }>
    ): Promise<AssistantProposalExecutionResult> {
        const task = this.deps.store.tasks.getByNamespace(action.taskId, namespace)
        if (!task || !this.ownsTask(user, task)) {
            return { ok: false, summary: '任务不存在或无权操作', error: 'Task not found or access denied' }
        }

        return await this.handoffTaskSession(
            namespace,
            task,
            action.targetFlavor,
            'The previous agent hit a quota or authentication limit. Take over the conversation and complete the task.'
        )
    }

    private async handoffTaskSession(
        namespace: string,
        task: StoredTask,
        requestedFlavor: CreatableAgentFlavor | undefined,
        instruction: string
    ): Promise<AssistantProposalExecutionResult> {
        const engine = this.deps.getSyncEngine()
        if (!engine) {
            return { ok: false, summary: '会话引擎暂不可用', error: 'SyncEngine unavailable' }
        }
        if (!task.currentSessionId) {
            return { ok: false, summary: `任务「${task.title}」尚无会话可交接`, error: 'Task has no session to hand off' }
        }

        const source = engine.getSessionByNamespace(task.currentSessionId, namespace)
        const taskSpawnFlavor = isObject(task.spawn) && typeof task.spawn.flavor === 'string' ? task.spawn.flavor : null
        const currentFlavor = source?.metadata?.flavor ?? taskSpawnFlavor ?? null
        const targetFlavor = requestedFlavor ?? pickAlternativeFlavor(currentFlavor)

        const orchestrator = this.deps.getTaskOrchestrator()
        if (orchestrator) {
            await orchestrator.cancelTask(task.id, namespace).catch(() => {})
        }

        const result = await engine.handoffSession(task.currentSessionId, namespace, {
            agent: targetFlavor,
            instruction,
            includeToolSummary: true,
            includeScratchlist: true
        })

        if (result.type === 'success') {
            return {
                ok: true,
                summary: `已将任务「${task.title}」转交至 ${targetFlavor}`,
                createdSessionId: result.sessionId
            }
        }
        return {
            ok: false,
            summary: `会话转交失败：${result.message}`,
            error: result.message
        }
    }

    private async executeCodifyCorrection(
        namespace: string,
        user: StoredWorkspaceUser,
        action: Extract<AssistantProposalAction, { type: 'codify_correction' }>
    ): Promise<AssistantProposalExecutionResult> {
        const checked = this.validateAllowedWorkdir(user, action.workdir)
        if (!checked.ok) {
            return { ok: false, summary: checked.error, error: checked.error }
        }

        if (action.target === 'memory') {
            const memory = this.createUniqueRepoFeedbackMemory({
                namespace,
                workspaceUserId: user.id,
                workdir: checked.workdir,
                title: action.title,
                description: action.description,
                body: action.content
            })
            this.deps.publish({
                type: 'assistant-memory-updated',
                namespace,
                workspaceUserId: user.id,
                memoryId: memory.id
            })
            return {
                ok: true,
                summary: `已写入仓库记忆「${memory.name}」`,
                createdMemoryId: memory.id
            }
        }

        const assistantSessionId = this.deps.getAssistantService()?.findSessionId(namespace, user.id) ?? 'proactive'
        const prompt = buildCorrectionTaskPrompt({
            target: action.target,
            title: action.title,
            description: action.description,
            content: action.content,
            sessionId: assistantSessionId
        })
        const spawn = ensureAutonomousPermissionMode({ flavor: this.resolveDefaultFlavor(namespace, user) })
        const shouldStart = action.autoStart === true

        const created = await createAndStartTask(
            {
                store: this.deps.store,
                getSyncEngine: this.deps.getSyncEngine,
                getTaskOrchestrator: this.deps.getTaskOrchestrator,
                isReviewing: this.deps.isReviewing,
                publish: this.deps.publish
            },
            {
                namespace,
                title: action.title,
                prompt,
                workdir: checked.workdir,
                spawn,
                column: shouldStart ? undefined : 'backlog',
                isolation: 'worktree',
                start: shouldStart,
                workspaceUserId: user.id
            }
        )
        if (!created.ok) {
            return { ok: false, summary: `创建固化任务失败：${created.error}`, error: created.error }
        }

        const sessionId = created.start?.outcome === 'started' ? created.start.sessionId : undefined
        return {
            ok: true,
            summary: shouldStart && sessionId
                ? `已创建并启动固化任务「${created.row.title}」`
                : `已创建固化任务「${created.row.title}」（待办）`,
            createdTaskId: created.row.id,
            ...(sessionId ? { createdSessionId: sessionId } : {})
        }
    }

    private createUniqueRepoFeedbackMemory(input: {
        namespace: string
        workspaceUserId: string
        workdir: string
        title: string
        description: string
        body: string
    }): StoredAssistantMemory {
        const baseName = slugifyMemoryName(input.title)
        const scopeRef = assistantRepoKey(input.workdir)
        for (let attempt = 0; attempt <= 20; attempt += 1) {
            const suffix = attempt === 0 ? '' : `-${attempt + 1}`
            const candidate = `${baseName.slice(0, Math.max(1, ASSISTANT_MEMORY_NAME_MAX_LENGTH - suffix.length))}${suffix}`
            try {
                return this.deps.store.assistant.createMemory({
                    namespace: input.namespace,
                    workspaceUserId: input.workspaceUserId,
                    scope: 'repo',
                    scopeRef,
                    name: candidate,
                    description: input.description,
                    type: 'feedback',
                    body: input.body,
                    author: 'human',
                    source: null
                })
            } catch (error) {
                if (!(error instanceof AssistantMemoryNameTakenError)) throw error
            }
        }
        const fallbackSuffix = `-${Date.now().toString(36)}`
        const fallbackName = `${baseName.slice(0, Math.max(1, ASSISTANT_MEMORY_NAME_MAX_LENGTH - fallbackSuffix.length))}${fallbackSuffix}`
        return this.deps.store.assistant.createMemory({
            namespace: input.namespace,
            workspaceUserId: input.workspaceUserId,
            scope: 'repo',
            scopeRef,
            name: fallbackName,
            description: input.description,
            type: 'feedback',
            body: input.body,
            author: 'human',
            source: null
        })
    }

    private async executeGardenerFix(
        namespace: string,
        user: StoredWorkspaceUser,
        action: Extract<AssistantProposalAction, { type: 'gardener_fix' }>
    ): Promise<AssistantProposalExecutionResult> {
        const checked = this.validateAllowedWorkdir(user, action.workdir)
        if (!checked.ok) {
            return { ok: false, summary: checked.error, error: checked.error }
        }
        const spawn = ensureAutonomousPermissionMode({ flavor: this.resolveDefaultFlavor(namespace, user) })
        const shouldStart = action.autoStart === true

        const created = await createAndStartTask(
            {
                store: this.deps.store,
                getSyncEngine: this.deps.getSyncEngine,
                getTaskOrchestrator: this.deps.getTaskOrchestrator,
                isReviewing: this.deps.isReviewing,
                publish: this.deps.publish
            },
            {
                namespace,
                title: action.title,
                prompt: action.prompt,
                workdir: checked.workdir,
                spawn,
                column: shouldStart ? undefined : 'backlog',
                isolation: 'worktree',
                start: shouldStart,
                workspaceUserId: user.id
            }
        )
        if (!created.ok) {
            return { ok: false, summary: `创建修复任务失败：${created.error}`, error: created.error }
        }

        const sessionId = created.start?.outcome === 'started' ? created.start.sessionId : undefined
        return {
            ok: true,
            summary: shouldStart && sessionId
                ? `已创建并启动修复任务「${created.row.title}」`
                : `已创建修复任务「${created.row.title}」（待办）`,
            createdTaskId: created.row.id,
            ...(sessionId ? { createdSessionId: sessionId } : {})
        }
    }

    private async executeCreateGoal(
        namespace: string,
        user: StoredWorkspaceUser,
        action: Extract<AssistantProposalAction, { type: 'create_goal' }>
    ): Promise<AssistantProposalExecutionResult> {
        const checked = this.validateAllowedWorkdir(user, action.workdir)
        if (!checked.ok) {
            return { ok: false, summary: checked.error, error: checked.error }
        }
        const goalLead = this.deps.getGoalLead?.() ?? null
        const engine = this.deps.getSyncEngine()
        if (!goalLead || !engine) {
            return { ok: false, summary: '目标引擎暂不可用', error: 'GoalLead or SyncEngine unavailable' }
        }

        const selected = await selectMachineForHub({
            engine,
            store: this.deps.store,
            namespace,
            workdir: checked.workdir,
            workspaceUserId: user.id
        })
        if (!selected) {
            return { ok: false, summary: '当前无在线执行机可启动目标', error: 'No online machine available' }
        }

        const preferredFlavor = this.resolveDefaultFlavor(namespace, user)
        const leadFlavor = isGoalLeadFlavor(preferredFlavor) ? preferredFlavor : 'claude'
        const created = await goalLead.create(namespace, user, {
            workspaceUserId: user.id,
            workdir: checked.workdir,
            title: action.title,
            text: action.text,
            machineId: selected.id,
            spawn: { flavor: leadFlavor }
        })
        if (!created.ok) {
            return { ok: false, summary: `创建目标失败：${created.error}`, error: created.error }
        }

        return {
            ok: true,
            summary: `已发起目标「${created.value.title}」`,
            createdGoalId: created.value.id,
            createdTaskId: created.value.leadTaskId
        }
    }

    private async executeCustom(
        namespace: string,
        user: StoredWorkspaceUser,
        action: Extract<AssistantProposalAction, { type: 'custom' }>
    ): Promise<AssistantProposalExecutionResult> {
        const assistantService = this.deps.getAssistantService()
        if (!assistantService) {
            return { ok: false, summary: '个人助手服务暂不可用', error: 'AssistantService unavailable' }
        }
        const sent = await assistantService.send({
            namespace,
            workspaceUserId: user.id,
            text: action.instruction
        })
        if (sent.type === 'error') {
            return { ok: false, summary: `下发助手指令失败：${sent.message}`, error: sent.message }
        }
        return {
            ok: true,
            summary: '已将批准指令发送给个人助手执行',
            createdSessionId: sent.sessionId
        }
    }
}

export function buildProactivePulsePrompt(input: {
    trigger: 'event' | 'heartbeat'
    events: readonly WorkGraphEvent[]
    digest: HubUserEventDigest
    openProposals: readonly StoredAssistantProposal[]
    recentRejected: readonly StoredAssistantProposal[]
}): string {
    const headline = input.trigger === 'event'
        ? `事件巡检（${input.events.length} 条信号）`
        : '周期心跳巡检'

    const lines: string[] = [
        `${ASSISTANT_PROACTIVE_MARKER} ${headline}`,
        ''
    ]

    if (input.events.length > 0) {
        lines.push('## 新触发事件')
        for (const event of input.events.slice(0, 10)) {
            lines.push(`- [${event.eventType}] ${clampInline(event.summary ?? event.eventType, 200)}`)
        }
        lines.push('')
    }

    const digestLines: string[] = []
    if (input.digest.stalledTasks.length > 0) {
        digestLines.push(
            `- 卡死任务 (${input.digest.stalledTasks.length})：`
            + input.digest.stalledTasks.slice(0, 5)
                .map((item) => `${item.title ?? item.taskId}(id=${item.taskId}, 静默${item.silentMinutes}m)`)
                .join('；')
        )
    }
    if (input.digest.quotaBlockedTasks.length > 0) {
        digestLines.push(
            `- 配额/认证受阻 (${input.digest.quotaBlockedTasks.length})：`
            + input.digest.quotaBlockedTasks.slice(0, 5)
                .map((item) => `${item.title ?? item.taskId}(id=${item.taskId}${item.error ? `, ${clampInline(item.error, 80)}` : ''})`)
                .join('；')
        )
    }
    if (input.digest.escalatedTasks.length > 0) {
        digestLines.push(
            `- CI/自动审升级 (${input.digest.escalatedTasks.length})：`
            + input.digest.escalatedTasks.slice(0, 5)
                .map((item) => `${item.title ?? item.taskId}(id=${item.taskId}, ${clampInline(item.reason, 80)})`)
                .join('；')
        )
    }
    if (input.digest.mergeablePrs.length > 0) {
        digestLines.push(
            `- 绿灯可合 PR (${input.digest.mergeablePrs.length})：`
            + input.digest.mergeablePrs.slice(0, 8)
                .map((item) => `${item.repoName}#${item.prNumber}(taskId=${item.taskId})`)
                .join('、')
        )
    }
    const repeatedClusters = input.digest.correctionClusters.filter((cluster) => cluster.totalCount >= 2)
    if (repeatedClusters.length > 0) {
        digestLines.push(
            `- 重复打回/纠偏 (${repeatedClusters.length} 仓)：`
            + repeatedClusters.slice(0, 4)
                .map((cluster) => `${cluster.repo}(打回${cluster.rejectionCount}/纠偏${cluster.correctionCount})`)
                .join('；')
        )
    }
    if (input.digest.gardenerFindings.length > 0) {
        digestLines.push(
            `- 园丁新发现 (${input.digest.gardenerFindings.length})：`
            + input.digest.gardenerFindings.slice(0, 4)
                .map((item) => `${item.configName ?? item.workdir}(新增${item.newFindings}, GUI回归${item.guiRegressionCount})`)
                .join('；')
        )
    }
    if (input.digest.goalsNeedingOwner.length > 0) {
        digestLines.push(
            `- 待介入目标 (${input.digest.goalsNeedingOwner.length})：`
            + input.digest.goalsNeedingOwner.slice(0, 4)
                .map((item) => `${item.title ?? item.goalId}(${item.phase}: ${clampInline(item.reason, 80)})`)
                .join('；')
        )
    }

    if (digestLines.length > 0) {
        lines.push('## 当前摘要', ...digestLines, '')
    }

    if (input.openProposals.length > 0) {
        lines.push('## 当前已打开的提案（请勿重复提交）')
        for (const proposal of input.openProposals.slice(0, 10)) {
            lines.push(`- [${proposal.kind}] ${proposal.title}${proposal.dedupeKey ? ` (dedupeKey=${proposal.dedupeKey})` : ''}`)
        }
        lines.push('')
    }

    if (input.recentRejected.length > 0) {
        lines.push('## 近期主人已忽略/驳回的提案（避免重复打扰）')
        for (const proposal of input.recentRejected) {
            lines.push(
                `- [${proposal.kind}] ${proposal.title}`
                + (proposal.decisionNote ? `（原因：${clampInline(proposal.decisionNote, 100)}）` : '')
            )
        }
        lines.push('')
    }

    lines.push(
        '## 行动准则',
        '- 仅当确实有值得主人一键拍板的高价值动作时，调用 `propose_action` 提交结构化建议单（务必设置稳定 `dedupeKey`），不要擅自直接执行合并/取消/重启等变更操作。',
        `- 如果当前没有需要主人拍板的事项（或已有相同待审批提案、或主人近期刚驳回同类建议），请不要调用 \`propose_action\`，仅回复 \`${ASSISTANT_HEARTBEAT_OK_TOKEN}\` 即可（系统会自动静默，零打扰）。`
    )

    return lines.join('\n')
}
