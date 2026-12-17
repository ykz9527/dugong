import { Hono } from 'hono'
import { ReportTaskProgressRequestSchema, type TaskProgress } from '@hapi/protocol'
import { buildHydratedTaskUpdatedEvent } from '../../handoff/taskSummaries'
import type { Pilot } from '../../pilot'
import type { Store } from '../../store'
import type { SyncEvent } from '../../sync/syncEngine'
import { cliAuth, type CliEnv } from './cli'

/**
 * dugong 2.0 F3: `report_progress` CLI endpoint.
 *
 * Scoped strictly by `sessionId -> pilot task`: an agent can only update the
 * semantic progress of the pilot task its own session belongs to.
 */
export function createCliTaskProgressRoutes(options: {
    store: Store
    pilot: Pilot
    isReviewing?: (taskId: string) => boolean
    publish?: (event: SyncEvent) => void
}): Hono<CliEnv> {
    const app = new Hono<CliEnv>()
    app.use('*', cliAuth)

    app.post('/tasks/progress', async (c) => {
        const body = await c.req.json().catch(() => null)
        const parsed = ReportTaskProgressRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid progress payload' }, 400)
        }
        const input = parsed.data
        const namespace = c.get('namespace')
        const task = options.store.tasks.getBySession(input.sessionId)
        if (!task || task.namespace !== namespace) {
            return c.json({ error: 'This session is not attached to a task' }, 404)
        }
        if (!options.pilot.includesTask(task)) {
            return c.json({ error: 'Progress reporting is only enabled for pilot tasks' }, 403)
        }

        const progress: TaskProgress = {
            text: input.text,
            ...(input.percent !== undefined ? { percent: input.percent } : {}),
            updatedAt: Date.now()
        }
        const updated = options.store.tasks.setProgress(task.id, task.namespace, progress)
        if (!updated) {
            return c.json({ error: 'Task not found' }, 404)
        }

        options.publish?.(buildHydratedTaskUpdatedEvent(options.store, updated, options.isReviewing))
        return c.json({ progress })
    })

    return app
}
