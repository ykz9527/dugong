import {
    AnswerTaskGoalAskRequestSchema,
    ConfirmTaskGoalBriefRequestSchema,
    CreateTaskGoalRequestSchema,
    FinishTaskGoalRequestSchema,
    SetTaskGoalGrantRequestSchema,
    TASK_GOAL_CARD_BUDGET,
    type TaskGoal,
    type TaskGoalListResponse
} from '@hapi/protocol'
import { Hono, type Context } from 'hono'
import type { Pilot } from '../../pilot'
import type { Store, StoredTaskGoal, StoredWorkspaceUser } from '../../store'
import type { GoalLead, GoalResult } from '../../sync/goalLead'
import { selectMachineForHub } from '../../sync/machineSelection'
import type { QuotaHealthTracker } from '../../sync/quotaHealthTracker'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { assertWorkdirAccess, resolveCallerWorkspaceUserId } from '../middleware/authz'
import { requireMachine, requireSyncEngine } from './guards'

export function toPublicGoal(goal: StoredTaskGoal): TaskGoal {
    const { spawn: _spawn, ...rest } = goal
    return rest
}

/**
 * Goals (`docs/dugong-2.0/goals-design.md`): available to all authenticated
 * workspace users within their own workspace paths. Everything here is the
 * owner's: confirming the brief, the grant, answering asks, finishing. The
 * lead's own tools live under `/cli/goal-lead`.
 */
export function createTaskGoalRoutes(options: {
    store: Store
    pilot: Pilot
    getSyncEngine: () => SyncEngine | null
    getGoalLead: () => GoalLead | null
    getQuotaHealth?: () => QuotaHealthTracker | null
}): Hono<WebAppEnv> {
    const { store, pilot, getSyncEngine, getGoalLead, getQuotaHealth } = options
    const app = new Hono<WebAppEnv>()

    const requireWorkspaceUser = (c: Context<WebAppEnv>, workspaceUserId: string | undefined): StoredWorkspaceUser | Response => {
        const namespace = c.get('namespace')
        const resolvedId = resolveCallerWorkspaceUserId(c, workspaceUserId, { strict: true })
        if (resolvedId instanceof Response) return resolvedId
        if (!resolvedId) return c.json({ error: 'workspaceUser is required' }, 400)
        const user = store.workspaceUsers.get(resolvedId, namespace)
        if (!user) return c.json({ error: 'Workspace user not found' }, 404)
        if (!pilot.includesUser(user)) return c.json({ error: 'Workspace user is disabled' }, 403)
        return user
    }

    const requireGoal = (c: Context<WebAppEnv>): { goal: StoredTaskGoal; lead: GoalLead } | Response => {
        const lead = getGoalLead()
        if (!lead) return c.json({ error: 'Not ready' }, 503)
        const goal = store.taskGoals.getByNamespace(c.req.param('id') ?? '', c.get('namespace'))
        if (!goal) return c.json({ error: 'Goal not found' }, 404)
        const user = requireWorkspaceUser(c, goal.workspaceUserId)
        if (user instanceof Response) return user
        return { goal, lead }
    }

    const reply = (c: Context<WebAppEnv>, result: GoalResult<StoredTaskGoal>) => result.ok
        ? c.json({ goal: toPublicGoal(store.taskGoals.get(result.value.id) ?? result.value) })
        : c.json({ error: result.error }, result.status)

    const body = async <T>(c: Context<WebAppEnv>, schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false } }): Promise<T | Response> => {
        const parsed = schema.safeParse(await c.req.json().catch(() => ({})))
        return parsed.success ? parsed.data : c.json({ error: 'Invalid body' }, 400)
    }

    app.get('/goals', (c) => {
        const user = requireWorkspaceUser(c, c.req.query('workspaceUser')?.trim())
        if (user instanceof Response) return user
        const response: TaskGoalListResponse = {
            goals: store.taskGoals.list(c.get('namespace'), user.id).map(toPublicGoal)
        }
        return c.json(response)
    })

    app.get('/goals/:id', (c) => {
        const ctx = requireGoal(c)
        if (ctx instanceof Response) return ctx
        return c.json({ goal: toPublicGoal(ctx.goal) })
    })

    app.post('/goals', async (c) => {
        const parsed = CreateTaskGoalRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        const user = requireWorkspaceUser(c, parsed.data.workspaceUserId)
        if (user instanceof Response) return user
        const workdirDenied = assertWorkdirAccess(c, store, parsed.data.workdir)
        if (workdirDenied) return workdirDenied
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const lead = getGoalLead()
        if (!lead) return c.json({ error: 'Not ready' }, 503)

        let resolvedMachineId = parsed.data.machineId
        if (resolvedMachineId) {
            const machine = requireMachine(c, engine, resolvedMachineId)
            if (machine instanceof Response) return machine
        } else {
            const selected = await selectMachineForHub({
                engine,
                store,
                namespace: c.get('namespace'),
                workdir: parsed.data.workdir,
                workspaceUserId: user.id,
                flavor: parsed.data.spawn.flavor,
                quotaHealth: getQuotaHealth?.() ?? null
            })
            if (!selected) {
                return c.json({
                    error: 'No online machine available to start this goal',
                    code: 'no_online_machine'
                }, 400)
            }
            resolvedMachineId = selected.id
        }

        const result = await lead.create(c.get('namespace'), user, {
            ...parsed.data,
            machineId: resolvedMachineId
        })
        if (!result.ok) return c.json({ error: result.error }, result.status)
        return c.json({ goal: toPublicGoal(result.value) }, 201)
    })

    app.post('/goals/:id/confirm', async (c) => {
        const ctx = requireGoal(c)
        if (ctx instanceof Response) return ctx
        const data = await body(c, ConfirmTaskGoalBriefRequestSchema)
        if (data instanceof Response) return data
        return reply(c, ctx.lead.confirmBrief(ctx.goal, data.grantLevel))
    })

    app.post('/goals/:id/reject-brief', (c) => {
        const ctx = requireGoal(c)
        if (ctx instanceof Response) return ctx
        return reply(c, ctx.lead.rejectBrief(ctx.goal))
    })

    app.post('/goals/:id/grant', async (c) => {
        const ctx = requireGoal(c)
        if (ctx instanceof Response) return ctx
        const data = await body(c, SetTaskGoalGrantRequestSchema)
        if (data instanceof Response) return data
        return reply(c, ctx.lead.setGrant(ctx.goal, data.grantLevel))
    })

    app.post('/goals/:id/budget', (c) => {
        const ctx = requireGoal(c)
        if (ctx instanceof Response) return ctx
        return reply(c, ctx.lead.addBudget(ctx.goal, TASK_GOAL_CARD_BUDGET))
    })

    app.post('/goals/:id/pause', (c) => {
        const ctx = requireGoal(c)
        if (ctx instanceof Response) return ctx
        return reply(c, ctx.lead.pause(ctx.goal))
    })

    app.post('/goals/:id/resume', (c) => {
        const ctx = requireGoal(c)
        if (ctx instanceof Response) return ctx
        return reply(c, ctx.lead.resume(ctx.goal))
    })

    app.post('/goals/:id/finish', async (c) => {
        const ctx = requireGoal(c)
        if (ctx instanceof Response) return ctx
        const data = await body(c, FinishTaskGoalRequestSchema)
        if (data instanceof Response) return data
        return reply(c, await ctx.lead.finish(ctx.goal, data.stopOpen))
    })

    app.post('/goals/:id/reopen', async (c) => {
        const ctx = requireGoal(c)
        if (ctx instanceof Response) return ctx
        return reply(c, await ctx.lead.reopen(ctx.goal))
    })

    app.post('/goals/:id/asks/:askId', async (c) => {
        const ctx = requireGoal(c)
        if (ctx instanceof Response) return ctx
        const data = await body(c, AnswerTaskGoalAskRequestSchema)
        if (data instanceof Response) return data
        return reply(c, await ctx.lead.answerAsk(ctx.goal, c.req.param('askId') ?? '', data.action))
    })

    return app
}
