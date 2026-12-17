import { afterEach, describe, expect, it } from 'vitest';
import { setAssistantRole } from '@/claude/assistantRole';
import { AGY_SAFE_HAPI_MCP_TOOLS, getAgySystemPromptAppend } from './systemPrompt';

describe('getAgySystemPromptAppend', () => {
    afterEach(() => setAssistantRole(null));

    it('names the hub tools agy has and keeps /sessions/<id> off the filesystem', () => {
        const prompt = getAgySystemPromptAppend({});
        expect(prompt).toContain('"display_image"');
        expect(prompt).toContain('inspect_peer');
        expect(prompt).toContain('skill_lookup');
        expect(prompt).toContain('/sessions/<id> is a HAPI hub path');
        expect(prompt).not.toContain('change_title');
    });

    it('adds the task assistant prompt for the assistant', () => {
        expect(getAgySystemPromptAppend({})).not.toContain('# Running on agy');
        setAssistantRole({ workspaceUserId: 'alice', addDirs: [] });
        expect(getAgySystemPromptAppend({})).toContain('# Running on agy');
    });

    it('exposes only the bugfix progress tool instruction in bugfix sandbox mode', () => {
        const prompt = getAgySystemPromptAppend({}, { bugfix: true });
        expect(prompt).toContain('mcp_hapi_bug_report_progress');
        expect(prompt).not.toContain('display_image');
        expect(prompt).not.toContain('inspect_peer');
        expect(prompt).not.toContain('ping_peer');
        expect(prompt).not.toContain('list_peers');
        expect(prompt).not.toContain('skill_lookup');
    });

    it('marks submit_handoff as a safe HAPI MCP tool', () => {
        expect(AGY_SAFE_HAPI_MCP_TOOLS).toContain('submit_handoff');
    });

    it('appends lightweight submit_handoff guidance only when DUGONG_PILOT_HANDOFF=1 on regular sessions', () => {
        expect(getAgySystemPromptAppend({})).not.toContain('mcp_hapi_submit_handoff');
        expect(getAgySystemPromptAppend({ DUGONG_PILOT_HANDOFF: '1' })).toContain('mcp_hapi_submit_handoff');
        expect(getAgySystemPromptAppend({ DUGONG_PILOT_HANDOFF: '1' }, { bugfix: true })).not.toContain('mcp_hapi_submit_handoff');
        setAssistantRole({ workspaceUserId: 'alice', addDirs: [] });
        expect(getAgySystemPromptAppend({ DUGONG_PILOT_HANDOFF: '1' })).not.toContain('mcp_hapi_submit_handoff');
    });
});
