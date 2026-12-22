import { ASSISTANT_SYSTEM_PROMPT } from '@/claude/assistantRole'
import { trimIdent } from '@/utils/trimIdent'

/** The assistant prompt is written for Claude; this maps it onto agy. */
const AGY_ASSISTANT_NOTE = trimIdent(`
    # Running on agy
    - Tools written below as mcp__dugong__<name> are your mcp_dugong_<name> tools.
    - Where the rules below say to ask with AskUserQuestion, use your ask_question tool; the person answers it on a question card.
    - ping_peer, task_start, task_cancel, task_move and peer_respond ask the person first. When one returns saying the person has not answered yet, do not call it again: the outcome arrives later in a message starting with [dugong].
`)

/** Appended to agy's own system prompt via ACP `_meta.antigravity.systemPrompt.append`. */
export const AGY_ASSISTANT_SYSTEM_PROMPT = `${AGY_ASSISTANT_NOTE}\n\n${ASSISTANT_SYSTEM_PROMPT}`
