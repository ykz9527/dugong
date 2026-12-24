import { GOAL_LEAD_HEADER, TaskGoalBriefSchema } from '@hapi/protocol'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { GoalTaskAnswerSchema, GoalTaskCreateSchema, type GoalLead, type GoalResult } from '../../sync/goalLead'
import type { StoredTaskGoal } from '../../store'
import { cliAuth, type CliEnv } from './cli'

/**
 * A goal lead's tools, called by its own CLI process (CLI token). Each
 * request names the calling session; the hub acts only if that session is
 * what a goal's lead card runs now. Nothing here takes a goal id: a lead can
 * only ever drive its own goal.
 */
export function createCliGoalLeadRoutes(options: { getGoalLead: () => GoalLead | null }): Hono<CliEnv> {
    const app = new Hono<CliEnv>()
    app.use('*', cliAuth)

    const resolve = async (c: Context<CliEnv>): Promise<{ lead: GoalLead; goal: StoredTaskGoal; body: Record<string, unknown> } | Response> => {
        const lead = options.getGoalLead()
        if (!lead) return c.json({ error: 'Not ready' }, 503)
        const body = c.req.method === 'GET'
            ? { sessionId: c.req.query('sessionId') }
            : await c.req.json().catch(() => ({})) as Record<string, unknown>
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
        const goal = lead.resolveLead(sessionId, c.get('namespace'), c.req.header(GOAL_LEAD_HEADER) ?? '')
        if (!goal.ok) return c.json({ error: goal.error }, goal.status)
        return { lead, goal: goal.value, body }
    }

    const reply = <T>(c: Context<CliEnv>, result: GoalResult<T>) =>
        result.ok ? c.json(result.value as object) : c.json({ error: result.error }, result.status)

    const parse = <S extends z.ZodType>(c: Context<CliEnv>, schema: S, value: unknown): z.output<S> | Response => {
        const parsed = schema.safeParse(value)
        return parsed.success ? parsed.data : c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
    }

    app.get('/goal-lead/goal', async (c) => {
        const ctx = await resolve(c)
        if (ctx instanceof Response) return ctx
        return c.json({ goal: ctx.lead.describe(ctx.goal) })
    })

    app.post('/goal-lead/brief', async (c) => {
        const ctx = await resolve(c)
        if (ctx instanceof Response) return ctx
        const brief = parse(c, TaskGoalBriefSchema, ctx.body)
        if (brief instanceof Response) return brief
        return reply(c, ctx.lead.writeBrief(ctx.goal, brief))
    })

    app.post('/goal-lead/tasks', async (c) => {
        const ctx = await resolve(c)
        if (ctx instanceof Response) return ctx
        const input = parse(c, GoalTaskCreateSchema, ctx.body)
        if (input instanceof Response) return input
        return reply(c, await ctx.lead.createCard(ctx.goal, input))
    })

    app.post('/goal-lead/tasks/message', async (c) => {
        const ctx = await resolve(c)
        if (ctx instanceof Response) return ctx
        const input = parse(c, z.object({ taskId: z.string().min(1), text: z.string().trim().min(1).max(20_000) }), ctx.body)
        if (input instanceof Response) return input
        return reply(c, await ctx.lead.messageCard(ctx.goal, input.taskId, input.text))
    })

    app.post('/goal-lead/tasks/answer', async (c) => {
        const ctx = await resolve(c)
        if (ctx instanceof Response) return ctx
        const input = parse(c, GoalTaskAnswerSchema, ctx.body)
        if (input instanceof Response) return input
        return reply(c, await ctx.lead.answerCard(ctx.goal, input))
    })

    app.post('/goal-lead/tasks/merge', async (c) => {
        const ctx = await resolve(c)
        if (ctx instanceof Response) return ctx
        const input = parse(c, z.object({ taskId: z.string().min(1) }), ctx.body)
        if (input instanceof Response) return input
        return reply(c, await ctx.lead.mergeCard(ctx.goal, input.taskId, 'lead'))
    })

    app.post('/goal-lead/deploy', async (c) => {
        const ctx = await resolve(c)
        if (ctx instanceof Response) return ctx
        const input = parse(c, z.object({ runId: z.string().min(1) }), ctx.body)
        if (input instanceof Response) return input
        return reply(c, await ctx.lead.deploy(ctx.goal, input.runId, 'lead'))
    })

    app.post('/goal-lead/ask', async (c) => {
        const ctx = await resolve(c)
        if (ctx instanceof Response) return ctx
        const input = parse(c, z.object({ title: z.string().trim().min(1).max(120), detail: z.string().trim().max(2000).default('') }), ctx.body)
        if (input instanceof Response) return input
        return reply(c, ctx.lead.askOwner(ctx.goal, input.title, input.detail))
    })

    app.post('/goal-lead/ready', async (c) => {
        const ctx = await resolve(c)
        if (ctx instanceof Response) return ctx
        const input = parse(c, z.object({ summary: z.string().trim().min(1).max(4000) }), ctx.body)
        if (input instanceof Response) return input
        return reply(c, ctx.lead.markReady(ctx.goal, input.summary))
    })

    return app
}
