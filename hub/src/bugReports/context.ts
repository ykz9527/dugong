import fsp from 'node:fs/promises'
import { APP_VERSION, PROTOCOL_VERSION, isObject, type BugReportClientContext } from '@hapi/protocol'
import { SCHEMA_VERSION, type Store, type StoredMessage } from '../store'
import type { SyncEngine } from '../sync/syncEngine'
import type { LogLine, LogRing } from './logRing'

/**
 * What the hub attaches to a report, so whoever fixes it does not have to ask:
 * which hub, the session and its machine, the task card, the shape of the
 * last messages, and the hub's own log lines from before the report.
 */

const LOG_WINDOW_MS = 5 * 60_000
const LOG_LIMIT = 500
const MESSAGE_LIMIT = 20
const BODY_CHARS = 2_000
/** Whole context, client part included. */
export const BUG_REPORT_CONTEXT_MAX_BYTES = 256 * 1024

export type MessageShape = {
    at: number
    seq: number
    role: string | null
    types: string[]
    tools: string[]
    error: boolean
    chars: number
    body?: string
}

/**
 * Role, content types, tool names, error flags and size of one message,
 * without its text. Message shapes differ per agent flavor, so this walks
 * the JSON instead of trusting one layout.
 */
export function describeMessage(message: StoredMessage, includeBody: boolean): MessageShape {
    const types = new Set<string>()
    const tools = new Set<string>()
    let error = false
    let chars = 0
    let role: string | null = null

    const walk = (value: unknown, depth: number) => {
        if (depth > 12) return
        if (typeof value === 'string') {
            chars += value.length
            return
        }
        if (Array.isArray(value)) {
            for (const entry of value) walk(entry, depth + 1)
            return
        }
        if (!isObject(value)) return
        if (role === null && typeof value.role === 'string') role = value.role
        if (typeof value.type === 'string' && types.size < 12) types.add(value.type)
        const isToolCall = value.type === 'tool_use' || value.type === 'tool-call' || value.type === 'tool_call'
        if (isToolCall && typeof value.name === 'string' && tools.size < 12) tools.add(value.name)
        if (value.is_error === true || value.isError === true || value.type === 'error') error = true
        for (const [key, entry] of Object.entries(value)) {
            if (key === 'role' || key === 'type' || key === 'name') continue
            walk(entry, depth + 1)
        }
    }
    walk(message.content, 0)

    const shape: MessageShape = {
        at: message.createdAt,
        seq: message.seq,
        role,
        types: [...types],
        tools: [...tools],
        error,
        chars
    }
    if (includeBody) {
        const raw = JSON.stringify(message.content) ?? ''
        shape.body = raw.length > BODY_CHARS ? `${raw.slice(0, BODY_CHARS)}…` : raw
    }
    return shape
}

async function binaryBuiltAt(): Promise<number | null> {
    try {
        return (await fsp.stat(process.execPath)).mtimeMs
    } catch {
        return null
    }
}

export type BugReportContext = {
    client: BugReportClientContext
    hub: {
        label: string
        appVersion: string
        protocolVersion: number
        schemaVersion: number
        binaryBuiltAt: number | null
        uptimeSec: number
        reportedAt: number
    }
    session: Record<string, unknown> | null
    machine: Record<string, unknown> | null
    task: Record<string, unknown> | null
    messages: MessageShape[]
    logs: LogLine[]
    /** What was cut to stay under the size cap, if anything. */
    truncated: string[]
}

export async function buildBugReportContext(input: {
    store: Store
    engine: SyncEngine | null
    ring: LogRing
    hubLabel: string
    namespace: string
    sessionId: string | null
    includeMessageBodies: boolean
    client: BugReportClientContext
    now?: number
}): Promise<{ context: BugReportContext; taskId: string | null }> {
    const now = input.now ?? Date.now()
    const builtAt = await binaryBuiltAt()
    const session = input.sessionId && input.engine
        ? input.engine.getSessionByNamespace(input.sessionId, input.namespace) ?? null
        : null
    const machineId = session?.metadata?.machineId ?? null
    const machine = machineId && input.engine
        ? input.engine.getMachineByNamespace(machineId, input.namespace) ?? null
        : null
    const task = session ? input.store.tasks.getBySession(session.id) : null
    const ownTask = task && task.namespace === input.namespace ? task : null

    const context: BugReportContext = {
        client: input.client,
        hub: {
            label: input.hubLabel,
            appVersion: APP_VERSION,
            protocolVersion: PROTOCOL_VERSION,
            schemaVersion: SCHEMA_VERSION,
            binaryBuiltAt: builtAt,
            uptimeSec: Math.round(process.uptime()),
            reportedAt: now
        },
        session: session ? {
            id: session.id,
            active: session.active,
            thinking: session.thinking,
            flavor: session.metadata?.flavor ?? null,
            model: session.model ?? null,
            effort: session.effort ?? null,
            modelReasoningEffort: session.modelReasoningEffort ?? null,
            claudeResolvedModel: session.metadata?.claudeResolvedModel ?? null,
            permissionMode: session.permissionMode ?? null,
            path: session.metadata?.path ?? null,
            cliVersion: session.metadata?.version ?? null,
            startedBy: session.metadata?.startedBy ?? null,
            lifecycleState: session.metadata?.lifecycleState ?? null,
            agyProtocol: session.metadata?.agyProtocol ?? null,
            backgroundTaskCount: session.backgroundTaskCount ?? null,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
            activeAt: session.activeAt
        } : null,
        machine: machine ? {
            id: machine.id,
            active: machine.active,
            activeAt: machine.activeAt,
            host: machine.metadata?.host ?? null,
            displayName: machine.metadata?.displayName ?? null,
            platform: machine.metadata?.platform ?? null,
            cliVersion: machine.metadata?.happyCliVersion ?? null,
            startedCliMtimeMs: machine.metadata?.startedCliMtimeMs ?? null,
            installedCliMtimeMs: machine.metadata?.installedCliMtimeMs ?? null,
            supervisedRestart: machine.metadata?.supervisedRestart ?? null,
            runnerStatus: machine.runnerState?.status ?? null
        } : null,
        task: ownTask ? {
            id: ownTask.id,
            title: ownTask.title,
            column: ownTask.column,
            machineId: ownTask.machineId,
            isolation: ownTask.isolation,
            baseRef: ownTask.baseRef,
            branch: ownTask.branch,
            lastRunStatus: ownTask.lastRunStatus,
            lastError: ownTask.lastError
        } : null,
        messages: session
            ? input.store.messages.getMessages(session.id, MESSAGE_LIMIT)
                .map((message) => describeMessage(message, input.includeMessageBodies))
            : [],
        logs: input.ring.excerpt({
            since: now - LOG_WINDOW_MS,
            ids: [session?.id, machineId, ownTask?.id].filter((id): id is string => typeof id === 'string'),
            limit: LOG_LIMIT
        }),
        truncated: []
    }

    fitContext(context)
    return { context, taskId: ownTask?.id ?? null }
}

/** Cut logs, then messages, then client events (oldest first) until it fits. */
function fitContext(context: BugReportContext): void {
    const size = () => Buffer.byteLength(JSON.stringify(context))
    const lists: Array<[string, unknown[]]> = [
        ['logs', context.logs],
        ['messages', context.messages],
        ['client.events', context.client.events]
    ]
    for (const [name, list] of lists) {
        if (size() <= BUG_REPORT_CONTEXT_MAX_BYTES) return
        let cut = false
        while (list.length > 0 && size() > BUG_REPORT_CONTEXT_MAX_BYTES) {
            list.splice(0, Math.max(1, Math.ceil(list.length / 4)))
            cut = true
        }
        if (cut) context.truncated.push(name)
    }
}
