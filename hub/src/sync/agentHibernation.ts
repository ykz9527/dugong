import type { LocalResumeTarget } from '@hapi/protocol'
import { unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol/messages'
import type { Machine, Session, SyncEvent } from '@hapi/protocol/types'
import type { Server } from 'socket.io'
import type { Store } from '../store'
import type { TerminalRegistry } from '../socket/terminalRegistry'
import type { SSEManager } from '../sse/sseManager'

const DEFAULT_IDLE_MS = 30 * 60 * 1000
const MIN_IDLE_MS = 60_000
const MAX_IDLE_MS = 24 * 60 * 60 * 1000
const DEFAULT_SCAN_INTERVAL_MS = 60_000
const MIN_SCAN_INTERVAL_MS = 1_000

export type WakeHibernatedSessionResult =
    | { type: 'success'; sessionId: string; woke: boolean }
    | { type: 'not-hibernated'; sessionId: string }
    | { type: 'error'; message: string; code?: string }

type AgentHibernationConfig = {
    enabled: boolean
    idleMs: number
    scanIntervalMs: number
}

type HibernationBlockReason =
    | 'idle_state'
    | 'viewer_active'
    | 'terminal_attached'
    | 'pending_work'
    | 'task_goal_or_transition'
    | 'not_resumable_or_offline'
    | 'idle_window_not_elapsed'
    | 'in_flight_race'

type HibernationEligibility =
    | { eligible: true; effectiveIdleAt: number }
    | { eligible: false; reason: HibernationBlockReason }

type AgentHibernationScanResult = {
    scanned: number
    hibernated: string[]
    skipped: Array<{ sessionId: string; reason: HibernationBlockReason }>
}

type HibernationSyncEngineDeps = {
    getSessions: () => Session[]
    getSession: (sessionId: string) => Session | undefined
    subscribe: (listener: (event: SyncEvent) => void) => () => void
    resolveLocalResumeTarget: (
        sessionId: string,
        namespace: string
    ) => { type: 'success'; target: LocalResumeTarget } | { type: 'error'; message: string; code?: string }
    resolveOnlineMachineForSession: (
        session: Session,
        namespace: string,
        options?: { strictMachineId?: boolean }
    ) => Machine | null
    hasInFlightSessionTransition: (sessionId: string) => boolean
    hibernateSession: (sessionId: string) => Promise<boolean>
    hibernationCoordinator: SessionHibernationCoordinator
}

type AgentHibernationDeps = {
    syncEngine: HibernationSyncEngineDeps
    store: Pick<Store, 'tasks' | 'taskGoals' | 'messages'>
    sseManager: Pick<SSEManager, 'hasVisibleSessionViewer' | 'subscribeSessionVisibility'>
    terminalRegistry: Pick<TerminalRegistry, 'countForSession'>
    getAgentTerminalSubscriberCount: (sessionId: string) => number
    env?: NodeJS.ProcessEnv
    enabled?: boolean
    idleMs?: number
    scanIntervalMs?: number
    dryRunMode?: boolean
    now?: () => number
    log?: (message: string) => void
}

function clampIdleMs(value: number): number {
    return Math.min(MAX_IDLE_MS, Math.max(MIN_IDLE_MS, Math.trunc(value)))
}

function parseEnabledEnv(raw: string | undefined): boolean {
    if (raw === undefined) return true
    const normalized = raw.trim().toLowerCase()
    return normalized !== '0' && normalized !== 'false'
}

function parseIdleMsEnv(raw: string | undefined): number {
    if (raw === undefined || raw.trim() === '') return DEFAULT_IDLE_MS
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return DEFAULT_IDLE_MS
    return clampIdleMs(parsed)
}

function parseScanIntervalMsEnv(raw: string | undefined): number {
    if (raw === undefined || raw.trim() === '') return DEFAULT_SCAN_INTERVAL_MS
    const parsed = Number(raw)
    if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_SCAN_INTERVAL_MS
    return Math.max(MIN_SCAN_INTERVAL_MS, Math.trunc(parsed))
}

function readAgentHibernationConfig(env: NodeJS.ProcessEnv = process.env): AgentHibernationConfig {
    return {
        enabled: parseEnabledEnv(env.DUGONG_AGENT_HIBERNATION_ENABLED),
        idleMs: parseIdleMsEnv(env.DUGONG_AGENT_HIBERNATION_IDLE_MS),
        scanIntervalMs: parseScanIntervalMsEnv(env.DUGONG_AGENT_HIBERNATION_SCAN_MS)
    }
}

function finiteOrZero(value: number | null | undefined): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/**
 * Per-session concurrency coordinator preventing races between background
 * hibernation, transparent wake, explicit resume, and message delivery.
 */
export class SessionHibernationCoordinator {
    private readonly hibernating = new Map<string, Promise<void>>()
    private readonly activeKillSessionIds = new Set<string>()
    private readonly hibernateInterrupted = new Set<string>()
    private readonly waking = new Map<string, Promise<WakeHibernatedSessionResult>>()
    private readonly resumeInFlightCount = new Map<string, number>()
    private readonly sendInFlightCount = new Map<string, number>()

    isBusy(sessionId: string): boolean {
        return this.hibernating.has(sessionId)
            || this.activeKillSessionIds.has(sessionId)
            || this.hasActiveNonHibernateOperation(sessionId)
    }

    hasActiveNonHibernateOperation(sessionId: string): boolean {
        return this.waking.has(sessionId)
            || (this.resumeInFlightCount.get(sessionId) ?? 0) > 0
            || (this.sendInFlightCount.get(sessionId) ?? 0) > 0
    }

    isHibernating(sessionId: string): boolean {
        return this.hibernating.has(sessionId) || this.activeKillSessionIds.has(sessionId)
    }

    isInterrupted(sessionId: string): boolean {
        return this.hibernateInterrupted.has(sessionId)
    }

    markActiveKill(sessionId: string): () => void {
        this.activeKillSessionIds.add(sessionId)
        return () => {
            this.activeKillSessionIds.delete(sessionId)
        }
    }

    async interruptAndWaitHibernate(sessionId: string): Promise<void> {
        const pending = this.hibernating.get(sessionId)
        if (!pending) return
        this.hibernateInterrupted.add(sessionId)
        await pending.catch(() => {})
    }

    async acquireResumeGuard(sessionId: string): Promise<() => void> {
        this.incrementCount(this.resumeInFlightCount, sessionId)
        try {
            await this.interruptAndWaitHibernate(sessionId)
        } catch (error) {
            this.decrementCount(this.resumeInFlightCount, sessionId)
            throw error
        }
        let released = false
        return () => {
            if (released) return
            released = true
            this.decrementCount(this.resumeInFlightCount, sessionId)
        }
    }

    async acquireSendGuard(sessionId: string): Promise<() => void> {
        this.incrementCount(this.sendInFlightCount, sessionId)
        try {
            await this.interruptAndWaitHibernate(sessionId)
        } catch (error) {
            this.decrementCount(this.sendInFlightCount, sessionId)
            throw error
        }
        let released = false
        return () => {
            if (released) return
            released = true
            this.decrementCount(this.sendInFlightCount, sessionId)
        }
    }

    async runHibernate(sessionId: string, task: () => Promise<boolean>): Promise<boolean> {
        if (this.isBusy(sessionId)) {
            return false
        }
        let hibernated = false
        const run = (async () => {
            try {
                hibernated = await task()
            } finally {
                this.hibernating.delete(sessionId)
                this.hibernateInterrupted.delete(sessionId)
            }
        })()
        this.hibernating.set(sessionId, run)
        await run
        return hibernated
    }

    runSingleFlightWake(
        sessionId: string,
        task: () => Promise<WakeHibernatedSessionResult>
    ): Promise<WakeHibernatedSessionResult> {
        const existing = this.waking.get(sessionId)
        if (existing) {
            return existing
        }
        const promise = task().finally(() => {
            if (this.waking.get(sessionId) === promise) {
                this.waking.delete(sessionId)
            }
        })
        this.waking.set(sessionId, promise)
        return promise
    }

    private incrementCount(map: Map<string, number>, key: string): void {
        map.set(key, (map.get(key) ?? 0) + 1)
    }

    private decrementCount(map: Map<string, number>, key: string): void {
        const next = (map.get(key) ?? 0) - 1
        if (next <= 0) {
            map.delete(key)
        } else {
            map.set(key, next)
        }
    }
}

/**
 * Background controller that silently hibernates idle, completed, unviewed
 * agent sessions once all 8 safety gates hold past the configured idle window.
 */
export class AgentHibernationController {
    readonly config: AgentHibernationConfig
    private readonly deps: AgentHibernationDeps
    private readonly lastForegroundViewedAt = new Map<string, number>()
    private readonly unsubscribeVisibility: () => void
    private readonly unsubscribeSync: () => void
    private scanTimer: ReturnType<typeof setInterval> | null = null
    private scanInFlight = false
    private stopped = false

    constructor(deps: AgentHibernationDeps) {
        this.deps = deps
        const envConfig = readAgentHibernationConfig(deps.env)
        this.config = {
            enabled: deps.enabled ?? envConfig.enabled,
            idleMs: deps.idleMs !== undefined ? clampIdleMs(deps.idleMs) : envConfig.idleMs,
            scanIntervalMs: deps.scanIntervalMs !== undefined
                ? Math.max(1, Math.trunc(deps.scanIntervalMs))
                : envConfig.scanIntervalMs
        }

        this.unsubscribeVisibility = this.deps.sseManager.subscribeSessionVisibility((sessionId, _visible) => {
            this.recordForegroundViewed(sessionId, this.now())
        })
        this.unsubscribeSync = this.deps.syncEngine.subscribe((event) => {
            if (event.type === 'session-removed') {
                this.lastForegroundViewedAt.delete(event.sessionId)
            }
        })
    }

    private now(): number {
        return this.deps.now?.() ?? Date.now()
    }

    private log(message: string): void {
        (this.deps.log ?? console.warn)(`[AgentHibernation] ${message}`)
    }

    private recordForegroundViewed(sessionId: string, at: number): void {
        const prev = this.lastForegroundViewedAt.get(sessionId) ?? 0
        if (at > prev) {
            this.lastForegroundViewedAt.set(sessionId, at)
        }
    }

    start(): void {
        if (this.stopped || !this.config.enabled || this.deps.dryRunMode || this.scanTimer) {
            return
        }
        this.scanTimer = setInterval(() => {
            void this.scan().catch((error) => {
                this.log(`scan failed: ${error instanceof Error ? error.message : String(error)}`)
            })
        }, this.config.scanIntervalMs)
        this.scanTimer.unref?.()
    }

    stop(): void {
        this.stopped = true
        if (this.scanTimer) {
            clearInterval(this.scanTimer)
            this.scanTimer = null
        }
        this.unsubscribeVisibility()
        this.unsubscribeSync()
        this.lastForegroundViewedAt.clear()
    }

    evaluateSession(session: Session, now: number = this.now()): HibernationEligibility {
        if (this.deps.syncEngine.hibernationCoordinator.isBusy(session.id)) {
            return { eligible: false, reason: 'in_flight_race' }
        }
        return this.evaluateGatesWithoutHibernateLock(session, now)
    }

    async scan(nowOverride?: number): Promise<AgentHibernationScanResult> {
        if (this.stopped || !this.config.enabled || this.scanInFlight) {
            return { scanned: 0, hibernated: [], skipped: [] }
        }
        this.scanInFlight = true
        const hibernated: string[] = []
        const skipped: Array<{ sessionId: string; reason: HibernationBlockReason }> = []
        let scanned = 0
        try {
            const sessions = this.deps.syncEngine.getSessions()
            for (const session of sessions) {
                if (!session.active) continue
                scanned += 1
                const currentNow = nowOverride ?? this.now()
                const verdict = this.evaluateSession(session, currentNow)
                if (!verdict.eligible) {
                    skipped.push({ sessionId: session.id, reason: verdict.reason })
                    continue
                }
                const ok = await this.hibernateCandidate(session.id, nowOverride)
                if (ok) {
                    hibernated.push(session.id)
                } else {
                    skipped.push({ sessionId: session.id, reason: 'in_flight_race' })
                }
            }
            return { scanned, hibernated, skipped }
        } finally {
            this.scanInFlight = false
        }
    }

    private async hibernateCandidate(sessionId: string, nowOverride?: number): Promise<boolean> {
        const coordinator = this.deps.syncEngine.hibernationCoordinator
        return await coordinator.runHibernate(sessionId, async () => {
            if (this.stopped || coordinator.isInterrupted(sessionId) || coordinator.hasActiveNonHibernateOperation(sessionId)) {
                return false
            }
            const latest = this.deps.syncEngine.getSession(sessionId)
            if (!latest) return false
            const recheck = this.evaluateGatesWithoutHibernateLock(latest, nowOverride ?? this.now())
            if (!recheck.eligible) {
                return false
            }
            return await this.deps.syncEngine.hibernateSession(sessionId)
        })
    }

    private evaluateGatesWithoutHibernateLock(session: Session, now: number): HibernationEligibility {
        if (!this.passesIdleStateGate(session)) {
            return { eligible: false, reason: 'idle_state' }
        }
        if (!this.passesViewerGate(session, now)) {
            return { eligible: false, reason: 'viewer_active' }
        }
        if (!this.passesTerminalGate(session)) {
            return { eligible: false, reason: 'terminal_attached' }
        }
        if (!this.passesPendingWorkGate(session)) {
            return { eligible: false, reason: 'pending_work' }
        }
        if (!this.passesTaskGoalAndTransitionGate(session)) {
            return { eligible: false, reason: 'task_goal_or_transition' }
        }
        if (!this.passesResumableGate(session)) {
            return { eligible: false, reason: 'not_resumable_or_offline' }
        }
        const effectiveIdleAt = this.computeEffectiveIdleAt(session)
        if (now - effectiveIdleAt < this.config.idleMs) {
            return { eligible: false, reason: 'idle_window_not_elapsed' }
        }
        return { eligible: true, effectiveIdleAt }
    }

    // Gate 1: completed turn, idle, and not locally controlled by a human terminal.
    private passesIdleStateGate(session: Session): boolean {
        if (session.active !== true) return false
        if (session.thinking === true) return false
        if (session.activeTurnStartedAt != null) return false
        if (session.derivedToolWork === true) return false
        if (session.agentState?.controlledByUser === true) return false
        return true
    }

    // Gate 2: no visible SSE client viewing this session; refresh foreground leave floor.
    private passesViewerGate(session: Session, now: number): boolean {
        if (this.deps.sseManager.hasVisibleSessionViewer(session.id)) {
            this.recordForegroundViewed(session.id, now)
            return false
        }
        return true
    }

    // Gate 3: neither user shell terminals nor agent-terminal subscribers attached.
    private passesTerminalGate(session: Session): boolean {
        if (this.deps.terminalRegistry.countForSession(session.id) > 0) {
            return false
        }
        if (this.deps.getAgentTerminalSubscriberCount(session.id) > 0) {
            return false
        }
        return true
    }

    // Gate 4: no unsettled background tasks/agents, pending requests, or uninvoked user messages.
    private passesPendingWorkGate(session: Session): boolean {
        if ((session.backgroundTaskCount ?? 0) > 0) return false
        if ((session.backgroundAgentCount ?? 0) > 0) return false
        if ((session.backgroundAwaitedCount ?? 0) > 0) return false

        const requests = session.agentState?.requests
        if (requests && Object.keys(requests).length > 0) return false

        const uninvoked = this.deps.store.messages.getUninvokedLocalMessages(session.id)
        for (const msg of uninvoked) {
            if (unwrapRoleWrappedRecordEnvelope(msg.content)?.role === 'user') {
                return false
            }
        }
        return true
    }

    // Gate 5: no running task run, active goal lead, or in-flight session transition.
    private passesTaskGoalAndTransitionGate(session: Session): boolean {
        if (this.deps.store.tasks.getActiveRunBySession(session.id) !== null) {
            return false
        }
        const task = this.deps.store.tasks.getBySession(session.id)
        if (task) {
            if (task.archivedAt === null && task.column === 'running') return false
            if (this.deps.store.tasks.getActiveRun(task.id) !== null) return false
            const leadGoal = this.deps.store.taskGoals.getByLeadTask(task.id)
            if (leadGoal && leadGoal.status === 'active') return false
        }

        const meta = session.metadata
        const clearOp = meta?.opencodeClearOperation
        if (clearOp && clearOp.state !== 'completed' && clearOp.state !== 'aborted') {
            return false
        }
        if (meta?.piResumeAttempt !== undefined) return false
        if (meta?.ptyResumeAttempt !== undefined) return false
        if (meta?.cursorMigrationState === 'in_progress') return false
        if (this.deps.syncEngine.hasInFlightSessionTransition(session.id)) return false
        return true
    }

    // Gate 6: resumable target exists and an eligible machine is online to wake it later.
    private passesResumableGate(session: Session): boolean {
        if (session.metadata?.supersededBySessionId) return false
        const target = this.deps.syncEngine.resolveLocalResumeTarget(session.id, session.namespace)
        if (target.type !== 'success') return false

        const flavor = target.target.flavor
        const strictMachineId = flavor === 'cursor' || flavor === 'pi'
        const machine = this.deps.syncEngine.resolveOnlineMachineForSession(session, session.namespace, {
            strictMachineId
        })
        if (!machine) return false
        if (flavor === 'pi' && machine.runnerState?.capabilities?.piExistingSessionResume !== true) {
            return false
        }
        return true
    }

    // Gate 7 baseline: latest of activity, thinking, foreground view end, lifecycle change, creation.
    private computeEffectiveIdleAt(session: Session): number {
        return Math.max(
            finiteOrZero(session.updatedAt),
            finiteOrZero(session.thinkingAt),
            finiteOrZero(this.lastForegroundViewedAt.get(session.id)),
            finiteOrZero(session.metadata?.lifecycleStateSince),
            finiteOrZero(session.createdAt)
        )
    }
}

export function createHubAgentHibernation(params: {
    syncEngine: HibernationSyncEngineDeps
    store: Pick<Store, 'tasks' | 'taskGoals' | 'messages'>
    sseManager: Pick<SSEManager, 'hasVisibleSessionViewer' | 'subscribeSessionVisibility'>
    terminalRegistry: Pick<TerminalRegistry, 'countForSession'>
    io: Server
    dryRunMode?: boolean
}): AgentHibernationController {
    return new AgentHibernationController({
        syncEngine: params.syncEngine,
        store: params.store,
        sseManager: params.sseManager,
        terminalRegistry: params.terminalRegistry,
        getAgentTerminalSubscriberCount: (sessionId) =>
            params.io.of('/terminal')?.adapter?.rooms?.get(`agent-session:${sessionId}`)?.size ?? 0,
        dryRunMode: params.dryRunMode
    })
}
