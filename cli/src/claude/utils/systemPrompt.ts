import { trimIdent } from "@/utils/trimIdent";
import { buildSessionCitationSteerInstruction } from "@hapi/protocol/sessionCitation";
import { shouldIncludeCoAuthoredBy } from "./claudeSettings";
import { DISPLAY_IMAGE_PROMPT_CLAUDE, DISPLAY_MEDIA_PROMPT_CLAUDE, DISPLAY_VIDEO_PROMPT_CLAUDE } from "@/modules/common/displayImagePrompt";
import { withPilotHandoffInstruction } from "@/modules/common/handoffInstruction";
import { withTaskMemoryInstruction } from "@/modules/common/taskMemoryInstruction";
import { withSessionSummaryInstruction } from "@/modules/common/sessionSummaryInstruction";
import { AWAIT_BACKGROUND_TASK_PROMPT_CLAUDE } from "@/modules/common/awaitBackgroundTaskPrompt";
import { ASSISTANT_SYSTEM_PROMPT, getAssistantRole } from "../assistantRole";
import { GOAL_LEAD_SYSTEM_PROMPT, isGoalLead } from "./goalLeadTools";

/**
 * Base system prompt shared across all configurations
 */
const BASE_SYSTEM_PROMPT = (() => trimIdent(`
    Use the title tool sparingly. For a new chat, call the tool "mcp__dugong__change_title" once after the user's initial request is clear, and set a concise task title. Do not rename the chat for routine progress, substeps, implementation details, or a slightly better wording. Rename only when the user's primary objective changes substantially and the existing title would be misleading.
    ${DISPLAY_IMAGE_PROMPT_CLAUDE}
    ${DISPLAY_VIDEO_PROMPT_CLAUDE}
    ${DISPLAY_MEDIA_PROMPT_CLAUDE}
    ${AWAIT_BACKGROUND_TASK_PROMPT_CLAUDE}
    ${buildSessionCitationSteerInstruction({
        inspectTool: 'mcp__dugong__inspect_peer',
        pingTool: 'mcp__dugong__ping_peer',
        listPeersTool: 'mcp__dugong__list_peers',
    })}
`))();

/**
 * Co-authored-by credits to append when enabled
 */
const CO_AUTHORED_CREDITS = (() => trimIdent(`
    When making commit messages, you SHOULD also give credit to dugong like so:

    <main commit message>

    via [dugong](https://github.com/ykz9527/dugong)
`))();

/**
 * Resolve the Claude append-system-prompt text.
 * Co-Authored-By is read once from Claude settings; session-summary contract
 * is resolved at call time so hub toggle / env apply after session bootstrap.
 */
export function getSystemPrompt(env: NodeJS.ProcessEnv = process.env): string {
    const includeCoAuthored = shouldIncludeCoAuthoredBy();
    const base = includeCoAuthored
        ? BASE_SYSTEM_PROMPT + '\n\n' + CO_AUTHORED_CREDITS
        : BASE_SYSTEM_PROMPT;
    const withRole = getAssistantRole()
        ? base + '\n\n' + ASSISTANT_SYSTEM_PROMPT
        : isGoalLead(env)
        ? base + '\n\n' + GOAL_LEAD_SYSTEM_PROMPT
        : withTaskMemoryInstruction(
            withPilotHandoffInstruction(base, 'mcp__dugong__submit_handoff', env),
            'mcp__dugong__memory_read',
            env
        );
    return withSessionSummaryInstruction(withRole, env);
}
