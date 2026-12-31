import { join } from 'node:path'
import { createConfiguration, type ConfigSource } from './configuration'
import { Store, type StoredBugReport, type StoredTask } from './store'
import { SyncEngine, type SyncEvent } from './sync/syncEngine'
import { AgentHibernationController, createHubAgentHibernation } from './sync/agentHibernation'
import { RpcTargetMissingError } from './sync/rpcGateway'
import { extractMessageEventType } from './notifications/eventParsing'
import { TaskOrchestrator } from './sync/taskOrchestrator'
import { TaskQueueService } from './sync/taskQueue'
import { BatchMergeService } from './sync/batchMerge'
import { QuotaHealthTracker, resolveMachineConcurrencyConfig } from './sync/machineSelection'
import { TaskScheduler } from './sync/taskScheduler'
import { AssistantService, ASSISTANT_DEFAULT_MODEL } from './sync/assistantService'
import { AssistantCompaction, readCompactThreshold } from './sync/assistantCompaction'
import { NativeNotificationComposer } from './notifications/nativeNotificationComposer'
import { TaskReviewService } from './sync/taskReview'
import { TaskPrSync } from './sync/taskPrSync'
import { TaskTriggerService } from './sync/taskTriggerService'
import { GardenerService } from './gardener/service'
import { HubEventRouter } from './sync/hubEventRouter'
import { ProactiveAssistantService } from './sync/proactiveAssistant'
import { AutoReviewUnavailableError, TaskAutoReviewService } from './sync/taskAutoReview'
import { readAutoReviewConfig } from './sync/taskAutoReviewPrompt'
import { createAstGrepRuleChecker } from './sync/taskAutoReviewRules'
import type { TaskFeedbackKind, TaskFeedbackMeta } from './sync/taskFeedback'
import { TaskWorktreeService } from './sync/taskWorktree'
import { TaskWorktreeReaper } from './sync/taskWorktreeReaper'
import { SkillRepoService } from './skills/skillRepoService'
import { getSettingsFile, readSettings, readSettingsOrThrow } from './config/settings'
import { isSignInMutedSync, refreshMutedSignIns } from './config/mutedSignIns'
import {
    BUILD_COMMIT,
    HUB_DOMAIN_EVENT,
    TASK_GOAL_ELASTIC_MAX_RUNNING,
    TASK_GOAL_MAX_RUNNING,
    TaskSpawnConfigSchema,
    type CodexCollaborationMode,
    type CopilotAgentMode,
    type PermissionMode
} from '@hapi/protocol'
import { NotificationHub } from './notifications/notificationHub'
import type { NotificationChannel } from './notifications/notificationTypes'
import { HappyBot } from './telegram/bot'
import { startWebServer } from './web/server'
import { installConsoleCapture } from './bugReports/logRing'
import { DugongAuth } from './auth'
import { getOrCreateJwtSecret } from './config/jwtSecret'
import { getOrCreateOwnerId } from './config/ownerId'
import { createSocketServer } from './socket/server'
import { SSEManager } from './sse/sseManager'
import { getOrCreateVapidKeys } from './config/vapidKeys'
import { PushService } from './push/pushService'
import { PushNotificationChannel } from './push/pushNotificationChannel'
import { BugReportForwarder, readBugCenterConfig } from './bugReports/forwarder'
import { notifyBugReportUpdate, notifyFollowers, readBugAdmins, resolveBugAdminUsers, type BugReportUpdate } from './bugReports/notify'
import { BugTriageService, createTriageBackend, pickHostMachine } from './bugReports/triage'
import { BugFixService, readBugfixConfig } from './bugReports/fixer'
import { readIdleTurn } from './bugReports/turnState'
import { readDeployConfig } from './deploy/config'
import { cleanupBuild, isCommitAncestorOfLive } from './deploy/run'
import { DeployService, resolveDeployRepoSlug } from './deploy/service'
import { buildHydratedTaskUpdatedEvent } from './handoff/taskSummaries'
import { isDeployRunActive, launchDeployRun, notifyBugAdmins } from './deploy/launch'
import { GIT_HOST_OWNER_NAMESPACE } from './gitHost'
import { FcmService } from './fcm/fcmService'
import { FcmNotificationChannel } from './fcm/fcmNotificationChannel'
import { resolveFcmConfig } from './fcm/fcmConfig'
import { ApnsClient } from './push-ios/apnsClient'
import { RelayClient } from './push-ios/relayClient'
import { IosPushService } from './push-ios/iosPushService'
import { IosPushNotificationChannel } from './push-ios/iosPushChannel'
import { resolveIosPushConfig } from './push-ios/iosPushConfig'
import { VisibilityTracker } from './visibility/visibilityTracker'
import { TunnelManager } from './tunnel'
import { refreshRejectedRelayAuthKey, resolveRelayAuthKey } from './tunnel/relayAuth'
import { waitForTunnelTlsReady } from './tunnel/tlsGate'
import { ServerChanChannel } from './serverchan/channel'
import { WeixinService } from './weixin/service'
import { AssistantChannelService } from './channels/service'
import { GoalLead, computeGoalMaxRunningCards, detectMachineGitRepo, readGoalWakeDebounceMs } from './sync/goalLead'
import { createPilot, readPilotUsers } from './pilot'
import { buildTaskMemoryIndex } from './tasks/taskMemories'
import QRCode from 'qrcode'
import type { Server as BunServer } from 'bun'
import type { WebSocketData } from '@socket.io/bun-engine'

/** Format config source for logging */
function formatSource(source: ConfigSource | 'generated'): string {
    switch (source) {
        case 'env':
            return 'environment'
        case 'file':
            return 'settings.json'
        case 'default':
            return 'default'
        case 'generated':
            return 'generated'
    }
}

type RelayFlagSource = 'default' | '--relay' | '--no-relay'

function resolveRelayFlag(args: string[]): { enabled: boolean; source: RelayFlagSource } {
    let enabled = false
    let source: RelayFlagSource = 'default'

    for (const arg of args) {
        if (arg === '--relay') {
            enabled = true
            source = '--relay'
        } else if (arg === '--no-relay') {
            enabled = false
            source = '--no-relay'
        }
    }

    return { enabled, source }
}

function normalizeOrigin(value: string): string {
    const trimmed = value.trim()
    if (!trimmed) {
        return ''
    }
    try {
        return new URL(trimmed).origin
    } catch {
        return trimmed
    }
}

function normalizeOrigins(origins: string[]): string[] {
    const normalized = origins
        .map(normalizeOrigin)
        .filter(Boolean)
    if (normalized.includes('*')) {
        return ['*']
    }
    return Array.from(new Set(normalized))
}

function mergeCorsOrigins(base: string[], extra: string[]): string[] {
    if (base.includes('*') || extra.includes('*')) {
        return ['*']
    }
    const merged = new Set<string>()
    for (const origin of base) {
        merged.add(origin)
    }
    for (const origin of extra) {
        merged.add(origin)
    }
    return Array.from(merged)
}

export interface HubInstance {
    stop(): Promise<void>
}

export interface StartHubOptions {
    args?: string[]
}

export function logUnhandledRejection(reason: unknown): void {
    if (reason instanceof RpcTargetMissingError) {
        console.warn(`[hub] Unhandled offline RPC (${reason.code}): ${reason.method}`)
        return
    }
    console.error('[hub] Unhandled promise rejection:', reason)
}

function wireQuotaHealthRouterSubscription(
    router: HubEventRouter,
    store: Store,
    tracker: QuotaHealthTracker
): void {
    router.subscribe((domainEvent) => {
        if (domainEvent.eventType !== HUB_DOMAIN_EVENT.TASK_BLOCKED) return
        const payload = domainEvent.payloadJson as {
            taskId?: unknown
            quotaOrAuthUnavailable?: unknown
            quotaOrAuthReason?: unknown
            error?: unknown
        } | null
        if (!payload || payload.quotaOrAuthUnavailable !== true || typeof payload.taskId !== 'string') {
            return
        }
        const task = store.tasks.getByNamespace(payload.taskId, domainEvent.namespace)
        if (!task?.machineId) return
        const parsedSpawn = TaskSpawnConfigSchema.safeParse(task.spawn)
        if (!parsedSpawn.success) return
        const reason = typeof payload.quotaOrAuthReason === 'string'
            ? payload.quotaOrAuthReason
            : typeof payload.error === 'string'
                ? payload.error
                : 'quota or auth unavailable'
        tracker.markDegraded(task.machineId, parsedSpawn.data.flavor, { reason })
    })
}

async function createHubTaskQueue(
    store: Store,
    dataDir: string,
    syncEngine: SyncEngine,
    getTaskOrchestrator: () => TaskOrchestrator | null,
    quotaHealth: QuotaHealthTracker,
    onTaskChanged: (task: StoredTask) => void
): Promise<TaskQueueService> {
    const initialSettings = await readSettings(getSettingsFile(dataDir))
    const queue = new TaskQueueService({
        store,
        getMachinesByNamespace: (namespace) => syncEngine.getMachinesByNamespace(namespace),
        getMachine: (machineId) => syncEngine.getMachine(machineId),
        checkPathsExist: (machineId, paths) => syncEngine.checkPathsExist(machineId, paths),
        launchTask: async (taskId, namespace, startOptions) => {
            const orchestrator = getTaskOrchestrator()
            if (!orchestrator) return { outcome: 'task-not-found' }
            return await orchestrator.startTask(taskId, namespace, {
                origin: startOptions?.origin,
                prompt: startOptions?.prompt,
                bypassQueue: true
            })
        },
        onTaskChanged,
        quotaHealth,
        getConcurrencyConfig: () => resolveMachineConcurrencyConfig({ settings: initialSettings }),
        stateFile: join(dataDir, 'task-queue.json')
    })
    await queue.start()
    syncEngine.subscribe((event) => queue.handleSyncEvent(event))
    return queue
}

function createHubBatchMerge(
    store: Store,
    review: TaskReviewService,
    syncEngine: SyncEngine,
    orchestrator: TaskOrchestrator,
    onTaskChanged: (task: StoredTask) => void
): BatchMergeService {
    return new BatchMergeService({
        store,
        review,
        isSessionActive: (sessionId) => syncEngine.getSession(sessionId)?.active === true,
        sendMessage: async (sessionId, text, meta) => {
            await syncEngine.sendMessage(sessionId, {
                text,
                sentFrom: 'automation',
                automation: 'conflict',
                ...(meta ? { automationMeta: meta } : {})
            })
        },
        continueTask: (taskId, namespace, continueOptions) =>
            orchestrator.continueTask(taskId, namespace, continueOptions),
        onTaskChanged
    })
}

function resolveElasticGoalMaxRunning(
    taskQueue: TaskQueueService | null,
    namespace: string,
    cardBudget: number,
    runningCards: number
): number {
    const capacity = taskQueue?.getCapacitySummary(namespace)
    if (!capacity) return TASK_GOAL_MAX_RUNNING
    return computeGoalMaxRunningCards({
        totalOnlineCapacity: capacity.totalCapacity,
        totalAvailableSlots: capacity.totalAvailableSlots,
        goalRunningCards: runningCards,
        cardBudget,
        minRunning: TASK_GOAL_MAX_RUNNING,
        maxRunning: TASK_GOAL_ELASTIC_MAX_RUNNING
    })
}

export async function startHub(options: StartHubOptions = {}): Promise<HubInstance> {
    // Before the first line, so bug reports can carry the hub's own log.
    installConsoleCapture()
    console.log('dugong hub starting...')
    const dryRunMode = process.env.DUGONG_DRY_RUN === '1'
    if (dryRunMode) {
        console.log('[Hub] Dry-run mode enabled: skipping external pollers and outbound wake timers')
    }

    // Bun exits on an unhandled rejection. One stray promise in a timer or a
    // background service must not drop every session and terminal with it.
    if (!process.listeners('unhandledRejection').includes(logUnhandledRejection)) {
        process.on('unhandledRejection', logUnhandledRejection)
    }

    let syncEngine: SyncEngine | null = null
    let agentHibernation: AgentHibernationController | null = null
    let taskOrchestrator: TaskOrchestrator | null = null
    let taskQueue: TaskQueueService | null = null
    let batchMerge: BatchMergeService | null = null
    const quotaHealthTracker = new QuotaHealthTracker()
    let assistantService: AssistantService | null = null
    let taskReview: TaskReviewService | null = null
    let taskPrSync: TaskPrSync | null = null
    let taskWorktree: TaskWorktreeService | null = null
    let taskWorktreeReaper: TaskWorktreeReaper | null = null
    let skillRepoService: SkillRepoService | null = null
    let taskScheduler: TaskScheduler | null = null
    let taskTriggers: TaskTriggerService | null = null
    let goalLead: GoalLead | null = null
    let gardenerService: GardenerService | null = null
    let taskAutoReview: TaskAutoReviewService | null = null
    let hubEventRouter: HubEventRouter | null = null
    let proactiveAssistant: ProactiveAssistantService | null = null
    let happyBot: HappyBot | null = null
    let weixinService: WeixinService | null = null
    let assistantChannelService: AssistantChannelService | null = null
    let webServer: BunServer<WebSocketData> | null = null
    let sseManager: SSEManager | null = null
    let visibilityTracker: VisibilityTracker | null = null
    let notificationHub: NotificationHub | null = null
    let tunnelManager: TunnelManager | null = null

    // Load configuration (async - loads from env/file with persistence)
    const notifyImTaskChanged = (task: StoredTask): void => {
        if (dryRunMode) return
        weixinService?.onTaskChanged(task)
        assistantChannelService?.onTaskChanged(task)
    }

    const relayApiDomain = process.env.DUGONG_RELAY_API || 'relay.hapi.run'
    const relayFlag = resolveRelayFlag(options.args ?? process.argv)
    const officialWebUrl = process.env.DUGONG_OFFICIAL_WEB_URL || 'https://app.hapi.run'
    const config = await createConfiguration()
    const baseCorsOrigins = normalizeOrigins(config.corsOrigins)
    const relayCorsOrigin = normalizeOrigin(officialWebUrl)
    const corsOrigins = relayFlag.enabled
        ? mergeCorsOrigins(baseCorsOrigins, relayCorsOrigin ? [relayCorsOrigin] : [])
        : baseCorsOrigins

    // Display CLI API token information
    if (config.cliApiTokenIsNew) {
        console.log('')
        console.log('='.repeat(70))
        console.log('  NEW CLI_API_TOKEN GENERATED')
        console.log('='.repeat(70))
        console.log('')
        console.log(`  Token: ${config.cliApiToken}`)
        console.log('')
        console.log(`  Saved to: ${config.settingsFile}`)
        console.log('')
        console.log('='.repeat(70))
        console.log('')
    } else {
        console.log(`[Hub] CLI_API_TOKEN: loaded from ${formatSource(config.sources.cliApiToken)}`)
    }

    // Display other configuration sources
    console.log(`[Hub] DUGONG_LISTEN_HOST: ${config.listenHost} (${formatSource(config.sources.listenHost)})`)
    console.log(`[Hub] DUGONG_LISTEN_PORT: ${config.listenPort} (${formatSource(config.sources.listenPort)})`)
    console.log(`[Hub] DUGONG_PUBLIC_URL: ${config.publicUrl} (${formatSource(config.sources.publicUrl)})`)

    if (!config.telegramEnabled) {
        console.log('[Hub] Telegram: disabled (no TELEGRAM_BOT_TOKEN)')
    } else {
        const tokenSource = formatSource(config.sources.telegramBotToken)
        console.log(`[Hub] Telegram: enabled (${tokenSource})`)
        const notificationSource = formatSource(config.sources.telegramNotification)
        console.log(`[Hub] Telegram notifications: ${config.telegramNotification ? 'enabled' : 'disabled'} (${notificationSource})`)
    }
    if (config.serverChanSendKey) {
        const source = formatSource(config.sources.serverChanSendKey)
        const notificationSource = formatSource(config.sources.serverChanNotification)
        const backgroundOnlySource = formatSource(config.sources.serverChanBackgroundOnly)
        console.log(`[Hub] ServerChan: enabled (${source})`)
        console.log(`[Hub] ServerChan notifications: ${config.serverChanNotification ? 'enabled' : 'disabled'} (${notificationSource})`)
        console.log(`[Hub] ServerChan background-only: ${config.serverChanBackgroundOnly ? 'enabled' : 'disabled'} (${backgroundOnlySource})`)
    } else {
        console.log('[Hub] ServerChan: disabled (no SERVERCHAN_SENDKEY)')
    }

    // Display tunnel status
    if (relayFlag.enabled) {
        console.log(`[Hub] Tunnel: enabled (${relayFlag.source}), API: ${relayApiDomain}`)
    } else {
        console.log(`[Hub] Tunnel: disabled (${relayFlag.source})`)
    }

    const store = new Store(config.dbPath)
    const jwtSecret = await getOrCreateJwtSecret()
    const dugongAuth = new DugongAuth({
        store,
        jwtSecret,
        baseURL: config.publicUrl || `http://localhost:${config.listenPort}`
    })
    await dugongAuth.initialize({
        bugAdmins: readBugAdmins(),
        pilotUsers: readPilotUsers()
    })
    const vapidKeys = await getOrCreateVapidKeys(config.dataDir)
    const vapidSubject = process.env.VAPID_SUBJECT ?? 'https://github.com/ykz9527/dugong'
    const pushService = new PushService(vapidKeys, vapidSubject, store)

    visibilityTracker = new VisibilityTracker()
    sseManager = new SSEManager(30_000, visibilityTracker)

    const socketServer = createSocketServer({
        store,
        jwtSecret,
        dugongAuth,
        corsOrigins,
        getSession: (sessionId) => {
            if (syncEngine) {
                return syncEngine.getSession(sessionId) ?? null
            }
            return store.sessions.getSession(sessionId)
        },
        onWebappEvent: (event: SyncEvent) => syncEngine?.handleRealtimeEvent(event),
        onSessionAlive: (payload) => syncEngine?.handleSessionAlive(payload),
        onSessionReady: (payload) => syncEngine?.handleSessionReady(payload),
        onSessionEnd: (payload) => syncEngine?.handleSessionEnd(payload),
        onMachineAlive: (payload) => syncEngine?.handleMachineAlive(payload),
        onSessionChildExited: (payload) => syncEngine?.handleSessionChildExited(payload),
        onBackgroundTaskDelta: (sessionId, delta) => syncEngine?.handleBackgroundTaskDelta(sessionId, delta),
        onBackgroundTaskCount: (sessionId, counts) => syncEngine?.handleBackgroundTaskCount(sessionId, counts),
        onSessionActivity: (sessionId, updatedAt) => syncEngine?.recordSessionActivity(sessionId, updatedAt),
        onSessionProgress: (sessionId, report) => syncEngine?.handleSessionProgress(sessionId, report),
        onSweepImmediateQueued: (sessionId, now) => syncEngine?.sweepImmediateQueuedOnSessionEnd(sessionId, now),
        onMessagesConsumed: (sessionId) => syncEngine?.clearQueuedThinkingGrace(sessionId)
    })

    syncEngine = new SyncEngine(store, socketServer.io, socketServer.rpcRegistry, sseManager)
    // Accountable principal for A2A work-graph notify ingest (P3) and unified domain event router.
    const hubOwnerUserId = await getOrCreateOwnerId()
    syncEngine.setHubOwnerUserId(hubOwnerUserId)
    hubEventRouter = new HubEventRouter({
        store,
        getOwnerUserId: () => hubOwnerUserId,
        getSession: (sessionId) => syncEngine?.getSession(sessionId),
        isTaskAutoReviewing: (taskId) => taskAutoReview?.isReviewing(taskId) === true,
        dryRunMode
    })
    wireQuotaHealthRouterSubscription(hubEventRouter, store, quotaHealthTracker)
    syncEngine.subscribe((event) => hubEventRouter?.handleSyncEvent(event))
    // A goal's lead keeps its tools when its session is reopened.
    syncEngine.setGoalLeadPolicy(({ existingSessionId }) => {
        if (!existingSessionId) return null
        const task = store.tasks.getBySession(existingSessionId)
        const goal = task ? store.taskGoals.getByLeadTask(task.id) : null
        return goal ? store.taskGoals.leadMarker(goal.id) : null
    })

    const pilot = createPilot(store.workspaceUsers, readPilotUsers(), (userId) => dugongAuth.isActiveUser(userId))
    syncEngine.setPilotHandoffPolicy(({ existingSessionId }) => {
        if (!existingSessionId) return false
        const task = store.tasks.getBySession(existingSessionId)
        return Boolean(task && pilot.includesTask(task))
    })
    syncEngine.setTaskMemoryPolicy(({ existingSessionId }) => {
        if (!existingSessionId) return null
        const task = store.tasks.getBySession(existingSessionId)
        if (!task) return null
        return buildTaskMemoryIndex(store, pilot, task)
    })

    // Board orchestration: translates session signals into kanban column moves.
    // Started here, before any client can connect, because `start()` also
    // sweeps runs that a previous hub process left marked `running` - a card
    // stuck in that state has no other way out.
    taskOrchestrator = new TaskOrchestrator({
        store,
        getSession: (sessionId) => {
            const session = syncEngine?.getSession(sessionId)
            if (!session) return null
            return {
                id: session.id,
                namespace: session.namespace,
                active: session.active,
                thinking: session.thinking,
                agentState: session.agentState,
                backgroundTaskCount: session.backgroundTaskCount,
                backgroundAgentCount: session.backgroundAgentCount,
                backgroundAwaitedCount: session.backgroundAwaitedCount,
                worktree: session.metadata?.worktree ?? null,
                permissionMode: session.permissionMode,
                lifecycleState: session.metadata?.lifecycleState ?? null
            }
        },
        spawnSession: async (input) => {
            if (!syncEngine) {
                return { type: 'error', message: 'Hub is still starting up' }
            }
            return await syncEngine.spawnSession(
                input.machineId,
                input.directory,
                input.flavor,
                input.model,
                input.modelReasoningEffort,
                input.yolo,
                input.sessionType,
                input.worktreeName,
                input.resumeSessionId,
                input.effort,
                input.permissionMode as PermissionMode | undefined,
                input.serviceTier,
                undefined,
                input.collaborationMode as CodexCollaborationMode | undefined,
                input.copilotAgentMode as CopilotAgentMode | undefined,
                undefined,
                {
                    worktreeBaseRef: input.worktreeBaseRef,
                    sandbox: input.sandbox,
                    pilotHandoff: input.pilotHandoff,
                    taskMemoryIndex: input.taskMemoryIndex,
                    goalLead: input.goalLead
                }
            )
        },
        sendMessage: async (sessionId, text, sendOptions) => {
            if (!syncEngine) {
                throw new Error('Hub is still starting up')
            }
            await syncEngine.sendMessage(sessionId, {
                text,
                sentFrom: 'webapp',
                ...(sendOptions?.handoffAction ? { handoffAction: sendOptions.handoffAction } : {})
            })
        },
        abortSession: async (sessionId) => {
            await syncEngine?.abortSession(sessionId)
        },
        reopenSession: async (sessionId, namespace) => {
            if (!syncEngine) return { type: 'error', message: 'Hub is still starting up' }
            const result = await syncEngine.reopenSession(sessionId, namespace)
            return result.type === 'success'
                ? { type: 'success', sessionId: result.sessionId }
                : { type: 'error', message: result.message }
        },
        renameSession: async (sessionId, name) => {
            await syncEngine?.renameSession(sessionId, name)
        },
        stopSession: async (machineId, sessionId) =>
            await syncEngine?.stopRunnerSession(machineId, sessionId),
        // Room membership is what delivery actually depends on, so it is what
        // gets asked -- the same read `messageService` uses to tell whether a
        // CLI is on the other end. A session flag would not do: `active` is set
        // optimistically when the spawn returns, which is precisely the moment
        // that is too early.
        isSessionAttached: (sessionId) =>
            (socketServer.io.of('/cli').adapter.rooms.get(`session:${sessionId}`)?.size ?? 0) > 0,
        subscribe: (listener) => syncEngine?.subscribe(listener) ?? (() => {}),
        isPilotTask: (task) => pilot.includesTask(task),
        getTaskMemoryIndex: (task) => buildTaskMemoryIndex(store, pilot, task),
        goalLeadFor: (task) => {
            const goal = store.taskGoals.getByLeadTask(task.id)
            return goal ? store.taskGoals.leadMarker(goal.id) : null
        },
        getTaskQueue: () => taskQueue,
        onTaskChanged: (task) => {
            sseManager?.broadcast(buildHydratedTaskUpdatedEvent(store, task, (id) => taskAutoReview?.isReviewing(id) === true, (id) => taskQueue?.getQueueSummary(id) ?? null))
            hubEventRouter?.onTaskChanged(task)
            taskQueue?.onTaskChanged(task)
            notifyImTaskChanged(task)
        }
    })

    // One permanent assistant per workspace user.
    assistantService = new AssistantService({
        store,
        getSession: (sessionId, namespace) => syncEngine?.getSessionByNamespace(sessionId, namespace),
        listSessions: (namespace) => syncEngine?.getSessionsByNamespace(namespace) ?? [],
        onlineMachineIds: (namespace) => syncEngine?.getOnlineMachinesByNamespace(namespace).map((m) => m.id) ?? [],
        spawn: async (machineId, agent, extra) => {
            if (!syncEngine) {
                return { type: 'error', message: 'Hub is still starting up' }
            }
            // The runner ignores the directory for an assistant and picks its own.
            return await syncEngine.spawnSession(
                machineId, '(assistant)', agent, ASSISTANT_DEFAULT_MODEL[agent],
                undefined, undefined, 'simple', undefined, undefined, undefined,
                undefined, undefined, undefined, undefined, undefined, undefined,
                extra
            )
        },
        reopen: async (sessionId, namespace) => {
            if (!syncEngine) {
                return { type: 'error', message: 'Hub is still starting up' }
            }
            const result = await syncEngine.reopenSession(sessionId, namespace)
            if (result.type === 'success') return { type: 'success', sessionId: result.sessionId }
            return { type: 'error', message: result.message }
        },
        send: async (sessionId, payload) => {
            if (!syncEngine) {
                throw new Error('Hub is still starting up')
            }
            await syncEngine.sendMessage(sessionId, payload)
        },
        stop: async (sessionId) => {
            await syncEngine?.archiveSession(sessionId)
        },
        isSessionAttached: (sessionId) =>
            (socketServer.io.of('/cli').adapter.rooms.get(`session:${sessionId}`)?.size ?? 0) > 0
    })

    // Curate memory, then compact, when an assistant's context fills up.
    const assistantCompaction = new AssistantCompaction({
        getSession: (sessionId) => syncEngine?.getSession(sessionId),
        send: async (sessionId, text) => {
            await syncEngine?.sendMessage(sessionId, { text, sentFrom: 'webapp' })
        },
        onCompacted: (sessionId) => assistantService?.forgetContext(sessionId),
        logError: (message) => console.error(message),
        threshold: readCompactThreshold()
    })
    syncEngine.subscribe((event) => assistantCompaction.handle(event))

    // Worktree teardown when a card is deleted. Capability-gated: an older
    // runner has no such handler, and the board degrades to leaving the
    // worktree on disk rather than hanging on an RPC nobody answers.
    taskWorktree = new TaskWorktreeService({
        getMachineCapabilities: (machineId) =>
            syncEngine?.getMachine(machineId)?.metadata?.capabilities ?? null,
        removeWorktree: async (machineId, request) => {
            if (!syncEngine) throw new Error('Hub is still starting up')
            return await syncEngine.removeWorktree(machineId, request)
        }
    })
    const retireTaskSession = async (task: StoredTask): Promise<void> => {
        if (!task.currentSessionId) return
        if (syncEngine?.getSession(task.currentSessionId)?.active === true) {
            await syncEngine.archiveSession(task.currentSessionId).catch(() => {})
        }
        await taskOrchestrator?.retireSession(task)
    }
    const broadcastTaskChanged = (task: StoredTask): void => {
        sseManager?.broadcast(buildHydratedTaskUpdatedEvent(store, task, (id) => taskAutoReview?.isReviewing(id) === true, (id) => taskQueue?.getQueueSummary(id) ?? null))
        hubEventRouter?.onTaskChanged(task)
        goalLead?.onTaskChanged(task)
        taskQueue?.onTaskChanged(task)
        notifyImTaskChanged(task)
    }
    taskQueue = await createHubTaskQueue(store, config.dataDir, syncEngine, () => taskOrchestrator, quotaHealthTracker, broadcastTaskChanged)
    taskWorktreeReaper = new TaskWorktreeReaper({
        store,
        worktree: taskWorktree,
        getOnlineMachineIds: (namespace) =>
            syncEngine?.getOnlineMachinesByNamespace(namespace).map((machine) => machine.id) ?? [],
        isSessionBusy: (sessionId) => {
            const session = syncEngine?.getSession(sessionId)
            if (!session?.active) return false
            if (session.thinking) return true
            if ((session.backgroundAgentCount ?? 0) > 0) return true
            if ((session.backgroundAwaitedCount ?? 0) > 0) return true
            return false
        },
        retireSession: retireTaskSession,
        onTaskChanged: broadcastTaskChanged
    })
    if (!dryRunMode) taskWorktreeReaper.start()
    skillRepoService = new SkillRepoService(store, config.dataDir)
    if (!dryRunMode) skillRepoService.start()
    taskOrchestrator.start()

    // Recurring runs: fires task schedules on their cron. Holds its first
    // fire for the orchestrator's reattach window, so a restart does not race
    // agents that are about to reconnect.
    const orchestrator = taskOrchestrator
    const worktreeService = taskWorktree
    taskScheduler = new TaskScheduler({
        store,
        startTask: (taskId, namespace, startOptions) => orchestrator.startTask(taskId, namespace, startOptions),
        continueTask: (taskId, namespace, continueOptions) => orchestrator.continueTask(taskId, namespace, continueOptions),
        getSession: (sessionId) => {
            const session = syncEngine?.getSession(sessionId)
            if (!session) return null
            return {
                id: session.id,
                namespace: session.namespace,
                active: session.active,
                thinking: session.thinking,
                agentState: session.agentState,
                backgroundTaskCount: session.backgroundTaskCount,
                backgroundAgentCount: session.backgroundAgentCount,
                backgroundAwaitedCount: session.backgroundAwaitedCount
            }
        },
        isMachineOnline: (machineId) => syncEngine?.getMachine(machineId)?.active === true,
        retireSession: (task) => orchestrator.retireSession(task),
        abortSession: async (sessionId) => {
            try {
                await syncEngine?.abortSession(sessionId)
            } catch (error) {
                if (error instanceof RpcTargetMissingError) {
                    console.warn(`[TaskScheduler] abort session ${sessionId} skipped (target offline: ${error.code}, ${error.method})`)
                    return
                }
                throw error
            }
        },
        removeRunWorktree: (task, worktree) =>
            worktreeService.teardown({ ...task, ...worktree }, { keepUnmerged: true }),
        notify: (sessionId, summary) => notificationHub?.notifyTaskSummary(sessionId, { summary, status: 'timed_out' }),
        onTaskChanged: (task) => {
            sseManager?.broadcast(buildHydratedTaskUpdatedEvent(store, task, (id) => taskAutoReview?.isReviewing(id) === true))
            hubEventRouter?.onTaskChanged(task)
            notifyImTaskChanged(task)
        }
    })
    if (!dryRunMode) taskScheduler.start()

    // Review loop: pushes a task branch through the machine's session and opens
    // the pull request against its forge. Tokens are read per call so adding
    // one in Settings takes effect without a restart.
    taskReview = new TaskReviewService({
        store,
        runCommand: async (sessionId, commandOptions) => {
            if (!syncEngine) {
                return { success: false, error: 'Hub is still starting up' }
            }
            return await syncEngine.runBash(sessionId, commandOptions)
        },
        isSessionActive: (sessionId) => syncEngine?.getSession(sessionId)?.active === true,
        probeWorktree: (task) => taskWorktree
            ? taskWorktree.probe(task, { keepUnmerged: true })
            : Promise.resolve({ outcome: 'skipped', reason: 'unsupported-runner' }),
        readTokens: async () => {
            const settings = await readSettingsOrThrow(getSettingsFile(config.dataDir))
            return settings.gitHostTokens
        },
        onTaskChanged: broadcastTaskChanged,
        onPullMerged: (namespace, pull) => {
            void skillRepoService?.syncMatchingPullUrl(namespace, pull.url)
                .catch((error) => console.warn('[skills] Auto-sync after PR merge failed:', error))
        }
    })

    batchMerge = createHubBatchMerge(store, taskReview, syncEngine, orchestrator, broadcastTaskChanged)

    // dugong 2.0 B1 (owner namespace): claim PRs agents open themselves and
    // keep every open one current.
    // B2: feedback goes into the card's own conversation, reopened if the
    // agent has finished, marked as the hub's so it never counts as a
    // person's message.
    const deliverFeedback = async (
        task: StoredTask,
        text: string,
        kind: TaskFeedbackKind,
        meta?: TaskFeedbackMeta
    ): Promise<boolean> => {
        const engine = syncEngine
        if (!engine) return false
        const send = async (sessionId: string) => {
            await engine.sendMessage(sessionId, {
                text,
                sentFrom: 'automation',
                automation: kind,
                ...(meta ? { automationMeta: meta } : {})
            })
            return true
        }
        try {
            const live = task.currentSessionId ? engine.getSession(task.currentSessionId) : undefined
            if (live && (live.active || live.metadata?.lifecycleState === 'hibernated')) return await send(live.id)
            const resumed = await taskOrchestrator?.continueTask(task.id, task.namespace, { origin: 'followup' })
            return resumed?.outcome === 'started' ? await send(resumed.sessionId) : false
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                console.warn(`[TaskPrSync] deliver to ${task.id} skipped (target offline: ${error.code}, ${error.method})`)
                return false
            }
            console.error(`[TaskPrSync] deliver to ${task.id} failed:`, error)
            return false
        }
    }
    const escalateFeedback = (task: StoredTask, message: string): void => {
        console.log(`[TaskPrSync] ${task.id}: ${message}`)
        hubEventRouter?.onCiEscalated(task, message)
        if (task.currentSessionId) notificationHub?.notifyTaskSummary(task.currentSessionId, { summary: message, status: 'failed' })
    }
    // C1 + C2: cross-family one-shot runner review plus deterministic ast-grep rule checks on added lines.
    const autoReviewConfig = readAutoReviewConfig(process.env)
    taskAutoReview = new TaskAutoReviewService({
        store,
        readDiff: (pull) => taskReview.readPullDiff(pull),
        complete: async (request) => {
            const engine = syncEngine
            if (!engine) throw new AutoReviewUnavailableError('hub is starting', { scope: 'all' })
            const machine = autoReviewConfig.machineId
                ? engine.getMachinesByNamespace(GIT_HOST_OWNER_NAMESPACE).find((candidate) => candidate.active && candidate.id === autoReviewConfig.machineId)
                : pickHostMachine(engine)
            if (!machine) throw new AutoReviewUnavailableError('no runner online to review with', { scope: 'all' })
            try {
                return await engine.oneShotPrompt(machine.id, {
                    system: request.system,
                    prompt: request.prompt,
                    ...(request.flavor !== 'claude' ? { flavor: request.flavor } : {}),
                    model: request.model
                })
            } catch (error) {
                throw new AutoReviewUnavailableError(error instanceof Error ? error.message : String(error))
            }
        },
        checkRules: createAstGrepRuleChecker(),
        deliver: deliverFeedback,
        escalate: escalateFeedback,
        flavorOverride: autoReviewConfig.flavorOverride,
        modelOverride: autoReviewConfig.modelOverride,
        onChanged: (taskId) => {
            const row = store.tasks.get(taskId)
            if (row) {
                sseManager?.broadcast(buildHydratedTaskUpdatedEvent(store, row, (id) => taskAutoReview?.isReviewing(id) === true))
                hubEventRouter?.onTaskChanged(row)
            }
        }
    })
    taskPrSync = new TaskPrSync({
        store,
        pilot,
        review: taskReview,
        deliver: deliverFeedback,
        cancelQueuedMessage: async (sessionId, messageId) => {
            await syncEngine?.cancelQueuedMessage(sessionId, messageId)
        },
        escalate: escalateFeedback,
        autoReview: taskAutoReview
    })
    syncEngine.subscribe((event) => taskPrSync?.handleEvent(event))
    if (!dryRunMode) taskPrSync.start()

    // dugong 2.0 F10: intranet-safe GitHub polling triggers (owner namespace).
    taskTriggers = new TaskTriggerService({
        store,
        pilot,
        readTokens: async () => {
            const settings = await readSettingsOrThrow(getSettingsFile(config.dataDir))
            return settings.gitHostTokens
        },
        pickDefaultMachineId: (namespace) => {
            const engine = syncEngine
            if (!engine) return null
            return engine.getOnlineMachinesByNamespace(namespace)[0]?.id ?? null
        },
        startTask: (taskId, namespace) => orchestrator.startTask(taskId, namespace, { origin: 'user' }),
        onTaskChanged: (task) => {
            sseManager?.broadcast(buildHydratedTaskUpdatedEvent(store, task, (id) => taskAutoReview?.isReviewing(id) === true))
            hubEventRouter?.onTaskChanged(task)
            notifyImTaskChanged(task)
        }
    })
    if (!dryRunMode) taskTriggers.start()


    // dugong 2.0 F11: periodic repository hygiene gardener (opt-out auto-watch enabled by default).
    gardenerService = new GardenerService({
        store,
        pilot,
        dataDir: config.dataDir,
        dryRunMode,
        getSyncEngine: () => syncEngine,
        pickDefaultMachineId: (namespace) => {
            const engine = syncEngine
            if (!engine) return null
            return engine.getOnlineMachinesByNamespace(namespace)[0]?.id ?? null
        },
        onTaskChanged: (task) => {
            sseManager?.broadcast(buildHydratedTaskUpdatedEvent(store, task, (id) => taskAutoReview?.isReviewing(id) === true))
            hubEventRouter?.onTaskChanged(task)
            notifyImTaskChanged(task)
        },
        onReportCreated: (notice) => {
            hubEventRouter?.onGardenerNewFindings(notice)
        },
        notifyGuiRegressionFailure: dryRunMode
            ? undefined
            : async (notice) => {
                const count = notice.newFindings.length
                const firstTitle = notice.newFindings[0]?.title ?? 'GUI regression failure'
                const title = `[GUI 回归] ${notice.config.name} 新增 ${count} 项失败`
                const body = count === 1
                    ? firstTitle
                    : `${firstTitle} 等 ${count} 个用例失败`
                const recipientIds = new Set<string>([notice.config.workspaceUserId])
                if (notice.maintainer) {
                    const targetName = notice.maintainer.trim().toLowerCase()
                    for (const user of store.workspaceUsers.list(notice.config.namespace)) {
                        if (user.name.trim().toLowerCase() === targetName) {
                            recipientIds.add(user.id)
                        }
                    }
                }
                await Promise.all(
                    Array.from(recipientIds).map((userId) =>
                        pushService.sendToWorkspaceUser(notice.config.namespace, userId, {
                            title,
                            body,
                            tag: `gardener-gui-${notice.config.id}`,
                            data: {
                                type: 'gardener_gui_regression',
                                url: '/console/gardener'
                            }
                        }).catch((error) => console.warn('[gardener] GUI regression push failed:', error))
                    )
                )
            }
    })
    if (!dryRunMode) gardenerService.start()

    const fcmConfig = resolveFcmConfig(config)

    // Build the optional FCM service early so the native-fallback probe
    // can consult its health gate. When FCM is configured, `fcmService` is
    // shared between the FcmNotificationChannel and the probe so a broken
    // pipeline (expired credentials, sustained 5xx) lets web-push run as
    // a last-resort surface for the namespace instead of silently muting
    // both channels.
    const fcmService = fcmConfig
        ? new FcmService(fcmConfig.projectId, fcmConfig.serviceAccount, store)
        : null

    const notificationChannels: NotificationChannel[] = []

    if (fcmConfig && fcmService) {
        notificationChannels.push(new FcmNotificationChannel(fcmService, sseManager, visibilityTracker, store))
        console.log('[Fcm] Native companion push enabled (project:', fcmConfig.projectId + ')')
    }

    // iOS push (P1): encrypt-then-route sibling of the FCM channel. Ordering
    // matters - both native channels run before PushNotificationChannel so a
    // successful native send sets the nativeGate and suppresses web-push.
    const iosPushConfig = resolveIosPushConfig(config)
    if (iosPushConfig.mode === 'relay') {
        const iosPushService = new IosPushService(new RelayClient(iosPushConfig.relayUrl), store)
        notificationChannels.push(new IosPushNotificationChannel(iosPushService, store))
        console.log(`[Hub] iOS push: relay (${iosPushConfig.source}, url: ${iosPushConfig.relayUrl})`)
    } else if (iosPushConfig.mode === 'apns') {
        const iosPushService = new IosPushService(new ApnsClient(iosPushConfig), store)
        notificationChannels.push(new IosPushNotificationChannel(iosPushService, store))
        console.log(`[Hub] iOS push: apns (${iosPushConfig.env}, topic: ${iosPushConfig.bundleId})`)
    } else {
        console.log(`[Hub] iOS push: off (${iosPushConfig.reason})`)
    }

    notificationChannels.push(
        new PushNotificationChannel(
            pushService,
            sseManager,
            visibilityTracker,
            config.publicUrl,
            new NativeNotificationComposer(store)
        )
    )

    if (config.serverChanSendKey && config.serverChanNotification) {
        notificationChannels.push(new ServerChanChannel(
            config.serverChanSendKey,
            config.publicUrl,
            visibilityTracker,
            config.serverChanBackgroundOnly
        ))
    }

    // Initialize Telegram bot (optional)
    if (config.telegramEnabled && config.telegramBotToken) {
        happyBot = new HappyBot({
            syncEngine,
            botToken: config.telegramBotToken,
            publicUrl: config.publicUrl,
            store
        })
        // Only add to notification channels if notifications are enabled
        if (config.telegramNotification) {
            notificationChannels.push(happyBot)
        }
    }

    // Observe assistant replies for proactive pulse turns BEFORE NotificationHub
    // checks `suppressReady`, so silent `HEARTBEAT_OK` confirmations suppress pushes cleanly.
    syncEngine.subscribe((event) => proactiveAssistant?.handleSyncEvent(event))

    notificationHub = new NotificationHub(syncEngine, notificationChannels, {
        suppressReady: (sessionId) =>
            assistantCompaction.consumeQuietReady(sessionId)
            || Boolean(proactiveAssistant?.consumeQuietReady(sessionId))
    })

    await refreshMutedSignIns(config.dataDir)

    const imServiceDeps = {
        store,
        getSyncEngine: () => syncEngine,
        getAssistantService: () => assistantService,
        publish: (event: SyncEvent) => sseManager?.broadcast(event),
        visibilityTracker,
        suppressReady: (sessionId: string) =>
            assistantCompaction.isQuietCompactionInFlight(sessionId)
            || Boolean(proactiveAssistant?.isQuietPulseInFlight(sessionId)),
        isSignInMuted: (signInKey: string) => isSignInMutedSync(config.dataDir, signInKey)
    }
    weixinService = new WeixinService({
        ...imServiceDeps,
        getProactiveAssistant: () => proactiveAssistant
    })
    assistantChannelService = new AssistantChannelService(imServiceDeps)

    // Bug reports (design §1.4, §2, §5): forward to a center if one is
    // configured, otherwise triage here; route admin-attention states to
    // configured admins and user-facing outcomes (e.g. `deployed`, `needs_info`,
    // admin notes) to reporters and duplicate followers.
    let bugFixer: BugFixService | null = null
    const broadcastBugReportsUpdated = (report?: Pick<StoredBugReport, 'id' | 'namespace' | 'reporterId'>) => {
        const ns = report?.namespace ?? GIT_HOST_OWNER_NAMESPACE
        sseManager.broadcast({
            type: 'bug-reports-updated',
            namespace: ns,
            ...(report ? { reportId: report.id, reporterId: report.reporterId } : {})
        })
        if (ns !== GIT_HOST_OWNER_NAMESPACE) {
            sseManager.broadcast({
                type: 'bug-reports-updated',
                namespace: GIT_HOST_OWNER_NAMESPACE,
                ...(report ? { reportId: report.id, reporterId: null } : {})
            })
        }
    }
    const onBugReportUpdated = (report: StoredBugReport, update: BugReportUpdate) => {
        broadcastBugReportsUpdated(report)
        void notifyBugReportUpdate(pushService, store, readBugAdmins(), report, update, dugongAuth.listActiveAdminUserIds())
        if (update.status === 'queued') void bugFixer?.kick()
    }
    const onForwardedReportUpdated = (report: StoredBugReport, update: BugReportUpdate) => {
        broadcastBugReportsUpdated(report)
        void notifyFollowers(pushService, store.bugReports.listDuplicatesOf(report.id), report, update)
    }
    const bugCenter = readBugCenterConfig()
    const bugForwarder = bugCenter
        ? new BugReportForwarder({ store, dataDir: config.dataDir, center: bugCenter, onCenterUpdate: onForwardedReportUpdated })
        : null
    const bugIntakeToken = process.env.DUGONG_BUG_INTAKE_TOKEN?.trim() || null
    const bugTriage = !bugForwarder && process.env.DUGONG_BUGFIX_DISABLED !== '1'
        ? new BugTriageService({
            store,
            backend: createTriageBackend(() => syncEngine),
            onUpdated: onBugReportUpdated,
            onChanged: broadcastBugReportsUpdated
        })
        : null
    // Fix cards (design §3): only where triage runs and a checkout is configured.
    const bugfixConfig = bugTriage ? readBugfixConfig() : null
    const ownerNamespace = GIT_HOST_OWNER_NAMESPACE
    /** Into the card's live session, or by continuing the card. */
    const sendToFixCard = async (taskId: string, text: string) => {
        const task = store.tasks.get(taskId)
        const live = task?.currentSessionId ? syncEngine?.getSession(task.currentSessionId) : undefined
        if (live?.active && syncEngine) {
            await syncEngine.sendMessage(live.id, { text, sentFrom: 'webapp' })
            return
        }
        if (!taskOrchestrator) throw new Error('Hub is still starting up')
        const result = await taskOrchestrator.continueTask(taskId, ownerNamespace, { origin: 'followup', prompt: text })
        if (result.outcome !== 'started') throw new Error('message' in result ? result.message : result.outcome)
    }
    bugFixer = bugfixConfig ? new BugFixService({
        store,
        config: bugfixConfig,
        pickMachine: () => (syncEngine ? pickHostMachine(syncEngine)?.id ?? null : null),
        startTask: async (taskId) => {
            if (!taskOrchestrator) return { ok: false, message: 'Hub is still starting up' }
            const result = await taskOrchestrator.startTask(taskId, ownerNamespace)
            if (result.outcome === 'started') return { ok: true }
            return { ok: false, message: 'message' in result ? result.message : result.outcome }
        },
        stopTask: async (taskId) => {
            await taskOrchestrator?.cancelTask(taskId, ownerNamespace)
        },
        sendToTask: sendToFixCard,
        idleTurn: (taskId) => {
            const task = store.tasks.get(taskId)
            if (!task?.currentSessionId) return null
            return readIdleTurn(store, task, syncEngine?.getSession(task.currentSessionId))
        },
        retireTask: async (taskId) => {
            await taskOrchestrator?.cancelTask(taskId, ownerNamespace)
            const archived = store.tasks.archive(taskId, ownerNamespace)
            if (!archived) return
            broadcastTaskChanged(archived)
            await taskOrchestrator?.retireSession(archived)
        },
        openPullRequest: async (taskId, options) => {
            if (!taskReview) return { ok: false, message: 'Hub is still starting up' }
            const result = await taskReview.openPullRequest(taskId, ownerNamespace, { ...options, untrustedWorktree: true })
            if (result.outcome === 'ok') return { ok: true, url: result.value.url }
            return { ok: false, message: 'message' in result && typeof result.message === 'string' ? result.message : result.outcome }
        },
        onUpdated: onBugReportUpdated
    }) : null
    if (bugFixer) {
        syncEngine.subscribe((event) => {
            if (event.type === 'session-ended' && event.reason !== 'hibernated') bugFixer?.onSessionEnded(event.sessionId)
            if (event.type === 'message-received' && extractMessageEventType(event) === 'ready') bugFixer?.onTurnEnded(event.sessionId)
        })
    }

    // One-tap deploys of merged fixes (design §4): only with a deploy config.
    const deploySetup = bugFixer ? readDeployConfig() : null
    const liveBuildCommit = BUILD_COMMIT
    const deployer = deploySetup ? new DeployService({
        store,
        repoSlug: resolveDeployRepoSlug(deploySetup.config.repo),
        refreshPull: async (taskId) => {
            if (!taskReview) return null
            const result = await taskReview.refreshPullRequest(taskId, ownerNamespace)
            return result.outcome === 'ok' ? result.value : null
        },
        mergePull: async (taskId) => {
            if (!taskReview) return { ok: false, error: 'Hub 正在启动，请稍后再试' }
            const result = await taskReview.mergePullRequest(taskId, ownerNamespace, { method: 'squash' })
            if (result.outcome !== 'ok') {
                const detail = 'message' in result && typeof result.message === 'string' ? result.message : result.outcome
                return { ok: false, error: `合并 PR 失败：${detail}` }
            }
            if (!result.value.mergeCommitSha) {
                return { ok: false, error: '合并后未获取到合并提交号' }
            }
            const fixTask = store.tasks.get(taskId)
            return {
                ok: true,
                pull: {
                    url: result.value.url,
                    number: result.value.number,
                    mergeCommit: result.value.mergeCommitSha,
                    title: result.value.title ?? null,
                    taskTitle: fixTask?.title ?? null,
                    sessionId: fixTask?.currentSessionId ?? null
                }
            }
        },
        isCommitLive: liveBuildCommit
            ? (commitSha) => isCommitAncestorOfLive(deploySetup.config.repo, liveBuildCommit, commitSha)
            : undefined,
        isAncestor: (descendantCommit, ancestorCommit) =>
            isCommitAncestorOfLive(deploySetup.config.repo, descendantCommit, ancestorCommit),
        investigateFailure: async ({ title, prompt }) => {
            if (!syncEngine || !taskOrchestrator) {
                return { ok: false, status: 503, error: 'Hub 正在启动，请稍后再试' }
            }
            const machine = pickHostMachine(syncEngine)
            if (!machine) {
                return { ok: false, status: 503, error: '当前没有在线执行机，无法启动排查任务' }
            }
            const profile = bugfixConfig?.profiles.S2
            const flavor = profile?.flavor ?? bugfixConfig?.flavor ?? 'claude'
            const created = store.tasks.create({
                namespace: ownerNamespace,
                title,
                prompt,
                workdir: deploySetup.config.repo,
                machineId: machine.id,
                isolation: 'worktree',
                ...(bugfixConfig?.baseRef ? { baseRef: bugfixConfig.baseRef } : {}),
                column: 'ready',
                spawn: {
                    flavor,
                    ...(profile?.model ? { model: profile.model } : {}),
                    ...(profile?.effort ? { effort: profile.effort } : {}),
                    permissionMode: flavor === 'agy' ? 'always-proceed' : 'bypassPermissions'
                }
            })
            broadcastTaskChanged(created)
            const started = await taskOrchestrator.startTask(created.id, ownerNamespace, { origin: 'user' })
            if (started.outcome !== 'started') {
                return {
                    ok: false,
                    status: 500,
                    error: 'message' in started && typeof started.message === 'string'
                        ? started.message
                        : `启动排查任务失败（${started.outcome}）`
                }
            }
            return { ok: true, taskId: created.id, sessionId: started.sessionId ?? null }
        },
        launch: (runId, phase, options) => launchDeployRun({
            runId,
            phase,
            autoDeploy: options?.autoDeploy,
            force: options?.force,
            config: deploySetup.config,
            configPath: deploySetup.path,
            dbPath: config.dbPath,
            dataDir: config.dataDir,
            token: config.cliApiToken
        }),
        isRunning: (runId, phase) => isDeployRunActive(runId, phase),
        cleanup: (run) => cleanupBuild(deploySetup.config, run),
        onReportUpdated: onBugReportUpdated,
        onChanged: () => {
            broadcastBugReportsUpdated()
            goalLead?.onDeploysChanged()
        },
        onStateChanged: (run) => {
            const adminIds = resolveBugAdminUsers(
                store.workspaceUsers,
                readBugAdmins(),
                dugongAuth.listActiveAdminUserIds()
            ).map((user) => user.id)
            hubEventRouter?.onDeployStateChanged(run, {
                workdir: deploySetup.config.repo,
                workspaceUserIds: adminIds
            })
        },
        retireTaskSession,
        onTaskChanged: broadcastTaskChanged,
        notifyAdmins: (payload) => notifyBugAdmins(store, pushService, readBugAdmins(), payload, dugongAuth.listActiveAdminUserIds()),
        sendToTask: sendToFixCard
    }) : null

    // Goals: a lead conversation per goal that opens and drives its cards.
    goalLead = new GoalLead({
        store,
        isPilotUser: (namespace, workspaceUserId) => {
            const user = store.workspaceUsers.get(workspaceUserId, namespace)
            return user !== null && pilot.includesUser(user)
        },
        isGitRepo: async (machineId, workdir) => {
            if (!syncEngine) return null
            const machine = syncEngine.getMachine(machineId)
            const roots = machine?.metadata?.workspaceRoots ?? []
            return await detectMachineGitRepo(
                (path, includeHidden) => syncEngine!.listMachineDirectory(machineId, path, includeHidden),
                (paths) => syncEngine!.checkPathsExist(machineId, paths),
                workdir,
                roots
            )
        },
        startTask: (taskId, namespace, prompt) => orchestrator.startTask(taskId, namespace, { origin: 'user', ...(prompt ? { prompt } : {}) }),
        continueTask: (taskId, namespace, prompt) => orchestrator.continueTask(taskId, namespace, { origin: 'followup', prompt }),
        cancelTask: (taskId, namespace) => orchestrator.cancelTask(taskId, namespace),
        getSession: (sessionId) => {
            const session = syncEngine?.getSession(sessionId)
            return session ? { active: session.active, thinking: session.thinking === true, requests: session.agentState?.requests ?? {} } : null
        },
        sendMessage: async (sessionId, text) => {
            if (!syncEngine) throw new Error('Hub is still starting up')
            await syncEngine.sendMessage(sessionId, { text, sentFrom: 'webapp' })
        },
        answerRequest: async (sessionId, requestId, decision, answers) => {
            if (!syncEngine) throw new Error('Hub is still starting up')
            if (decision === 'approve') {
                await syncEngine.approvePermission(sessionId, requestId, undefined, undefined, undefined, answers)
            } else {
                await syncEngine.denyPermission(sessionId, requestId, 'denied')
            }
        },
        mergePull: async (taskId, namespace) => {
            if (!taskReview) return { ok: false, error: 'Hub is still starting up' }
            const result = await taskReview.mergePullRequest(taskId, namespace, { method: 'squash' })
            if (result.outcome === 'ok') return { ok: true, pull: result.value }
            return { ok: false, error: 'message' in result && typeof result.message === 'string' ? result.message : result.outcome }
        },
        getDeployer: () => deployer ? {
            matchesPullUrl: (url) => deployer.matchesPullUrl(url),
            startCheckForPull: async (pull) => {
                const result = await deployer.startCheckForPull(pull)
                if (!result.ok) return { ok: false, error: result.error }
                if (result.queued) return { ok: true, queued: true, message: result.message }
                return { ok: true, run: { id: result.run.id } }
            },
            confirm: async (runId) => {
                const result = await deployer.confirm(runId)
                return result.ok ? { ok: true } : { ok: false, error: result.error }
            },
            listRuns: () => deployer.list().runs,
            commitsBetween: (base, head) => {
                if (!deploySetup || !/^[0-9a-f]{40}$/.test(base) || !/^[0-9a-f]{40}$/.test(head)) return null
                const result = Bun.spawnSync(['git', '-C', deploySetup.config.repo, 'rev-list', '--first-parent', `${base}..${head}`], { stdout: 'pipe', stderr: 'ignore' })
                if (result.exitCode !== 0) return null
                return result.stdout.toString().split('\n').map((line) => line.trim()).filter(Boolean)
            }
        } : null,
        notify: (goal, title, body) => {
            void pushService.sendToWorkspaceUser(goal.namespace, goal.workspaceUserId, {
                title,
                body,
                tag: `goal-${goal.id}`,
                data: { type: 'goal', url: `/sessions/goals/${goal.id}` }
            }).catch((error) => console.warn('[goals] push failed:', error))
        },
        onGoalAttention: (notice) => {
            hubEventRouter?.onGoalChanged(notice.goal)
            if (!dryRunMode) {
                weixinService?.reportGoalAlert(notice)
                assistantChannelService?.reportGoalAlert(notice)
            }
        },
        publishGoal: (goal) => {
            sseManager?.broadcast({
                type: 'goals-updated',
                namespace: goal.namespace,
                goalId: goal.id,
                workspaceUserId: goal.workspaceUserId
            })
            hubEventRouter?.onGoalChanged(goal)
            if (!dryRunMode) {
                weixinService?.onGoalChanged(goal)
                assistantChannelService?.onGoalChanged(goal)
            }
        },
        publishTask: broadcastTaskChanged,
        resolveMaxRunningCards: (namespace, goal, runningCards) =>
            resolveElasticGoalMaxRunning(taskQueue, namespace, goal.cardBudget, runningCards),
        isTaskQueued: (taskId) => taskQueue?.isQueued(taskId) === true,
        wakeDebounceMs: readGoalWakeDebounceMs()
    })
    if (!dryRunMode) goalLead.start()
    // A card waiting on a permission prompt is news even when its column stays put,
    // and lead session prompts / aligning replies need immediate owner visibility.
    syncEngine.subscribe((event) => {
        if (event.type === 'session-updated') {
            const task = store.tasks.getBySession(event.sessionId)
            if (!task) return
            if (store.taskGoals.goalIdForTask(task.id)) goalLead?.onTaskChanged(task)
            if (store.taskGoals.getByLeadTask(task.id)) goalLead?.onLeadSessionUpdated(event.sessionId)
            return
        }
        if (event.type === 'message-received' && extractMessageEventType(event) === 'ready') {
            goalLead?.onLeadSessionReady(event.sessionId)
        }
    })

    // Proactive personal assistant ("sous-chef"): debounced high-value domain events
    // + zero-cost pre-filtered periodic heartbeat + pre-execution proposals.
    proactiveAssistant = new ProactiveAssistantService({
        store,
        hubEventRouter,
        getAssistantService: () => assistantService,
        getSyncEngine: () => syncEngine,
        getTaskOrchestrator: () => taskOrchestrator,
        getTaskReview: () => taskReview,
        getGoalLead: () => goalLead,
        getDeployer: () => deployer ? {
            matchesPullUrl: (url) => deployer.matchesPullUrl(url),
            startCheckForPull: async (pull) => {
                const result = await deployer.startCheckForPull(pull)
                if (!result.ok) return { ok: false, error: result.error }
                if (result.queued) return { ok: true, queued: true, message: result.message }
                return { ok: true, run: { id: result.run.id } }
            }
        } : null,
        isReviewing: (taskId) => taskAutoReview?.isReviewing(taskId) === true,
        publish: (event) => {
            sseManager?.broadcast(event)
            if (!dryRunMode) weixinService?.handleSyncEvent(event)
        },
        onProposalCreated: (proposal) => {
            if (!dryRunMode) weixinService?.reportProposalAlert(proposal)
        },
        dryRunMode
    })

    // Start HTTP service first (before tunnel, so tunnel has something to forward to)
    webServer = await startWebServer({
        getSyncEngine: () => syncEngine,
        getTaskOrchestrator: () => taskOrchestrator,
        getTaskQueue: () => taskQueue,
        getBatchMerge: () => batchMerge,
        getQuotaHealth: () => quotaHealthTracker,
        getAssistantService: () => assistantService,
        getTaskReview: () => taskReview,
        getTaskWorktree: () => taskWorktree,
        getTaskWorktreeReaper: () => taskWorktreeReaper,
        getTaskScheduler: () => taskScheduler,
        getTaskTriggers: () => taskTriggers,
        getGoalLead: () => goalLead,
        getGardenerService: () => gardenerService,
        getWeixinService: () => weixinService,
        getAssistantChannelService: () => assistantChannelService,
        getHubEventRouter: () => hubEventRouter,
        getProactiveAssistant: () => proactiveAssistant,
        getSseManager: () => sseManager,
        getVisibilityTracker: () => visibilityTracker,
        jwtSecret,
        dugongAuth,
        store,
        vapidPublicKey: vapidKeys.publicKey,
        socketEngine: socketServer.engine,
        corsOrigins,
        relayMode: relayFlag.enabled,
        officialWebUrl,
        bugReports: {
            forwarding: bugForwarder !== null,
            intakeToken: bugIntakeToken,
            onFiled: (report) => {
                void bugForwarder?.kick()
                void bugTriage?.enqueue(report.id)
            },
            onUpdated: onBugReportUpdated,
            onChanged: broadcastBugReportsUpdated,
            onDeployChanged: () => broadcastBugReportsUpdated(),
            retriage: (reportId) => void bugTriage?.enqueue(reportId),
            forwardReply: bugForwarder ? (report, text, actorName, eventId) => bugForwarder.reply(report, text, actorName, eventId) : undefined,
            relayToFix: (report, text) => void bugFixer?.relayReply(report, text),
            getFixer: () => bugFixer,
            getDeployer: () => deployer,
            retireTaskSession,
            onTaskChanged: broadcastTaskChanged
        },
        pilot,
        isTaskAutoReviewing: (taskId) => taskAutoReview?.isReviewing(taskId) === true,
        skillRepoService
    })
    if (!dryRunMode) {
        bugForwarder?.start()
        bugTriage?.start()
        bugFixer?.start()
        deployer?.start()
    }
    hubEventRouter.start()
    proactiveAssistant.start()
    agentHibernation = createHubAgentHibernation({
        syncEngine,
        store,
        sseManager,
        terminalRegistry: socketServer.terminalRegistry,
        io: socketServer.io,
        dryRunMode
    })
    agentHibernation.start()
    const configuredBugAdmins = readBugAdmins()
    if (!bugCenter) {
        if (configuredBugAdmins) {
            console.log(`[Hub] Bug reports: admins (${configuredBugAdmins.join(', ')})`)
        } else {
            console.warn('[Hub] Bug reports: DUGONG_BUG_ADMINS not set; admin push notifications disabled')
        }
    }
    if (deploySetup) console.log(`[Hub] Bug reports: one-tap deploys per ${deploySetup.path}`)
    if (bugfixConfig) console.log(`[Hub] Bug reports: fix cards in ${bugfixConfig.repo} from ${bugfixConfig.baseRef}`)
    if (bugCenter) console.log(`[Hub] Bug reports: forwarded to ${bugCenter.url}`)
    if (bugIntakeToken) console.log('[Hub] Bug reports: accepting forwarded reports')

    // Start the bot if configured
    if (happyBot && !dryRunMode) {
        await happyBot.start()
    }
    if (!dryRunMode) {
        weixinService.start()
        assistantChannelService.start()
    }

    console.log('')
    console.log('[Web] Hub listening on :' + config.listenPort)
    console.log('[Web] Local:  http://localhost:' + config.listenPort)

    // Initialize tunnel AFTER web service is ready
    let tunnelUrl: string | null = null
    if (relayFlag.enabled) {
        try {
            tunnelManager = new TunnelManager({
                localPort: config.listenPort,
                enabled: true,
                apiDomain: relayApiDomain,
                authKey: await resolveRelayAuthKey(relayApiDomain, config.settingsFile),
                refreshAuthKey: rejectedKey => refreshRejectedRelayAuthKey(
                    relayApiDomain,
                    config.settingsFile,
                    rejectedKey
                ),
                useRelay: process.env.DUGONG_RELAY_FORCE_TCP === 'true' || process.env.DUGONG_RELAY_FORCE_TCP === '1'
            })
            tunnelUrl = await tunnelManager.start()
        } catch (error) {
            console.error('[Tunnel] Failed to start:', error instanceof Error ? error.message : error)
            console.log('[Tunnel] Hub continuing without tunnel. Restart without --relay to disable.')
        }
    }

    if (tunnelUrl && tunnelManager) {
        const manager = tunnelManager
        const announceTunnelAccess = async () => {
            const tlsReady = await waitForTunnelTlsReady(tunnelUrl, manager)
            if (!tlsReady) {
                console.log('[Tunnel] Tunnel stopped before TLS was ready.')
                return
            }

            console.log('[Web] Public: ' + tunnelUrl)

            // Point at the tunnel itself, not the official web app: the board
            // only exists in this hub's own frontend.
            const params = new URLSearchParams({ token: config.cliApiToken })
            const directAccessUrl = `${tunnelUrl}/?${params.toString()}`

            console.log('')
            console.log('Open in browser:')
            console.log(`  ${directAccessUrl}`)
            console.log('')
            console.log('or scan the QR code to open:')

            // Display QR code for easy mobile access
            try {
                const qrString = await QRCode.toString(directAccessUrl, {
                    type: 'terminal',
                    small: true,
                    margin: 1,
                    errorCorrectionLevel: 'L'
                })
                console.log('')
                console.log(qrString)
            } catch {
                // QR code generation failure should not affect main flow
            }
        }

        void announceTunnelAccess()
    }
    console.log('')
    console.log('dugong hub is ready!')

    return {
        stop: async () => {
            await tunnelManager?.stop()
            await happyBot?.stop()
            await weixinService?.stop()
            await assistantChannelService?.stop()
            proactiveAssistant?.stop()
            agentHibernation?.stop()
            hubEventRouter?.stop()
            notificationHub?.stop()
            bugForwarder?.stop()
            bugTriage?.stop()
            bugFixer?.stop()
            deployer?.stop()
            taskScheduler?.stop()
            taskTriggers?.stop()
            goalLead?.stop()
            gardenerService?.stop()
            taskWorktreeReaper?.stop()
            skillRepoService?.stop()
            taskPrSync?.stop()
            taskQueue?.stop()
            taskOrchestrator?.stop()
            syncEngine?.stop()
            sseManager?.stop()
            webServer?.stop()
        }
    }
}
