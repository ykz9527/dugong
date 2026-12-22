/**
 * Codex-specific system prompt for local mode.
 *
 * This prompt instructs Codex to call the dugong__change_title function
 * to set appropriate chat session titles.
 */

import { trimIdent } from '@/utils/trimIdent';
import { buildSessionCitationSteerInstruction } from '@hapi/protocol/sessionCitation';
import { DISPLAY_IMAGE_PROMPT_CODEX, DISPLAY_MEDIA_PROMPT_CODEX, DISPLAY_VIDEO_PROMPT_CODEX } from '@/modules/common/displayImagePrompt';
import { withPilotHandoffInstruction } from '@/modules/common/handoffInstruction';
import { withTaskMemoryInstruction } from '@/modules/common/taskMemoryInstruction';
import { withSessionSummaryInstruction } from '@/modules/common/sessionSummaryInstruction';
import { ASSISTANT_SYSTEM_PROMPT, getAssistantRole } from '@/claude/assistantRole';

/**
 * Title instruction for Codex to call the hapi MCP tool.
 * Note: Codex exposes MCP tools under the `functions.` namespace,
 * so the tool is called as `functions.dugong__change_title`.
 */
export const TITLE_INSTRUCTION = trimIdent(`
    Use the title tool sparingly. For a new chat, call it once after the user's initial request is clear, and set a concise task title.
    Prefer calling functions.dugong__change_title.
    If that exact tool name is unavailable, call an equivalent alias such as dugong__change_title, mcp__dugong__change_title, or dugong_change_title.
    Do not rename the chat for routine progress, substeps, implementation details, or a slightly better wording.
    Rename only when the user's primary objective changes substantially and the existing title would be misleading.
    ${DISPLAY_IMAGE_PROMPT_CODEX}
    ${DISPLAY_VIDEO_PROMPT_CODEX}
    ${DISPLAY_MEDIA_PROMPT_CODEX}
    ${buildSessionCitationSteerInstruction({
        inspectTool: 'functions.dugong__inspect_peer',
        pingTool: 'functions.dugong__ping_peer',
        listPeersTool: 'functions.dugong__list_peers',
    })}
`);

/**
 * The system prompt to inject via developer_instructions in local mode.
 * Session-summary contract is resolved at call time (hub toggle / env).
 */
export function getCodexSystemPrompt(env: NodeJS.ProcessEnv = process.env): string {
    const withRole = getAssistantRole()
        ? `${TITLE_INSTRUCTION}\n\n${CODEX_ASSISTANT_TOOL_NOTE}\n\n${ASSISTANT_SYSTEM_PROMPT}`
        : withTaskMemoryInstruction(
            withPilotHandoffInstruction(TITLE_INSTRUCTION, 'functions.dugong__submit_handoff', env),
            'functions.dugong__memory_read',
            env
        )
    return withSessionSummaryInstruction(withRole, env)
}

/** The assistant prompt names tools the Claude way; Codex sees them under functions. */
const CODEX_ASSISTANT_TOOL_NOTE =
    'Tools written below as mcp__dugong__<name> are your functions.dugong__<name> tools.'

/** Alias kept for existing call sites / tests that expect a string constant name. */
export const codexSystemPrompt = TITLE_INSTRUCTION
