import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
    ASSISTANT_HEARTBEAT_OK_TOKEN,
    ASSISTANT_PROACTIVE_MARKER,
    HUB_DOMAIN_EVENT,
    assistantSystemNoticeKind,
    isProactiveHeartbeatSilentReply,
    type Session,
    type SyncEvent,
    type TaskPullRequest
} from '@hapi/protocol'
import { Store } from '../store'
import type { AssistantService } from './assistantService'
import type { GoalLead } from './goalLead'
import { HubEventRouter } from './hubEventRouter'
import {
    DEFAULT_PROACTIVE_EVENT_DEBOUNCE_MS,
    ProactiveAssistantService,
    hasActionableHeartbeatDigest,
    readProactiveEventDebounceMs,
    type ProactiveDeployer
} from './proactiveAssistant'
import type { SyncEngine } from './syncEngine'
import type { TaskOrchestrator } from './taskOrchestrator'
import type { TaskReviewService } from './taskReview'

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'sess-assistant',
        namespace: 'default',
        seq: 1,
        createdAt: 1000,
        updatedAt: 1000,
        active: true,
        activeAt: 1000,
        metadata: {
            path: '/workspace/demo-app',
            host: 'dev-host',
            flavor: 'claude',
            machineId: 'm-1',
            role: 'assistant',
            workspaceUserId: 'user-alice'
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        ...overrides
    }
}

describe('proactive silent reply helpers', () => {
    it('recognizes pure HEARTBEAT_OK replies with light punctuation and rejects substantive text', () => {
        expect(isProactiveHeartbeatSilentReply('HEARTBEAT_OK')).toBe(true)
        expect(isProactiveHeartbeatSilentReply('  `HEARTBEAT_OK`.  ')).toBe(true)
        expect(isProactiveHeartbeatSilentReply('**HEARTBEAT_OK** ✓')).toBe(true)
        expect(isProactiveHeartbeatSilentReply('HEARTBEAT_OK。')).toBe(true)
        expect(isProactiveHeartbeatSilentReply('')).toBe(false)
        expect(isProactiveHeartbeatSilentReply('HEARTBEAT_OK, wait task-1 failed')).toBe(false)
        expect(isProactiveHeartbeatSilentReply('Created a proposal for PR #12')).toBe(false)
        expect(assistantSystemNoticeKind(`${ASSISTANT_PROACTIVE_MARKER} 心跳巡检\n内容`)).toBe('proactive')
    })

    it('defaults proactive event debounce to 10 minutes and allows env override', () => {
        expect(DEFAULT_PROACTIVE_EVENT_DEBOUNCE_MS).toBe(10 * 60_000)
        expect(readProactiveEventDebounceMs({})).toBe(10 * 60_000)
        expect(readProactiveEventDebounceMs({ DUGONG_PROACTIVE_EVENT_DEBOUNCE_MS: 'invalid' })).toBe(10 * 60_000)
        expect(readProactiveEventDebounceMs({ DUGONG_PROACTIVE_EVENT_DEBOUNCE_MS: '-5' })).toBe(10 * 60_000)
        expect(readProactiveEventDebounceMs({ DUGONG_PROACTIVE_EVENT_DEBOUNCE_MS: '180000' })).toBe(180_000)
        expect(readProactiveEventDebounceMs({ DUGONG_PROACTIVE_EVENT_DEBOUNCE_MS: '0' })).toBe(0)
    })
})

describe('ProactiveAssistantService', () => {
    let store: Store
    let router: HubEventRouter
    let aliceId: string
    let bobId: string
    let published: SyncEvent[]
    let sentMessages: Array<{ namespace: string; workspaceUserId: string; text: string }>
    let sessions: Map<string, Session>
    let onlineMachines: Array<{ id: string; namespace: string; active: boolean }>
    let nowMs: number
    let pinnedMachineId: string | null

    beforeEach(() => {
        store = new Store(':memory:')
        published = []
        sentMessages = []
        sessions = new Map()
        onlineMachines = [{ id: 'm-1', namespace: 'default', active: true }]
        nowMs = 1_767_139_200_000 // 2025-12-31T00:00:00Z
        pinnedMachineId = null

        aliceId = store.workspaceUsers.create({
            namespace: 'default',
            name: 'Alice',
            paths: ['/workspace/demo-app']
        }).id
        bobId = store.workspaceUsers.create({
            namespace: 'default',
            name: 'Bob',
            paths: ['/workspace/other-app']
        }).id

        sessions.set('sess-alice-assistant', makeSession({
            id: 'sess-alice-assistant',
            metadata: {
                path: '/workspace/demo-app',
                host: 'dev-host',
                flavor: 'claude',
                machineId: 'm-1',
                role: 'assistant',
                workspaceUserId: aliceId
            }
        }))

        router = new HubEventRouter({
            store,
            getOwnerUserId: () => '1',
            getSession: (id) => sessions.get(id),
            dryRunMode: true,
            now: () => nowMs
        })
    })

    afterEach(() => {
        router.stop()
        store.close()
    })

    function makeService(overrides: Partial<ConstructorParameters<typeof ProactiveAssistantService>[0]> = {}) {
        const assistantService = {
            findSessionId: (_ns: string, userId: string) =>
                userId === aliceId ? 'sess-alice-assistant' : null,
            getMachineId: () => pinnedMachineId,
            send: async (input: { namespace: string; workspaceUserId: string; text: string }) => {
                sentMessages.push(input)
                return {
                    type: 'success' as const,
                    sessionId: input.workspaceUserId === aliceId ? 'sess-alice-assistant' : 'sess-new',
                    contextSent: false
                }
            }
        } as unknown as AssistantService

        const syncEngine = {
            getOnlineMachinesByNamespace: (ns: string) =>
                onlineMachines.filter((m) => m.namespace === ns && m.active),
            getMachine: (id: string) => onlineMachines.find((m) => m.id === id),
            getSessionByNamespace: (id: string, ns: string) => {
                const s = sessions.get(id)
                return s && s.namespace === ns ? s : undefined
            },
            handoffSession: async () => ({
                type: 'success' as const,
                sessionId: 'sess-handed-off',
                title: 'Handed off',
                includedMessages: 4,
                totalMessages: 4,
                truncated: false
            })
        } as unknown as SyncEngine

        return new ProactiveAssistantService({
            store,
            hubEventRouter: router,
            getAssistantService: () => assistantService,
            getSyncEngine: () => syncEngine,
            getTaskOrchestrator: () => null,
            getTaskReview: () => null,
            publish: (event) => published.push(event),
            eventDebounceMs: 10,
            heartbeatIntervalMs: 0,
            dailyWakeCap: 12,
            now: () => nowMs,
            ...overrides
        })
    }

    it('coalesces high-value domain events via debounce and ignores low-value events', async () => {
        const service = makeService({ eventDebounceMs: 15 })
        service.start()
        try {
            // Low-value event should not wake.
            router.emit({
                namespace: 'default',
                eventType: HUB_DOMAIN_EVENT.TASK_REVIEW_READY,
                sourceKind: 'task',
                sourceRef: 't-low',
                summary: 'Task ready for review',
                payload: {
                    taskId: 't-low',
                    workdir: '/workspace/demo-app',
                    hasOpenPull: true,
                    hasHandoff: false,
                    evidenceCount: 0
                },
                workdir: '/workspace/demo-app',
                workspaceUserId: aliceId
            })

            await new Promise((resolve) => setTimeout(resolve, 30))
            expect(sentMessages).toHaveLength(0)

            // Two high-value events within debounce window coalesce into one pulse.
            router.emit({
                namespace: 'default',
                eventType: HUB_DOMAIN_EVENT.TASK_STALLED,
                sourceKind: 'watchdog',
                sourceRef: 't-1',
                summary: 'Task 1 stalled 40m',
                payload: {
                    taskId: 't-1',
                    sessionId: 's-1',
                    workdir: '/workspace/demo-app',
                    title: 'Fix auth',
                    silentMinutes: 40
                },
                workdir: '/workspace/demo-app',
                workspaceUserId: aliceId
            })
            router.emit({
                namespace: 'default',
                eventType: HUB_DOMAIN_EVENT.TASK_BLOCKED,
                sourceKind: 'task',
                sourceRef: 't-2',
                summary: 'Task 2 hit quota',
                payload: {
                    taskId: 't-2',
                    workdir: '/workspace/demo-app',
                    title: 'Add tests',
                    quotaOrAuthUnavailable: true,
                    quotaOrAuthReason: 'rate limit 429'
                },
                workdir: '/workspace/demo-app',
                workspaceUserId: aliceId
            })

            await new Promise((resolve) => setTimeout(resolve, 35))
            expect(sentMessages).toHaveLength(1)
            expect(sentMessages[0]?.text).toContain(ASSISTANT_PROACTIVE_MARKER)
            expect(sentMessages[0]?.text).toContain('task.stalled')
            expect(sentMessages[0]?.text).toContain('task.blocked')
            expect(sentMessages[0]?.text).toContain(ASSISTANT_HEARTBEAT_OK_TOKEN)
        } finally {
            service.stop()
        }
    })

    it('skips heartbeat with zero LLM cost and zero budget spend when digest has no actionable signals', async () => {
        const service = makeService({ dailyWakeCap: 2 })

        // Single mergeable PR + single correction is below heartbeat threshold (>=2).
        router.emit({
            namespace: 'default',
            eventType: HUB_DOMAIN_EVENT.TASK_PR_MERGEABLE,
            sourceKind: 'pr',
            sourceRef: 'https://github.com/example/demo-app/pull/1',
            summary: 'demo-app PR #1 mergeable',
            payload: {
                taskId: 't-1',
                workdir: '/workspace/demo-app',
                prNumber: 1,
                prUrl: 'https://github.com/example/demo-app/pull/1',
                repoName: 'example/demo-app'
            },
            workdir: '/workspace/demo-app',
            workspaceUserId: aliceId
        })
        router.emit({
            namespace: 'default',
            eventType: HUB_DOMAIN_EVENT.TASK_CORRECTION_DETECTED,
            sourceKind: 'session',
            sourceRef: 's-1',
            summary: 'Use bun instead of npm',
            payload: {
                sessionId: 's-1',
                workdir: '/workspace/demo-app',
                summary: 'Use bun instead of npm'
            },
            workdir: '/workspace/demo-app',
            workspaceUserId: aliceId
        })

        const digest = router.getUserEventDigest('default', aliceId, { now: nowMs })
        expect(hasActionableHeartbeatDigest(digest)).toBe(false)

        const skipped = await service.runHeartbeatForUser('default', aliceId, nowMs)
        expect(skipped).toEqual({ woke: false, reason: 'no_actionable_signals' })
        expect(sentMessages).toHaveLength(0)
        expect(store.assistantProposals.getProactiveState('default', aliceId)).toBeNull()

        // Second mergeable PR pushes mergeablePrs >= 2 -> heartbeat wakes!
        router.emit({
            namespace: 'default',
            eventType: HUB_DOMAIN_EVENT.TASK_PR_MERGEABLE,
            sourceKind: 'pr',
            sourceRef: 'https://github.com/example/demo-app/pull/2',
            summary: 'demo-app PR #2 mergeable',
            payload: {
                taskId: 't-2',
                workdir: '/workspace/demo-app',
                prNumber: 2,
                prUrl: 'https://github.com/example/demo-app/pull/2',
                repoName: 'example/demo-app'
            },
            workdir: '/workspace/demo-app',
            workspaceUserId: aliceId
        })

        const woke = await service.runHeartbeatForUser('default', aliceId, nowMs)
        expect(woke.woke).toBe(true)
        if (woke.woke) {
            expect(woke.wakesToday).toBe(1)
        }
        expect(sentMessages).toHaveLength(1)
        expect(sentMessages[0]?.text).toContain('绿灯可合 PR (2)')
    })

    it('suppresses ready notifications on silent HEARTBEAT_OK replies but not when a proposal is filed or reply is substantive', async () => {
        const service = makeService()

        // Trigger a proactive heartbeat.
        router.emit({
            namespace: 'default',
            eventType: HUB_DOMAIN_EVENT.TASK_STALLED,
            sourceKind: 'watchdog',
            sourceRef: 't-1',
            summary: 'Task stalled',
            payload: {
                taskId: 't-1',
                sessionId: 's-1',
                workdir: '/workspace/demo-app',
                silentMinutes: 45
            },
            workdir: '/workspace/demo-app',
            workspaceUserId: aliceId
        })
        const wake1 = await service.runHeartbeatForUser('default', aliceId, nowMs)
        expect(wake1.woke).toBe(true)

        // Agent replies HEARTBEAT_OK -> both NotificationHub & WeixinService suppress ready.
        service.handleSyncEvent({
            type: 'message-received',
            namespace: 'default',
            sessionId: 'sess-alice-assistant',
            message: {
                id: 'm-1',
                seq: 1,
                localId: null,
                createdAt: nowMs,
                content: {
                    role: 'agent',
                    content: { type: 'text', text: 'HEARTBEAT_OK.' }
                }
            }
        })
        expect(service.isQuietPulseInFlight('sess-alice-assistant')).toBe(true)
        expect(service.consumeQuietReady('sess-alice-assistant')).toBe(true)
        // Secondary listener right after consume still sees silent suppression within TTL.
        expect(service.isQuietPulseInFlight('sess-alice-assistant')).toBe(true)
        // Second ready on a normal turn is NOT suppressed.
        expect(service.consumeQuietReady('sess-alice-assistant')).toBe(false)

        // Advance past short TTL and trigger another wake where a proposal IS created.
        nowMs += 10_000
        const wake2 = await service.runHeartbeatForUser('default', aliceId, nowMs)
        expect(wake2.woke).toBe(true)

        const task = store.tasks.create({
            namespace: 'default',
            title: 'Stalled task',
            prompt: 'Fix bug',
            workdir: '/workspace/demo-app',
            spawn: { flavor: 'claude' }
        })
        const created = service.createProposal({
            namespace: 'default',
            workspaceUserId: aliceId,
            title: 'Restart stalled task',
            summary: 'Restart the stalled card',
            rationale: 'Silent for 45m',
            action: { type: 'recover_stalled', taskId: task.id, mode: 'restart' },
            callingSessionId: 'sess-alice-assistant'
        })
        expect(created.ok).toBe(true)

        // Even if the model also writes HEARTBEAT_OK after filing a proposal, do NOT suppress!
        service.handleSyncEvent({
            type: 'message-received',
            namespace: 'default',
            sessionId: 'sess-alice-assistant',
            message: {
                id: 'm-2',
                seq: 2,
                localId: null,
                createdAt: nowMs,
                content: { role: 'agent', content: { type: 'text', text: 'HEARTBEAT_OK' } }
            }
        })
        expect(service.consumeQuietReady('sess-alice-assistant')).toBe(false)

        // Third wake with substantive message and no proposal -> NOT suppressed.
        nowMs += 10_000
        const wake3 = await service.runHeartbeatForUser('default', aliceId, nowMs)
        expect(wake3.woke).toBe(true)
        service.handleSyncEvent({
            type: 'message-received',
            namespace: 'default',
            sessionId: 'sess-alice-assistant',
            message: {
                id: 'm-3',
                seq: 3,
                localId: null,
                createdAt: nowMs,
                content: { role: 'agent', content: { type: 'text', text: '任务 t-1 需要你重新登录凭证。' } }
            }
        })
        expect(service.consumeQuietReady('sess-alice-assistant')).toBe(false)
    })

    it('enforces daily wake cap, busy skip, offline machine skip, and pinned machine offline skip', async () => {
        const service = makeService({ dailyWakeCap: 2 })
        router.emit({
            namespace: 'default',
            eventType: HUB_DOMAIN_EVENT.TASK_STALLED,
            sourceKind: 'watchdog',
            sourceRef: 't-1',
            summary: 'Stalled',
            payload: { taskId: 't-1', sessionId: 's-1', workdir: '/workspace/demo-app', silentMinutes: 40 },
            workdir: '/workspace/demo-app',
            workspaceUserId: aliceId
        })

        // Busy assistant skips without consuming budget.
        sessions.set('sess-alice-assistant', makeSession({ id: 'sess-alice-assistant', thinking: true }))
        expect(await service.runHeartbeatForUser('default', aliceId, nowMs)).toEqual({
            woke: false,
            reason: 'assistant_busy'
        })
        expect(store.assistantProposals.getProactiveState('default', aliceId)).toBeNull()

        // No online machine skips.
        sessions.set('sess-alice-assistant', makeSession({ id: 'sess-alice-assistant', thinking: false }))
        onlineMachines = []
        expect(await service.runHeartbeatForUser('default', aliceId, nowMs)).toEqual({
            woke: false,
            reason: 'no_online_machine'
        })

        // Pinned machine offline skips.
        onlineMachines = [{ id: 'm-1', namespace: 'default', active: true }]
        pinnedMachineId = 'm-offline'
        expect(await service.runHeartbeatForUser('default', aliceId, nowMs)).toEqual({
            woke: false,
            reason: 'pinned_machine_offline'
        })
        pinnedMachineId = null

        // Consume 2 wakes -> 3rd wake hits daily cap.
        const r1 = await service.runHeartbeatForUser('default', aliceId, nowMs)
        expect(r1.woke).toBe(true)
        service.consumeQuietReady('sess-alice-assistant')

        const r2 = await service.runHeartbeatForUser('default', aliceId, nowMs + 1000)
        expect(r2.woke).toBe(true)
        service.consumeQuietReady('sess-alice-assistant')

        const r3 = await service.runHeartbeatForUser('default', aliceId, nowMs + 2000)
        expect(r3).toEqual({ woke: false, reason: 'daily_wake_cap_reached' })
        expect(sentMessages).toHaveLength(2)
    })

    it('dedupes proposals on open & rejected cooldown and runs all safe typed executors on approve', async () => {
        const mergedCalls: string[] = []
        const deployCalls: number[] = []
        const canceledTasks: string[] = []
        const startedTasks: string[] = []
        const handoffCalls: Array<{ sessionId: string; agent: string }> = []
        const goalCalls: Array<{ workdir: string; text: string }> = []
        const createdHookIds: string[] = []
        const rejectedHookNotes: string[] = []

        const t1 = store.tasks.create({
            namespace: 'default',
            title: 'PR Task 1',
            prompt: 'Fix one',
            workdir: '/workspace/demo-app',
            machineId: 'm-1',
            spawn: { flavor: 'claude' }
        })
        const t2 = store.tasks.create({
            namespace: 'default',
            title: 'PR Task 2',
            prompt: 'Fix two',
            workdir: '/workspace/demo-app',
            machineId: 'm-1',
            spawn: { flavor: 'claude' }
        })
        const tQuota = store.tasks.create({
            namespace: 'default',
            title: 'Quota Task',
            prompt: 'Migrate db',
            workdir: '/workspace/demo-app',
            machineId: 'm-1',
            spawn: { flavor: 'claude' }
        })
        store.sessions.getOrCreateSession(
            'tag-quota',
            { path: '/workspace/demo-app', host: 'dev-host', flavor: 'claude', machineId: 'm-1' },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            's-quota'
        )
        store.tasks.startRun({ taskId: tQuota.id, namespace: 'default', sessionId: 's-quota', origin: 'user' })
        sessions.set('s-quota', makeSession({
            id: 's-quota',
            metadata: { path: '/workspace/demo-app', host: 'dev-host', flavor: 'claude', machineId: 'm-1' }
        }))

        const bobTask = store.tasks.create({
            namespace: 'default',
            title: 'Bob Private Task',
            prompt: 'Secret',
            workdir: '/workspace/other-app',
            machineId: 'm-1',
            spawn: { flavor: 'claude' }
        })

        const taskReview = {
            mergePullRequest: async (taskId: string) => {
                mergedCalls.push(taskId)
                if (taskId === t2.id) {
                    return { outcome: 'rejected' as const, message: 'merge conflict' }
                }
                const pull: TaskPullRequest = {
                    url: 'https://github.com/example/demo-app/pull/101',
                    number: 101,
                    title: 'Fix one',
                    state: 'merged',
                    isDraft: false,
                    baseBranch: 'main',
                    headBranch: 'feat/one',
                    headSha: 'a'.repeat(40),
                    mergeCommitSha: 'b'.repeat(40),
                    checks: 'passing',
                    mergeable: true,
                    mergeState: 'clean',
                    reviewDecision: 'approved',
                    checkedAt: nowMs
                }
                return { outcome: 'ok' as const, value: pull }
            }
        } as unknown as TaskReviewService

        const taskOrchestrator = {
            cancelTask: async (taskId: string) => {
                canceledTasks.push(taskId)
                return { outcome: 'canceled' as const }
            },
            startTask: async (taskId: string) => {
                startedTasks.push(taskId)
                return { outcome: 'started' as const, runId: 'run-new', sessionId: 'sess-restarted' }
            }
        } as unknown as TaskOrchestrator

        const deployer: ProactiveDeployer = {
            matchesPullUrl: (url) => url.includes('demo-app'),
            startCheckForPull: async (pull) => {
                deployCalls.push(pull.number)
                return { ok: true, run: { id: 'dep-1' } }
            }
        }

        const goalLead = {
            create: async (_ns: string, _user: unknown, body: { workdir: string; title?: string; text: string }) => {
                goalCalls.push({ workdir: body.workdir, text: body.text })
                return {
                    ok: true as const,
                    value: { id: 'goal-1', title: body.title ?? 'Goal', leadTaskId: 'lead-1' }
                }
            }
        } as unknown as GoalLead

        const syncEngine = {
            getOnlineMachinesByNamespace: (ns: string) =>
                onlineMachines.filter((m) => m.namespace === ns && m.active),
            getMachine: (id: string) => onlineMachines.find((m) => m.id === id),
            getSessionByNamespace: (id: string, ns: string) => {
                const s = sessions.get(id)
                return s && s.namespace === ns ? s : undefined
            },
            handoffSession: async (sessionId: string, _ns: string, req: { agent: string }) => {
                handoffCalls.push({ sessionId, agent: req.agent })
                return {
                    type: 'success' as const,
                    sessionId: 'sess-handoff-new',
                    title: 'Quota Task → Codex',
                    includedMessages: 3,
                    totalMessages: 3,
                    truncated: false
                }
            }
        } as unknown as SyncEngine

        const service = makeService({
            getSyncEngine: () => syncEngine,
            getTaskReview: () => taskReview,
            getTaskOrchestrator: () => taskOrchestrator,
            getDeployer: () => deployer,
            getGoalLead: () => goalLead,
            onProposalCreated: (p) => createdHookIds.push(p.id),
            onProposalRejected: (_p, note) => rejectedHookNotes.push(note)
        })

        // Cross-user task creation is blocked.
        const forbidden = service.createProposal({
            namespace: 'default',
            workspaceUserId: aliceId,
            title: 'Steal Bob task',
            summary: 'Should fail',
            rationale: 'Ownership check',
            action: { type: 'recover_stalled', taskId: bobTask.id, mode: 'cancel' }
        })
        expect(forbidden.ok).toBe(false)
        if (!forbidden.ok) expect(forbidden.status).toBe(404)

        // 1. batch_merge (1 succeeds + deploy check, 1 fails with conflict -> failed status with full breakdown).
        const pMerge = service.createProposal({
            namespace: 'default',
            workspaceUserId: aliceId,
            title: 'Batch merge 2 PRs',
            summary: 'Merge PR #101 and PR #102',
            rationale: 'Both green',
            action: { type: 'batch_merge', taskIds: [t1.id, t2.id], deploy: true },
            dedupeKey: 'batch:demo'
        })
        expect(pMerge.ok && pMerge.created).toBe(true)
        if (!pMerge.ok) return
        expect(createdHookIds).toContain(pMerge.proposal.id)

        const mergeExec = await service.approveProposal('default', pMerge.proposal.id, aliceId)
        expect(mergeExec.ok).toBe(true)
        if (mergeExec.ok) {
            expect(mergeExec.proposal.status).toBe('failed')
            expect(mergeExec.result.mergedTaskIds).toEqual([t1.id])
            expect(mergeExec.result.failedItems).toEqual([{ id: t2.id, error: 'merge conflict' }])
        }
        expect(mergedCalls).toEqual([t1.id, t2.id])
        expect(deployCalls).toEqual([101])

        // 2. recover_quota hands off Claude session to Codex.
        const pQuota = service.createProposal({
            namespace: 'default',
            workspaceUserId: aliceId,
            title: 'Switch quota-blocked task to Codex',
            summary: 'Hand off Quota Task to Codex',
            rationale: 'Claude hit 429',
            action: { type: 'recover_quota', taskId: tQuota.id }
        })
        expect(pQuota.ok).toBe(true)
        if (!pQuota.ok) return
        const quotaExec = await service.approveProposal('default', pQuota.proposal.id, aliceId)
        expect(quotaExec.ok).toBe(true)
        if (quotaExec.ok) {
            expect(quotaExec.proposal.status).toBe('executed')
            expect(quotaExec.result.createdSessionId).toBe('sess-handoff-new')
        }
        expect(handoffCalls).toEqual([{ sessionId: 's-quota', agent: 'codex' }])

        // 3. recover_stalled restart cancels then starts.
        const pRestart = service.createProposal({
            namespace: 'default',
            workspaceUserId: aliceId,
            title: 'Restart stalled task',
            summary: 'Cancel and restart PR Task 1',
            rationale: 'Silent 40m',
            action: { type: 'recover_stalled', taskId: t1.id, mode: 'restart' }
        })
        expect(pRestart.ok).toBe(true)
        if (!pRestart.ok) return
        const restartExec = await service.approveProposal('default', pRestart.proposal.id, aliceId)
        expect(restartExec.ok && restartExec.proposal.status === 'executed').toBe(true)
        expect(canceledTasks).toContain(t1.id)
        expect(startedTasks).toContain(t1.id)

        // 4. codify_correction (memory writes repo feedback memory; rule creates worktree card).
        const pMem = service.createProposal({
            namespace: 'default',
            workspaceUserId: aliceId,
            title: 'Always run bun test',
            summary: 'Save repo feedback memory',
            rationale: 'Corrected twice',
            action: {
                type: 'codify_correction',
                workdir: '/workspace/demo-app',
                target: 'memory',
                title: 'Always run bun test',
                description: 'Prefer bun test over npm test',
                content: '**Why:** repo uses Bun workspaces.\n**How to apply:** run bun test.'
            }
        })
        expect(pMem.ok).toBe(true)
        if (!pMem.ok) return
        const memExec = await service.approveProposal('default', pMem.proposal.id, aliceId)
        expect(memExec.ok && memExec.proposal.status === 'executed').toBe(true)
        expect(store.assistant.listMemories('default', aliceId).some((m) => m.scope === 'repo' && m.name === 'always-run-bun-test')).toBe(true)

        const pRule = service.createProposal({
            namespace: 'default',
            workspaceUserId: aliceId,
            title: 'Add rule to AGENTS.md',
            summary: 'Open worktree card to update AGENTS.md',
            rationale: 'Repeated convention',
            action: {
                type: 'codify_correction',
                workdir: '/workspace/demo-app',
                target: 'rule',
                title: 'Document bun test rule',
                description: 'Add testing guideline',
                content: 'Always use bun test',
                autoStart: false
            }
        })
        expect(pRule.ok).toBe(true)
        if (!pRule.ok) return
        const ruleExec = await service.approveProposal('default', pRule.proposal.id, aliceId)
        expect(ruleExec.ok && ruleExec.proposal.status === 'executed').toBe(true)
        if (ruleExec.ok) {
            expect(ruleExec.result.createdTaskId).toBeTruthy()
            expect(store.tasks.get(ruleExec.result.createdTaskId!)?.isolation).toBe('worktree')
        }

        // 5. gardener_fix creates worktree task.
        const pGardener = service.createProposal({
            namespace: 'default',
            workspaceUserId: aliceId,
            title: 'Clean up stale docs',
            summary: 'Open cleanup card',
            rationale: 'Gardener found 3 dead links',
            action: {
                type: 'gardener_fix',
                workdir: '/workspace/demo-app',
                title: 'Fix dead doc links',
                prompt: 'Fix broken links reported by gardener',
                autoStart: false
            }
        })
        expect(pGardener.ok).toBe(true)
        if (!pGardener.ok) return
        const gardenerExec = await service.approveProposal('default', pGardener.proposal.id, aliceId)
        expect(gardenerExec.ok && gardenerExec.proposal.status === 'executed').toBe(true)

        // 6. create_goal launches goal via GoalLead.
        const pGoal = service.createProposal({
            namespace: 'default',
            workspaceUserId: aliceId,
            title: 'Start refactor goal',
            summary: 'Kick off multi-card goal',
            rationale: 'Too big for one card',
            action: {
                type: 'create_goal',
                workdir: '/workspace/demo-app',
                title: 'Refactor auth',
                text: 'Split auth into modular handlers with tests'
            }
        })
        expect(pGoal.ok).toBe(true)
        if (!pGoal.ok) return
        const goalExec = await service.approveProposal('default', pGoal.proposal.id, aliceId)
        expect(goalExec.ok && goalExec.proposal.status === 'executed').toBe(true)
        expect(goalCalls).toHaveLength(1)

        // 7. custom sends approved instruction to personal assistant.
        const pCustom = service.createProposal({
            namespace: 'default',
            workspaceUserId: aliceId,
            title: 'Audit flaky tests',
            summary: 'Ask assistant to inspect flaky test logs',
            rationale: 'Two retries observed',
            action: { type: 'custom', instruction: 'Inspect recent flaky test runs in /workspace/demo-app' }
        })
        expect(pCustom.ok).toBe(true)
        if (!pCustom.ok) return
        const customExec = await service.approveProposal('default', pCustom.proposal.id, aliceId)
        expect(customExec.ok && customExec.proposal.status === 'executed').toBe(true)
        expect(sentMessages.at(-1)?.text).toBe('Inspect recent flaky test runs in /workspace/demo-app')

        // 8. Reject with note triggers cooldown dedupe & feedback callback.
        const pReject = service.createProposal({
            namespace: 'default',
            workspaceUserId: aliceId,
            title: 'Drop old branches',
            summary: 'Clean old branches',
            rationale: 'Hygiene',
            action: { type: 'custom', instruction: 'Clean branches' },
            dedupeKey: 'hygiene:branches'
        })
        expect(pReject.ok).toBe(true)
        if (!pReject.ok) return
        const rejected = service.rejectProposal('default', pReject.proposal.id, {
            note: 'Keep release branches for now',
            callerWorkspaceUserId: aliceId
        })
        expect(rejected.ok && rejected.proposal.status === 'rejected').toBe(true)
        expect(rejectedHookNotes).toEqual(['Keep release branches for now'])

        const refiled = service.createProposal({
            namespace: 'default',
            workspaceUserId: aliceId,
            title: 'Drop old branches again',
            summary: 'Should be suppressed by cooldown',
            rationale: 'Hygiene',
            action: { type: 'custom', instruction: 'Clean branches' },
            dedupeKey: 'hygiene:branches'
        })
        expect(refiled.ok && refiled.deduped && refiled.dedupeReason === 'rejected').toBe(true)
    })
})
