import { Hono } from 'hono'
import { z } from 'zod'
import { AssistantToolMemoryRefSchema } from '@hapi/protocol'
import type { Pilot } from '../../pilot'
import type { Store } from '../../store'
import { listTaskDeliveredMemories } from '../../tasks/taskMemories'
import { cliAuth, type CliEnv } from './cli'

const ReadTaskMemoryRequestSchema = AssistantToolMemoryRefSchema.extend({
    sessionId: z.string().min(1)
})

/**
 * Read-only memory lookup for pilot task sessions (`POST /cli/tasks/memories/read`).
 *
 * Scoped strictly by `sessionId -> task`: the agent can only read `repo` and
 * `task` memories belonging to its own pilot task, never personal `user`
 * memories, never other repositories, and never writes or deletes.
 */
export function createCliTaskMemoryRoutes(options: {
    store: Store
    pilot: Pilot
}): Hono<CliEnv> {
    const app = new Hono<CliEnv>()
    app.use('*', cliAuth)

    app.post('/tasks/memories/read', async (c) => {
        const body = await c.req.json().catch(() => null)
        const parsed = ReadTaskMemoryRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const { sessionId, name, scope } = parsed.data
        const namespace = c.get('namespace')
        const task = options.store.tasks.getBySession(sessionId)
        if (!task || task.namespace !== namespace) {
            return c.json({ error: 'This session is not attached to a task' }, 404)
        }
        if (!options.pilot.includesTask(task)) {
            return c.json({ error: 'Task memory lookup is only enabled for pilot tasks' }, 403)
        }

        const delivered = listTaskDeliveredMemories(options.store, options.pilot, task)
        const memories = delivered.filter((memory) =>
            memory.name === name
            && (scope === undefined || memory.scope === scope)
        )
        return c.json({ memories })
    })

    return app
}
