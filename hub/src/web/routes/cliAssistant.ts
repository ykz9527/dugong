import {
    AssistantToolGoalCreateSchema,
    AssistantToolMemoryRefSchema,
    AssistantToolMemoryWriteSchema,
    AssistantToolPeerRespondSchema,
    AssistantToolProposeActionSchema,
    AssistantToolQuestionAddSchema,
    AssistantToolTaskCreateSchema,
    AssistantToolTaskHandoffAcceptSchema,
    AssistantToolTaskHandoffAgentSchema,
    AssistantToolTaskHandoffRejectSchema,
    AssistantToolTaskPrMergeSchema,
    AssistantToolTaskPrOpenSchema,
    AssistantToolTaskScheduleSetSchema,
    CreatableAgentFlavorSchema,
    MoveTaskRequestSchema,
    TaskSpawnConfigSchema,
    assistantRepoKey,
    formatTaskErrorText,
    getDefaultPermissionModeForFlavor,
    getPermissionModesForFlavor,
    getTaskKind,
    isAssistantMemoryInContext,
    isGoalLeadFlavor,
    isObject,
    isOwnedByWorkspaceUser,
    isPermissionModeAllowedForFlavor,
    normalizeWorkspacePath,
    toAssistantToolId,
    type AssistantMemoryScope,
    type CreatableAgentFlavor,
    type Machine,
    type TaskSpawnConfig
} from '@hapi/protocol'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { isGitHostOwner } from '../../gitHost'
import {
    AssistantMemoryNameTakenError,
    toPublicSchedule,
    type Store,
    type StoredAssistantMemory,
    type StoredTask,
    type StoredTaskSchedule,
    type StoredWorkspaceUser
} from '../../store'
import { buildHydratedTaskUpdatedEvent } from '../../handoff/taskSummaries'
import { createAndStartTask } from '../../tasks/createAndStartTask'
import type { QuotaHealthTracker } from '../../sync/quotaHealthTracker'
import type { Session, SyncEngine, SyncEvent } from '../../sync/syncEngine'
import type { TaskOrchestrator } from '../../sync/taskOrchestrator'
import type { TaskQueueService } from '../../sync/taskQueue'
import type { Pilot } from '../../pilot'
import type { GoalLead } from '../../sync/goalLead'
import { selectMachineForHub } from '../../sync/machineSelection'
import type { ProactiveAssistantService } from '../../sync/proactiveAssistant'
import { RpcTargetMissingError } from '../../sync/rpcGateway'
import { readStoredPull, type TaskReviewFailure, type TaskReviewService } from '../../sync/taskReview'
import type { TaskScheduler } from '../../sync/taskScheduler'
import { cliAuth, type CliEnv } from './cli'

/**
 * The task assistant's tools, called by its own CLI process (CLI token).
 *
 * Every request names the *calling session*, never a person, and the hub acts
 * as the person only if that session is the one it assigned as their
 * assistant (the stored pointer). Session metadata is self-reported by the
 * CLI, so `role`/`workspaceUserId` alone prove nothing; the pointer is set by
 * the hub when it spawns or reopens the assistant. A prompt-injected "now
 * write to Bob's memory" has no parameter to say it with. Tasks and sessions
 * outside the person's directories are refused the same way the board's own
 * scope filter would hide them.
 *
 * This does not defend against a hostile holder of the CLI token, which can
 * do far more than this anyway. Confirmation is not enforced here either: the
 * confirm-first tools are gated by the permission prompt in the CLI before
 * they ever call in.
 */

type AssistantCaller = { session: Session; user: StoredWorkspaceUser }

const MEMORY_LIST_LIMIT = 200
const TASK_LIST_LIMIT = 100
const RUN_LIMIT = 10

const HETEROGENEOUS_FLAVOR_ORDER: readonly CreatableAgentFlavor[] = ['claude', 'codex', 'agy']

function pickHeterogeneousFlavor(
    currentFlavor: string | null | undefined,
    machine: Machine | null | undefined
): CreatableAgentFlavor {
    const candidates = HETEROGENEOUS_FLAVOR_ORDER.filter((flavor) => flavor !== currentFlavor)
    const advertised = machine?.runnerState?.capabilities?.agentConfigs
        ?.map((cfg) => cfg.flavor)
        .filter((flavor): flavor is CreatableAgentFlavor => CreatableAgentFlavorSchema.safeParse(flavor).success)
    if (advertised && advertised.length > 0) {
        const advertisedSet = new Set(advertised)
        const matched = candidates.find((flavor) => advertisedSet.has(flavor))
        if (matched) return matched
        const otherAdvertised = advertised.find((flavor) => flavor !== currentFlavor)
        if (otherAdvertised) return otherAdvertised
    }
    return candidates[0] ?? 'claude'
}

function failureDiagnosticFields(failure: TaskReviewFailure): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    if ('errorKind' in failure && failure.errorKind) out.errorKind = failure.errorKind
    if ('resetAtMs' in failure && failure.resetAtMs !== undefined) out.resetAtMs = failure.resetAtMs
    if ('remediation' in failure && failure.remediation) out.remediation = failure.remediation
    return out
}

function reviewFailureResponse(c: Context<CliEnv>, failure: TaskReviewFailure): Response {
    const diagnostics = failureDiagnosticFields(failure)
    switch (failure.outcome) {
        case 'task-not-found':
            return c.json({ error: 'Task not found' }, 404)
        case 'no-branch':
            return c.json({ error: failure.message, code: 'task_no_branch' }, 400)
        case 'no-session':
            return c.json({ error: failure.message, code: 'session_offline' }, 409)
        case 'push-failed':
            return c.json({ error: failure.message, code: 'push_failed' }, 502)
        case 'no-pull-request':
            return c.json({ error: failure.message, code: 'no_pull_request' }, 404)
        case 'no-token':
            return c.json({ error: `No access token configured for ${failure.host}`, code: 'git_host_no_token', host: failure.host }, 400)
        case 'unsupported-host':
            return c.json({ error: `${failure.host} is not supported yet; only GitHub and GitHub Enterprise are`, code: 'git_host_unsupported', host: failure.host }, 400)
        case 'unauthorized':
            return c.json({ error: failure.message, code: 'git_host_unauthorized', ...diagnostics }, 403)
        case 'not-found':
            return c.json({ error: failure.message, code: 'git_host_not_found', ...diagnostics }, 404)
        case 'already-exists':
            return c.json({ error: failure.message, code: 'pull_request_exists', url: failure.url }, 409)
        case 'owner-only':
            return c.json({
                error: 'Pull requests use the hub owner\'s git host tokens and are only available to the owner',
                code: 'git_host_owner_only'
            }, 403)
        case 'rate-limited':
            return c.json({ error: failure.message, code: 'git_host_rate_limited', retryAt: failure.retryAt, ...diagnostics }, 429)
        case 'rejected':
        case 'network-error':
            return c.json({ error: failure.message, code: 'git_host_error', ...diagnostics }, 502)
    }
}

type CliAssistantRouteContext = {
    store: Store
    getSyncEngine: () => SyncEngine | null
    getTaskOrchestrator: () => TaskOrchestrator | null
    getQuotaHealth?: () => QuotaHealthTracker | null
    getTaskScheduler?: () => TaskScheduler | null
    getTaskReview?: () => TaskReviewService | null
    isReviewing?: (taskId: string) => boolean
    publish: (event: SyncEvent) => void
    onHandoffRejected?: (input: {
        task: StoredTask
        reason: string
        handoffId?: string | null
        handoffVersion?: number | null
    }) => void
    getGoalLead?: () => GoalLead | null
    resolveCaller: (c: Context<CliEnv>, sessionId: string | undefined) => AssistantCaller | Response
    requireGoalCaller: (c: Context<CliEnv>, sessionId: string | undefined) => AssistantCaller | Response
    ownsTask: (user: StoredWorkspaceUser, task: StoredTask) => boolean
    requireOwnTask: (c: Context<CliEnv>, caller: AssistantCaller, taskId: string) => StoredTask | Response
    resolveDefaultFlavor: (caller: AssistantCaller) => CreatableAgentFlavor
}

function resolveAllowedWorkdir(
    c: Context<CliEnv>,
    user: StoredWorkspaceUser,
    requestedWorkdir: string | undefined
): string | Response {
    const allowedRoots = Array.from(new Set(
        user.paths
            .map((root) => normalizeWorkspacePath(root))
            .filter((root) => root.startsWith('/'))
    ))

    if (requestedWorkdir === undefined) {
        if (allowedRoots.length === 1) return allowedRoots[0]
        if (allowedRoots.length === 0) {
            return c.json({ error: 'No workspace directory is configured for this person' }, 400)
        }
        return c.json({
            error: 'Multiple workspace directories are configured; specify workdir explicitly',
            allowedPaths: allowedRoots
        }, 400)
    }

    const normalized = normalizeWorkspacePath(requestedWorkdir)
    if (!normalized || !normalized.startsWith('/')) {
        return c.json({ error: 'workdir must be an absolute path' }, 400)
    }
    if (!isOwnedByWorkspaceUser([normalized], allowedRoots)) {
        return c.json({ error: 'Directory is outside this person\'s assigned workspace paths' }, 403)
    }
    return normalized
}

type ScheduleSetInput = z.infer<typeof AssistantToolTaskScheduleSetSchema>

function applyScheduleUpsert(
    c: Context<CliEnv>,
    scheduler: TaskScheduler,
    task: StoredTask,
    existing: StoredTaskSchedule | null,
    data: ScheduleSetInput
): StoredTaskSchedule | Response {
    const cron = data.cron ?? existing?.cron
    if (!cron) return c.json({ error: 'cron is required when creating a schedule' }, 400)

    const upserted = scheduler.upsertSchedule(task.id, task.namespace, {
        cron,
        tz: data.tz ?? existing?.tz ?? 'Asia/Shanghai',
        catchup: data.catchup ?? existing?.catchup,
        overlap: data.overlap ?? existing?.overlap,
        sessionMode: data.sessionMode ?? existing?.sessionMode,
        maxRunMs: existing?.maxRunMs
    })
    if (upserted.outcome === 'task-not-found') return c.json({ error: 'Task not found' }, 404)
    if (upserted.outcome === 'invalid') {
        return c.json({ error: upserted.message ?? upserted.code, code: `schedule_${upserted.code}` }, 400)
    }

    let schedule = upserted.schedule
    if (data.enabled === false) {
        schedule = scheduler.pauseSchedule(task.id, task.namespace) ?? schedule
    } else if (data.enabled === true && !schedule.enabled) {
        const resumed = scheduler.resumeSchedule(task.id, task.namespace)
        if (resumed.outcome === 'invalid') {
            return c.json({ error: resumed.message ?? resumed.code, code: `schedule_${resumed.code}` }, 400)
        }
        if (resumed.outcome === 'ok') schedule = resumed.schedule
    }
    return schedule
}

function applyScheduleToggle(
    c: Context<CliEnv>,
    scheduler: TaskScheduler,
    task: StoredTask,
    existing: StoredTaskSchedule,
    enabled: boolean | undefined
): StoredTaskSchedule | Response {
    if (enabled === false) {
        const paused = scheduler.pauseSchedule(task.id, task.namespace)
        return paused ?? c.json({ error: 'Schedule not found' }, 404)
    }
    if (enabled === true) {
        const resumed = scheduler.resumeSchedule(task.id, task.namespace)
        if (resumed.outcome === 'task-not-found') return c.json({ error: 'Schedule not found' }, 404)
        if (resumed.outcome === 'invalid') {
            return c.json({ error: resumed.message ?? resumed.code, code: `schedule_${resumed.code}` }, 400)
        }
        return resumed.schedule
    }
    return existing
}

function registerAssistantScheduleRoutes(app: Hono<CliEnv>, ctx: CliAssistantRouteContext): void {
    app.get('/assistant/tools/schedules', (c) => {
        const caller = ctx.resolveCaller(c, c.req.query('sessionId'))
        if (caller instanceof Response) return caller
        const taskId = c.req.query('taskId')?.trim()
        if (taskId) {
            const task = ctx.requireOwnTask(c, caller, taskId)
            if (task instanceof Response) return task
            const schedule = ctx.store.taskSchedules.get(task.id, caller.session.namespace)
            return c.json({
                schedules: schedule
                    ? [{ ...toPublicSchedule(schedule), taskTitle: task.title, workdir: task.workdir }]
                    : []
            })
        }
        const schedules = ctx.store.taskSchedules.list(caller.session.namespace)
            .flatMap((schedule) => {
                const task = ctx.store.tasks.getByNamespace(schedule.taskId, caller.session.namespace)
                if (!task || !ctx.ownsTask(caller.user, task)) return []
                return [{ ...toPublicSchedule(schedule), taskTitle: task.title, workdir: task.workdir }]
            })
        return c.json({ schedules })
    })

    app.post('/assistant/tools/tasks/:id/schedule', async (c) => {
        const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
        const caller = ctx.resolveCaller(c, typeof body?.sessionId === 'string' ? body.sessionId : undefined)
        if (caller instanceof Response) return caller
        const task = ctx.requireOwnTask(c, caller, c.req.param('id') ?? '')
        if (task instanceof Response) return task

        const workdirCheck = resolveAllowedWorkdir(c, caller.user, task.workdir)
        if (workdirCheck instanceof Response) return workdirCheck

        const parsed = AssistantToolTaskScheduleSetSchema.safeParse({ ...(body ?? {}), taskId: task.id })
        if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)

        const scheduler = ctx.getTaskScheduler?.() ?? null
        if (!scheduler) return c.json({ error: 'Not ready' }, 503)

        const namespace = caller.session.namespace
        if (parsed.data.remove === true) {
            const deleted = scheduler.deleteSchedule(task.id, namespace)
            return c.json({ outcome: deleted ? 'removed' : 'not_found', deleted, schedule: null })
        }

        const existing = ctx.store.taskSchedules.get(task.id, namespace)
        const needsUpsert = !existing
            || parsed.data.cron !== undefined
            || parsed.data.tz !== undefined
            || parsed.data.overlap !== undefined
            || parsed.data.catchup !== undefined
            || parsed.data.sessionMode !== undefined

        const schedule = needsUpsert
            ? applyScheduleUpsert(c, scheduler, task, existing, parsed.data)
            : applyScheduleToggle(c, scheduler, task, existing, parsed.data.enabled)
        if (schedule instanceof Response) return schedule

        if (parsed.data.prompt !== undefined) {
            const updatedTask = ctx.store.tasks.update(task.id, namespace, { prompt: parsed.data.prompt })
            if (updatedTask) {
                ctx.publish(buildHydratedTaskUpdatedEvent(ctx.store, updatedTask, ctx.isReviewing))
            }
        }

        return c.json({
            outcome: existing ? 'updated' : 'created',
            schedule: toPublicSchedule(schedule),
            ...(parsed.data.prompt !== undefined ? { promptUpdated: true } : {})
        })
    })
}

function validateTaskHandoffAction(c: Context<CliEnv>, store: Store, task: StoredTask) {
    const leadGoal = store.taskGoals.getByLeadTask(task.id)
    if (leadGoal) {
        return c.json({
            error: 'Goal lead conversation cannot use ordinary task handoff actions; finish or manage the goal instead.',
            code: 'goal_lead_task',
            goalId: leadGoal.id
        }, 409)
    }

    const hasOpenPull = readStoredPull(task)?.state === 'open'
    const latest = store.taskHandoffs.latest(task.id)
    if (latest && latest.decision !== null && !(latest.decision === 'merged' && hasOpenPull)) {
        const error = latest.decision === 'superseded'
            ? `Handoff v${latest.version} has been superseded by newer conversation`
            : `Handoff v${latest.version} has already been ${latest.decision}`
        return c.json({ error, code: 'handoff_already_decided', decision: latest.decision, version: latest.version }, 409)
    }
    return { latest, hasOpenPull }
}

async function deliverHandoffRejection(
    c: Context<CliEnv>,
    ctx: CliAssistantRouteContext,
    task: StoredTask,
    namespace: string,
    message: string
): Promise<Response | null> {
    const engine = ctx.getSyncEngine()
    const orchestrator = ctx.getTaskOrchestrator()
    const live = task.currentSessionId ? engine?.getSessionByNamespace(task.currentSessionId, namespace) : undefined
    if (live?.active && engine) {
        try {
            await engine.sendMessage(live.id, { text: message, sentFrom: 'webapp', handoffAction: 'reject' })
            return null
        } catch (error) {
            return c.json({
                error: `Failed to deliver rejection to session: ${error instanceof Error ? error.message : String(error)}`
            }, 502)
        }
    }
    if (!orchestrator) return c.json({ error: 'Not ready' }, 503)
    const resumed = await orchestrator.continueTask(task.id, namespace, {
        origin: 'followup',
        prompt: message,
        preservePendingHandoff: true
    })
    if (resumed.outcome !== 'started') {
        return c.json({
            error: 'message' in resumed ? resumed.message : `Could not resume task (${resumed.outcome})`,
            code: resumed.outcome
        }, 409)
    }
    return null
}

function registerAssistantHandoffRoutes(app: Hono<CliEnv>, ctx: CliAssistantRouteContext): void {
    const rejectingTaskIds = new Set<string>()

    app.post('/assistant/tools/tasks/:id/handoff/accept', async (c) => {
        const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
        const caller = ctx.resolveCaller(c, typeof body?.sessionId === 'string' ? body.sessionId : undefined)
        if (caller instanceof Response) return caller
        const task = ctx.requireOwnTask(c, caller, c.req.param('id') ?? '')
        if (task instanceof Response) return task

        const parsed = AssistantToolTaskHandoffAcceptSchema.safeParse({ ...(body ?? {}), taskId: task.id })
        if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)

        const validated = validateTaskHandoffAction(c, ctx.store, task)
        if (validated instanceof Response) return validated

        let handoff = validated.latest
        if (handoff && handoff.decision === null) {
            const decided = ctx.store.taskHandoffs.decide(handoff.id, 'accepted')
            if (!decided) {
                const currentLatest = ctx.store.taskHandoffs.get(handoff.id)
                if (currentLatest && currentLatest.decision !== null) {
                    return c.json({
                        error: `Handoff v${currentLatest.version} has already been ${currentLatest.decision}`,
                        code: 'handoff_already_decided',
                        decision: currentLatest.decision,
                        version: currentLatest.version
                    }, 409)
                }
                return c.json({ error: 'Handoff not found' }, 404)
            }
            handoff = decided
        }

        const parsedSpawn = TaskSpawnConfigSchema.safeParse(task.spawn)
        const isConversation = parsedSpawn.success && getTaskKind({ spawn: parsedSpawn.data }) === 'conversation'
        const targetColumn = (isConversation || validated.hasOpenPull) ? 'review' : 'done'
        const moved = ctx.store.tasks.move(task.id, caller.session.namespace, targetColumn)
        if (!moved) return c.json({ error: 'Task not found' }, 404)
        ctx.publish(buildHydratedTaskUpdatedEvent(ctx.store, moved, ctx.isReviewing))
        return c.json({
            outcome: 'accepted',
            task: { id: moved.id, title: moved.title, column: moved.column },
            handoff
        })
    })

    app.post('/assistant/tools/tasks/:id/handoff/reject', async (c) => {
        const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
        const caller = ctx.resolveCaller(c, typeof body?.sessionId === 'string' ? body.sessionId : undefined)
        if (caller instanceof Response) return caller
        const task = ctx.requireOwnTask(c, caller, c.req.param('id') ?? '')
        if (task instanceof Response) return task

        const parsed = AssistantToolTaskHandoffRejectSchema.safeParse({ ...(body ?? {}), taskId: task.id })
        if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)

        const validated = validateTaskHandoffAction(c, ctx.store, task)
        if (validated instanceof Response) return validated
        if (rejectingTaskIds.has(task.id)) {
            return c.json({ error: 'Handoff rejection is already in progress', code: 'handoff_decision_in_progress' }, 409)
        }

        const namespace = caller.session.namespace
        const pendingHandoff = validated.latest && validated.latest.decision === null ? validated.latest : null
        const label = pendingHandoff ? `交付单 v${pendingHandoff.version}` : '当前改动'
        const message = `验收打回（${label}）：\n${parsed.data.reason}\n\n请根据上述意见修改并验证，完成后提交新版交付单。`

        rejectingTaskIds.add(task.id)
        try {
            const deliveryError = await deliverHandoffRejection(c, ctx, task, namespace, message)
            if (deliveryError) return deliveryError

            const handoff = pendingHandoff
                ? (ctx.store.taskHandoffs.decide(pendingHandoff.id, 'rejected', parsed.data.reason)
                    ?? ctx.store.taskHandoffs.get(pendingHandoff.id))
                : validated.latest

            let current = ctx.store.tasks.getByNamespace(task.id, namespace) ?? task
            if (current.column !== 'running') {
                current = ctx.store.tasks.move(task.id, namespace, 'running') ?? current
            }
            ctx.publish(buildHydratedTaskUpdatedEvent(ctx.store, current, ctx.isReviewing))
            try {
                ctx.onHandoffRejected?.({
                    task: current,
                    reason: parsed.data.reason,
                    handoffId: handoff?.id ?? null,
                    handoffVersion: handoff?.version ?? null
                })
            } catch (error) {
                console.warn('[cliAssistant] onHandoffRejected hook failed:', error)
            }
            return c.json({
                outcome: 'rejected',
                task: {
                    id: current.id,
                    title: current.title,
                    column: current.column,
                    currentSessionId: current.currentSessionId
                },
                handoff
            })
        } finally {
            rejectingTaskIds.delete(task.id)
        }
    })
}

function registerAssistantPrRoutes(app: Hono<CliEnv>, ctx: CliAssistantRouteContext): void {
    const ownerOnlyResponse = (c: Context<CliEnv>) => c.json({
        error: 'Pull requests use the hub owner\'s git host tokens and are only available to the owner',
        code: 'git_host_owner_only'
    }, 403)

    app.post('/assistant/tools/tasks/:id/pr/open', async (c) => {
        const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
        const caller = ctx.resolveCaller(c, typeof body?.sessionId === 'string' ? body.sessionId : undefined)
        if (caller instanceof Response) return caller
        const task = ctx.requireOwnTask(c, caller, c.req.param('id') ?? '')
        if (task instanceof Response) return task
        if (!isGitHostOwner(caller.session.namespace)) return ownerOnlyResponse(c)

        const parsed = AssistantToolTaskPrOpenSchema.safeParse({ ...(body ?? {}), taskId: task.id })
        if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)

        const review = ctx.getTaskReview?.() ?? null
        if (!review) return c.json({ error: 'Not ready' }, 503)

        const result = await review.openPullRequest(task.id, caller.session.namespace, {
            title: parsed.data.title,
            baseBranch: parsed.data.baseBranch,
            draft: parsed.data.draft === true
        })
        if (result.outcome !== 'ok') return reviewFailureResponse(c, result)
        return c.json({ pullRequest: result.value }, 201)
    })

    app.post('/assistant/tools/tasks/:id/pr/merge', async (c) => {
        const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
        const caller = ctx.resolveCaller(c, typeof body?.sessionId === 'string' ? body.sessionId : undefined)
        if (caller instanceof Response) return caller
        const task = ctx.requireOwnTask(c, caller, c.req.param('id') ?? '')
        if (task instanceof Response) return task
        if (!isGitHostOwner(caller.session.namespace)) return ownerOnlyResponse(c)

        const parsed = AssistantToolTaskPrMergeSchema.safeParse({ ...(body ?? {}), taskId: task.id })
        if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)

        const review = ctx.getTaskReview?.() ?? null
        if (!review) return c.json({ error: 'Not ready' }, 503)

        const result = await review.mergePullRequest(task.id, caller.session.namespace, {
            method: parsed.data.method ?? 'squash'
        })
        if (result.outcome !== 'ok') return reviewFailureResponse(c, result)
        return c.json({ pullRequest: result.value })
    })
}

const HANDOFF_ERROR_STATUS: Record<string, 400 | 403 | 404 | 502 | 503> = {
    session_not_found: 404,
    machine_not_found: 404,
    access_denied: 403,
    machine_access_denied: 403,
    no_machine_online: 503,
    spawn_failed: 502,
    delivery_failed: 502
}

function readMetadataString(metadata: unknown, key: string): string | null {
    return isObject(metadata) && typeof metadata[key] === 'string' ? metadata[key] : null
}

function resolveHandoffTarget(
    engine: SyncEngine,
    store: Store,
    task: StoredTask,
    namespace: string
): { liveSource: Session | undefined; targetMachine: Machine; currentFlavor: string | null } | { error: string; code?: string; status: 404 | 409 | 503 } {
    if (!task.currentSessionId) {
        return { error: 'Task has no session to hand off', code: 'no_session', status: 409 }
    }
    const liveSource = engine.getSessionByNamespace(task.currentSessionId, namespace)
    const storedSource = liveSource ? null : store.sessions.getSessionByNamespace(task.currentSessionId, namespace)
    if (!liveSource && !storedSource) {
        return { error: 'Task session not found', status: 404 }
    }

    const preferredMachineId = liveSource?.metadata?.machineId
        ?? readMetadataString(storedSource?.metadata, 'machineId')
        ?? task.machineId
    const sourceHost = liveSource?.metadata?.host
        ?? readMetadataString(storedSource?.metadata, 'host')
    const onlineMachines = engine.getOnlineMachinesByNamespace(namespace)
    const targetMachine = (preferredMachineId ? onlineMachines.find((m) => m.id === preferredMachineId) : undefined)
        ?? (sourceHost ? onlineMachines.find((m) => m.metadata?.host === sourceHost) : undefined)
        ?? (!preferredMachineId && !sourceHost ? onlineMachines[0] : undefined)
        ?? null
    if (!targetMachine) {
        return { error: 'No online machine available for handoff', code: 'no_machine_online', status: 503 }
    }

    const currentFlavor = liveSource?.metadata?.flavor
        ?? readMetadataString(storedSource?.metadata, 'flavor')
        ?? readMetadataString(task.spawn, 'flavor')
    return { liveSource, targetMachine, currentFlavor }
}

function registerAssistantHandoffAgentRoute(app: Hono<CliEnv>, ctx: CliAssistantRouteContext): void {
    app.post('/assistant/tools/tasks/:id/handoff-agent', async (c) => {
        const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
        const caller = ctx.resolveCaller(c, typeof body?.sessionId === 'string' ? body.sessionId : undefined)
        if (caller instanceof Response) return caller
        const task = ctx.requireOwnTask(c, caller, c.req.param('id') ?? '')
        if (task instanceof Response) return task

        const parsed = AssistantToolTaskHandoffAgentSchema.safeParse({ ...(body ?? {}), taskId: task.id })
        if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)

        const engine = ctx.getSyncEngine()
        if (!engine) return c.json({ error: 'Not ready' }, 503)

        const namespace = caller.session.namespace
        const resolved = resolveHandoffTarget(engine, ctx.store, task, namespace)
        if ('error' in resolved) {
            return c.json(resolved.code ? { error: resolved.error, code: resolved.code } : { error: resolved.error }, resolved.status)
        }

        const sourceSessionId = task.currentSessionId!
        const targetFlavor = parsed.data.targetFlavor ?? pickHeterogeneousFlavor(resolved.currentFlavor, resolved.targetMachine)
        const instruction = parsed.data.note
            ?? 'Take over this task from the previous agent. Inspect the workspace and continue from where it left off.'

        // Stop the previous running/stalled run safely before spawning the takeover
        // session in the same directory; never remove or alter a dirty worktree.
        const orchestrator = ctx.getTaskOrchestrator()
        if (orchestrator) {
            await orchestrator.cancelTask(task.id, namespace).catch(() => {})
        }

        let adoptedTaskId: string | null = null
        const result = await engine.handoffSession(
            sourceSessionId,
            namespace,
            {
                agent: targetFlavor,
                ...(parsed.data.targetModel ? { model: parsed.data.targetModel } : {}),
                instruction,
                includeToolSummary: true,
                includeScratchlist: true
            },
            {
                onSessionReady: ({ sessionId, title, permissionMode }) => {
                    const adopted = orchestrator?.adoptSession?.(sessionId, {
                        namespace,
                        title,
                        prompt: parsed.data.note ?? title,
                        permissionMode,
                        origin: 'user'
                    })
                    if (adopted?.outcome === 'adopted') adoptedTaskId = adopted.task.id
                }
            }
        )
        if (result.type === 'error') {
            return c.json({ error: result.message, code: result.code }, HANDOFF_ERROR_STATUS[result.code] ?? 400)
        }

        if (resolved.liveSource?.active && orchestrator && typeof orchestrator.retireSession === 'function') {
            await orchestrator.retireSession(task).catch(() => {})
        }

        return c.json({
            outcome: 'handed_off',
            sourceTaskId: task.id,
            sourceSessionId,
            targetFlavor,
            ...(parsed.data.targetModel ? { targetModel: parsed.data.targetModel } : {}),
            sessionId: result.sessionId,
            ...(adoptedTaskId ? { taskId: adoptedTaskId } : {}),
            sessionPath: `/sessions/${result.sessionId}`,
            title: result.title,
            includedMessages: result.includedMessages,
            totalMessages: result.totalMessages,
            truncated: result.truncated
        }, 201)
    })
}

async function resolveGoalMachineId(
    c: Context<CliEnv>,
    ctx: CliAssistantRouteContext,
    engine: SyncEngine,
    caller: AssistantCaller,
    params: { workdir: string; flavor: CreatableAgentFlavor; requestedMachineId?: string }
): Promise<string | Response> {
    const namespace = caller.session.namespace
    if (params.requestedMachineId) {
        const machine = engine.getMachine(params.requestedMachineId)
        if (!machine || machine.namespace !== namespace) return c.json({ error: 'Machine not found' }, 404)
        if (!machine.active) return c.json({ error: 'Selected machine is offline', code: 'machine_offline' }, 409)
        return params.requestedMachineId
    }
    const selected = await selectMachineForHub({
        engine,
        store: ctx.store,
        namespace,
        workdir: params.workdir,
        workspaceUserId: caller.user.id,
        flavor: params.flavor,
        quotaHealth: ctx.getQuotaHealth?.() ?? null
    })
    if (!selected) {
        return c.json({ error: 'No online machine available to start this goal', code: 'no_online_machine' }, 400)
    }
    return selected.id
}

function registerAssistantGoalCreateRoute(app: Hono<CliEnv>, ctx: CliAssistantRouteContext): void {
    app.post('/assistant/tools/goals', async (c) => {
        const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
        const caller = ctx.requireGoalCaller(c, typeof body?.sessionId === 'string' ? body.sessionId : undefined)
        if (caller instanceof Response) return caller
        const parsed = AssistantToolGoalCreateSchema.safeParse(body)
        if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)

        const workdir = resolveAllowedWorkdir(c, caller.user, parsed.data.workdir)
        if (workdir instanceof Response) return workdir

        const engine = ctx.getSyncEngine()
        const lead = ctx.getGoalLead?.() ?? null
        if (!engine || !lead) return c.json({ error: 'Not ready' }, 503)

        const preferredFlavor = ctx.resolveDefaultFlavor(caller)
        const leadFlavor = parsed.data.flavor ?? (isGoalLeadFlavor(preferredFlavor) ? preferredFlavor : 'claude')
        if (!isGoalLeadFlavor(leadFlavor)) {
            return c.json({ error: 'Only Claude or agy can lead a goal for now' }, 400)
        }

        const resolvedMachineId = await resolveGoalMachineId(c, ctx, engine, caller, {
            workdir,
            flavor: leadFlavor,
            requestedMachineId: parsed.data.machineId
        })
        if (resolvedMachineId instanceof Response) return resolvedMachineId

        const created = await lead.create(caller.session.namespace, caller.user, {
            workspaceUserId: caller.user.id,
            workdir,
            text: parsed.data.text,
            title: parsed.data.title,
            machineId: resolvedMachineId,
            isolation: parsed.data.isolation,
            spawn: {
                flavor: leadFlavor,
                ...(parsed.data.model ? { model: parsed.data.model } : {})
            }
        })
        if (!created.ok) return c.json({ error: created.error }, created.status)

        let goal = created.value
        if (parsed.data.grantLevel !== undefined && parsed.data.grantLevel !== goal.grantLevel) {
            const granted = lead.setGrant(goal, parsed.data.grantLevel)
            if (granted.ok) goal = granted.value
        }

        return c.json({
            id: goal.id,
            title: goal.title,
            status: goal.status,
            leadTaskId: goal.leadTaskId,
            workdir: goal.workdir,
            isolation: goal.isolation,
            grantLevel: goal.grantLevel,
            goalPath: `/sessions/goals/${goal.id}`
        }, 201)
    })
}

export function createCliAssistantRoutes(options: {
    store: Store
    getSyncEngine: () => SyncEngine | null
    getTaskOrchestrator: () => TaskOrchestrator | null
    getTaskQueue?: () => TaskQueueService | null
    getQuotaHealth?: () => QuotaHealthTracker | null
    getTaskScheduler?: () => TaskScheduler | null
    getTaskReview?: () => TaskReviewService | null
    isReviewing?: (taskId: string) => boolean
    publish: (event: SyncEvent) => void
    onHandoffRejected?: (input: {
        task: StoredTask
        reason: string
        handoffId?: string | null
        handoffVersion?: number | null
    }) => void
    /** Optional active-user eligibility policy; active workspace users are allowed by default. */
    pilot?: Pilot
    getGoalLead?: () => GoalLead | null
    getProactiveAssistant?: () => ProactiveAssistantService | null
}): Hono<CliEnv> {
    const {
        store,
        getSyncEngine,
        getTaskOrchestrator,
        getTaskQueue,
        getQuotaHealth,
        getTaskScheduler,
        getTaskReview,
        isReviewing,
        publish,
        onHandoffRejected,
        pilot,
        getGoalLead,
        getProactiveAssistant
    } = options
    const app = new Hono<CliEnv>()
    app.use('*', cliAuth)

    /** The assistant the request comes from, or the response to send instead. */
    const resolveCaller = (c: Context<CliEnv>, sessionId: string | undefined): AssistantCaller | Response => {
        const engine = getSyncEngine()
        if (!engine) return c.json({ error: 'Not ready' }, 503)
        const session = sessionId ? engine.getSessionByNamespace(sessionId, c.get('namespace')) : undefined
        const metadata = session?.metadata
        if (!session || metadata?.role !== 'assistant' || !metadata.workspaceUserId) {
            return c.json({ error: 'Not a task assistant session' }, 403)
        }
        const user = store.workspaceUsers.get(metadata.workspaceUserId, session.namespace)
        if (!user) return c.json({ error: 'Workspace user not found' }, 404)
        if (store.assistant.getSessionId(user.id, session.namespace) !== session.id) {
            return c.json({ error: 'Not a task assistant session' }, 403)
        }
        return { session, user }
    }

    const ownsTask = (user: StoredWorkspaceUser, task: StoredTask) =>
        isOwnedByWorkspaceUser([task.workdir, task.worktreePath], user.paths)

    /** The session is what one of the person's tasks is running now. */
    const isOwnTaskSession = (caller: AssistantCaller, sessionId: string) =>
        store.tasks.list(caller.session.namespace).some((task) =>
            task.currentSessionId === sessionId && task.archivedAt === null && ownsTask(caller.user, task))

    const requireOwnTask = (c: Context<CliEnv>, caller: AssistantCaller, taskId: string): StoredTask | Response => {
        const task = store.tasks.getByNamespace(taskId, caller.session.namespace)
        if (!task || !ownsTask(caller.user, task)) {
            return c.json({ error: 'Task not found among this person\'s tasks' }, 404)
        }
        return task
    }

    /** Where an entry lives: the person, a repo (normalised), or one of their tasks. */
    const resolveScopeRef = (
        c: Context<CliEnv>,
        caller: AssistantCaller,
        scope: AssistantMemoryScope,
        scopeRef: string | undefined
    ): string | Response => {
        if (scope === 'user') return caller.user.id
        if (!scopeRef) return c.json({ error: `scopeRef is required for ${scope} memories` }, 400)
        if (scope === 'repo') return assistantRepoKey(scopeRef)
        const task = requireOwnTask(c, caller, scopeRef)
        return task instanceof Response ? task : task.id
    }

    const memoryIndexLine = (memory: StoredAssistantMemory) => ({
        id: memory.id,
        scope: memory.scope,
        scopeRef: memory.scopeRef,
        name: memory.name,
        description: memory.description,
        type: memory.type,
        lastEditedBy: memory.lastEditedBy
    })

    const findMemories = (caller: AssistantCaller, ref: z.infer<typeof AssistantToolMemoryRefSchema>) =>
        store.assistant.listMemories(caller.session.namespace, caller.user.id).filter((memory) =>
            memory.name === ref.name
            && (ref.scope === undefined || memory.scope === ref.scope)
            && (ref.scopeRef === undefined || memory.scopeRef === (ref.scope === 'repo' ? assistantRepoKey(ref.scopeRef) : ref.scopeRef))
        )

    app.get('/assistant/tools/memories', (c) => {
        const caller = resolveCaller(c, c.req.query('sessionId'))
        if (caller instanceof Response) return caller
        const taskId = c.req.query('taskId')
        let memories = store.assistant.listMemories(caller.session.namespace, caller.user.id)
        if (taskId) {
            const task = store.tasks.getByNamespace(taskId, caller.session.namespace)
            const context = { taskId, repo: task && ownsTask(caller.user, task) ? assistantRepoKey(task.workdir) : null }
            memories = memories.filter((memory) => isAssistantMemoryInContext(memory, context))
        }
        return c.json({ memories: memories.slice(0, MEMORY_LIST_LIMIT).map(memoryIndexLine) })
    })

    app.post('/assistant/tools/memories/read', async (c) => {
        const body = await c.req.json().catch(() => null) as { sessionId?: string } | null
        const caller = resolveCaller(c, body?.sessionId)
        if (caller instanceof Response) return caller
        const parsed = AssistantToolMemoryRefSchema.safeParse(body)
        if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        return c.json({ memories: findMemories(caller, parsed.data) })
    })

    app.post('/assistant/tools/memories/write', async (c) => {
        const body = await c.req.json().catch(() => null) as { sessionId?: string } | null
        const caller = resolveCaller(c, body?.sessionId)
        if (caller instanceof Response) return caller
        const parsed = AssistantToolMemoryWriteSchema.safeParse(body)
        if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)

        const scopeRef = resolveScopeRef(c, caller, parsed.data.scope, parsed.data.scopeRef)
        if (scopeRef instanceof Response) return scopeRef
        const namespace = caller.session.namespace
        const source = { sessionId: caller.session.id, messageSeq: null }
        const existing = store.assistant.getMemoryByName(namespace, caller.user.id, parsed.data.scope, scopeRef, parsed.data.name)
        try {
            const memory = existing
                ? store.assistant.updateMemory(existing.id, namespace, {
                    description: parsed.data.description,
                    type: parsed.data.type,
                    body: parsed.data.body
                }, 'ai', source)
                : store.assistant.createMemory({
                    namespace,
                    workspaceUserId: caller.user.id,
                    scope: parsed.data.scope,
                    scopeRef,
                    name: parsed.data.name,
                    description: parsed.data.description,
                    type: parsed.data.type,
                    body: parsed.data.body,
                    author: 'ai',
                    source
                })
            if (!memory) return c.json({ error: 'Memory not found' }, 404)
            publish({ type: 'assistant-memory-updated', namespace, workspaceUserId: caller.user.id, memoryId: memory.id })
            return c.json({ outcome: existing ? 'updated' : 'created', memory })
        } catch (error) {
            if (error instanceof AssistantMemoryNameTakenError) return c.json({ error: error.message }, 409)
            throw error
        }
    })

    app.post('/assistant/tools/memories/delete', async (c) => {
        const body = await c.req.json().catch(() => null) as { sessionId?: string } | null
        const caller = resolveCaller(c, body?.sessionId)
        if (caller instanceof Response) return caller
        const parsed = AssistantToolMemoryRefSchema.safeParse(body)
        if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)

        const matches = findMemories(caller, parsed.data)
        if (matches.length === 0) return c.json({ error: 'No such memory' }, 404)
        if (matches.length > 1) {
            return c.json({ error: 'Several memories have that name; give scope and scopeRef', matches: matches.map(memoryIndexLine) }, 409)
        }
        const memory = matches[0]
        store.assistant.deleteMemory(memory.id, caller.session.namespace)
        publish({ type: 'assistant-memory-updated', namespace: caller.session.namespace, workspaceUserId: caller.user.id, memoryId: memory.id })
        // The whole entry comes back so the person can restore it from the chat.
        return c.json({ deleted: memory })
    })

    const questionsChanged = (caller: AssistantCaller) =>
        publish({ type: 'assistant-questions-updated', namespace: caller.session.namespace, workspaceUserId: caller.user.id })

    app.get('/assistant/tools/questions', (c) => {
        const caller = resolveCaller(c, c.req.query('sessionId'))
        if (caller instanceof Response) return caller
        const questions = store.assistant.listQuestions(caller.session.namespace, caller.user.id)
            .filter((question) => question.status === 'open')
            .map(({ id, taskId, question, options, chosen, createdAt }) => ({ id, taskId, question, options, chosen, createdAt }))
        return c.json({ questions })
    })

    app.post('/assistant/tools/questions/add', async (c) => {
        const body = await c.req.json().catch(() => null) as { sessionId?: string } | null
        const caller = resolveCaller(c, body?.sessionId)
        if (caller instanceof Response) return caller
        const parsed = AssistantToolQuestionAddSchema.safeParse(body)
        if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        if (parsed.data.taskId) {
            const task = requireOwnTask(c, caller, parsed.data.taskId)
            if (task instanceof Response) return task
        }
        const question = store.assistant.createQuestion({
            namespace: caller.session.namespace,
            workspaceUserId: caller.user.id,
            taskId: parsed.data.taskId ?? null,
            question: parsed.data.question,
            options: parsed.data.options,
            chosen: parsed.data.chosen,
            rationale: parsed.data.rationale,
            rollback: parsed.data.rollback,
            source: { sessionId: caller.session.id, messageSeq: null }
        })
        questionsChanged(caller)
        return c.json({ id: question.id, status: question.status })
    })

    const questionWithdrawSchema = z.object({ id: z.string().min(1) })

    app.post('/assistant/tools/questions/withdraw', async (c) => {
        const body = await c.req.json().catch(() => null) as { sessionId?: string } | null
        const caller = resolveCaller(c, body?.sessionId)
        if (caller instanceof Response) return caller
        const parsed = questionWithdrawSchema.safeParse(body)
        if (!parsed.success) return c.json({ error: 'id is required' }, 400)
        const current = store.assistant.getQuestion(parsed.data.id, caller.session.namespace)
        if (!current || current.workspaceUserId !== caller.user.id) {
            return c.json({ error: 'No such question' }, 404)
        }
        const closed = store.assistant.closeQuestion(current.id, caller.session.namespace, 'withdrawn', null)
        if (!closed) return c.json({ error: `Already ${current.status}`, answer: current.answer }, 409)
        questionsChanged(caller)
        return c.json({ ok: true })
    })

    const resolveDefaultFlavor = (caller: AssistantCaller): CreatableAgentFlavor => {
        const preferred = store.workspaceUsers.getPreferences(caller.user.id, caller.session.namespace)?.preferences.lastFlavor
        const parsedPreferred = CreatableAgentFlavorSchema.safeParse(preferred)
        if (parsedPreferred.success) {
            return parsedPreferred.data
        }
        return store.assistant.getAgent(caller.user.id, caller.session.namespace)
    }

    app.get('/assistant/tools/tasks', (c) => {
        const caller = resolveCaller(c, c.req.query('sessionId'))
        if (caller instanceof Response) return caller
        const column = c.req.query('column')
        const tasks = store.tasks.list(caller.session.namespace)
            .filter((task) => task.archivedAt === null && ownsTask(caller.user, task))
            .filter((task) => !column || task.column === column)
            .slice(0, TASK_LIST_LIMIT)
            .map((task) => ({
                id: task.id,
                title: task.title,
                column: task.column,
                sessionId: task.currentSessionId,
                machineId: task.machineId,
                workdir: task.workdir,
                lastRunStatus: task.lastRunStatus,
                updatedAt: task.updatedAt
            }))
        return c.json({ tasks })
    })

    app.post('/assistant/tools/tasks', async (c) => {
        const body = await c.req.json().catch(() => null) as { sessionId?: string } | null
        const caller = resolveCaller(c, body?.sessionId)
        if (caller instanceof Response) return caller
        const parsed = AssistantToolTaskCreateSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }

        const workdir = resolveAllowedWorkdir(c, caller.user, parsed.data.workdir)
        if (workdir instanceof Response) return workdir

        const flavor = parsed.data.flavor ?? resolveDefaultFlavor(caller)
        const allowedModes = getPermissionModesForFlavor(flavor)
        if (parsed.data.permissionMode !== undefined && !isPermissionModeAllowedForFlavor(parsed.data.permissionMode, flavor)) {
            return c.json({ error: `Invalid permissionMode "${parsed.data.permissionMode}" for flavor "${flavor}"` }, 400)
        }
        const permissionMode = parsed.data.permissionMode
            ?? (allowedModes.length > 0 ? getDefaultPermissionModeForFlavor(flavor) : undefined)

        const spawn: TaskSpawnConfig = {
            flavor,
            ...(parsed.data.model ? { model: parsed.data.model } : {}),
            ...(permissionMode ? { permissionMode } : {})
        }

        const shouldStart = parsed.data.start ?? true
        const created = await createAndStartTask(
            { store, getSyncEngine, getTaskOrchestrator, getTaskQueue, getQuotaHealth, isReviewing, publish },
            {
                namespace: caller.session.namespace,
                prompt: parsed.data.prompt,
                workdir,
                spawn,
                title: parsed.data.title,
                machineId: parsed.data.machineId,
                column: shouldStart ? undefined : 'backlog',
                isolation: parsed.data.isolation ?? 'simple',
                start: shouldStart,
                workspaceUserId: caller.user.id
            }
        )
        if (!created.ok) {
            return c.json(
                created.code ? { error: created.error, code: created.code } : { error: created.error },
                created.status
            )
        }

        const currentSessionId = created.row.currentSessionId ?? (created.start?.outcome === 'started' ? created.start.sessionId : null)
        return c.json({
            task: {
                id: created.row.id,
                title: created.row.title,
                column: created.row.column,
                workdir: created.row.workdir,
                machineId: created.row.machineId,
                isolation: created.row.isolation,
                flavor,
                currentSessionId,
                sessionPath: currentSessionId ? `/sessions/${currentSessionId}` : null
            },
            ...(created.start ? { start: created.start } : {})
        }, 201)
    })

    app.get('/assistant/tools/tasks/:id', (c) => {
        const caller = resolveCaller(c, c.req.query('sessionId'))
        if (caller instanceof Response) return caller
        const task = requireOwnTask(c, caller, c.req.param('id') ?? '')
        if (task instanceof Response) return task
        return c.json({
            task: {
                ...task,
                lastError: formatTaskErrorText(task.lastError, 'zh-CN')
            },
            runs: store.tasks.listRuns(task.id, RUN_LIMIT).map((run) => ({
                ...run,
                error: formatTaskErrorText(run.error, 'zh-CN')
            }))
        })
    })

    app.post('/assistant/tools/tasks/:id/move', async (c) => {
        const body = await c.req.json().catch(() => null) as { sessionId?: string } | null
        const caller = resolveCaller(c, body?.sessionId)
        if (caller instanceof Response) return caller
        const task = requireOwnTask(c, caller, c.req.param('id') ?? '')
        if (task instanceof Response) return task
        const parsed = MoveTaskRequestSchema.safeParse(body)
        if (!parsed.success) return c.json({ error: 'Invalid column' }, 400)
        const moved = store.tasks.move(task.id, caller.session.namespace, parsed.data.column)
        if (!moved) return c.json({ error: 'Task not found' }, 404)
        publish(buildHydratedTaskUpdatedEvent(store, moved, isReviewing))
        return c.json({
            task: {
                ...moved,
                lastError: formatTaskErrorText(moved.lastError, 'zh-CN')
            }
        })
    })

    app.post('/assistant/tools/tasks/:id/start', async (c) => {
        const body = await c.req.json().catch(() => null) as { sessionId?: string } | null
        const caller = resolveCaller(c, body?.sessionId)
        if (caller instanceof Response) return caller
        const task = requireOwnTask(c, caller, c.req.param('id') ?? '')
        if (task instanceof Response) return task
        const orchestrator = getTaskOrchestrator()
        if (!orchestrator) return c.json({ error: 'Not ready' }, 503)
        const result = await orchestrator.startTask(task.id, caller.session.namespace, {
            origin: 'user',
            workspaceUserId: caller.user.id
        })
        if (result.outcome === 'started') {
            return c.json({ outcome: 'started', sessionId: result.sessionId })
        }
        if (result.outcome === 'queued') {
            return c.json({
                outcome: 'queued',
                position: result.position,
                queuedAt: result.queuedAt,
                reason: result.reason,
                message: result.message
            }, 202)
        }
        return c.json({ error: 'message' in result ? result.message : result.outcome, outcome: result.outcome }, 409)
    })

    app.post('/assistant/tools/tasks/:id/cancel', async (c) => {
        const body = await c.req.json().catch(() => null) as { sessionId?: string } | null
        const caller = resolveCaller(c, body?.sessionId)
        if (caller instanceof Response) return caller
        const task = requireOwnTask(c, caller, c.req.param('id') ?? '')
        if (task instanceof Response) return task
        const orchestrator = getTaskOrchestrator()
        if (!orchestrator) return c.json({ error: 'Not ready' }, 503)
        const result = await orchestrator.cancelTask(task.id, caller.session.namespace)
        if (result.outcome === 'task-not-found') return c.json({ error: 'Task not found' }, 404)
        if (result.outcome === 'not-running') return c.json({ error: 'Task is not running' }, 409)
        return c.json({ outcome: 'canceled' })
    })

    // Goals: read and create goals within the person's bound workspace directories.
    const requireGoalCaller = (c: Context<CliEnv>, sessionId: string | undefined): AssistantCaller | Response => {
        const caller = resolveCaller(c, sessionId)
        if (caller instanceof Response) return caller
        if (pilot && !pilot.includesUser(caller.user)) return c.json({ error: 'Workspace user is disabled' }, 403)
        return caller
    }

    const routeCtx: CliAssistantRouteContext = {
        store,
        getSyncEngine,
        getTaskOrchestrator,
        getQuotaHealth,
        getTaskScheduler,
        getTaskReview,
        isReviewing,
        publish,
        onHandoffRejected,
        getGoalLead,
        resolveCaller,
        requireGoalCaller,
        ownsTask,
        requireOwnTask,
        resolveDefaultFlavor
    }
    registerAssistantScheduleRoutes(app, routeCtx)
    registerAssistantHandoffRoutes(app, routeCtx)
    registerAssistantPrRoutes(app, routeCtx)
    registerAssistantHandoffAgentRoute(app, routeCtx)
    registerAssistantGoalCreateRoute(app, routeCtx)

    app.get('/assistant/tools/goals', (c) => {
        const caller = requireGoalCaller(c, c.req.query('sessionId'))
        if (caller instanceof Response) return caller
        const lead = getGoalLead?.()
        const goals = store.taskGoals.list(caller.session.namespace, caller.user.id)
            .map((goal) => lead ? lead.describe(goal) : goal)
        return c.json({ goals })
    })

    app.get('/assistant/tools/goals/:id', (c) => {
        const caller = requireGoalCaller(c, c.req.query('sessionId'))
        if (caller instanceof Response) return caller
        const goal = store.taskGoals.getByNamespace(c.req.param('id') ?? '', caller.session.namespace)
        if (!goal || goal.workspaceUserId !== caller.user.id) return c.json({ error: 'Goal not found among this person\'s goals' }, 404)
        const lead = getGoalLead?.()
        return c.json({ goal: lead ? lead.describe(goal) : goal })
    })

    app.post('/assistant/tools/peer-respond', async (c) => {
        const body = await c.req.json().catch(() => null) as { sessionId?: string } | null
        const caller = resolveCaller(c, body?.sessionId)
        if (caller instanceof Response) return caller
        const parsed = AssistantToolPeerRespondSchema.safeParse(body)
        if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        const engine = getSyncEngine()
        if (!engine) return c.json({ error: 'Not ready' }, 503)

        // Only sessions the person's tasks are running, not the sessions they
        // drive by hand: those prompts are theirs to answer.
        const target = engine.getSessionByNamespace(parsed.data.targetSessionId, caller.session.namespace)
        if (!target || target.id === caller.session.id || !isOwnTaskSession(caller, target.id)) {
            return c.json({ error: 'Session not found among this person\'s tasks' }, 404)
        }
        if (!target.active) return c.json({ error: 'That session is not running' }, 409)
        const request = target.agentState?.requests?.[parsed.data.requestId]
        if (!request) return c.json({ error: 'No such pending request on that session' }, 404)

        try {
            if (parsed.data.decision === 'approve') {
                await engine.approvePermission(target.id, parsed.data.requestId, undefined, undefined, undefined, parsed.data.answers)
            } else {
                // A bare deny reads as abort to Codex; decline so its turn goes on.
                await engine.denyPermission(target.id, parsed.data.requestId, 'denied')
            }
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                return c.json({ error: 'That session is not connected' }, 409)
            }
            throw error
        }
        return c.json({ ok: true, tool: request.tool })
    })

    app.get('/assistant/tools/grants', (c) => {
        const caller = resolveCaller(c, c.req.query('sessionId'))
        if (caller instanceof Response) return caller
        const tool = c.req.query('tool') ?? ''
        const id = tool.startsWith('mcp__') ? tool : toAssistantToolId(tool)
        return c.json({ granted: store.assistant.hasGrant(caller.user.id, id) })
    })

    app.post('/assistant/tools/proposals', async (c) => {
        const body = await c.req.json().catch(() => null) as { sessionId?: string } | null
        const caller = resolveCaller(c, body?.sessionId)
        if (caller instanceof Response) return caller
        const parsed = AssistantToolProposeActionSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }

        const proactive = getProactiveAssistant?.() ?? null
        if (proactive) {
            const result = proactive.createProposal({
                namespace: caller.session.namespace,
                workspaceUserId: caller.user.id,
                kind: parsed.data.kind,
                severity: parsed.data.severity,
                title: parsed.data.title,
                summary: parsed.data.summary,
                rationale: parsed.data.rationale,
                action: parsed.data.action,
                dedupeKey: parsed.data.dedupeKey,
                expiresInHours: parsed.data.expiresInHours,
                sourceTrigger: parsed.data.sourceTrigger,
                callingSessionId: caller.session.id
            })
            if (!result.ok) {
                return c.json({ error: result.error }, result.status)
            }
            return c.json(
                {
                    proposal: result.proposal,
                    created: result.created,
                    deduped: result.deduped,
                    ...(result.dedupeReason ? { dedupeReason: result.dedupeReason } : {})
                },
                result.created ? 201 : 200
            )
        }

        // Direct fallback when ProactiveAssistantService is not wired (e.g. isolated route tests).
        const action = parsed.data.action
        if (action.type === 'batch_merge') {
            for (const taskId of action.taskIds) {
                const task = requireOwnTask(c, caller, taskId)
                if (task instanceof Response) return task
            }
        } else if (action.type === 'recover_stalled' || action.type === 'recover_quota') {
            const task = requireOwnTask(c, caller, action.taskId)
            if (task instanceof Response) return task
        } else if (action.type === 'codify_correction' || action.type === 'gardener_fix' || action.type === 'create_goal') {
            const dir = resolveAllowedWorkdir(c, caller.user, action.workdir)
            if (dir instanceof Response) return dir
        }

        const now = Date.now()
        const expiresAt = parsed.data.expiresInHours !== undefined
            ? now + Math.round(parsed.data.expiresInHours * 60 * 60_000)
            : undefined
        const result = store.assistantProposals.create({
            namespace: caller.session.namespace,
            workspaceUserId: caller.user.id,
            kind: parsed.data.kind ?? action.type,
            severity: parsed.data.severity ?? 'attention',
            title: parsed.data.title,
            summary: parsed.data.summary,
            rationale: parsed.data.rationale,
            action,
            dedupeKey: parsed.data.dedupeKey,
            sourceTrigger: parsed.data.sourceTrigger ?? 'assistant',
            expiresAt,
            now
        })
        if (result.created) {
            publish({
                type: 'assistant-proposals-updated',
                namespace: caller.session.namespace,
                workspaceUserId: caller.user.id,
                proposalId: result.proposal.id
            })
        }
        return c.json(
            {
                proposal: result.proposal,
                created: result.created,
                deduped: result.deduped,
                ...(result.dedupeReason ? { dedupeReason: result.dedupeReason } : {})
            },
            result.created ? 201 : 200
        )
    })

    return app
}
