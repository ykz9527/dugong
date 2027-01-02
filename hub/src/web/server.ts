import { createCliBugfixRoutes } from './routes/cliBugfix'
import type { BugFixService } from '../bugReports/fixer'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { compress } from 'hono/compress'
import { cors } from 'hono/cors'
import { logger } from 'hono/logger'
import { join } from 'node:path'
import fsp from 'node:fs/promises'
import { serveStatic } from 'hono/bun'
import { hostname } from 'node:os'
import { getConfiguration } from '../configuration'
import { BUILD_COMMIT, PROTOCOL_VERSION } from '@hapi/protocol'
import { buildGeminiLiveSetupMessage, QWEN_REALTIME_MODEL } from '@hapi/protocol/voice'
import { getProviderEnvironment } from '../config/providerCredentials'
import { readTitleProviderConfig } from '../sync/titleSuggestion'
import { createQwenProxyWebSocketHandler } from './qwenProxyHandler'
import { decodeVoiceSystemPromptParam } from '../voiceSystemPromptParam'
import type { SyncEngine } from '../sync/syncEngine'
import type { TaskOrchestrator } from '../sync/taskOrchestrator'
import type { TaskQueueService } from '../sync/taskQueue'
import type { BatchMergeService } from '../sync/batchMerge'
import type { QuotaHealthTracker } from '../sync/quotaHealthTracker'
import type { AssistantService } from '../sync/assistantService'
import type { TaskReviewService } from '../sync/taskReview'
import type { TaskWorktreeService } from '../sync/taskWorktree'
import type { TaskWorktreeReaper } from '../sync/taskWorktreeReaper'
import type { TaskScheduler } from '../sync/taskScheduler'
import type { TaskTriggerService } from '../sync/taskTriggerService'
import type { GardenerService } from '../gardener/service'
import type { HubEventRouter } from '../sync/hubEventRouter'
import type { ProactiveAssistantService } from '../sync/proactiveAssistant'
import { getSettingsFile, readSettingsOrThrow } from '../config/settings'
import type { DugongAuth } from '../auth'
import { createAuthMiddleware, type WebAppEnv } from './middleware/auth'
import { createAdminUserRoutes } from './routes/adminUsers'
import { createAuthRoutes, createAuthSessionRoutes } from './routes/auth'
import { createBindRoutes } from './routes/bind'
import { createEventsRoutes } from './routes/events'
import { createSessionsRoutes } from './routes/sessions'
import { createMessagesRoutes } from './routes/messages'
import { createPermissionsRoutes } from './routes/permissions'
import { createMachinesRoutes } from './routes/machines'
import { createStorageRoutes } from './routes/storage'
import { createDiagnosticsRoutes } from './routes/diagnostics'
import type { EventLoopProbe } from '../diagnostics/eventLoopProbe'
import {
    enterSyncOperation,
    exitSyncOperation,
    isSyncOperationTrackingEnabled
} from '../diagnostics/syncCallTracker'
import { createUsageRoutes } from './routes/usage'
import { createInsightsRoutes } from './routes/insights'
import { createGithubStarsRoutes } from './routes/githubStars'
import { createGitRoutes } from './routes/git'
import { createCliRoutes } from './routes/cli'
import { createCliPeerRoutes } from './routes/cliPeers'
import { createCliAssistantRoutes } from './routes/cliAssistant'
import { createCliHandoffRoutes } from './routes/cliHandoff'
import { createCliTaskMemoryRoutes } from './routes/cliTaskMemories'
import { createCliTaskProgressRoutes } from './routes/cliTaskProgress'
import { createCliSkillRoutes } from './routes/cliSkills'
import { createSkillRepoRoutes } from './routes/skillRepos'
import { SkillRepoService } from '../skills/skillRepoService'
import { createCodexDesktopRoutes } from './routes/codexDesktop'
import { createPiSessionRoutes } from './routes/piSessions'
import { createClaudeSessionRoutes } from './routes/claudeSessions'
import { createAgySessionRoutes } from './routes/agySessions'
import { createPushRoutes } from './routes/push'
import { createDevicesRoutes } from './routes/devices'
import { createVoiceRoutes } from './routes/voice'
import { createHubSettingsRoutes } from './routes/hubSettings'
import { createWorkGraphRoutes } from './routes/workGraph'
import { createTasksRoutes } from './routes/tasks'
import { createTaskScheduleRoutes } from './routes/taskSchedules'
import { createWorkspaceUserRoutes } from './routes/workspaceUsers'
import { createPilot, type Pilot } from '../pilot'
import { createBugReportIntakeRoutes, createBugReportRoutes, type BugReportRoutesOptions } from './routes/bugReports'
import { createAssistantRoutes } from './routes/assistant'
import { createAssistantProposalsRoutes } from './routes/assistantProposals'
import { createCorrectionRoutes } from './routes/corrections'
import { createTrustRoutes } from './routes/trust'
import { createTaskTriggerRoutes } from './routes/taskTriggers'
import { createTaskGoalRoutes } from './routes/taskGoals'
import type { GoalLead } from '../sync/goalLead'
import { createCliGoalLeadRoutes } from './routes/cliGoalLead'
import { createGardenerRoutes } from './routes/gardener'
import { createGitHostRoutes } from './routes/gitHost'
import { createWeixinRoutes } from './routes/weixin'
import { createCliWeixinRoutes } from './routes/cliWeixin'
import type { WeixinService } from '../weixin/service'
import type { SSEManager } from '../sse/sseManager'
import type { VisibilityTracker } from '../visibility/visibilityTracker'
import type { Server as BunServer, ServerWebSocket } from 'bun'
import { applyDefaultWsCompression } from './wsCompression'
import { acceptsEncoding, acceptsGzip } from './sseCompression'
import type { Server as SocketEngine } from '@socket.io/bun-engine'
import { jwtVerify } from 'jose'
import type { WebSocketData } from '@socket.io/bun-engine'
import { loadEmbeddedAssetMap, type EmbeddedWebAsset } from './embeddedAssets'
import { isBunCompiled } from '../utils/bunCompiled'
import type { Store } from '../store'

// Normalise upstream close codes before forwarding to the browser client.
// Codes 1005/1006/1015 are reserved and cannot be sent in a close frame;
// abnormal upstream drops commonly produce 1006, which would throw on clientWs.close().
function toClientCloseCode(code: number): number {
    return code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015
        ? code
        : 1011
}

function decodeWsText(message: string | ArrayBuffer | Uint8Array): string {
    if (typeof message === 'string') return message
    const bytes = message instanceof Uint8Array ? message : new Uint8Array(message)
    return new TextDecoder().decode(bytes)
}

function isGeminiSetupFrame(message: string | ArrayBuffer | Uint8Array): boolean {
    try {
        const parsed = JSON.parse(decodeWsText(message)) as unknown
        return parsed !== null && typeof parsed === 'object' && 'setup' in (parsed as object)
    } catch {
        return false
    }
}

function isGeminiSetupCompleteFrame(message: string | ArrayBuffer | Uint8Array): boolean {
    try {
        const parsed = JSON.parse(decodeWsText(message)) as unknown
        return parsed !== null && typeof parsed === 'object' && 'setupComplete' in (parsed as object)
    } catch {
        return false
    }
}

const MAX_GEMINI_PENDING_BYTES = 1024 * 1024 // 1 MiB — rejects setup-window floods
function frameByteSize(msg: string | ArrayBuffer | Uint8Array): number {
    return typeof msg === 'string' ? msg.length : (msg as ArrayBuffer | Uint8Array).byteLength
}

// Gemini Live WebSocket proxy — relays browser WS to Google, bypassing region restrictions
function createGeminiProxyWebSocketHandler() {
    const GEMINI_WS_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'
    const upstreamMap = new WeakMap<ServerWebSocket<unknown>, WebSocket>()
    // pendingMap holds queued client frames until Google acknowledges setup via setupComplete.
    // Flushed on setupComplete; until then message() queues rather than forwards.
    const pendingMap = new WeakMap<ServerWebSocket<unknown>, Array<string | ArrayBuffer | Uint8Array>>()
    const pendingBytesMap = new WeakMap<ServerWebSocket<unknown>, number>()

    return {
        open(clientWs: ServerWebSocket<unknown>) {
            const data = clientWs.data as {
                _geminiProxy: boolean
                apiKey: string
                language?: string
                voiceName?: string
                systemInstruction?: string
                affectiveDialog?: boolean
            }
            const upstreamUrl = `${process.env.GEMINI_LIVE_WS_URL || GEMINI_WS_BASE}?key=${encodeURIComponent(data.apiKey)}`
            const pending: Array<string | ArrayBuffer | Uint8Array> = []
            pendingMap.set(clientWs, pending)
            pendingBytesMap.set(clientWs, 0)

            const upstream = new WebSocket(upstreamUrl)
            upstreamMap.set(clientWs, upstream)

            upstream.onopen = () => {
                // Hub-owned setup only — never forward client setup (prevents generic Gemini proxy abuse).
                // Do NOT flush pending here: wait for Google's setupComplete before forwarding client frames.
                upstream.send(JSON.stringify(buildGeminiLiveSetupMessage(
                    data.language,
                    data.voiceName,
                    data.systemInstruction,
                    { affectiveDialog: data.affectiveDialog }
                )))
            }
            upstream.onmessage = (event) => {
                try {
                    if (clientWs.readyState === 1) {
                        clientWs.send(typeof event.data === 'string' ? event.data : new Uint8Array(event.data as ArrayBuffer))
                    }
                } catch { /* client gone */ }
                // Flush queued client frames only after Google acknowledges setup.
                const pending = pendingMap.get(clientWs)
                if (pending && isGeminiSetupCompleteFrame(event.data as string | ArrayBuffer)) {
                    pendingMap.delete(clientWs)
                    pendingBytesMap.delete(clientWs)
                    for (const queued of pending) {
                        try { upstream.send(queued) } catch { /* upstream gone */ }
                    }
                }
            }
            upstream.onerror = () => {
                pendingMap.delete(clientWs)
                pendingBytesMap.delete(clientWs)
                try { clientWs.close(1011, 'Upstream error') } catch { /* */ }
            }
            upstream.onclose = (event) => {
                pendingMap.delete(clientWs)
                pendingBytesMap.delete(clientWs)
                try { clientWs.close(toClientCloseCode(event.code), event.reason || 'Upstream closed') } catch { /* client gone */ }
                upstreamMap.delete(clientWs)
            }
        },
        message(clientWs: ServerWebSocket<unknown>, message: string | ArrayBuffer | Uint8Array) {
            if (isGeminiSetupFrame(message)) {
                try { clientWs.close(1008, 'Client-provided Gemini setup is not allowed') } catch { /* */ }
                return
            }
            const upstream = upstreamMap.get(clientWs)
            const pending = pendingMap.get(clientWs)
            if (pending) {
                // Still awaiting setupComplete — queue, but cap to prevent setup-window floods.
                const total = (pendingBytesMap.get(clientWs) ?? 0) + frameByteSize(message)
                if (total > MAX_GEMINI_PENDING_BYTES) {
                    try { clientWs.close(1009, 'Setup-window frame budget exceeded') } catch { /* */ }
                    return
                }
                pendingBytesMap.set(clientWs, total)
                pending.push(message)
            } else if (upstream?.readyState === WebSocket.OPEN) {
                upstream.send(message)
            }
        },
        close(clientWs: ServerWebSocket<unknown>, code: number, reason: string) {
            const upstream = upstreamMap.get(clientWs)
            pendingMap.delete(clientWs)
            pendingBytesMap.delete(clientWs)
            if (upstream) {
                try { upstream.close(toClientCloseCode(code), (reason || 'Client closed').slice(0, 123)) } catch { /* */ }
                upstreamMap.delete(clientWs)
            }
        }
    }
}

// Qwen Realtime WebSocket proxy — bridges browser (no custom headers) to DashScope
// (requires Authorization header). Implementation extracted to `./qwenProxyHandler` so
// the ack-gating behaviour is unit-testable; `createQwenProxyWebSocketHandler` is imported above.

async function findWebappDistDir(): Promise<{ distDir: string; indexHtmlPath: string; exists: boolean }> {
    const candidates = [
        join(process.cwd(), '..', 'web', 'dist'),
        join(import.meta.dir, '..', '..', '..', 'web', 'dist'),
        join(process.cwd(), 'web', 'dist')
    ]

    for (const distDir of candidates) {
        const indexHtmlPath = join(distDir, 'index.html')
        try {
            await fsp.access(indexHtmlPath)
            return { distDir, indexHtmlPath, exists: true }
        } catch {
            // Try next candidate
        }
    }

    const distDir = candidates[0]
    return { distDir, indexHtmlPath: join(distDir, 'index.html'), exists: false }
}

const COMPRESSIBLE_MIME = /^(text\/|application\/(javascript|json|manifest\+json|xml)|image\/svg\+xml)/
/** Vite's content-hashed output: a changed file always gets a new name. */
const IMMUTABLE_ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable'
const gzippedEmbeddedAssets = new Map<string, Uint8Array>()

/**
 * Serve one embedded web file. The bundle is MBs of JS/CSS that phones fetch
 * again after each deploy, much of it through the relay tunnel: send the
 * brotli copy the web build made (~15% smaller than gzip) when the client
 * takes it, else gzip once and keep the result in memory; let browsers cache
 * hashed files for good.
 */
async function serveEmbeddedAsset(asset: EmbeddedWebAsset, acceptEncoding: string | undefined): Promise<Response> {
    const headers: Record<string, string> = {
        'Content-Type': asset.mimeType
    }

    if (asset.path === '/sw.js') {
        headers['Cache-Control'] = 'no-store, no-cache, must-revalidate'
        headers['CDN-Cache-Control'] = 'no-store'
        headers['Cloudflare-CDN-Cache-Control'] = 'no-store'
    } else if (asset.path.startsWith('/assets/')) {
        headers['Cache-Control'] = IMMUTABLE_ASSET_CACHE_CONTROL
    } else if (asset.path === '/index.html') {
        headers['Cache-Control'] = 'no-cache'
    }

    if (COMPRESSIBLE_MIME.test(asset.mimeType)) {
        headers['Vary'] = 'Accept-Encoding'
        if (asset.brotliSourcePath && acceptsEncoding(acceptEncoding, 'br')) {
            headers['Content-Encoding'] = 'br'
            return new Response(Bun.file(asset.brotliSourcePath), { headers })
        }
        if (acceptsGzip(acceptEncoding)) {
            let gzipped = gzippedEmbeddedAssets.get(asset.sourcePath)
            if (!gzipped) {
                gzipped = Bun.gzipSync(await Bun.file(asset.sourcePath).bytes())
                gzippedEmbeddedAssets.set(asset.sourcePath, gzipped)
            }
            headers['Content-Encoding'] = 'gzip'
            return new Response(gzipped, { headers })
        }
    }

    return new Response(Bun.file(asset.sourcePath), {
        headers
    })
}

/**
 * A hashed file this build does not have: a tab still running the previous
 * deploy asking for one of its lazy chunks. Answer 404 rather than the SPA
 * shell, which would reach the import as HTML (and a cache as a good copy).
 */
function missingAsset(c: Context): Response {
    return c.text('Not found', 404, { 'Cache-Control': 'no-store' })
}

function createHttpSyncAttributionMiddleware(): MiddlewareHandler<WebAppEnv> {
    return (c, next) => {
        if (!isSyncOperationTrackingEnabled()) {
            return next()
        }
        const label = `${c.req.method} ${c.req.path}`
        const startedAt = enterSyncOperation('http.api', label)
        try {
            return next()
        } finally {
            exitSyncOperation(startedAt, 'http.api', label)
        }
    }
}

function buildHealthEventLoopFields(
    getEventLoopProbe?: () => EventLoopProbe | null
): { eventLoopLagP99Ms?: number | null } {
    const probe = getEventLoopProbe?.()
    if (!probe) {
        return {}
    }
    return { eventLoopLagP99Ms: probe.getHealthLagP99Ms() }
}

/** Exported for tests. */
/** Bug report wiring that lives outside the web layer (push, forwarding). */
export type WebBugReportOptions = Pick<BugReportRoutesOptions, 'forwarding' | 'onFiled' | 'onUpdated' | 'onChanged' | 'onDeployChanged' | 'retriage' | 'forwardReply' | 'relayToFix' | 'getDeployer' | 'retireTaskSession' | 'onTaskChanged'> & {
    /** `DUGONG_BUG_INTAKE_TOKEN`: this hub accepts reports from forwarding hubs. */
    intakeToken: string | null
    /** Fix cards, when `DUGONG_BUGFIX_REPO` is set. */
    getFixer?: () => BugFixService | null
}

export async function createWebApp(options: {
    getSyncEngine: () => SyncEngine | null
    getTaskOrchestrator: () => TaskOrchestrator | null
    getTaskQueue?: () => TaskQueueService | null
    getBatchMerge?: () => BatchMergeService | null
    getQuotaHealth?: () => QuotaHealthTracker | null
    getAssistantService?: () => AssistantService | null
    getTaskReview: () => TaskReviewService | null
    getTaskWorktree: () => TaskWorktreeService | null
    getTaskWorktreeReaper?: () => TaskWorktreeReaper | null
    getTaskScheduler?: () => TaskScheduler | null
    getTaskTriggers?: () => TaskTriggerService | null
    getGoalLead?: () => GoalLead | null
    getGardenerService?: () => GardenerService | null
    getWeixinService?: () => WeixinService | null
    getHubEventRouter?: () => HubEventRouter | null
    getProactiveAssistant?: () => ProactiveAssistantService | null
    getSseManager: () => SSEManager | null
    getVisibilityTracker: () => VisibilityTracker | null
    getEventLoopProbe?: () => EventLoopProbe | null
    jwtSecret: Uint8Array
    dugongAuth?: DugongAuth
    store: Store
    vapidPublicKey: string
    corsOrigins?: string[]
    embeddedAssetMap: Map<string, EmbeddedWebAsset> | null
    relayMode?: boolean
    officialWebUrl?: string
    bugReports?: WebBugReportOptions
    /** dugong 2.0 pilot scope; absent means off. */
    pilot?: Pilot
    /** True while an automatic review is in flight for `taskId`. */
    isTaskAutoReviewing?: (taskId: string) => boolean
    skillRepoService?: SkillRepoService
}): Promise<Hono<WebAppEnv>> {
    const app = new Hono<WebAppEnv>()

    app.use('*', logger())

    const configuration = getConfiguration()
    const corsOrigins = options.corsOrigins ?? configuration.corsOrigins
    const corsOriginOption = corsOrigins.includes('*') ? '*' : corsOrigins
    const corsMiddleware = cors({
        origin: corsOriginOption,
        allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        // last-event-id: browsers attach it to EventSource reconnects for
        // SSE replay; allow it in case a browser preflights the request.
        allowHeaders: ['authorization', 'content-type', 'last-event-id']
    })
    app.use('/health', corsMiddleware)
    app.use('/api/*', corsMiddleware)
    app.use('/cli/*', corsMiddleware)

    // Health check endpoint (no auth required).
    // Capabilities are additive so older clients can ignore unknown fields.
    app.get('/health', (c) => c.json({
        status: 'ok',
        protocolVersion: PROTOCOL_VERSION,
        // What a deploy compares against: the commit this binary was built from.
        commit: BUILD_COMMIT,
        ...buildHealthEventLoopFields(options.getEventLoopProbe),
        capabilities: {
            workGraph: true,
            titleSuggestion: readTitleProviderConfig() !== null
        }
    }))

    // Gzip JSON API responses. Over the relay tunnel every byte is metered
    // twice (the SNI proxy copies in both directions), and API payloads are
    // repetitive JSON that compresses to roughly a quarter of its size.
    //
    // This deliberately does not touch /api/events: streamSSE sets
    // Transfer-Encoding, which hono's compress() skips, and that stream is
    // already gzipped by compressSseResponse with an explicit sync flush.
    // Binary uploads/downloads are skipped too - compress() only handles
    // content types it knows are compressible.
    //
    // Gated on the q-aware parser because hono's compress() matches the
    // Accept-Encoding value by substring: `gzip;q=0` - an explicit refusal -
    // would otherwise still get a gzip body it cannot consume.
    const gzipCompress = compress({ encoding: 'gzip' })
    app.use('/api/*', async (c, next) => {
        if (acceptsGzip(c.req.header('Accept-Encoding'))) {
            return gzipCompress(c, next)
        }
        return next()
    })

    const publishAndNotify = (event: Parameters<SSEManager['broadcast']>[0]) => {
        options.getSseManager()?.broadcast(event)
        options.getWeixinService?.()?.handleSyncEvent(event)
        if (event.type === 'task-updated') {
            const router = options.getHubEventRouter?.()
            const queue = options.getTaskQueue?.()
            if (router || queue) {
                const task = event.namespace
                    ? options.store.tasks.getByNamespace(event.taskId, event.namespace)
                    : options.store.tasks.get(event.taskId)
                if (task) {
                    router?.onTaskChanged(task)
                    queue?.onTaskChanged(task)
                } else if (event.data === null && event.namespace) {
                    queue?.onTaskDeleted(event.taskId, event.namespace)
                }
            }
        }
    }

    const activePilot = options.pilot ?? createPilot(
        options.store.workspaceUsers,
        [],
        (userId) => options.dugongAuth?.isActiveUser(userId) ?? null
    )
    const skillRepoService = options.skillRepoService ?? new SkillRepoService(options.store, configuration.dataDir, { syncIntervalMs: 0 })

    app.route('/cli', createCliRoutes(options.getSyncEngine))
    app.route('/cli', createCliPeerRoutes({
        getSyncEngine: options.getSyncEngine,
        store: options.store,
        dugongAuth: options.dugongAuth
    }))
    app.route('/cli', createCliAssistantRoutes({
        store: options.store,
        getSyncEngine: options.getSyncEngine,
        getTaskOrchestrator: options.getTaskOrchestrator,
        getTaskQueue: options.getTaskQueue,
        getQuotaHealth: options.getQuotaHealth,
        getTaskScheduler: options.getTaskScheduler,
        getTaskReview: options.getTaskReview,
        isReviewing: options.isTaskAutoReviewing,
        publish: publishAndNotify,
        onHandoffRejected: (notice) => options.getHubEventRouter?.()?.onHandoffRejected(notice),
        pilot: activePilot,
        getGoalLead: options.getGoalLead,
        getProactiveAssistant: options.getProactiveAssistant
    }))
    app.route('/cli', createCliWeixinRoutes({
        store: options.store,
        getWeixinService: options.getWeixinService ?? (() => null)
    }))
    app.route('/cli', createCliGoalLeadRoutes({ getGoalLead: options.getGoalLead ?? (() => null) }))
    app.route('/cli', createCliBugfixRoutes({
        getSyncEngine: options.getSyncEngine,
        getFixer: () => options.bugReports?.getFixer?.() ?? null
    }))
    app.route('/cli', createCliHandoffRoutes({
        store: options.store,
        dataDir: configuration.dataDir,
        pilot: activePilot,
        isReviewing: options.isTaskAutoReviewing,
        publish: publishAndNotify
    }))
    app.route('/cli', createCliTaskMemoryRoutes({
        store: options.store,
        pilot: activePilot
    }))
    app.route('/cli', createCliTaskProgressRoutes({
        store: options.store,
        pilot: activePilot,
        isReviewing: options.isTaskAutoReviewing,
        publish: (event) => options.getSseManager()?.broadcast(event)
    }))
    app.route('/cli', createCliSkillRoutes({
        store: options.store,
        getSyncEngine: options.getSyncEngine,
        skillRepoService
    }))

    app.route('/api', createAuthRoutes(options.jwtSecret, options.store, options.dugongAuth))
    app.route('/api', createBindRoutes(options.jwtSecret, options.store, options.dugongAuth))

    // Hub-to-hub, own token: before the user auth middleware.
    app.route('/api', createBugReportIntakeRoutes({
        store: options.store,
        dataDir: configuration.dataDir,
        token: options.bugReports?.intakeToken ?? null,
        onFiled: options.bugReports?.onFiled,
        onChanged: options.bugReports?.onChanged,
        retriage: options.bugReports?.retriage,
        relayToFix: options.bugReports?.relayToFix
    }))
    app.use('/api/*', createAuthMiddleware(options.jwtSecret, options.dugongAuth, options.store))
    app.use('/api/*', createHttpSyncAttributionMiddleware())
    app.route('/api', createDiagnosticsRoutes(options.getEventLoopProbe))
    app.route('/api', createAuthSessionRoutes(options.dugongAuth))
    if (options.dugongAuth) {
        app.route('/api', createAdminUserRoutes(options.dugongAuth, {
            onSessionsRevoked: (userId) => {
                options.getSseManager()?.disconnectUser(userId)
            },
            onUserDeleted: (namespace, userId) => options.getWeixinService?.()?.onWorkspaceUserDeleted(namespace, userId)
        }))
    }
    app.route('/api', createEventsRoutes(options.getSseManager, options.getSyncEngine, options.getVisibilityTracker))
    app.route('/api', createSessionsRoutes(options.getSyncEngine, options.store, options.getTaskOrchestrator, () => skillRepoService))
    app.route('/api', createSkillRepoRoutes({ store: options.store, skillRepoService }))
    app.route('/api', createMessagesRoutes(options.getSyncEngine, options.store, (sessionId) => options.getGoalLead?.()?.ownerSpoke(sessionId)))
    app.route('/api', createPermissionsRoutes(options.getSyncEngine, (namespace, workspaceUserId, sessionId, tools) => {
        // Only the session the hub itself assigned as this person's assistant,
        // in this namespace, can leave grants behind.
        if (options.store.assistant.getSessionId(workspaceUserId, namespace) !== sessionId) {
            return
        }
        for (const tool of tools) {
            options.store.assistant.addGrant(workspaceUserId, tool)
        }
        options.getSseManager()?.broadcast({ type: 'assistant-grants-updated', namespace, workspaceUserId })
    }))
    app.route('/api', createMachinesRoutes(options.getSyncEngine, options.getTaskWorktreeReaper))
    app.route('/api', createStorageRoutes(configuration.dbPath))
    app.route('/api', createHubSettingsRoutes(configuration.dataDir))
    app.route('/api', createUsageRoutes(
        options.store,
        options.getSyncEngine,
        (accountKey, title, detail, signInKey) => options.getWeixinService?.()?.reportQuotaAlert('default', accountKey, title, detail, signInKey),
        {
            dataDir: configuration.dataDir,
            publish: (event) => options.getSseManager()?.broadcast(event),
            onAccountRecovered: (signInKey) => options.getWeixinService?.()?.onQuotaAccountRecovered('default', signInKey),
            onSignInsMuted: (keys) => options.getWeixinService?.()?.onSignInsMuted('default', keys),
            onQuotasPolled: (machineId, accounts) => options.getQuotaHealth?.()?.recordUsageQuotas(machineId, accounts)
        }
    ))
    app.route('/api', createInsightsRoutes(options.store))
    app.route('/api', createGithubStarsRoutes())
    app.route('/api', createGitRoutes(options.getSyncEngine))
    // 中文注释：这里提供两类 Codex 辅助能力：扫描本地 transcript 以导入到 Hapi，以及按需重启 Codex Desktop 客户端。
    app.route('/api', createCodexDesktopRoutes({
        store: options.store,
        getSyncEngine: options.getSyncEngine
    }))
    app.route('/api', createPiSessionRoutes({
        store: options.store,
        getSyncEngine: options.getSyncEngine
    }))
    app.route('/api', createClaudeSessionRoutes({
        store: options.store,
        getSyncEngine: options.getSyncEngine
    }))
    app.route('/api', createAgySessionRoutes({
        store: options.store,
        getSyncEngine: options.getSyncEngine
    }))
    app.route('/api', createPushRoutes(options.store, options.vapidPublicKey))
    app.route('/api', createDevicesRoutes(options.store))
    app.route('/api', createVoiceRoutes({ dataDir: configuration.dataDir }))
    // Path is intentionally NOT `/api/events` — that route is the SSE stream.
    app.route('/api', createWorkGraphRoutes(options.store))
    app.route('/api', createTasksRoutes({
        store: options.store,
        getSyncEngine: options.getSyncEngine,
        getTaskOrchestrator: options.getTaskOrchestrator,
        getTaskQueue: options.getTaskQueue,
        getBatchMerge: options.getBatchMerge,
        getQuotaHealth: options.getQuotaHealth,
        getTaskReview: options.getTaskReview,
        getTaskWorktree: options.getTaskWorktree,
        dataDir: configuration.dataDir,
        pilot: activePilot,
        isReviewing: options.isTaskAutoReviewing,
        getFixer: options.bugReports?.getFixer,
        getDeployer: options.bugReports?.getDeployer,
        publish: publishAndNotify,
        onHandoffRejected: (notice) => options.getHubEventRouter?.()?.onHandoffRejected(notice)
    }))
    app.route('/api', createTaskGoalRoutes({
        store: options.store,
        pilot: activePilot,
        getSyncEngine: options.getSyncEngine,
        getGoalLead: options.getGoalLead ?? (() => null),
        getQuotaHealth: options.getQuotaHealth
    }))
    app.route('/api', createTaskScheduleRoutes({
        store: options.store,
        getTaskScheduler: options.getTaskScheduler ?? (() => null)
    }))
    app.route('/api', createWorkspaceUserRoutes(
        options.store,
        activePilot,
        (namespace, workspaceUserId) => options.getWeixinService?.()?.onWorkspaceUserDeleted(namespace, workspaceUserId),
        options.dugongAuth,
        options.getSyncEngine,
        (event) => options.getSseManager()?.broadcast(event)
    ))
    app.route('/api', createBugReportRoutes({
        store: options.store,
        getSyncEngine: options.getSyncEngine,
        dataDir: configuration.dataDir,
        hubLabel: process.env.DUGONG_HUB_LABEL?.trim() || `${hostname()}:${configuration.listenPort}`,
        forwarding: options.bugReports?.forwarding,
        onFiled: options.bugReports?.onFiled,
        onUpdated: options.bugReports?.onUpdated,
        onChanged: options.bugReports?.onChanged,
        onDeployChanged: options.bugReports?.onDeployChanged,
        retriage: options.bugReports?.retriage,
        forwardReply: options.bugReports?.forwardReply,
        relayToFix: options.bugReports?.relayToFix,
        getFixer: options.bugReports?.getFixer,
        getDeployer: options.bugReports?.getDeployer,
        retireTaskSession: options.bugReports?.retireTaskSession,
        onTaskChanged: options.bugReports?.onTaskChanged
    }))
    app.route('/api', createAssistantRoutes({
        store: options.store,
        publish: publishAndNotify,
        getAssistantService: options.getAssistantService ?? (() => null)
    }))
    app.route('/api', createAssistantProposalsRoutes({
        store: options.store,
        publish: publishAndNotify,
        getProactiveAssistant: options.getProactiveAssistant ?? (() => null)
    }))
    app.route('/api', createWeixinRoutes({
        store: options.store,
        getWeixinService: options.getWeixinService ?? (() => null)
    }))
    app.route('/api', createCorrectionRoutes({
        store: options.store,
        pilot: activePilot,
        getSyncEngine: options.getSyncEngine,
        getTaskOrchestrator: options.getTaskOrchestrator,
        skillRepoService,
        isReviewing: options.isTaskAutoReviewing,
        publish: (event) => options.getSseManager()?.broadcast(event),
        onCorrectionRecorded: (notice) => options.getHubEventRouter?.()?.onCorrectionRecorded(notice)
    }))
    app.route('/api', createTrustRoutes({
        store: options.store,
        pilot: activePilot
    }))
    app.route('/api', createTaskTriggerRoutes({
        store: options.store,
        pilot: activePilot,
        readTokens: async () => {
            const settings = await readSettingsOrThrow(getSettingsFile(configuration.dataDir))
            return settings.gitHostTokens
        },
        getService: options.getTaskTriggers ?? (() => null),
        getSyncEngine: options.getSyncEngine
    }))
    app.route('/api', createGardenerRoutes({
        store: options.store,
        pilot: activePilot,
        dataDir: configuration.dataDir,
        getService: options.getGardenerService ?? (() => null),
        getSyncEngine: options.getSyncEngine
    }))
    app.route('/api', createGitHostRoutes(configuration.dataDir))

    /**
     * Relay mode used to stop here and point the browser at the official web
     * app, keeping several MB of assets off the relay tunnel.
     *
     * This fork cannot do that. The board, its routes and its API only exist
     * in *our* frontend — a phone sent to the official app gets a HAPI without
     * the feature this fork exists for, and no error to explain why. So the
     * notice is now the fallback for having no frontend at all, rather than
     * the answer for being on a relay. The assets cross the tunnel once and
     * the browser caches them.
     */
    const webappDist = options.embeddedAssetMap?.get('/index.html')
        ? null
        : await findWebappDistDir()
    const hasOwnFrontend = webappDist === null || webappDist.exists

    if (options.relayMode && !hasOwnFrontend) {
        const officialUrl = options.officialWebUrl || 'https://app.hapi.run'
        app.get('/', (c) => {
            return c.html(`<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>dugong hub</title></head>
<body style="font-family: system-ui; padding: 2rem; max-width: 600px;">
<h1>dugong hub</h1>
<p>This hub has no frontend bundled. Please use the official web app:</p>
<p><a href="${officialUrl}">${officialUrl}</a></p>
<details>
<summary>Why am I seeing this?</summary>
<p style="margin-top: 0.5rem; color: #666;">
This build has no web assets embedded and none were found on disk, so there is
nothing local to serve. Run "bun run build:web" and rebuild the executable to
serve this hub's own frontend — including anything the official app does not have.
</p>
</details>
</body>
</html>`)
        })
        return app
    }

    if (options.embeddedAssetMap) {
        const embeddedAssetMap = options.embeddedAssetMap
        const indexHtmlAsset = embeddedAssetMap.get('/index.html')

        if (!indexHtmlAsset) {
            app.get('*', (c) => {
                return c.text(
                    'Embedded Mini App is missing index.html. Rebuild the executable after running bun run build:web.',
                    503
                )
            })
            return app
        }

        app.use('*', async (c, next) => {
            if (c.req.path.startsWith('/api')) {
                return await next()
            }

            if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
                return await next()
            }

            const asset = embeddedAssetMap.get(c.req.path)
            if (asset) {
                return await serveEmbeddedAsset(asset, c.req.header('Accept-Encoding'))
            }
            if (c.req.path.startsWith('/assets/')) {
                return missingAsset(c)
            }

            return await next()
        })

        app.get('*', async (c, next) => {
            if (c.req.path.startsWith('/api')) {
                await next()
                return
            }

            return await serveEmbeddedAsset(indexHtmlAsset, c.req.header('Accept-Encoding'))
        })

        return app
    }

    if (!webappDist?.exists) {
        app.get('/', (c) => {
            return c.text(
                'Mini App is not built.\n\nRun:\n  cd web\n  bun install\n  bun run build\n',
                503
            )
        })
        return app
    }

    const { distDir } = webappDist

    app.use('/assets/*', async (c, next) => {
        await next()
        if (c.res.status === 200) {
            c.header('Cache-Control', IMMUTABLE_ASSET_CACHE_CONTROL)
        }
    })
    app.use('/assets/*', async (c, next) => {
        if (acceptsGzip(c.req.header('Accept-Encoding'))) {
            return gzipCompress(c, next)
        }
        return next()
    })
    // `precompressed` serves the build's .br copy to browsers that list br.
    app.use('/assets/*', serveStatic({ root: distDir, precompressed: true }))
    app.get('/assets/*', missingAsset)

    app.use('*', async (c, next) => {
        if (c.req.path.startsWith('/api')) {
            await next()
            return
        }

        return await serveStatic({ root: distDir })(c, next)
    })

    app.get('*', async (c, next) => {
        if (c.req.path.startsWith('/api')) {
            await next()
            return
        }

        return await serveStatic({ root: distDir, path: 'index.html' })(c, next)
    })

    return app
}

export async function startWebServer(options: {
    getSyncEngine: () => SyncEngine | null
    getTaskOrchestrator: () => TaskOrchestrator | null
    getTaskQueue?: () => TaskQueueService | null
    getBatchMerge?: () => BatchMergeService | null
    getQuotaHealth?: () => QuotaHealthTracker | null
    getAssistantService?: () => AssistantService | null
    getTaskReview: () => TaskReviewService | null
    getTaskWorktree: () => TaskWorktreeService | null
    getTaskWorktreeReaper?: () => TaskWorktreeReaper | null
    getTaskScheduler?: () => TaskScheduler | null
    getTaskTriggers?: () => TaskTriggerService | null
    getGoalLead?: () => GoalLead | null
    getGardenerService?: () => GardenerService | null
    getWeixinService?: () => WeixinService | null
    getHubEventRouter?: () => HubEventRouter | null
    getProactiveAssistant?: () => ProactiveAssistantService | null
    getSseManager: () => SSEManager | null
    getVisibilityTracker: () => VisibilityTracker | null
    getEventLoopProbe?: () => EventLoopProbe | null
    jwtSecret: Uint8Array
    dugongAuth?: DugongAuth
    store: Store
    vapidPublicKey: string
    socketEngine: SocketEngine
    corsOrigins?: string[]
    relayMode?: boolean
    officialWebUrl?: string
    bugReports?: WebBugReportOptions
    /** dugong 2.0 pilot scope; absent means off. */
    pilot?: Pilot
    isTaskAutoReviewing?: (taskId: string) => boolean
    skillRepoService?: SkillRepoService
}): Promise<BunServer<WebSocketData>> {
    const isCompiled = isBunCompiled()
    const embeddedAssetMap = isCompiled ? await loadEmbeddedAssetMap() : null
    const app = await createWebApp({
        getSyncEngine: options.getSyncEngine,
        getTaskOrchestrator: options.getTaskOrchestrator,
        getTaskQueue: options.getTaskQueue,
        getBatchMerge: options.getBatchMerge,
        getQuotaHealth: options.getQuotaHealth,
        getAssistantService: options.getAssistantService,
        getTaskReview: options.getTaskReview,
        getTaskWorktree: options.getTaskWorktree,
        getTaskWorktreeReaper: options.getTaskWorktreeReaper,
        getTaskScheduler: options.getTaskScheduler,
        getTaskTriggers: options.getTaskTriggers,
        getGoalLead: options.getGoalLead,
        getGardenerService: options.getGardenerService,
        getWeixinService: options.getWeixinService,
        getHubEventRouter: options.getHubEventRouter,
        getProactiveAssistant: options.getProactiveAssistant,
        getSseManager: options.getSseManager,
        getVisibilityTracker: options.getVisibilityTracker,
        getEventLoopProbe: options.getEventLoopProbe,
        jwtSecret: options.jwtSecret,
        dugongAuth: options.dugongAuth,
        store: options.store,
        vapidPublicKey: options.vapidPublicKey,
        corsOrigins: options.corsOrigins,
        embeddedAssetMap,
        relayMode: options.relayMode,
        officialWebUrl: options.officialWebUrl,
        bugReports: options.bugReports,
        pilot: options.pilot,
        isTaskAutoReviewing: options.isTaskAutoReviewing,
        skillRepoService: options.skillRepoService
    })

    const configuration = getConfiguration()
    const socketHandler = options.socketEngine.handler()

    // Wrap socket.io websocket handler to also support Gemini/Qwen proxy connections
    const originalWsHandler = socketHandler.websocket
    const geminiProxyHandler = createGeminiProxyWebSocketHandler()
    const qwenProxyHandler = createQwenProxyWebSocketHandler()

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const server = (Bun.serve as any)({
        hostname: configuration.listenHost,
        port: configuration.listenPort,
        idleTimeout: Math.max(30, socketHandler.idleTimeout),
        maxRequestBodySize: Math.max(socketHandler.maxRequestBodySize, 68 * 1024 * 1024),
        websocket: {
            ...originalWsHandler,
            // Advertise permessage-deflate. Negotiation alone compresses
            // nothing in Bun — each send() opts in — so open() below also
            // makes compression the default for flagless sends. See
            // wsCompression.ts for the contract.
            perMessageDeflate: true,
            open(ws: unknown) {
                applyDefaultWsCompression(ws as ServerWebSocket<unknown>)
                const wsAny = ws as ServerWebSocket<{ _qwenProxy?: boolean; _geminiProxy?: boolean }>
                if (wsAny.data?._geminiProxy) {
                    geminiProxyHandler.open(wsAny)
                } else if (wsAny.data?._qwenProxy) {
                    qwenProxyHandler.open(wsAny)
                } else {
                    originalWsHandler.open?.(ws as never)
                }
            },
            message(ws: unknown, message: unknown) {
                const wsAny = ws as ServerWebSocket<{ _qwenProxy?: boolean; _geminiProxy?: boolean }>
                if (wsAny.data?._geminiProxy) {
                    geminiProxyHandler.message(wsAny, message as string)
                } else if (wsAny.data?._qwenProxy) {
                    qwenProxyHandler.message(wsAny, message as string)
                } else {
                    originalWsHandler.message?.(ws as never, message as never)
                }
            },
            close(ws: unknown, code: number, reason: string) {
                const wsAny = ws as ServerWebSocket<{ _qwenProxy?: boolean; _geminiProxy?: boolean }>
                if (wsAny.data?._geminiProxy) {
                    geminiProxyHandler.close(wsAny, code, reason)
                } else if (wsAny.data?._qwenProxy) {
                    qwenProxyHandler.close(wsAny, code, reason)
                } else {
                    originalWsHandler.close?.(ws as never, code as never, reason as never)
                }
            }
        },
        fetch: async (req: Request, server: { upgrade: (req: Request, opts?: unknown) => boolean }) => {
            const url = new URL(req.url)
            if (url.pathname.startsWith('/socket.io/')) {
                return socketHandler.fetch(req, server as never)
            }

            // Voice WebSocket proxies — require session token via query param
            // (browser WebSocket API cannot set custom headers)
            if (url.pathname === '/api/voice/gemini-ws' || url.pathname === '/api/voice/qwen-ws') {
                const token = url.searchParams.get('token')
                if (!token) {
                    return new Response('Missing authorization token', { status: 401 })
                }
                let authorized = false
                if (options.dugongAuth) {
                    const authUser = await options.dugongAuth.verifySessionToken(token)
                    if (authUser) {
                        authorized = true
                    }
                }
                if (!authorized) {
                    try {
                        const verified = await jwtVerify(token, options.jwtSecret, { algorithms: ['HS256'] })
                        const ns = typeof verified.payload.ns === 'string' ? verified.payload.ns : undefined
                        if (!ns || options.dugongAuth?.hasActivatedUsers(ns)) {
                            return new Response('Invalid token', { status: 401 })
                        }
                    } catch {
                        return new Response('Invalid token', { status: 401 })
                    }
                }
            }

            // Gemini Live WebSocket proxy
            if (url.pathname === '/api/voice/gemini-ws') {
                const env = getProviderEnvironment()
                const apiKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY
                if (!apiKey) {
                    return new Response('Gemini API key not configured', { status: 400 })
                }
                const language = url.searchParams.get('language') ?? undefined
                const voiceParam = url.searchParams.get('voice')?.trim() || undefined
                const systemInstruction = decodeVoiceSystemPromptParam(url.searchParams.get('systemPrompt'))
                const affectiveDialog = url.searchParams.get('affectiveDialog') === '1'
                const upgraded = (server as unknown as { upgrade: (req: Request, opts: unknown) => boolean }).upgrade(req, {
                    data: { _geminiProxy: true, apiKey, language, voiceName: voiceParam, systemInstruction, affectiveDialog }
                })
                if (!upgraded) {
                    return new Response('WebSocket upgrade failed', { status: 500 })
                }
                return undefined as unknown as Response
            }
            // Qwen Realtime WebSocket proxy
            if (url.pathname === '/api/voice/qwen-ws') {
                const env = getProviderEnvironment()
                const apiKey = env.DASHSCOPE_API_KEY || env.QWEN_API_KEY
                const model = QWEN_REALTIME_MODEL
                const language = url.searchParams.get('language') ?? undefined
                const voiceParam = url.searchParams.get('voice')?.trim() || undefined
                const systemInstruction = decodeVoiceSystemPromptParam(url.searchParams.get('systemPrompt'))
                if (!apiKey) {
                    return new Response('DashScope API key not configured', { status: 400 })
                }
                const upgraded = (server as unknown as { upgrade: (req: Request, opts: unknown) => boolean }).upgrade(req, {
                    data: { _qwenProxy: true, apiKey, model, language, voiceName: voiceParam, systemInstruction }
                })
                if (!upgraded) {
                    return new Response('WebSocket upgrade failed', { status: 500 })
                }
                return undefined as unknown as Response
            }

            // `/btw` waits on a full Claude turn; don't let the idle timeout
            // drop the connection mid-answer.
            if (req.method === 'POST' && /^\/api\/sessions\/[^/]+\/btw$/.test(url.pathname)) {
                (server as unknown as { timeout?: (req: Request, seconds: number) => void }).timeout?.(req, 0)
            }

            return app.fetch(req)
        }
    })

    console.log(`[Web] hub listening on ${configuration.listenHost}:${configuration.listenPort}`)
    console.log(`[Web] public URL: ${configuration.publicUrl}`)

    return server
}
