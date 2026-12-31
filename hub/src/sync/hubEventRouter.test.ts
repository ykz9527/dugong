import { describe, expect, it } from 'bun:test'
import {
    CREATABLE_AGENT_FLAVORS,
    detectCorrectionSignal,
    detectQuotaOrAuthUnavailable,
    HUB_DOMAIN_EVENT,
    type GardenerConfig,
    type GardenerReport,
    type Session,
    type SyncEvent,
    type WorkGraphEvent
} from '@hapi/protocol'
import { Store } from '../store'
import type { StoredDeployRun } from '../store/deployRunStore'
import {
    DEFAULT_STALL_THRESHOLD_MINUTES,
    HUB_EVENT_ROUTER_SERVICE_ID,
    HubEventRouter,
    readStallThresholdMs
} from './hubEventRouter'

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function createTestTask(store: Store, overrides?: {
    namespace?: string
    title?: string
    workdir?: string
    column?: string
    lastError?: string | null
    currentSessionId?: string | null
    updatedAt?: number
}) {
    const ns = overrides?.namespace ?? 'default'
    const task = store.tasks.create({
        namespace: ns,
        title: overrides?.title ?? 'Demo feature task',
        prompt: 'Implement demo feature',
        workdir: overrides?.workdir ?? '/workspace/demo-app',
        column: overrides?.column ?? 'running',
        spawn: { flavor: CREATABLE_AGENT_FLAVORS[0] }
    })
    if (overrides?.currentSessionId && !store.sessions.getSession(overrides.currentSessionId)) {
        store.sessions.getOrCreateSession(
            overrides.currentSessionId,
            { path: overrides?.workdir ?? '/workspace/demo-app' },
            { requests: {} },
            ns,
            undefined,
            undefined,
            undefined,
            overrides.currentSessionId
        )
    }
    if (overrides?.lastError !== undefined || overrides?.currentSessionId !== undefined) {
        const run = store.tasks.startRun({
            taskId: task.id,
            namespace: ns,
            origin: 'user',
            column: overrides?.column ?? 'running'
        })
        if (run.outcome === 'started' && overrides?.currentSessionId) {
            store.tasks.attachRunSession(run.run.id, overrides.currentSessionId)
        }
        if (run.outcome === 'started' && overrides?.lastError !== undefined) {
            store.tasks.finishRun(run.run.id, {
                status: 'failed',
                column: overrides?.column ?? 'blocked',
                error: overrides.lastError
            })
        }
    }
    return store.tasks.get(task.id)!
}

describe('HubEventRouter', () => {
    it('persists domain events with accountable service principal, member/repo tags, and cooldown dedupe', () => {
        const store = new Store(':memory:')
        const alice = store.workspaceUsers.create({
            namespace: 'default',
            name: 'alice',
            paths: ['/workspace/demo-app']
        })
        let clock = 1_000_000
        const router = new HubEventRouter({
            store,
            getOwnerUserId: () => 42,
            now: () => clock
        })

        const realtime: WorkGraphEvent[] = []
        router.subscribe((event) => {
            realtime.push(event)
        })
        // Faulty listener must never break emit or other listeners.
        router.subscribe(() => {
            throw new Error('listener boom')
        })

        const first = router.emit({
            namespace: 'default',
            eventType: HUB_DOMAIN_EVENT.TASK_REVIEW_READY,
            sourceKind: 'task',
            sourceRef: 'task-1',
            summary: 'Task ready for review',
            payload: {
                taskId: 'task-1',
                workdir: '/workspace/demo-app/packages/api',
                hasOpenPull: true,
                hasHandoff: true,
                evidenceCount: 2
            },
            workdir: '/workspace/demo-app/packages/api',
            dedupeKey: 'review_ready:task-1:h1',
            cooldownMs: 60_000
        })

        expect(first.inserted).toBe(true)
        expect(first.deduped).toBe(false)
        expect(first.event).not.toBeNull()
        expect(first.event?.principal).toEqual({
            kind: 'service',
            id: HUB_EVENT_ROUTER_SERVICE_ID,
            on_behalf_of: '42'
        })
        expect(first.event?.tags).toContain(`user:${alice.id}`)
        expect(first.event?.tags).toContain('repo:/workspace/demo-app/packages/api')
        expect(realtime).toHaveLength(1)

        // Within cooldown window -> deduplicated.
        clock += 30_000
        const dup = router.emit({
            namespace: 'default',
            eventType: HUB_DOMAIN_EVENT.TASK_REVIEW_READY,
            sourceKind: 'task',
            sourceRef: 'task-1',
            summary: 'Duplicate poll',
            payload: {
                taskId: 'task-1',
                workdir: '/workspace/demo-app/packages/api',
                hasOpenPull: true,
                hasHandoff: true,
                evidenceCount: 2
            },
            workdir: '/workspace/demo-app/packages/api',
            dedupeKey: 'review_ready:task-1:h1',
            cooldownMs: 60_000
        })
        expect(dup.inserted).toBe(false)
        expect(dup.deduped).toBe(true)
        expect(realtime).toHaveLength(1)

        // Past cooldown window -> allowed again.
        clock += 31_000
        const afterCooldown = router.emit({
            namespace: 'default',
            eventType: HUB_DOMAIN_EVENT.TASK_REVIEW_READY,
            sourceKind: 'task',
            sourceRef: 'task-1',
            summary: 'After cooldown',
            payload: {
                taskId: 'task-1',
                workdir: '/workspace/demo-app/packages/api',
                hasOpenPull: true,
                hasHandoff: true,
                evidenceCount: 2
            },
            workdir: '/workspace/demo-app/packages/api',
            dedupeKey: 'review_ready:task-1:h1',
            cooldownMs: 60_000
        })
        expect(afterCooldown.inserted).toBe(true)
        expect(realtime).toHaveLength(2)
        router.stop()
    })

    it('coalesces per-user event bursts with debounce, mutex serialization, and error isolation', async () => {
        const store = new Store(':memory:')
        const alice = store.workspaceUsers.create({
            namespace: 'default',
            name: 'alice',
            paths: ['/workspace/demo-app']
        })
        const bob = store.workspaceUsers.create({
            namespace: 'default',
            name: 'bob',
            paths: ['/home/user/demo-api']
        })

        const logs: string[] = []
        const router = new HubEventRouter({
            store,
            getOwnerUserId: () => '1',
            log: (msg) => logs.push(msg)
        })

        const delivered: Array<{ userId: string; namespace: string; ids: string[] }> = []
        let activeForAlice = 0
        let maxConcurrentForAlice = 0
        let failFirstAliceBatch = true

        const unsub = router.subscribeUserBatch(
            { debounceMs: 25, maxBatchSize: 5 },
            async (workspaceUserId, namespace, events) => {
                if (workspaceUserId === alice.id) {
                    activeForAlice += 1
                    maxConcurrentForAlice = Math.max(maxConcurrentForAlice, activeForAlice)
                    await sleep(40)
                    activeForAlice -= 1
                    if (failFirstAliceBatch) {
                        failFirstAliceBatch = false
                        throw new Error('simulated downstream failure')
                    }
                }
                delivered.push({
                    userId: workspaceUserId,
                    namespace,
                    ids: events.map((e) => e.id)
                })
            }
        )

        // Burst of 2 events for Alice + 1 event for Bob.
        router.emit({
            namespace: 'default',
            eventType: HUB_DOMAIN_EVENT.TASK_BLOCKED,
            sourceKind: 'task',
            sourceRef: 't-a1',
            summary: 'Alice blocked 1',
            payload: { taskId: 't-a1', workdir: '/workspace/demo-app', quotaOrAuthUnavailable: false },
            workdir: '/workspace/demo-app',
            cooldownMs: 0
        })
        router.emit({
            namespace: 'default',
            eventType: HUB_DOMAIN_EVENT.TASK_BLOCKED,
            sourceKind: 'task',
            sourceRef: 't-a2',
            summary: 'Alice blocked 2',
            payload: { taskId: 't-a2', workdir: '/workspace/demo-app', quotaOrAuthUnavailable: false },
            workdir: '/workspace/demo-app',
            cooldownMs: 0
        })
        router.emit({
            namespace: 'default',
            eventType: HUB_DOMAIN_EVENT.TASK_REVIEW_READY,
            sourceKind: 'task',
            sourceRef: 't-b1',
            summary: 'Bob review ready',
            payload: {
                taskId: 't-b1',
                workdir: '/home/user/demo-api',
                hasOpenPull: false,
                hasHandoff: false,
                evidenceCount: 0
            },
            workdir: '/home/user/demo-api',
            cooldownMs: 0
        })

        // Wait until first Alice batch starts running, then send another event for Alice while in-flight.
        await sleep(40)
        router.emit({
            namespace: 'default',
            eventType: HUB_DOMAIN_EVENT.TASK_REVIEW_READY,
            sourceKind: 'task',
            sourceRef: 't-a3',
            summary: 'Alice follow-up while in-flight',
            payload: {
                taskId: 't-a3',
                workdir: '/workspace/demo-app',
                hasOpenPull: false,
                hasHandoff: true,
                evidenceCount: 1
            },
            workdir: '/workspace/demo-app',
            cooldownMs: 0
        })

        // Wait for second Alice batch to finish after first batch threw and released mutex.
        await sleep(160)

        expect(maxConcurrentForAlice).toBe(1)
        expect(logs.some((line) => line.includes('simulated downstream failure'))).toBe(true)

        const bobBatches = delivered.filter((item) => item.userId === bob.id)
        expect(bobBatches).toHaveLength(1)
        expect(bobBatches[0]?.ids).toHaveLength(1)

        const aliceBatches = delivered.filter((item) => item.userId === alice.id)
        expect(aliceBatches).toHaveLength(1)
        expect(aliceBatches[0]?.ids).toHaveLength(1)

        unsub()
        router.stop()
    })

    it('detects silent stalled running tasks once per run and skips tasks waiting on approvals or recent session activity', () => {
        const store = new Store(':memory:')
        const alice = store.workspaceUsers.create({
            namespace: 'default',
            name: 'alice',
            paths: ['/workspace/demo-app']
        })

        const baseNow = 10_000_000
        const thirtyFiveMinAgo = baseNow - 35 * 60_000
        const fiveMinAgo = baseNow - 5 * 60_000

        // 1. Genuinely stalled task
        const stalledTask = createTestTask(store, {
            title: 'Stalled migration',
            workdir: '/workspace/demo-app',
            column: 'running',
            currentSessionId: 'sess-stalled'
        })
        const stalledRun = store.tasks.getActiveRun(stalledTask.id)!

        // 2. Task waiting on a permission request -> must NOT fire task.stalled
        const awaitingTask = createTestTask(store, {
            title: 'Needs approval',
            workdir: '/workspace/demo-app',
            column: 'running',
            currentSessionId: 'sess-approval'
        })

        // 3. Task with old task.updatedAt but fresh session.updatedAt -> must NOT fire
        const activeSessionTask = createTestTask(store, {
            title: 'Quiet card active session',
            workdir: '/workspace/demo-app',
            column: 'running',
            currentSessionId: 'sess-active'
        })

        // Force old task.updated_at in SQLite for deterministic silence calculation
        const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db
        db.prepare('UPDATE tasks SET updated_at = ? WHERE id IN (?, ?, ?)').run(
            thirtyFiveMinAgo,
            stalledTask.id,
            awaitingTask.id,
            activeSessionTask.id
        )

        const sessions = new Map<string, Session>([
            ['sess-stalled', {
                id: 'sess-stalled',
                namespace: 'default',
                active: true,
                thinking: true,
                updatedAt: thirtyFiveMinAgo,
                metadata: { path: '/workspace/demo-app' },
                agentState: { requests: {} }
            } as unknown as Session],
            ['sess-approval', {
                id: 'sess-approval',
                namespace: 'default',
                active: true,
                thinking: true,
                updatedAt: thirtyFiveMinAgo,
                metadata: { path: '/workspace/demo-app' },
                agentState: {
                    requests: {
                        'req-1': { tool: 'Bash', arguments: { command: 'rm -rf dist' } }
                    }
                }
            } as unknown as Session],
            ['sess-active', {
                id: 'sess-active',
                namespace: 'default',
                active: true,
                thinking: true,
                updatedAt: fiveMinAgo,
                metadata: { path: '/workspace/demo-app' },
                agentState: { requests: {} }
            } as unknown as Session]
        ])

        const router = new HubEventRouter({
            store,
            getOwnerUserId: () => '1',
            getSession: (id) => sessions.get(id),
            stallThresholdMs: 30 * 60_000,
            dryRunMode: true,
            now: () => baseNow
        })

        // In dryRunMode, start() must not arm any timer.
        router.start()
        expect((router as unknown as { watchdogTimer: unknown }).watchdogTimer).toBeNull()

        const firstScan = router.scanStalledTasks(baseNow)
        expect(firstScan).toHaveLength(1)
        expect(firstScan[0]?.eventType).toBe(HUB_DOMAIN_EVENT.TASK_STALLED)
        expect(firstScan[0]?.dedupeKey).toBe(`stalled:${stalledTask.id}:${stalledRun.id}`)
        expect(firstScan[0]?.tags).toContain(`user:${alice.id}`)
        expect(firstScan[0]?.payloadJson).toMatchObject({
            taskId: stalledTask.id,
            sessionId: 'sess-stalled',
            silentMinutes: 35
        })

        // Second scan on the same run must dedupe and emit nothing.
        const secondScan = router.scanStalledTasks(baseNow + 60_000)
        expect(secondScan).toHaveLength(0)

        // Env threshold parser falls back to 30m and respects valid overrides.
        expect(readStallThresholdMs({})).toBe(DEFAULT_STALL_THRESHOLD_MINUTES * 60_000)
        expect(readStallThresholdMs({ DUGONG_STALL_THRESHOLD_MINUTES: '45' })).toBe(45 * 60_000)
        expect(readStallThresholdMs({ DUGONG_STALL_THRESHOLD_MINUTES: '-5' })).toBe(30 * 60_000)

        router.stop()
    })

    it('detects quota/auth failures on blocked tasks and agent replies without false positives', () => {
        expect(detectQuotaOrAuthUnavailable('HTTP 429 Too Many Requests from upstream').matched).toBe(true)
        expect(detectQuotaOrAuthUnavailable('Error: quota exceeded for current billing period').matched).toBe(true)
        expect(detectQuotaOrAuthUnavailable('Sign-in failed: OAuth token expired').matched).toBe(true)
        expect(detectQuotaOrAuthUnavailable('Rate limit exceeded, retry after 60s').matched).toBe(true)
        expect(detectQuotaOrAuthUnavailable('I found a bug: this endpoint has no rate limit check.').matched).toBe(false)
        expect(detectQuotaOrAuthUnavailable('TypeError: cannot read property foo of undefined').matched).toBe(false)

        const store = new Store(':memory:')
        store.workspaceUsers.create({
            namespace: 'default',
            name: 'alice',
            paths: ['/workspace/demo-app']
        })
        const router = new HubEventRouter({
            store,
            getOwnerUserId: () => '1'
        })

        const quotaTask = createTestTask(store, {
            title: 'Quota blocked task',
            workdir: '/workspace/demo-app',
            column: 'blocked',
            lastError: 'HTTP 429 Too Many Requests: usage limit reached'
        })
        const quotaEvents = router.onTaskChanged(quotaTask)
        expect(quotaEvents).toHaveLength(1)
        expect(quotaEvents[0]?.eventType).toBe(HUB_DOMAIN_EVENT.TASK_BLOCKED)
        expect(quotaEvents[0]?.severity).toBe('urgent')
        expect(quotaEvents[0]?.payloadJson).toMatchObject({
            taskId: quotaTask.id,
            quotaOrAuthUnavailable: true
        })

        const normalBlockedTask = createTestTask(store, {
            title: 'Build error task',
            workdir: '/workspace/demo-app',
            column: 'blocked',
            lastError: 'Compilation failed in src/main.ts'
        })
        const normalEvents = router.onTaskChanged(normalBlockedTask)
        expect(normalEvents).toHaveLength(1)
        expect(normalEvents[0]?.severity).toBe('attention')
        expect(normalEvents[0]?.payloadJson).toMatchObject({
            taskId: normalBlockedTask.id,
            quotaOrAuthUnavailable: false
        })

        // Agent short quota banner in message-received also emits urgent task.blocked.
        const runningTask = createTestTask(store, {
            title: 'Live task hitting limit',
            workdir: '/workspace/demo-app',
            column: 'running',
            currentSessionId: 'sess-quota-msg'
        })
        const msgRouter = new HubEventRouter({
            store,
            getOwnerUserId: () => '1',
            getSession: (id) => (id === 'sess-quota-msg'
                ? ({ id, namespace: 'default', metadata: { path: '/workspace/demo-app' } } as unknown as Session)
                : undefined)
        })
        const replyEvent = msgRouter.handleSyncEvent({
            type: 'message-received',
            sessionId: 'sess-quota-msg',
            message: {
                id: 'msg-q1',
                seq: 3,
                localId: null,
                createdAt: Date.now(),
                content: {
                    role: 'agent',
                    content: { type: 'text', text: "You've hit your weekly limit · resets Monday 8am" }
                }
            }
        } as unknown as SyncEvent)
        expect(replyEvent?.eventType).toBe(HUB_DOMAIN_EVENT.TASK_BLOCKED)
        expect(replyEvent?.payloadJson).toMatchObject({
            taskId: runningTask.id,
            quotaOrAuthUnavailable: true
        })
        router.stop()
        msgRouter.stop()
    })

    it('emits domain events across PR mergeable, CI escalation, rejections, corrections, gardener, goals, deploys, and builds user digest', () => {
        const store = new Store(':memory:')
        const alice = store.workspaceUsers.create({
            namespace: 'default',
            name: 'alice',
            paths: ['/workspace/demo-app']
        })

        let now = 2_000_000
        const router = new HubEventRouter({
            store,
            getOwnerUserId: () => '1',
            getSession: (id) => (id === 'sess-corr'
                ? ({ id, namespace: 'default', metadata: { path: '/workspace/demo-app' } } as unknown as Session)
                : undefined),
            now: () => now
        })

        // 1. PR mergeable (green + mergeable + no auto-review major)
        const prTask = createTestTask(store, {
            title: 'Green PR task',
            workdir: '/workspace/demo-app',
            column: 'review'
        })
        store.tasks.setPullRequest(prTask.id, 'default', {
            url: 'https://github.com/example/demo-app/pull/88',
            number: 88,
            state: 'open',
            title: 'Add event router',
            headBranch: 'feat/router',
            baseBranch: 'main',
            isDraft: false,
            mergeable: true,
            checks: 'passing',
            headSha: 'abc1234',
            mergeState: 'clean',
            checkedAt: now
        })
        const prRefreshed = store.tasks.get(prTask.id)!
        const prEvents = router.onTaskChanged(prRefreshed)
        expect(prEvents.some((e) => e.eventType === HUB_DOMAIN_EVENT.TASK_REVIEW_READY)).toBe(true)
        expect(prEvents.some((e) => e.eventType === HUB_DOMAIN_EVENT.TASK_PR_MERGEABLE)).toBe(true)

        // PR with auto-review Major must NOT emit task.pr_mergeable
        const majorTask = createTestTask(store, {
            title: 'Major finding PR',
            workdir: '/workspace/demo-app',
            column: 'review'
        })
        store.tasks.setPullRequest(majorTask.id, 'default', {
            url: 'https://github.com/example/demo-app/pull/89',
            number: 89,
            state: 'open',
            title: 'Risky PR',
            headBranch: 'feat/risky',
            baseBranch: 'main',
            isDraft: false,
            mergeable: true,
            checks: 'passing',
            headSha: 'def5678',
            mergeState: 'clean',
            checkedAt: now
        })
        store.taskAutoReviews.record({
            taskId: majorTask.id,
            headSha: 'def5678',
            prNumber: 89,
            model: 'reviewer-model',
            outcome: 'ok',
            summary: 'One major issue',
            findings: [{ severity: 'major', file: 'src/a.ts', line: 10, title: 'Leak', detail: 'Fix leak' }],
            error: null,
            createdAt: now
        })
        const majorEvents = router.onTaskChanged(store.tasks.get(majorTask.id)!)
        expect(majorEvents.some((e) => e.eventType === HUB_DOMAIN_EVENT.TASK_PR_MERGEABLE)).toBe(false)

        // 2. CI escalated
        const escalated = router.onCiEscalated(majorTask, 'CI still failing on PR #89 after 5 fixes; automatic rework stopped.')
        expect(escalated?.eventType).toBe(HUB_DOMAIN_EVENT.TASK_CI_ESCALATED)
        expect(escalated?.severity).toBe('urgent')

        // 3. Two handoff rejections on distinct tasks in same repo + one correction signal
        now += 1_000
        router.onHandoffRejected({ task: prRefreshed, reason: '缺少边界测试，请补齐验证', handoffId: 'ho-1', handoffVersion: 1 })
        now += 1_000
        router.onHandoffRejected({ task: majorTask, reason: '不要直接修改全局状态', handoffId: 'ho-2', handoffVersion: 1 })

        expect(detectCorrectionSignal('以后统一用占位路径 /workspace/demo-app，不要写个人目录').matched).toBe(true)
        expect(detectCorrectionSignal('looks good').matched).toBe(false)

        now += 1_000
        const corrEvent = router.handleSyncEvent({
            type: 'message-received',
            sessionId: 'sess-corr',
            message: {
                id: 'msg-c1',
                seq: 1,
                localId: null,
                createdAt: now,
                content: {
                    role: 'user',
                    content: { type: 'text', text: '以后统一用占位路径 /workspace/demo-app，不要写个人目录' },
                    meta: { sentFrom: 'webapp' }
                }
            }
        } as unknown as SyncEvent)
        expect(corrEvent?.eventType).toBe(HUB_DOMAIN_EVENT.TASK_CORRECTION_DETECTED)

        // Automation / transcript echo messages must be ignored for correction detection
        const ignoredAutomation = router.handleSyncEvent({
            type: 'message-received',
            sessionId: 'sess-corr',
            message: {
                id: 'msg-c2',
                seq: 2,
                localId: null,
                createdAt: now + 100,
                content: {
                    role: 'user',
                    content: { type: 'text', text: 'From now on never use foo' },
                    meta: { sentFrom: 'automation' }
                }
            }
        } as unknown as SyncEvent)
        expect(ignoredAutomation).toBeNull()

        // 4. Gardener new findings with GUI regression
        const gardenerConfig = {
            id: 'g-1',
            namespace: 'default',
            workspaceUserId: alice.id,
            name: 'demo-app',
            workdir: '/workspace/demo-app'
        } as GardenerConfig
        const gardenerReport = {
            id: 'rep-1',
            configId: 'g-1',
            namespace: 'default',
            workdir: '/workspace/demo-app',
            status: 'ok',
            summary: '3 finding(s) (+2 new, -0 resolved)',
            totalFindings: 3,
            newFindings: 2,
            resolvedFindings: 0,
            checks: [],
            findings: [],
            createdAt: now
        } as GardenerReport
        const gardenerEvent = router.onGardenerNewFindings({
            config: gardenerConfig,
            report: gardenerReport,
            newGuiRegressionCount: 1
        })
        expect(gardenerEvent?.eventType).toBe(HUB_DOMAIN_EVENT.GARDENER_NEW_FINDINGS)
        expect(gardenerEvent?.severity).toBe('urgent')

        // 5. Goal needs owner
        const leadTask = createTestTask(store, { title: 'Goal lead', workdir: '/workspace/demo-app' })
        const goal = store.taskGoals.create({
            namespace: 'default',
            workspaceUserId: alice.id,
            title: 'Ship unified router',
            machineId: null,
            workdir: '/workspace/demo-app',
            isolation: 'worktree',
            spawn: { flavor: CREATABLE_AGENT_FLAVORS[0] },
            leadTaskId: leadTask.id
        })
        store.taskGoals.setBrief(goal.id, {
            goal: 'Build router',
            accept: 'Tests green',
            dont: 'No schema bump'
        })
        const updatedGoal = store.taskGoals.get(goal.id)!
        const goalEvent = router.onGoalChanged(updatedGoal)
        expect(goalEvent?.eventType).toBe(HUB_DOMAIN_EVENT.GOAL_NEEDS_OWNER)
        expect(goalEvent?.payloadJson).toMatchObject({
            goalId: goal.id,
            phase: 'confirm',
            askCount: 0
        })

        // 6. Deploy state changed
        const deployRun: StoredDeployRun = {
            id: 'dep-1',
            status: 'rolled_back',
            reportIds: [],
            pulls: [{ number: 88, url: 'https://github.com/example/demo-app/pull/88', mergeCommit: 'abc1234', title: 'Add router' }],
            commit: 'abc1234',
            baseCommit: '0000000',
            scope: 'hub',
            steps: [],
            error: 'Health check failed after swap',
            artifact: null,
            notifiedStatus: null,
            createdAt: now,
            updatedAt: now
        }
        const deployEvent = router.onDeployStateChanged(deployRun, {
            workdir: '/workspace/demo-app',
            workspaceUserIds: [alice.id]
        })
        expect(deployEvent?.eventType).toBe(HUB_DOMAIN_EVENT.DEPLOY_STATE_CHANGED)
        expect(deployEvent?.severity).toBe('urgent')

        // 7. User event digest aggregates all sections cleanly
        const digest = router.getUserEventDigest('default', alice.id, { now: now + 5_000 })
        expect(digest.mergeablePrs).toHaveLength(1)
        expect(digest.mergeablePrs[0]).toMatchObject({ prNumber: 88, repoName: 'example/demo-app' })
        expect(digest.escalatedTasks).toHaveLength(1)
        expect(digest.gardenerFindings).toHaveLength(1)
        expect(digest.gardenerFindings[0]?.guiRegressionCount).toBe(1)
        expect(digest.goalsNeedingOwner).toHaveLength(1)
        expect(digest.deployChanges).toHaveLength(1)
        expect(digest.correctionClusters).toHaveLength(1)
        expect(digest.correctionClusters[0]).toMatchObject({
            repo: '/workspace/demo-app',
            rejectionCount: 2,
            correctionCount: 1,
            totalCount: 3,
            distinctTaskCount: 3
        })
        expect(digest.countsBySeverity.urgent).toBeGreaterThanOrEqual(3)

        router.stop()
    })
})
