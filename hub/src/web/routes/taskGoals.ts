import {
    AddTaskToGoalRequestSchema,
    CreateTaskGoalRequestSchema,
    UpdateTaskGoalRequestSchema,
    type TaskGoalListResponse,
    type TaskGoalStatus
} from '@hapi/protocol'
import { Hono, type Context } from 'hono'
import { isGitHostOwner } from '../../gitHost'
import { buildHydratedTaskUpdatedEvent } from '../../handoff/taskSummaries'
import type { Pilot } from '../../pilot'
import type { Store, StoredTask, StoredTaskGoal, StoredWorkspaceUser } from '../../store'
import type { SyncEngine, SyncEvent } from '../../sync/syncEngine'
import type { TaskGoalRunner } from '../../sync/taskGoalRunner'
import {
    addTaskToGoal,
    cancelGoal,
    createGoal,
    deleteDraftGoal,
    toPublicGoal,
    updateGoal,
    type GoalEditResult
} from '../../sync/taskGoalService'
import type { WebAppEnv } from '../middleware/auth'
import { requireMachine, requireSyncEngine } from './guards'

/**
 * Goals (`docs/dugong-2.0/goals-design.md`): pilot users in the owner
 * namespace only. Starting, resuming, accepting and cancelling happen here and
 * only here — the assistant's tools can draft and pause, never start.
 */
export function createTaskGoalRoutes(options: {
    store: Store
    pilot: Pilot
    getSyncEngine: () => SyncEngine | null
    getRunner: () => TaskGoalRunner | null
    publish: (event: SyncEvent) => void
    isReviewing?: (taskId: string) => boolean
}): Hono<WebAppEnv> {
    const { store, pilot, getSyncEngine, getRunner, publish, isReviewing } = options
    const app = new Hono<WebAppEnv>()

    const requirePilotUser = (c: Context<WebAppEnv>, workspaceUserId: string | undefined): StoredWorkspaceUser | Response => {
        const namespace = c.get('namespace')
        if (!isGitHostOwner(namespace)) return c.json({ error: 'Goals are only available in the default namespace' }, 403)
        if (!workspaceUserId) return c.json({ error: 'workspaceUser is required' }, 400)
        const user = store.workspaceUsers.get(workspaceUserId, namespace)
        if (!user) return c.json({ error: 'Workspace user not found' }, 404)
        if (!pilot.includesUser(user)) return c.json({ error: 'Goals are only enabled for pilot users' }, 403)
        return user
    }

    const requireGoal = (c: Context<WebAppEnv>): { goal: StoredTaskGoal; user: StoredWorkspaceUser } | Response => {
        const goal = store.taskGoals.getByNamespace(c.req.param('id') ?? '', c.get('namespace'))
        if (!goal) return c.json({ error: 'Goal not found' }, 404)
        const user = requirePilotUser(c, goal.workspaceUserId)
        if (user instanceof Response) return user
        return { goal, user }
    }

    const announce = (goal: StoredTaskGoal, tasks: StoredTask[] = [], deletedTaskIds: string[] = []) => {
        for (const task of tasks) publish(buildHydratedTaskUpdatedEvent(store, task, isReviewing))
        for (const taskId of deletedTaskIds) publish({ type: 'task-updated', taskId, namespace: goal.namespace, data: null })
        publish({ type: 'goals-updated', namespace: goal.namespace, goalId: goal.id, workspaceUserId: goal.workspaceUserId })
    }

    const reply = (c: Context<WebAppEnv>, result: GoalEditResult, status: 200 | 201 = 200) => {
        if (result.outcome === 'error') return c.json({ error: result.message }, result.status)
        announce(result.goal, [...result.createdTasks, ...result.changedTasks], result.deletedTaskIds)
        return c.json({ goal: toPublicGoal(result.goal) }, status)
    }

    app.get('/goals', (c) => {
        const user = requirePilotUser(c, c.req.query('workspaceUser')?.trim())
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
        const user = requirePilotUser(c, parsed.data.workspaceUserId)
        if (user instanceof Response) return user
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const machine = requireMachine(c, engine, parsed.data.machineId)
        if (machine instanceof Response) return machine
        return reply(c, createGoal(store, c.get('namespace'), user, parsed.data), 201)
    })

    app.patch('/goals/:id', async (c) => {
        const ctx = requireGoal(c)
        if (ctx instanceof Response) return ctx
        const parsed = UpdateTaskGoalRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        const result = updateGoal(store, ctx.goal, parsed.data)
        if (result.outcome === 'ok' && result.goal.status === 'active') void getRunner()?.evaluate(result.goal.id)
        return reply(c, result)
    })

    app.post('/goals/:id/tasks', async (c) => {
        const ctx = requireGoal(c)
        if (ctx instanceof Response) return ctx
        const parsed = AddTaskToGoalRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        const result = addTaskToGoal(store, ctx.goal, ctx.user, parsed.data.taskId, parsed.data.doneWhen)
        if (result.outcome === 'ok' && result.goal.status === 'active') void getRunner()?.evaluate(result.goal.id)
        return reply(c, result)
    })

    app.delete('/goals/:id', (c) => {
        const ctx = requireGoal(c)
        if (ctx instanceof Response) return ctx
        const result = deleteDraftGoal(store, ctx.goal)
        if (result.outcome === 'error') return c.json({ error: result.message }, result.status)
        announce(ctx.goal, [], result.deletedTaskIds)
        return c.json({ ok: true })
    })

    const transition = (from: readonly TaskGoalStatus[], to: TaskGoalStatus, after?: (goal: StoredTaskGoal) => Promise<void>) =>
        async (c: Context<WebAppEnv>) => {
            const ctx = requireGoal(c)
            if (ctx instanceof Response) return ctx
            if (!store.taskGoals.transition(ctx.goal.id, from, to)) {
                return c.json({ error: `Goal is ${ctx.goal.status}` }, 409)
            }
            const goal = store.taskGoals.get(ctx.goal.id) ?? ctx.goal
            announce(goal)
            await after?.(goal)
            return c.json({ goal: toPublicGoal(store.taskGoals.get(goal.id) ?? goal) })
        }

    app.post('/goals/:id/start', async (c) => {
        const ctx = requireGoal(c)
        if (ctx instanceof Response) return ctx
        if (!ctx.goal.machineId) return c.json({ error: 'Pick a machine first' }, 400)
        if (ctx.goal.steps.length === 0) return c.json({ error: 'A goal needs at least one card' }, 400)
        return transition(['draft'], 'active', async (goal) => { await getRunner()?.evaluate(goal.id) })(c)
    })
    app.post('/goals/:id/pause', transition(['active'], 'paused'))
    app.post('/goals/:id/accept', transition(['review'], 'done'))
    app.post('/goals/:id/cancel', (c) => {
        const ctx = requireGoal(c)
        if (ctx instanceof Response) return ctx
        if (!cancelGoal(store, ctx.goal)) return c.json({ error: `Goal is ${ctx.goal.status}` }, 409)
        const goal = store.taskGoals.get(ctx.goal.id) ?? ctx.goal
        announce(goal)
        return c.json({ goal: toPublicGoal(goal) })
    })

    app.post('/goals/:id/resume', async (c) => {
        const ctx = requireGoal(c)
        if (ctx instanceof Response) return ctx
        const runner = getRunner()
        if (!runner) return c.json({ error: 'Not connected' }, 503)
        if (!(await runner.resume(ctx.goal.id))) return c.json({ error: `Goal is ${ctx.goal.status}` }, 409)
        const goal = store.taskGoals.get(ctx.goal.id) ?? ctx.goal
        return c.json({ goal: toPublicGoal(goal) })
    })

    return app
}
