import type { SessionProgressReporter } from '@/agent/sessionProgress';

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function asString(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null;
}

const TOOL_BEGIN_NAMES: Record<string, string> = {
    exec_command_begin: 'Bash',
    patch_apply_begin: 'Edit',
    web_search_begin: 'WebSearch'
};

const TOOL_END_EVENTS = new Set([
    'exec_command_end',
    'patch_apply_end',
    'mcp_tool_call_end',
    'web_search_end'
]);

/** Turns converted Codex events into turn progress. */
export class CodexStreamProgress {
    /** Running tool calls by call id, in start order. */
    private readonly running = new Map<string, string>();

    constructor(private readonly progress: SessionProgressReporter) {}

    apply(msgType: string, msg: Record<string, unknown>): void {
        const delta = typeof msg.delta === 'string' ? msg.delta : '';
        const callId = asString(msg.call_id ?? msg.callId) ?? msgType;

        if (msgType === 'task_started' || msgType === 'task_complete' || msgType === 'turn_aborted' || msgType === 'task_failed') {
            this.running.clear();
            this.progress.setPhase('waiting');
            return;
        }
        if (msgType === 'agent_message_delta') {
            this.progress.setPhase('text');
            this.progress.addOutput(delta.length);
            return;
        }
        if (msgType === 'agent_reasoning_delta') {
            this.progress.setPhase('thinking');
            this.progress.addOutput(delta.length);
            return;
        }
        if (msgType === 'agent_message' || msgType === 'agent_reasoning' || msgType === 'exec_approval_request') {
            this.showRunningOr('waiting');
            return;
        }
        const beginName = msgType === 'mcp_tool_call_begin'
            ? asString(asRecord(msg.invocation)?.tool) ?? 'MCP'
            : TOOL_BEGIN_NAMES[msgType];
        if (beginName) {
            this.running.set(callId, beginName);
            this.progress.setPhase('running', beginName);
            return;
        }
        if (TOOL_END_EVENTS.has(msgType)) {
            this.running.delete(callId);
            this.showRunningOr('waiting');
        }
    }

    private showRunningOr(phase: 'waiting'): void {
        const names = [...this.running.values()];
        const last = names[names.length - 1];
        if (last) {
            this.progress.setPhase('running', last);
        } else {
            this.progress.setPhase(phase);
        }
    }
}
