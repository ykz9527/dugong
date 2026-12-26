import { buildSessionCitationSteerInstruction } from '@hapi/protocol/sessionCitation';
import { getAssistantRole } from '@/claude/assistantRole';
import { isGoalLead } from '@/claude/utils/goalLeadTools';
import { withPilotHandoffInstruction } from '@/modules/common/handoffInstruction';
import { withTaskMemoryInstruction } from '@/modules/common/taskMemoryInstruction';
import { SKILL_LOOKUP_INSTRUCTION } from '@/modules/common/skillLookupInstruction';
import { withSessionSummaryInstruction } from '@/modules/common/sessionSummaryInstruction';
import { trimIdent } from '@/utils/trimIdent';
import { AGY_ASSISTANT_SYSTEM_PROMPT, AGY_GOAL_LEAD_SYSTEM_PROMPT } from '../assistantPrompt';

/**
 * Hub tools agy may call without asking, in any permission mode: they only
 * look things up or show the person an image. The peer tools that act on
 * other sessions and the other display tools still ask.
 */
export const AGY_SAFE_HAPI_MCP_TOOLS: readonly string[] = [
    'skill_lookup',
    'list_peers',
    'display_image',
    'bug_report_progress',
    'submit_handoff',
    'memory_read',
    'report_progress'
];

const AGY_BUGFIX_TOOLS_INSTRUCTION = trimIdent(`
    ## dugong Bugfix Tool
    The "dugong" MCP server gives you the "bug_report_progress" tool; agy shows it as mcp_dugong_bug_report_progress. When instructions tell you to call \`bug_report_progress\`, call \`mcp_dugong_bug_report_progress\`.
`);

const AGY_HAPI_TOOLS_INSTRUCTION = trimIdent(`
    ## dugong Session Tools
    The "dugong" MCP server gives you dugong session tools; agy shows them as mcp_dugong_<name>.
    When you create or find a local image file that the human user should see, call "display_image" with the absolute filesystem path so dugong can show it inline. It does not give you the image to read. Use "display_video" for mp4 or webm files and "display_media" for other files the user should receive.
    ${buildSessionCitationSteerInstruction({
        inspectTool: 'inspect_peer',
        pingTool: 'ping_peer',
        listPeersTool: 'list_peers',
    })}
    ${SKILL_LOOKUP_INSTRUCTION}
`);

/**
 * dugong guidance appended to agy's own system prompt through ACP
 * `_meta.antigravity.systemPrompt.append`, on new and loaded sessions alike,
 * so it is not repeated in user messages. The task assistant gets its prompt
 * here too.
 */
export function getAgySystemPromptAppend(
    env: NodeJS.ProcessEnv = process.env,
    options?: { bugfix?: boolean }
): string {
    if (options?.bugfix) {
        return AGY_BUGFIX_TOOLS_INSTRUCTION;
    }
    const base = getAssistantRole()
        ? `${AGY_HAPI_TOOLS_INSTRUCTION}\n\n${AGY_ASSISTANT_SYSTEM_PROMPT}`
        : isGoalLead(env)
        ? `${AGY_HAPI_TOOLS_INSTRUCTION}\n\n${AGY_GOAL_LEAD_SYSTEM_PROMPT}`
        : withTaskMemoryInstruction(
            withPilotHandoffInstruction(AGY_HAPI_TOOLS_INSTRUCTION, 'mcp_dugong_submit_handoff', env),
            'mcp_dugong_memory_read',
            env
        );
    return withSessionSummaryInstruction(base, env);
}
