import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { PendingRequestKind, SessionSummary } from '@hapi/protocol'
import { readableError, type ApiClient } from '@/api/client'
import { describeToolRequest } from '@/components/Tasks/TaskDetail'
import { queryKeys } from '@/lib/query-keys'
import { useTranslation } from '@/lib/use-translation'

const INPUT_REQUEST_TOOLS = new Set([
    'AskUserQuestion',
    'ask_user_question',
    'ExitPlanMode',
    'exit_plan_mode',
    'request_user_input'
])

type InlinePermissionItem = {
    id: string
    tool: string
    kind: PendingRequestKind
    preview: string | null
}

function classifyToolKind(tool: string): PendingRequestKind {
    return INPUT_REQUEST_TOOLS.has(tool) ? 'input' : 'permission'
}

function clipPreview(raw: string, maxLength = 120): string {
    const collapsed = raw.trim().replace(/\s+/g, ' ')
    if (collapsed.length <= maxLength) return collapsed
    return `${collapsed.slice(0, maxLength - 1).trimEnd()}…`
}

function describePermissionPreview(tool: string, args: unknown): string | null {
    const primary = describeToolRequest(tool, args)
    if (primary) return clipPreview(primary)
    if (!args || typeof args !== 'object') return null
    const record = args as Record<string, unknown>
    for (const key of ['cmd', 'CommandLine', 'TargetFile', 'Path', 'filePath', 'directory', 'workdir', 'query', 'prompt', 'description']) {
        const value = record[key]
        if (typeof value === 'string' && value.trim().length > 0) {
            return clipPreview(value)
        }
    }
    for (const [key, value] of Object.entries(record)) {
        if (typeof value === 'string' && value.trim().length > 0) {
            return clipPreview(`${key}: ${value}`)
        }
    }
    return null
}

export function InboxPermissionStrip(props: {
    api: ApiClient | null
    sessionId: string
    sessionSummary?: SessionSummary | null
    disabled?: boolean
    onOpenSession: () => void
}) {
    const { api, sessionId, sessionSummary, disabled = false, onOpenSession } = props
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const [busyRequestId, setBusyRequestId] = useState<string | null>(null)
    const [resolvedIds, setResolvedIds] = useState<Set<string>>(() => new Set())
    const [errorText, setErrorText] = useState<string | null>(null)

    const sessionQuery = useQuery({
        queryKey: queryKeys.session(sessionId),
        queryFn: async () => {
            if (!api || typeof api.getSession !== 'function') return null
            return await api.getSession(sessionId)
        },
        enabled: Boolean(api && typeof api.getSession === 'function'),
        staleTime: 10_000,
        retry: false,
        refetchOnWindowFocus: false
    })

    const detailRequests = sessionQuery.data?.session?.agentState?.requests
    const items: InlinePermissionItem[] = (() => {
        if (detailRequests != null) {
            return Object.entries(detailRequests).map(([id, request]) => ({
                id,
                tool: request.tool,
                kind: classifyToolKind(request.tool),
                preview: describePermissionPreview(request.tool, request.arguments)
            }))
        }
        return (sessionSummary?.pendingRequests ?? []).map((req) => ({
            id: req.id,
            tool: req.tool,
            kind: req.kind,
            preview: null
        }))
    })().filter((item) => !resolvedIds.has(item.id))

    if (items.length === 0) {
        return null
    }

    const handleDecision = async (requestId: string, approve: boolean) => {
        if (!api) return
        setBusyRequestId(requestId)
        setErrorText(null)
        try {
            if (approve) {
                await api.approvePermission(sessionId, requestId)
            } else {
                await api.denyPermission(sessionId, requestId)
            }
            setResolvedIds((prev) => new Set(prev).add(requestId))
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.sessions }),
                queryClient.invalidateQueries({ queryKey: queryKeys.tasks }),
                queryClient.invalidateQueries({ queryKey: queryKeys.taskQueuePulseAll })
            ])
        } catch (error) {
            setErrorText(readableError(error))
        } finally {
            setBusyRequestId(null)
        }
    }

    return (
        <div
            data-testid={`inbox-permissions-${sessionId}`}
            className="mt-2 space-y-1.5 border-t border-[var(--app-border)] pt-2"
        >
            {items.map((request) => {
                const isBusy = disabled || busyRequestId === request.id
                return (
                    <div
                        key={request.id}
                        data-testid={`inbox-permission-item-${request.id}`}
                        className="flex flex-wrap items-center justify-between gap-2 bg-[var(--app-subtle-bg)] px-2.5 py-1.5 text-xs"
                    >
                        <div className="flex min-w-0 flex-1 items-baseline gap-2">
                            <span className="shrink-0 font-mono font-semibold text-[var(--app-accent)]">
                                {request.tool}
                            </span>
                            {request.preview ? (
                                <span
                                    className="min-w-0 truncate font-mono text-[var(--app-fg)]"
                                    title={request.preview}
                                >
                                    {request.preview}
                                </span>
                            ) : null}
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                            {request.kind === 'input' ? (
                                <button
                                    type="button"
                                    onClick={onOpenSession}
                                    className="pw-ghost-sweep cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-fg)] px-2.5 py-0.5 text-[11.5px] font-semibold text-[var(--app-fg)] hover:text-[var(--app-bg)]"
                                >
                                    {t('console.inbox.permission.answerInChat')}
                                </button>
                            ) : (
                                <>
                                    <button
                                        type="button"
                                        data-testid={`inbox-permission-approve-${request.id}`}
                                        disabled={isBusy}
                                        onClick={() => void handleDecision(request.id, true)}
                                        className="pw-sweep cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-fg)] bg-[var(--app-fg)] px-2.5 py-0.5 text-[11.5px] font-semibold text-[var(--app-bg)] disabled:opacity-50"
                                    >
                                        {t('console.inbox.permission.allow')}
                                    </button>
                                    <button
                                        type="button"
                                        data-testid={`inbox-permission-deny-${request.id}`}
                                        disabled={isBusy}
                                        onClick={() => void handleDecision(request.id, false)}
                                        className="pw-ghost-sweep cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-border)] px-2.5 py-0.5 text-[11.5px] font-semibold text-[var(--app-fg)] hover:border-[var(--app-fg)] hover:text-[var(--app-bg)] disabled:opacity-50"
                                    >
                                        {t('console.inbox.permission.deny')}
                                    </button>
                                </>
                            )}
                        </div>
                    </div>
                )
            })}
            {errorText ? (
                <p role="alert" className="text-xs text-[var(--app-accent)]">
                    {errorText}
                </p>
            ) : null}
        </div>
    )
}
