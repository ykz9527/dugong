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
        expect(prompt).toContain('/sessions/<id> is a dugong hub path');
        expect(prompt).not.toContain('change_title');
    });

    it('adds the task assistant prompt for the assistant', () => {
        expect(getAgySystemPromptAppend({})).not.toContain('# Running on agy');
        setAssistantRole({ workspaceUserId: 'alice', addDirs: [] });
        expect(getAgySystemPromptAppend({})).toContain('# Running on agy');
    });

    it('exposes only the bugfix progress tool instruction in bugfix sandbox mode', () => {
        const prompt = getAgySystemPromptAppend({}, { bugfix: true });
        expect(prompt).toContain('mcp_dugong_bug_report_progress');
        expect(prompt).not.toContain('display_image');
        expect(prompt).not.toContain('inspect_peer');
        expect(prompt).not.toContain('ping_peer');
        expect(prompt).not.toContain('list_peers');
        expect(prompt).not.toContain('skill_lookup');
    });

    it('marks submit_handoff, memory_read, and report_progress as safe HAPI MCP tools', () => {
        expect(AGY_SAFE_HAPI_MCP_TOOLS).toContain('submit_handoff');
        expect(AGY_SAFE_HAPI_MCP_TOOLS).toContain('memory_read');
        expect(AGY_SAFE_HAPI_MCP_TOOLS).toContain('report_progress');
    });

    it('appends lightweight submit_handoff and task memory guidance only on regular pilot sessions', () => {
        expect(getAgySystemPromptAppend({})).not.toContain('mcp_dugong_submit_handoff');
        expect(getAgySystemPromptAppend({ DUGONG_PILOT_HANDOFF: '1' })).toContain('mcp_dugong_submit_handoff');
        expect(getAgySystemPromptAppend({ DUGONG_PILOT_HANDOFF: '1' })).toContain('mcp_dugong_report_progress');
        expect(getAgySystemPromptAppend({ DUGONG_PILOT_HANDOFF: '1' }, { bugfix: true })).not.toContain('mcp_dugong_submit_handoff');
        const memIndex = '- [repo] no-rgba — Use design tokens';
        expect(getAgySystemPromptAppend({ DUGONG_TASK_MEMORY_INDEX: memIndex })).toContain('mcp_dugong_memory_read');
        expect(getAgySystemPromptAppend({ DUGONG_TASK_MEMORY_INDEX: memIndex })).toContain(memIndex);
        expect(getAgySystemPromptAppend({ DUGONG_TASK_MEMORY_INDEX: memIndex }, { bugfix: true })).not.toContain(memIndex);
        setAssistantRole({ workspaceUserId: 'alice', addDirs: [] });
        expect(getAgySystemPromptAppend({ DUGONG_PILOT_HANDOFF: '1' })).not.toContain('mcp_dugong_submit_handoff');
        expect(getAgySystemPromptAppend({ DUGONG_TASK_MEMORY_INDEX: memIndex })).not.toContain('Repository & task memories (pilot)');
    });

    it('injects the agy goal-lead prompt (including simple-mode subdir boundary rules) when DUGONG_GOAL_LEAD is set', () => {
        const goalEnv = {
            DUGONG_GOAL_LEAD: 'goal-1:secret-key',
            DUGONG_PILOT_HANDOFF: '1',
            DUGONG_TASK_MEMORY_INDEX: '- [repo] memo'
        };
        const prompt = getAgySystemPromptAppend(goalEnv);
        expect(prompt).toContain('# Running on agy (goal lead)');
        expect(prompt).toContain('# You lead one goal');
        expect(prompt).toContain('mcp_dugong_goal_task_create');
        expect(prompt).toContain('mcp_dugong_goal_brief_write');
        expect(prompt).toContain('exclusive, non-conflicting subdirectory or file boundary');
        // Goal leads do not receive regular pilot card handoff or task memory prompts.
        expect(prompt).not.toContain('mcp_dugong_submit_handoff');
        expect(prompt).not.toContain('Repository & task memories (pilot)');

        // Bugfix and assistant modes take precedence and never leak goal-lead instructions.
        expect(getAgySystemPromptAppend(goalEnv, { bugfix: true })).not.toContain('# You lead one goal');
        setAssistantRole({ workspaceUserId: 'alice', addDirs: [] });
        expect(getAgySystemPromptAppend(goalEnv)).toContain('# Running on agy\n');
        expect(getAgySystemPromptAppend(goalEnv)).not.toContain('# You lead one goal');
    });
});
