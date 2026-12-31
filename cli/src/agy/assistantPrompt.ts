import { ASSISTANT_SYSTEM_PROMPT } from '@/claude/assistantRole'
import { GOAL_LEAD_SYSTEM_PROMPT } from '@/claude/utils/goalLeadTools'
import { trimIdent } from '@/utils/trimIdent'

/** The assistant prompt is written for Claude; this maps it onto agy. */
const AGY_ASSISTANT_NOTE = trimIdent(`
    # Running on agy
    - Tools written below as mcp__dugong__<name> are your mcp_dugong_<name> tools.
    - Where the rules below say to ask with AskUserQuestion, use your ask_question tool; the person answers it on a question card.
    - ping_peer, task_create, task_start, task_cancel, task_move, task_schedule_set, task_handoff_accept, task_handoff_reject, task_pr_open, task_pr_merge, task_handoff_agent, goal_create and peer_respond ask the person first (peer_respond and task_pr_merge always ask every time). When one returns saying the person has not answered yet, do not call it again: the outcome arrives later in a message starting with [dugong].
    - task_schedule_list and propose_action are read-only / non-destructive (propose_action only creates a pending approval card in the Proposals tab; nothing runs until the person approves it), so they run right away without triggering a permission card.
`)

/** Appended to agy's own system prompt via ACP `_meta.antigravity.systemPrompt.append`. */
export const AGY_ASSISTANT_SYSTEM_PROMPT = `${AGY_ASSISTANT_NOTE}\n\n${ASSISTANT_SYSTEM_PROMPT}`

/** The goal-lead prompt is written for Claude; this maps it onto agy. */
const AGY_GOAL_LEAD_NOTE = trimIdent(`
    # Running on agy (goal lead)
    - Tools written below as mcp__dugong__<name> are your mcp_dugong_<name> tools (e.g. mcp_dugong_goal_get, mcp_dugong_goal_brief_write, mcp_dugong_goal_task_create, mcp_dugong_goal_task_message, mcp_dugong_goal_task_answer, mcp_dugong_goal_pr_merge, mcp_dugong_goal_deploy, mcp_dugong_goal_ask_owner, mcp_dugong_goal_ready, mcp_dugong_inspect_peer).
    - When aligning with the owner, you may use your ask_question tool for structured choices or ask briefly in chat.
    - Do not replace dugong goal task cards with agy's internal subagent or swarm tools: always open parallel work streams via mcp_dugong_goal_task_create so the owner can track, inspect, and review each card in dugong.
`)

/** Appended to agy's own system prompt when running as a dugong goal lead. */
export const AGY_GOAL_LEAD_SYSTEM_PROMPT = `${AGY_GOAL_LEAD_NOTE}\n\n${GOAL_LEAD_SYSTEM_PROMPT}`
