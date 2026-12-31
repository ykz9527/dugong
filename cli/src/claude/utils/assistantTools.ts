import axios from 'axios'
import { z } from 'zod'
import {
    AssistantMemoryScopeSchema,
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
    AssistantToolTaskScheduleListSchema,
    AssistantToolTaskScheduleSetSchema,
    MoveTaskRequestSchema,
    TaskColumnSchema,
    isAssistantGrantableTool
} from '@hapi/protocol'
import { configuration } from '@/configuration'
import { getAuthToken } from '@/api/auth'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'
import { logger } from '@/ui/logger'

/**
 * The task assistant's own tools.
 *
 * Each call goes to the hub's /cli/assistant/tools routes with this session's
 * id; the hub works out whose assistant that is. Nothing here names a person,
 * so nothing the model is talked into can point a write at someone else.
 */

export const ASSISTANT_TOOL_NAMES = [
    'memory_list',
    'memory_read',
    'memory_write',
    'memory_delete',
    'task_list',
    'task_get',
    'task_create',
    'task_move',
    'task_start',
    'task_cancel',
    'task_schedule_list',
    'task_schedule_set',
    'task_handoff_accept',
    'task_handoff_reject',
    'task_pr_open',
    'task_pr_merge',
    'task_handoff_agent',
    'goal_list',
    'goal_get',
    'goal_create',
    'peer_respond',
    'question_add',
    'question_list',
    'question_withdraw',
    'propose_action'
] as const

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError: boolean }

function ok(value: unknown): ToolResult {
    return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }], isError: false }
}

function fail(error: unknown): ToolResult {
    const message = axios.isAxiosError(error)
        ? (error.response?.data as { error?: string } | undefined)?.error ?? error.message
        : error instanceof Error ? error.message : String(error)
    return { content: [{ type: 'text', text: `Failed: ${message}` }], isError: true }
}

function hubHeaders(): Record<string, string> {
    return buildHubRequestHeaders({
        Authorization: `Bearer ${getAuthToken()}`,
        'Content-Type': 'application/json'
    })
}

const toolsUrl = (path: string) => `${configuration.apiUrl}/cli/assistant/tools${path}`

/** Has the person granted this confirm-first tool for good? Errors count as no. */
export async function hasAssistantGrant(sessionId: string, toolId: string): Promise<boolean> {
    if (!isAssistantGrantableTool(toolId)) return false
    try {
        const response = await axios.get(toolsUrl('/grants'), {
            headers: hubHeaders(),
            params: { sessionId, tool: toolId },
            timeout: 5_000
        })
        return (response.data as { granted?: unknown }).granted === true
    } catch (error) {
        logger.debug('[assistantTools] grant check failed; asking instead', error)
        return false
    }
}

type ToolSchema = z.ZodObject

/**
 * The one McpServer method these tools need. Narrow on purpose: the Codex
 * bridge registers the same definitions with handlers that forward to the
 * HTTP server instead.
 */
export type AssistantToolRegistrar = {
    registerTool: (
        name: string,
        config: { title: string; description: string; inputSchema: ToolSchema },
        handler: (args: Record<string, unknown>) => Promise<ToolResult>
    ) => unknown
}

const taskIdSchema = z.object({ taskId: z.string().min(1) })

type RegisterAssistantTool = <S extends ToolSchema>(
    name: string,
    title: string,
    description: string,
    inputSchema: S,
    run: (args: z.output<S>) => Promise<unknown>
) => void

type HubGet = (path: string, params?: Record<string, string | undefined>) => Promise<unknown>
type HubPost = (path: string, body?: Record<string, unknown>, timeout?: number) => Promise<unknown>

function registerAssistantControlTools(register: RegisterAssistantTool, get: HubGet, post: HubPost): void {
    register(
        'task_schedule_list',
        'List task schedules',
        'List cron schedules for the person\'s tasks (or one task when taskId is supplied). Read-only.',
        AssistantToolTaskScheduleListSchema,
        async (args) => await get('/schedules', { taskId: args.taskId })
    )

    register(
        'task_schedule_set',
        'Configure task schedule',
        'Create, update, pause/resume (enabled), or remove (remove=true) a cron schedule on one of the person\'s worktree tasks. Asks the person first unless they granted it.',
        AssistantToolTaskScheduleSetSchema,
        async (args) => {
            const { taskId, ...rest } = args
            return await post(`/tasks/${encodeURIComponent(taskId)}/schedule`, rest)
        }
    )

    register(
        'task_handoff_accept',
        'Accept task delivery',
        'Accept a task\'s latest delivery/handoff (moves an ordinary task to done when no open PR awaits merge; keeps conversation cards in review). Asks the person first unless they granted it.',
        AssistantToolTaskHandoffAcceptSchema,
        async (args) => await post(`/tasks/${encodeURIComponent(args.taskId)}/handoff/accept`)
    )

    register(
        'task_handoff_reject',
        'Send back task delivery',
        'Reject a task\'s latest delivery/handoff with concrete feedback (reason is required), send it back to the task\'s session to resume work, and notify the hub feedback pipeline. Asks the person first unless they granted it.',
        AssistantToolTaskHandoffRejectSchema,
        async (args) => await post(`/tasks/${encodeURIComponent(args.taskId)}/handoff/reject`, { reason: args.reason })
    )

    register(
        'task_pr_open',
        'Open pull request',
        'Push a worktree task\'s branch and open a pull request on the forge (owner namespace only). Asks the person first unless they granted it.',
        AssistantToolTaskPrOpenSchema,
        async (args) => {
            const { taskId, ...rest } = args
            return await post(`/tasks/${encodeURIComponent(taskId)}/pr/open`, rest, 150_000)
        }
    )

    register(
        'task_pr_merge',
        'Merge pull request',
        'Merge a task\'s open pull request on the forge (default squash, owner namespace only). Always asks the person to confirm every single time — never permanently grantable.',
        AssistantToolTaskPrMergeSchema,
        async (args) => {
            const { taskId, ...rest } = args
            return await post(`/tasks/${encodeURIComponent(taskId)}/pr/merge`, rest, 90_000)
        }
    )

    register(
        'task_handoff_agent',
        'Hand off task to another agent',
        'Export a task session\'s context summary and hand it over to a fresh agent/model session in the same workspace (defaulting to an available heterogeneous engine), safely stopping the stalled source session without deleting any worktree. Asks the person first unless they granted it.',
        AssistantToolTaskHandoffAgentSchema,
        async (args) => {
            const { taskId, ...rest } = args
            return await post(`/tasks/${encodeURIComponent(taskId)}/handoff-agent`, rest, 120_000)
        }
    )

    register(
        'goal_create',
        'Create goal',
        'Start a new goal with its own lead conversation inside one of the person\'s bound workspace directories. Asks the person first unless they granted it.',
        AssistantToolGoalCreateSchema,
        async (args) => await post('/goals', args, 90_000)
    )
}

export function registerAssistantTools(mcp: AssistantToolRegistrar, sessionId: string): void {
    const get: HubGet = async (path, params = {}) =>
        (await axios.get(toolsUrl(path), { headers: hubHeaders(), params: { sessionId, ...params }, timeout: 15_000 })).data
    const post: HubPost = async (path, body = {}, timeout = 60_000) =>
        (await axios.post(toolsUrl(path), { sessionId, ...body }, { headers: hubHeaders(), timeout })).data

    /** The MCP server has already validated `args`; parsing again types them. */
    const register: RegisterAssistantTool = (name, title, description, inputSchema, run) => {
        mcp.registerTool(name, { title, description, inputSchema }, async (args) => {
            logger.debug(`[assistantTools] ${name}`, args)
            try {
                return ok(await run(inputSchema.parse(args)))
            } catch (error) {
                return fail(error)
            }
        })
    }

    register(
        'memory_list',
        'List memories',
        'List the person\'s memory entries (name, one-line description, scope). With taskId, only those relevant to that task. The index you were given in <task-context> is usually enough; use this to see everything.',
        z.object({
            scope: AssistantMemoryScopeSchema.optional(),
            taskId: z.string().optional().describe('Only entries relevant to this task: the person\'s, its repo\'s, its own')
        }),
        async (args) => {
            const data = await get('/memories', { taskId: args.taskId }) as { memories: Array<{ scope: string }> }
            return args.scope ? { memories: data.memories.filter((m) => m.scope === args.scope) } : data
        }
    )

    register(
        'memory_read',
        'Read memory',
        'Read the full body of a memory entry by name. Give scope (and scopeRef) when the name is ambiguous.',
        AssistantToolMemoryRefSchema,
        async (args) => await post('/memories/read', args)
    )

    register(
        'memory_write',
        'Write memory',
        'Create a memory entry, or update the one with the same name in the same place. One fact per entry. Check the index first and update an existing entry rather than adding a near-duplicate. For feedback and project entries the body states **Why:** and **How to apply:**. The person can see, edit and undo every write.',
        AssistantToolMemoryWriteSchema,
        async (args) => await post('/memories/write', args)
    )

    register(
        'memory_delete',
        'Delete memory',
        'Delete a memory entry that turned out wrong or no longer holds. The person can restore it.',
        AssistantToolMemoryRefSchema,
        async (args) => await post('/memories/delete', args)
    )

    register(
        'task_list',
        'List tasks',
        'The person\'s tasks on the board (not archived): id, title, column, session id.',
        z.object({ column: TaskColumnSchema.optional() }),
        async (args) => await get('/tasks', { column: args.column })
    )

    register(
        'task_get',
        'Get task',
        'One task in full, with its recent runs. For what the agent actually did, inspect its session with inspect_peer.',
        taskIdSchema,
        async (args) => await get(`/tasks/${encodeURIComponent(args.taskId)}`)
    )

    register(
        'task_create',
        'Create task',
        'Create a new task (and start its agent session by default) inside one of the person\'s bound workspace directories. Omit workdir only when they have a single bound directory; set start=false to add it to backlog without starting. Asks the person first unless they granted it.',
        AssistantToolTaskCreateSchema,
        async (args) => await post('/tasks', args)
    )

    register(
        'task_move',
        'Move task',
        'Move one of the person\'s cards to another column. Asks the person first unless they granted it.',
        MoveTaskRequestSchema.extend(taskIdSchema.shape),
        async (args) => await post(`/tasks/${encodeURIComponent(args.taskId)}/move`, { column: args.column })
    )

    register(
        'task_start',
        'Start task',
        'Start (or re-run) one of the person\'s tasks: spawns its agent and sends its prompt. Asks the person first unless they granted it.',
        taskIdSchema,
        async (args) => await post(`/tasks/${encodeURIComponent(args.taskId)}/start`)
    )

    register(
        'task_cancel',
        'Stop task',
        'Stop a running task\'s agent. Asks the person first unless they granted it.',
        taskIdSchema,
        async (args) => await post(`/tasks/${encodeURIComponent(args.taskId)}/cancel`)
    )

    registerAssistantControlTools(register, get, post)

    const goalIdSchema = z.object({ goalId: z.string().min(1) })

    register(
        'goal_list',
        'List goals',
        'The person\'s goals. Each goal has its own lead conversation that agrees the goal with them, opens cards and drives them to merged and deployed.',
        z.object({}),
        async () => await get('/goals')
    )

    register(
        'goal_get',
        'Get goal',
        'One goal: its brief, status, grant level, open asks to the person, and each of its cards with PR and deploy state.',
        goalIdSchema,
        async (args) => await get(`/goals/${encodeURIComponent(args.goalId)}`)
    )

    register(
        'question_add',
        'File a question for later',
        'Record a decision you made without the person, so they can check it when they have time. Use it instead of asking in chat whenever the choice can be undone: you have already gone ahead with `chosen`. If they pick something else, the hub will tell you, and you undo as `rollback` says. Look at question_list first so you do not file the same question twice.',
        AssistantToolQuestionAddSchema,
        async (args) => await post('/questions/add', args)
    )

    register(
        'question_list',
        'List open questions',
        'The questions you filed that the person has not answered yet.',
        z.object({}),
        async () => await get('/questions')
    )

    register(
        'question_withdraw',
        'Withdraw a question',
        'Withdraw an open question that no longer stands, e.g. the person settled it in chat.',
        z.object({ id: z.string().min(1) }),
        async (args) => await post('/questions/withdraw', args)
    )

    register(
        'peer_respond',
        'Answer a task\'s prompt',
        'Approve or deny a permission request (or answer a question) that one of the person\'s task sessions is waiting on. Inspect the session first so you know what you are approving. Always asks the person to confirm, every time.',
        AssistantToolPeerRespondSchema,
        async (args) => await post('/peer-respond', args)
    )

    register(
        'propose_action',
        'Propose an action for one-click approval',
        'File a structured pre-execution proposal card for the person to approve or dismiss with one click (e.g. batch_merge green PRs, recover_stalled, recover_quota handoff, codify_correction, gardener_fix, create_goal, or custom instruction). Safe and non-destructive: nothing runs until the person clicks Approve. Supply a stable dedupeKey to avoid duplicates.',
        AssistantToolProposeActionSchema,
        async (args) => await post('/proposals', args)
    )
}
