import type { Store, StoredTask } from '../store'
import { columnForLiveSession, STARTUP_GRACE_MS, type OrchestratorSession } from '../sync/taskOrchestrator'

/** A fix card whose agent finished its turn and is waiting for input nobody will give. */
export type IdleTurn = {
    since: number
    /** The agent's last words, often the error that cut the turn off. */
    lastText: string | null
}

const RECENT_MESSAGES = 30

function agentText(content: unknown): string | null {
    const envelope = content as {
        role?: unknown
        content?: { data?: { type?: unknown; message?: unknown } }
    } | null
    if (envelope?.role !== 'agent') return null
    const data = envelope.content?.data
    // ACP and Codex agents send the text itself; Claude sends content blocks.
    if (data?.type === 'message' && typeof data.message === 'string') return data.message.trim() || null
    if (data?.type !== 'assistant') return null
    const blocks = (data.message as { content?: unknown } | undefined)?.content
    if (!Array.isArray(blocks)) return null
    const text = blocks
        .map((block: { type?: unknown; text?: unknown } | null) =>
            block?.type === 'text' && typeof block.text === 'string' ? block.text : '')
        .join('\n')
        .trim()
    return text || null
}

/** Null while the agent works, is starting, has a message coming, or waits for background work. */
export function readIdleTurn(
    store: Store,
    task: StoredTask,
    session: (OrchestratorSession & { active: boolean }) | undefined,
    now: number = Date.now()
): IdleTurn | null {
    if (!session?.active || !task.currentSessionId) return null
    const run = store.tasks.getActiveRun(task.id)
    const startupGraceUntil = run ? run.startedAt + STARTUP_GRACE_MS : undefined
    if (columnForLiveSession(session, { startupGraceUntil, now }) !== 'review') return null
    // A shell that finishes wakes the agent on its own.
    if ((session.backgroundTaskCount ?? 0) > 0) return null
    if (store.messages.getImmediateQueuedLocalMessages(task.currentSessionId).length > 0) return null
    const messages = store.messages.getMessages(task.currentSessionId, RECENT_MESSAGES)
    const last = messages.at(-1)
    if (!last) return null
    let lastText: string | null = null
    for (let index = messages.length - 1; index >= 0 && lastText === null; index -= 1) {
        lastText = agentText(messages[index]?.content)
    }
    return { since: last.createdAt, lastText }
}
