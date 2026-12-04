import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionProgressReport } from '@hapi/protocol/schemas';
import { SessionProgressReporter } from './sessionProgress';
import { ClaudeStreamProgress } from '@/claude/utils/streamProgress';
import { CodexStreamProgress } from '@/codex/utils/codexProgress';

function setup() {
    const reports: SessionProgressReport[] = [];
    const reporter = new SessionProgressReporter((report) => reports.push(report));
    return { reports, reporter };
}

function streamEvent(event: Record<string, unknown>, parent: string | null = null) {
    return { type: 'stream_event', event, parent_tool_use_id: parent };
}

describe('SessionProgressReporter', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000_000);
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('reports nothing outside a turn', () => {
        const { reports, reporter } = setup();
        reporter.setPhase('text');
        reporter.addOutput(10);
        vi.advanceTimersByTime(5_000);
        expect(reports).toEqual([]);
    });

    it('sends a phase change at once and output at most once a second', () => {
        const { reports, reporter } = setup();
        reporter.beginTurn();
        reporter.setPhase('text');
        expect(reports).toHaveLength(1);
        for (let i = 0; i < 20; i += 1) {
            vi.advanceTimersByTime(100);
            reporter.addOutput(5);
        }
        // 2s of streaming: two throttled sends, the latest count in each.
        expect(reports).toHaveLength(3);
        expect(reports[2]).toMatchObject({ phase: 'text', outputChars: 95, sinceOutputMs: 100 });
        vi.advanceTimersByTime(1_000);
        expect(reports.at(-1)).toMatchObject({ outputChars: 100 });
    });

    it('stops a pending send when the turn ends, and starts the next turn from zero', () => {
        const { reports, reporter } = setup();
        reporter.beginTurn();
        reporter.setPhase('text');
        reporter.addOutput(50);
        reporter.endTurn();
        vi.advanceTimersByTime(5_000);
        expect(reports).toHaveLength(1);

        reporter.beginTurn();
        vi.advanceTimersByTime(2_000);
        reporter.setPhase('thinking');
        expect(reports.at(-1)).toEqual({
            phase: 'thinking',
            toolName: null,
            outputChars: 0,
            phaseElapsedMs: 0,
            sinceOutputMs: null
        });
    });
});

describe('ClaudeStreamProgress', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('follows a tool call from writing its input to running it', () => {
        const { reports, reporter } = setup();
        const stream = new ClaudeStreamProgress(reporter);
        reporter.beginTurn();

        stream.apply(streamEvent({ type: 'message_start' }));
        stream.apply(streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'Write' } }));
        vi.advanceTimersByTime(300);
        expect(reports.at(-1)).toMatchObject({ phase: 'tool', toolName: 'Write' });

        stream.apply(streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"file_path":' } }));
        stream.apply(streamEvent({ type: 'content_block_stop', index: 0 }));
        stream.apply(streamEvent({ type: 'message_stop' }));
        vi.advanceTimersByTime(1_000);
        expect(reports.at(-1)).toMatchObject({ phase: 'running', toolName: 'Write', outputChars: 13 });

        stream.apply(streamEvent({ type: 'message_start' }));
        stream.apply(streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
        vi.advanceTimersByTime(1_000);
        expect(reports.at(-1)).toMatchObject({ phase: 'text', toolName: null });
    });

    it('takes phases from the main thread only, but counts subagent output', () => {
        const { reports, reporter } = setup();
        const stream = new ClaudeStreamProgress(reporter);
        reporter.beginTurn();
        stream.apply(streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text' } }, 'toolu_task'));
        stream.apply(streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'abc' } }, 'toolu_task'));
        vi.advanceTimersByTime(1_000);
        expect(reports.at(-1)).toMatchObject({ phase: 'waiting', outputChars: 3 });
    });
});

describe('CodexStreamProgress', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('maps deltas and tool calls, and keeps showing a tool that is still running', () => {
        const { reports, reporter } = setup();
        const stream = new CodexStreamProgress(reporter);
        reporter.beginTurn();

        stream.apply('agent_reasoning_delta', { delta: 'hmm' });
        vi.advanceTimersByTime(1_000);
        expect(reports.at(-1)).toMatchObject({ phase: 'thinking', outputChars: 3 });

        stream.apply('exec_command_begin', { call_id: 'a' });
        stream.apply('exec_command_begin', { call_id: 'b' });
        stream.apply('exec_command_end', { call_id: 'b' });
        vi.advanceTimersByTime(1_000);
        expect(reports.at(-1)).toMatchObject({ phase: 'running', toolName: 'Bash' });

        stream.apply('exec_command_end', { call_id: 'a' });
        stream.apply('agent_message_delta', { delta: 'done.' });
        vi.advanceTimersByTime(1_000);
        expect(reports.at(-1)).toMatchObject({ phase: 'text', outputChars: 8 });
    });
});
