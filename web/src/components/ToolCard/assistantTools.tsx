import { useState, type ReactNode } from 'react'
import { deriveTaskTitle, isObject, type AssistantMemory } from '@hapi/protocol'
import { BrainIcon, EyeIcon, SendIcon } from '@/components/Assistant/icons'
import { ClipboardIcon, FileDiffIcon, RocketIcon, UsersIcon } from '@/components/ToolCard/icons'
import type { ToolViewProps } from '@/components/ToolCard/views/_all'
import { useAppContext } from '@/lib/app-context'
import { getInputStringAny } from '@/lib/toolInputUtils'
import { useTranslation } from '@/lib/use-translation'

/**
 * Cards for the task assistant's hub tools.
 *
 * A memory write is the one place the assistant changes something the person
 * owns without asking first, so its card carries the undo; a delete carries a
 * restore. Messages and prompts the assistant sends to other sessions show
 * their text, so the permission card under them is a decision about words
 * the person can read.
 */

const ICON_CLASS = 'h-3.5 w-3.5'

type Translator = (key: string, params?: Record<string, string | number>) => string
type EntryOpts = { input: unknown; result: unknown; t?: Translator }
type Entry = {
    icon: (opts: EntryOpts) => ReactNode
    title: (opts: EntryOpts) => string
    subtitle?: (opts: EntryOpts) => string | null
    minimal?: boolean
}

const label = (opts: EntryOpts, key: string, fallback: string, params?: Record<string, string | number>) =>
    opts.t ? opts.t(key, params) : fallback

/** Codex MCP approval requests nest tool arguments under `toolParams`. */
function unwrapAssistantToolInput(input: unknown): unknown {
    if (isObject(input) && isObject(input.toolParams)) {
        return input.toolParams
    }
    return input
}

/** Tool results arrive as MCP text content wrapping the hub's JSON. */
export function parseAssistantToolResult(result: unknown): Record<string, unknown> | null {
    const text = Array.isArray(result)
        ? result.map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : '')).join('')
        : typeof result === 'string' ? result : null
    if (!text) return result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string, unknown> : null
    try {
        const parsed = JSON.parse(text)
        return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
    } catch {
        return null
    }
}

export const assistantKnownTools: Record<string, Entry> = {
    mcp__dugong__memory_write: {
        icon: () => <BrainIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.memory_write', 'Remember'),
        subtitle: (opts) => getInputStringAny(opts.input, ['description'])
    },
    mcp__dugong__memory_delete: {
        icon: () => <BrainIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.memory_delete', 'Forget'),
        subtitle: (opts) => getInputStringAny(opts.input, ['name'])
    },
    mcp__dugong__memory_read: {
        icon: () => <BrainIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.memory_read', 'Read memory'),
        subtitle: (opts) => getInputStringAny(opts.input, ['name']),
        minimal: true
    },
    mcp__dugong__memory_list: {
        icon: () => <BrainIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.memory_list', 'List memories'),
        minimal: true
    },
    mcp__dugong__task_list: {
        icon: () => <ClipboardIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.task_list', 'List tasks'),
        minimal: true
    },
    mcp__dugong__task_get: {
        icon: () => <ClipboardIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.task_get', 'Look at task'),
        minimal: true
    },
    mcp__dugong__task_create: {
        icon: () => <ClipboardIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.task_create', 'Create task'),
        subtitle: (opts) => {
            const args = unwrapAssistantToolInput(opts.input)
            const title = getInputStringAny(args, ['title'])
            if (title) return title
            const prompt = getInputStringAny(args, ['prompt'])
            return prompt ? (deriveTaskTitle(prompt) || null) : null
        }
    },
    mcp__dugong__task_move: {
        icon: () => <ClipboardIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.task_move', 'Move task'),
        subtitle: (opts) => {
            const column = getInputStringAny(unwrapAssistantToolInput(opts.input), ['column'])
            return column && opts.t ? opts.t('assistant.tool.task_move.to', { column: opts.t(`board.column.${column}`) }) : column
        }
    },
    mcp__dugong__task_start: {
        icon: () => <ClipboardIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.task_start', 'Start task')
    },
    mcp__dugong__task_cancel: {
        icon: () => <ClipboardIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.task_cancel', 'Stop task')
    },
    mcp__dugong__task_schedule_list: {
        icon: () => <ClipboardIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.task_schedule_list', 'List schedules'),
        minimal: true
    },
    mcp__dugong__task_schedule_set: {
        icon: () => <ClipboardIcon className={ICON_CLASS} />,
        title: (opts) => {
            const args = unwrapAssistantToolInput(opts.input)
            if (isObject(args) && args.remove === true) {
                return label(opts, 'assistant.tool.task_schedule_set.remove', 'Remove schedule')
            }
            return label(opts, 'assistant.tool.task_schedule_set', 'Set schedule')
        },
        subtitle: (opts) => {
            const args = unwrapAssistantToolInput(opts.input)
            const cron = getInputStringAny(args, ['cron'])
            const tz = getInputStringAny(args, ['tz'])
            if (cron) return tz ? `${cron} (${tz})` : cron
            if (isObject(args) && typeof args.enabled === 'boolean') {
                return args.enabled
                    ? label(opts, 'assistant.tool.task_schedule_set.enable', 'Enable')
                    : label(opts, 'assistant.tool.task_schedule_set.pause', 'Pause')
            }
            return getInputStringAny(args, ['taskId'])
        }
    },
    mcp__dugong__task_handoff_accept: {
        icon: () => <ClipboardIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.task_handoff_accept', 'Accept delivery'),
        subtitle: (opts) => getInputStringAny(unwrapAssistantToolInput(opts.input), ['taskId'])
    },
    mcp__dugong__task_handoff_reject: {
        icon: () => <ClipboardIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.task_handoff_reject', 'Send back delivery'),
        subtitle: (opts) => getInputStringAny(unwrapAssistantToolInput(opts.input), ['reason'])
    },
    mcp__dugong__task_pr_open: {
        icon: () => <FileDiffIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.task_pr_open', 'Open pull request'),
        subtitle: (opts) => {
            const args = unwrapAssistantToolInput(opts.input)
            return getInputStringAny(args, ['title', 'baseBranch', 'taskId'])
        }
    },
    mcp__dugong__task_pr_merge: {
        icon: () => <FileDiffIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.task_pr_merge', 'Merge pull request'),
        subtitle: (opts) => {
            const args = unwrapAssistantToolInput(opts.input)
            const method = getInputStringAny(args, ['method']) ?? 'squash'
            const taskId = getInputStringAny(args, ['taskId'])
            return taskId ? `${method} · ${taskId}` : method
        }
    },
    mcp__dugong__task_handoff_agent: {
        icon: () => <UsersIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.task_handoff_agent', 'Hand off to agent'),
        subtitle: (opts) => {
            const args = unwrapAssistantToolInput(opts.input)
            const parts = [
                getInputStringAny(args, ['targetFlavor']),
                getInputStringAny(args, ['targetModel'])
            ].filter((part): part is string => Boolean(part))
            return parts.length > 0 ? parts.join(' · ') : getInputStringAny(args, ['taskId'])
        }
    },
    mcp__dugong__goal_list: {
        icon: () => <RocketIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.goal_list', 'List goals'),
        minimal: true
    },
    mcp__dugong__goal_get: {
        icon: () => <RocketIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.goal_get', 'Look at goal'),
        minimal: true
    },
    mcp__dugong__goal_create: {
        icon: () => <RocketIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.goal_create', 'Create goal'),
        subtitle: (opts) => {
            const args = unwrapAssistantToolInput(opts.input)
            const title = getInputStringAny(args, ['title'])
            if (title) return title
            const text = getInputStringAny(args, ['text'])
            return text ? (deriveTaskTitle(text) || null) : null
        }
    },
    mcp__dugong__peer_respond: {
        icon: () => <SendIcon className={ICON_CLASS} />,
        title: (opts) => {
            const decision = getInputStringAny(opts.input, ['decision'])
            return decision === 'deny'
                ? label(opts, 'assistant.tool.peer_respond.deny', 'Deny a task\'s request')
                : label(opts, 'assistant.tool.peer_respond.approve', 'Approve a task\'s request')
        }
    },
    mcp__dugong__ping_peer: {
        icon: () => <SendIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.ping_peer', 'Message a task')
    },
    mcp__dugong__inspect_peer: {
        icon: () => <EyeIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.inspect_peer', 'Look at a task\'s session'),
        minimal: true
    },
    mcp__dugong__propose_action: {
        icon: () => <ClipboardIcon className={ICON_CLASS} />,
        title: (opts) => label(opts, 'assistant.tool.propose_action', 'Propose action'),
        subtitle: (opts) => getInputStringAny(unwrapAssistantToolInput(opts.input), ['title'])
    }
}

/** Ask the open assistant panel to show one entry in its memory tab. */
function openAssistantMemory(memoryId: string): void {
    window.dispatchEvent(new CustomEvent('hapi:assistant-open-memory', { detail: memoryId }))
}

function MemoryWriteView(props: ToolViewProps) {
    const { t } = useTranslation()
    const { api } = useAppContext()
    const [state, setState] = useState<'idle' | 'busy' | 'undone' | 'failed'>('idle')
    const result = parseAssistantToolResult(props.block.tool.result)
    const memory = result?.memory as AssistantMemory | undefined
    const description = getInputStringAny(props.block.tool.input, ['description'])
    const done = props.block.tool.state === 'completed' && memory

    return (
        <div className="flex items-center gap-2 text-sm">
            <span className={`min-w-0 flex-1 ${state === 'undone' ? 'text-[var(--app-hint)] line-through' : 'text-[var(--app-fg)]'}`}>
                {result?.outcome === 'updated' ? `${t('assistant.tool.memory_write.updated')} · ` : ''}{description}
            </span>
            {done && state !== 'undone' ? (
                <>
                    <button
                        type="button"
                        className="shrink-0 rounded px-1.5 py-0.5 text-xs text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)]"
                        onClick={() => openAssistantMemory(memory.id)}
                    >
                        {t('assistant.tool.view')}
                    </button>
                    <button
                        type="button"
                        disabled={state === 'busy' || !api}
                        className="shrink-0 rounded px-1.5 py-0.5 text-xs text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] disabled:opacity-50"
                        onClick={async () => {
                            setState('busy')
                            try {
                                // Only this write: if the person kept or edited
                                // the entry since, there is nothing to undo here.
                                await api!.undoAssistantMemory(memory.id, { ifUpdatedAt: memory.updatedAt })
                                setState('undone')
                            } catch {
                                setState('failed')
                            }
                        }}
                    >
                        {state === 'failed' ? t('assistant.tool.undoFailed') : t('assistant.tool.undo')}
                    </button>
                </>
            ) : null}
            {state === 'undone' ? <span className="shrink-0 text-xs text-[var(--app-hint)]">{t('assistant.tool.undone')}</span> : null}
        </div>
    )
}

function MemoryDeleteView(props: ToolViewProps) {
    const { t } = useTranslation()
    const { api } = useAppContext()
    const [state, setState] = useState<'idle' | 'busy' | 'restored' | 'failed'>('idle')
    const deleted = parseAssistantToolResult(props.block.tool.result)?.deleted as AssistantMemory | undefined
    if (!deleted) return null
    return (
        <div className="flex items-center gap-2 text-sm">
            <span className="min-w-0 flex-1 text-[var(--app-hint)] line-through">{deleted.description}</span>
            {state === 'restored' ? (
                <span className="shrink-0 text-xs text-[var(--app-hint)]">{t('assistant.tool.restored')}</span>
            ) : (
                <button
                    type="button"
                    disabled={state === 'busy' || !api}
                    className="shrink-0 rounded px-1.5 py-0.5 text-xs text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)] disabled:opacity-50"
                    onClick={async () => {
                        setState('busy')
                        try {
                            await api!.createAssistantMemory({
                                workspaceUserId: deleted.workspaceUserId,
                                scope: deleted.scope,
                                scopeRef: deleted.scopeRef,
                                name: deleted.name,
                                description: deleted.description,
                                type: deleted.type,
                                body: deleted.body
                            })
                            setState('restored')
                        } catch {
                            setState('failed')
                        }
                    }}
                >
                    {state === 'failed' ? t('assistant.tool.undoFailed') : t('assistant.tool.restore')}
                </button>
            )}
        </div>
    )
}

function MessageView(props: ToolViewProps) {
    const message = getInputStringAny(unwrapAssistantToolInput(props.block.tool.input), ['message'])
    if (!message) return null
    return (
        <blockquote className="whitespace-pre-wrap border-l border-[var(--app-md-quote-border)] pl-3 text-sm text-[var(--app-fg)]">
            {message}
        </blockquote>
    )
}

function TaskCreateView(props: ToolViewProps) {
    const { t } = useTranslation()
    const args = unwrapAssistantToolInput(props.block.tool.input)
    const argsObj = isObject(args) ? args : null
    const parsedResult = parseAssistantToolResult(props.block.tool.result)
    const resultTask = parsedResult && isObject(parsedResult.task) ? parsedResult.task : null

    const prompt = getInputStringAny(args, ['prompt'])
    const explicitTitle = getInputStringAny(args, ['title'])
        ?? (typeof resultTask?.title === 'string' && resultTask.title.trim() ? resultTask.title.trim() : null)
    const derivedTitle = prompt ? (deriveTaskTitle(prompt) || null) : null
    const title = explicitTitle ?? derivedTitle
    const workdir = getInputStringAny(args, ['workdir'])
        ?? (typeof resultTask?.workdir === 'string' && resultTask.workdir.trim() ? resultTask.workdir.trim() : null)
    const startImmediately = argsObj?.start !== false
    const isolation = getInputStringAny(args, ['isolation'])
        ?? (typeof resultTask?.isolation === 'string' ? resultTask.isolation : null)
    const flavor = getInputStringAny(args, ['flavor'])
        ?? (typeof resultTask?.flavor === 'string' ? resultTask.flavor : null)
    const sessionPath = typeof resultTask?.sessionPath === 'string' && resultTask.sessionPath.startsWith('/sessions/')
        ? resultTask.sessionPath
        : null

    const metaParts = [
        startImmediately ? t('assistant.tool.task_create.startNow') : t('assistant.tool.task_create.backlog'),
        isolation === 'worktree' ? 'worktree' : null,
        flavor ?? null
    ].filter((part): part is string => Boolean(part))

    if (!title && !prompt && !workdir) return null

    return (
        <div className="flex flex-col gap-1.5 text-sm">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--app-hint)]">
                <span className="font-semibold text-[var(--app-fg)]">{metaParts.join(' · ')}</span>
                {workdir ? (
                    <span className="min-w-0 truncate font-mono" title={workdir}>
                        {workdir}
                    </span>
                ) : null}
                {sessionPath ? (
                    <a
                        href={sessionPath}
                        className="pw-underline shrink-0 font-semibold text-[var(--app-fg)]"
                        onClick={(event) => event.stopPropagation()}
                    >
                        {t('assistant.tool.task_create.openSession')}
                    </a>
                ) : null}
            </div>
            {title && title !== prompt ? (
                <div className="font-medium text-[var(--app-fg)]">{title}</div>
            ) : null}
            {prompt ? (
                <blockquote className={`whitespace-pre-wrap break-words border-l border-[var(--app-md-quote-border)] pl-3 text-sm text-[var(--app-fg)] ${props.surface === 'inline' ? 'line-clamp-4' : ''}`}>
                    {prompt}
                </blockquote>
            ) : null}
        </div>
    )
}

function GoalCreateView(props: ToolViewProps) {
    const { t } = useTranslation()
    const args = unwrapAssistantToolInput(props.block.tool.input)
    const argsObj = isObject(args) ? args : null
    const parsedResult = parseAssistantToolResult(props.block.tool.result)

    const text = getInputStringAny(args, ['text'])
    const explicitTitle = getInputStringAny(args, ['title'])
        ?? (typeof parsedResult?.title === 'string' && parsedResult.title.trim() ? parsedResult.title.trim() : null)
    const derivedTitle = text ? (deriveTaskTitle(text) || null) : null
    const title = explicitTitle ?? derivedTitle
    const workdir = getInputStringAny(args, ['workdir'])
        ?? (typeof parsedResult?.workdir === 'string' && parsedResult.workdir.trim() ? parsedResult.workdir.trim() : null)
    const isolation = getInputStringAny(args, ['isolation'])
        ?? (typeof parsedResult?.isolation === 'string' ? parsedResult.isolation : null)
    const flavor = getInputStringAny(args, ['flavor'])
    const grantLevel = typeof argsObj?.grantLevel === 'number'
        ? argsObj.grantLevel
        : (typeof parsedResult?.grantLevel === 'number' ? parsedResult.grantLevel : null)
    const goalPath = typeof parsedResult?.goalPath === 'string' && parsedResult.goalPath.startsWith('/sessions/goals/')
        ? parsedResult.goalPath
        : (typeof parsedResult?.id === 'string' && parsedResult.id.trim() ? `/sessions/goals/${parsedResult.id.trim()}` : null)

    const metaParts = [
        isolation ?? null,
        flavor ?? null,
        grantLevel ? `L${grantLevel}` : null
    ].filter((part): part is string => Boolean(part))

    if (!title && !text && !workdir) return null

    return (
        <div className="flex flex-col gap-1.5 text-sm">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--app-hint)]">
                {metaParts.length > 0 ? (
                    <span className="font-semibold text-[var(--app-fg)]">{metaParts.join(' · ')}</span>
                ) : null}
                {workdir ? (
                    <span className="min-w-0 truncate font-mono" title={workdir}>
                        {workdir}
                    </span>
                ) : null}
                {goalPath ? (
                    <a
                        href={goalPath}
                        className="pw-underline shrink-0 font-semibold text-[var(--app-fg)]"
                        onClick={(event) => event.stopPropagation()}
                    >
                        {t('assistant.tool.goal_create.openGoal')}
                    </a>
                ) : null}
            </div>
            {title && title !== text ? (
                <div className="font-medium text-[var(--app-fg)]">{title}</div>
            ) : null}
            {text ? (
                <blockquote className={`whitespace-pre-wrap break-words border-l border-[var(--app-md-quote-border)] pl-3 text-sm text-[var(--app-fg)] ${props.surface === 'inline' ? 'line-clamp-4' : ''}`}>
                    {text}
                </blockquote>
            ) : null}
        </div>
    )
}

function HandoffRejectView(props: ToolViewProps) {
    const reason = getInputStringAny(unwrapAssistantToolInput(props.block.tool.input), ['reason'])
    if (!reason) return null
    return (
        <blockquote className="whitespace-pre-wrap break-words border-l border-[var(--app-md-quote-border)] pl-3 text-sm text-[var(--app-fg)]">
            {reason}
        </blockquote>
    )
}

export const assistantToolViews: Record<string, (props: ToolViewProps) => ReactNode> = {
    mcp__dugong__memory_write: MemoryWriteView,
    mcp__dugong__memory_delete: MemoryDeleteView,
    mcp__dugong__task_create: TaskCreateView,
    mcp__dugong__goal_create: GoalCreateView,
    mcp__dugong__task_handoff_reject: HandoffRejectView,
    mcp__dugong__ping_peer: MessageView
}
