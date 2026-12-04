import type { SessionProgressReporter } from '@/agent/sessionProgress';

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function isToolResultMessage(record: Record<string, unknown>): boolean {
    const content = asRecord(record.message)?.content;
    return Array.isArray(content) && content.some((block) => asRecord(block)?.type === 'tool_result');
}

function textLength(value: unknown): number {
    return typeof value === 'string' ? value.length : 0;
}

/**
 * Turns Claude's output (`stream_event`s from `--include-partial-messages`,
 * plus the whole messages) into turn progress. Phases follow the main thread
 * only, so parallel subagents cannot make it flicker; their output still
 * counts as signs of life.
 *
 * A finished tool_use block means the tool runs next. Its result, or Claude
 * Code's `status: requesting`, means the next model request is in flight:
 * the model often sends nothing until its reply is nearly done.
 */
export class ClaudeStreamProgress {
    private readonly toolNameByIndex = new Map<number, string | null>();

    constructor(private readonly progress: SessionProgressReporter) {}

    apply(message: unknown): void {
        const record = asRecord(message);
        if (!record) {
            return;
        }
        const mainThread = record.parent_tool_use_id === null || record.parent_tool_use_id === undefined;
        if (record.type === 'system' && record.subtype === 'status' && record.status === 'requesting') {
            this.progress.setPhase('waiting');
            return;
        }
        if (record.type === 'user' && mainThread && isToolResultMessage(record)) {
            this.progress.setPhase('waiting');
            return;
        }
        const event = record.type === 'stream_event' ? asRecord(record.event) : null;
        if (!event) {
            return;
        }
        const index = typeof event.index === 'number' ? event.index : -1;

        switch (event.type) {
            case 'message_start':
                if (!mainThread) return;
                this.toolNameByIndex.clear();
                this.progress.setPhase('waiting');
                return;
            case 'content_block_start': {
                if (!mainThread) return;
                const block = asRecord(event.content_block);
                const blockType = block?.type;
                if (blockType === 'thinking' || blockType === 'redacted_thinking') {
                    this.progress.setPhase('thinking');
                } else if (blockType === 'text') {
                    this.progress.setPhase('text');
                } else if (typeof blockType === 'string' && blockType.endsWith('tool_use')) {
                    const name = typeof block?.name === 'string' ? block.name : null;
                    this.toolNameByIndex.set(index, name);
                    this.progress.setPhase('tool', name);
                }
                return;
            }
            case 'content_block_delta': {
                const delta = asRecord(event.delta);
                if (!delta) return;
                this.progress.addOutput(
                    textLength(delta.text) + textLength(delta.thinking) + textLength(delta.partial_json)
                );
                return;
            }
            case 'content_block_stop':
                if (!mainThread) return;
                if (this.toolNameByIndex.has(index)) {
                    this.progress.setPhase('running', this.toolNameByIndex.get(index) ?? null);
                } else {
                    this.progress.setPhase('waiting');
                }
                return;
            default:
                return;
        }
    }
}
