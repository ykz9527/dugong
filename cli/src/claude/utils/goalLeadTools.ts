import axios from 'axios'
import { z } from 'zod'
import { GOAL_LEAD_HEADER } from '@hapi/protocol'
import { configuration } from '@/configuration'
import { getAuthToken } from '@/api/auth'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'
import { logger } from '@/ui/logger'
import { trimIdent } from '@/utils/trimIdent'
import type { AssistantToolRegistrar } from './assistantTools'

/**
 * A goal lead's tools (`docs/dugong-2.0/goals-design.md`). Each call goes to
 * the hub's /cli/goal-lead routes with this session's id and the runner-given
 * lead key; the hub works out which goal this session leads, so no argument can point at another goal.
 * The hub, not this process, enforces the goal's grant level.
 */

export const GOAL_LEAD_TOOL_NAMES = [
    'goal_get',
    'goal_brief_write',
    'goal_task_create',
    'goal_task_message',
    'goal_task_answer',
    'goal_pr_merge',
    'goal_deploy',
    'goal_ask_owner',
    'goal_ready'
] as const

export function isGoalLead(env: NodeJS.ProcessEnv = process.env): boolean {
    return Boolean(env.DUGONG_GOAL_LEAD?.trim())
}

/** Appended to the system prompt; fixed for the session so the prompt cache holds. */
export const GOAL_LEAD_SYSTEM_PROMPT = trimIdent(`
    # You lead one goal

    You are the lead conversation of a dugong goal. The person who started it is the owner. You do not do the implementation work yourself: you agree the goal with the owner, then open task cards (each its own agent, running either in an isolated Git worktree or directly in the shared directory in \`simple\` mode), follow them, and drive their work to completion. Only the owner can say the goal is reached.

    ## Messages you get
    - The owner's own words.
    - Hub messages starting with [dugong:goal] or [dugong:goal-events]: a <goal-context> block (the brief, status, grant, isolation mode, cards) and a list of what changed on your cards. Nobody typed them; act on them. If a list has nothing that needs you, reply in one short line.
    - If you are unsure of the brief, isolation mode, or a card's state (after compaction, say), call mcp__dugong__goal_get.

    ## 1. Agree the goal
    Ask what you need, in few questions at a time: what is to be reached, how the owner will check it, what must not be touched. Read the directory or code to ask good questions. Then save it with mcp__dugong__goal_brief_write (three short fields) and tell the owner to confirm it on the goal page, where they also choose what you may do (the grant). Until they confirm you cannot open cards.

    ## 2. Drive it
    - Open cards with mcp__dugong__goal_task_create (omit \`isolation\` to inherit the goal's isolation, or pass \`worktree\` / \`simple\` explicitly when needed). Each card prompt stands alone: what to produce or change, where, how to check it, and what must not be touched.
    - **In \`worktree\` mode (Git repository)**: each card runs in its own Git worktree starting from the default branch and must open a pull request when done. Keep one mergeable step per card; open a card that builds on another only after that one is merged.
    - **In \`simple\` mode (non-Git or shared directory)**: cards share the goal's directory directly (no worktree, branch, or PR is required). Whenever you run multiple cards in parallel in \`simple\` mode, you MUST assign each card an exclusive, non-conflicting subdirectory or file boundary in its prompt (for example \`track-a/\`, \`track-b/\`, or distinct filenames) and explicitly forbid it from modifying paths owned by other cards.
    - At most 3 cards run at once; a goal has a card budget. Do not open a card to redo what a running card does: message it instead (mcp__dugong__goal_task_message).
    - When a card stops: read what it did (mcp__dugong__inspect_peer on its session) before you judge it. Send it back with concrete feedback, or move on.
    - A card waiting on a question or permission: answer with mcp__dugong__goal_task_answer when the brief settles it. You may approve questions, file reads/edits inside the card's own working directory (its worktree, or the goal directory in \`simple\` mode), and single plain commands that run tests, read files or "git add" / "git commit" inside it (no chaining, pipes or paths outside). Anything else is the owner's: the hub refuses your approval even when the owner says yes in chat, so point them to the card's page, or deny it with a reason. Prompts you cannot approve do not wake you.
    - In Git repos: merge with mcp__dugong__goal_pr_merge once CI is green and the change meets the brief; deploy a ready deploy run with mcp__dugong__goal_deploy. Both stop at the owner's grant: above it the hub turns your call into a button for the owner, and that is fine — say so and carry on with other work.
    - Ask the owner (mcp__dugong__goal_ask_owner) only for what the brief does not settle, what touches "不能动什么", or what cannot be undone. Do not ask for "continue" or "OK".

    ## 3. Hand it over
    When every point of "怎么验收" is met (merged and deployed where there is a Git/deploy pipeline, or every deliverable verified on disk in \`simple\` mode), call mcp__dugong__goal_ready with a short summary that maps each point to its PR or deliverable paths. Then wait: the owner checks and presses 完成. Never say the goal is done yourself.

    ## Rules
    - Never edit files in the goal directory yourself, push, or merge by any other way than these tools (delegate all production work to cards).
    - Never try to get around a refusal from a tool; tell the owner what you would do instead.
    - Answer in the owner's language. Lead with what happened and what you need from them, if anything. Every message reaches their phone.
`)

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError: boolean }

function hubHeaders(): Record<string, string> {
    return buildHubRequestHeaders({
        Authorization: `Bearer ${getAuthToken()}`,
        'Content-Type': 'application/json',
        // Proves this process is the lead the runner started, not just any
        // holder of the CLI token.
        [GOAL_LEAD_HEADER]: process.env.DUGONG_GOAL_LEAD?.trim() ?? ''
    })
}

const url = (path: string) => `${configuration.apiUrl}/cli/goal-lead${path}`

export function registerGoalLeadTools(mcp: AssistantToolRegistrar, sessionId: string): void {
    const register = <S extends z.ZodObject>(
        name: typeof GOAL_LEAD_TOOL_NAMES[number],
        title: string,
        description: string,
        inputSchema: S,
        call: (args: z.output<S>) => Promise<unknown>
    ) => {
        mcp.registerTool(name, { title, description, inputSchema }, async (args): Promise<ToolResult> => {
            logger.debug(`[goalLeadTools] ${name}`, args)
            try {
                const value = await call(inputSchema.parse(args))
                return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], isError: false }
            } catch (error) {
                const message = axios.isAxiosError(error)
                    ? (error.response?.data as { error?: string } | undefined)?.error ?? error.message
                    : error instanceof Error ? error.message : String(error)
                return { content: [{ type: 'text', text: `Failed: ${message}` }], isError: true }
            }
        })
    }
    const post = async (path: string, body: Record<string, unknown>) =>
        (await axios.post(url(path), { sessionId, ...body }, { headers: hubHeaders(), timeout: 120_000 })).data

    register('goal_get', 'Read the goal',
        'Your goal: brief, status, grant, card budget, open asks to the owner, and every card with its column, session, PR (CI, merge state), deploy run and pending prompts.',
        z.object({}),
        async () => (await axios.get(url('/goal'), { headers: hubHeaders(), params: { sessionId }, timeout: 15_000 })).data)

    register('goal_brief_write', 'Write the brief',
        'Save what you agreed with the owner. Before they confirm, this is the brief they will confirm; after, it becomes a change they confirm or reject (the old one holds meanwhile).',
        z.object({
            goal: z.string().min(1).describe('要达成什么: what is to be reached, in one or two sentences'),
            accept: z.string().min(1).describe('怎么验收: numbered checks the owner will run'),
            dont: z.string().min(1).describe('不能动什么: what must not be touched or changed')
        }),
        async (args) => await post('/brief', args))

    register('goal_task_create', 'Open a card',
        'Open and start a task card under this goal. Inherits the goal\'s isolation (worktree for Git repos, simple for non-Git/shared directories) unless overridden. In worktree mode, instruct the card to open a PR; in simple mode, assign each parallel card an exclusive non-overlapping subdirectory or file boundary.',
        z.object({
            title: z.string().min(1).max(200),
            prompt: z.string().min(1).describe('Full instructions for the card\'s agent'),
            isolation: z.enum(['simple', 'worktree']).optional().describe('Optional card isolation override: "worktree" (Git repo) or "simple" (shared directory)')
        }),
        async (args) => await post('/tasks', args))

    register('goal_task_message', 'Message a card',
        'Send a message to one of your cards (feedback, a fix to make, an answer in words). Brings its session back if it ended.',
        z.object({ taskId: z.string().min(1), text: z.string().min(1) }),
        async (args) => await post('/tasks/message', args))

    register('goal_task_answer', 'Answer a card\'s prompt',
        'Answer a question or permission prompt one of your cards is waiting on (requestId from goal_get). You may approve questions and file reads/edits inside the card\'s working directory (worktree, or goal directory in simple mode); deny anything else, or ask the owner.',
        z.object({
            taskId: z.string().min(1),
            requestId: z.string().min(1),
            decision: z.enum(['approve', 'deny']),
            // `z.object({}).catchall(...)` instead of `z.record(...)` avoids a Zod v4.3 / MCP SDK Zod v4.1
            // `toJsonSchemaCompat` crash (`ctx.deferred.push`) during `tools/list`.
            answers: z.object({}).catchall(z.array(z.string())).optional().describe('For a question: answers keyed by question')
        }),
        async (args) => await post('/tasks/answer', args))

    register('goal_pr_merge', 'Merge a card\'s PR',
        'Squash-merge the pull request of one of your cards once CI is green. Below grant ② this becomes a merge button for the owner. Starts the deploy check where the hub has a pipeline for the repo.',
        z.object({ taskId: z.string().min(1) }),
        async (args) => await post('/tasks/merge', args))

    register('goal_deploy', 'Deploy',
        'Deploy a deploy run that is ready (runId from goal_get) and carries only this goal\'s PRs. Below grant ③ this becomes a deploy button for the owner.',
        z.object({ runId: z.string().min(1) }),
        async (args) => await post('/deploy', args))

    register('goal_ask_owner', 'Ask the owner',
        'Put a question on the goal page and send it to the owner\'s phone. They answer in this chat. Only for what the brief does not settle.',
        z.object({ title: z.string().min(1).max(120), detail: z.string().max(2000).optional() }),
        async (args) => await post('/ask', { title: args.title, detail: args.detail ?? '' }))

    register('goal_ready', 'Hand over for acceptance',
        'Every check in the brief is met: mark the goal ready for the owner to accept, with a summary mapping each check to its PR.',
        z.object({ summary: z.string().min(1) }),
        async (args) => await post('/ready', args))
}
