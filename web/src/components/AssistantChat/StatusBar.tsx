import { TurnProgress } from '@/components/AssistantChat/TurnProgress'
import {
    backgroundAgentCountOf,
    getPermissionModeLabel,
    getPermissionModeTone,
    isPermissionModeAllowedForFlavor
} from '@hapi/protocol'
import type { PermissionModeTone } from '@hapi/protocol'
import * as Popover from '@radix-ui/react-popover'
import { useMemo } from 'react'
import type { AgentState, CodexCollaborationMode, PermissionMode } from '@/types/api'
import type { ConversationStatus } from '@/realtime/types'
import { getContextBudgetTokens } from '@/chat/modelConfig'
import { isFastServiceTier } from './codexFastMode'
import { useTranslation } from '@/lib/use-translation'

// Vibing messages for thinking state
const VIBING_MESSAGES = [
    "Accomplishing", "Actioning", "Actualizing", "Baking", "Booping", "Brewing",
    "Calculating", "Cerebrating", "Channelling", "Churning", "Clauding", "Coalescing",
    "Cogitating", "Computing", "Combobulating", "Concocting", "Conjuring", "Considering",
    "Contemplating", "Cooking", "Crafting", "Creating", "Crunching", "Deciphering",
    "Deliberating", "Determining", "Discombobulating", "Divining", "Doing", "Effecting",
    "Elucidating", "Enchanting", "Envisioning", "Finagling", "Flibbertigibbeting",
    "Forging", "Forming", "Frolicking", "Generating", "Germinating", "Hatching",
    "Herding", "Honking", "Ideating", "Imagining", "Incubating", "Inferring",
    "Manifesting", "Marinating", "Meandering", "Moseying", "Mulling", "Mustering",
    "Musing", "Noodling", "Percolating", "Perusing", "Philosophising", "Pontificating",
    "Pondering", "Processing", "Puttering", "Puzzling", "Reticulating", "Ruminating",
    "Scheming", "Schlepping", "Shimmying", "Simmering", "Smooshing", "Spelunking",
    "Spinning", "Stewing", "Sussing", "Synthesizing", "Thinking", "Tinkering",
    "Transmuting", "Unfurling", "Unravelling", "Vibing", "Wandering", "Whirring",
    "Wibbling", "Wizarding", "Working", "Wrangling"
]

const PERMISSION_TONE_CLASSES: Record<PermissionModeTone, string> = {
    neutral: 'text-[var(--app-hint)]',
    info: 'text-[var(--app-fg)]',
    warning: 'text-[var(--app-badge-warning-text)]',
    danger: 'text-[var(--app-accent)]'
}

const CONTEXT_WARNING_THRESHOLD_PERCENT = 70
const CONTEXT_DANGER_THRESHOLD_PERCENT = 90

function getConnectionStatus(
    resuming: boolean,
    active: boolean,
    thinking: boolean,
    agentState: AgentState | null | undefined,
    voiceStatus: ConversationStatus | undefined,
    backgroundTaskCount: number,
    backgroundAgentCount: number,
    t: (key: string) => string
): { text: string; color: string; dotColor: string; isPulsing: boolean; filler?: boolean } {
    const hasPermissions = agentState?.requests && Object.keys(agentState.requests).length > 0

    // Voice connecting takes priority
    if (voiceStatus === 'connecting') {
        return {
            text: t('voice.connecting'),
            color: 'text-[var(--app-fg)]',
            dotColor: 'bg-[var(--app-fg)]',
            isPulsing: true
        }
    }

    if (resuming) {
        return {
            text: t('misc.resuming'),
            color: 'text-[var(--app-fg)]',
            dotColor: 'bg-[var(--app-fg)]',
            isPulsing: true
        }
    }

    if (!active) {
        return {
            text: t('misc.offline'),
            color: 'text-[var(--app-hint)]',
            dotColor: 'bg-[var(--p-grey-3)]',
            isPulsing: false
        }
    }

    if (hasPermissions) {
        return {
            text: t('misc.permissionRequired'),
            color: 'text-[var(--app-accent)]',
            dotColor: 'bg-[var(--app-accent)]',
            isPulsing: true
        }
    }

    if (thinking) {
        const vibingMessage = VIBING_MESSAGES[Math.floor(Math.random() * VIBING_MESSAGES.length)].toLowerCase() + '…'
        return {
            text: vibingMessage,
            color: 'text-[var(--app-fg)]',
            dotColor: 'bg-[var(--app-fg)]',
            isPulsing: true,
            filler: true
        }
    }

    if (backgroundAgentCount > 0) {
        return {
            text: `${backgroundAgentCount} background agent${backgroundAgentCount > 1 ? 's' : ''} running`,
            color: 'text-[var(--app-fg)]',
            dotColor: 'bg-[var(--app-fg)]',
            isPulsing: true
        }
    }

    // A process the agent left up (a dev server, a watcher) is not the agent
    // working: the turn is over, so this reads as online, just with a note.
    const processCount = backgroundTaskCount - backgroundAgentCount
    if (processCount > 0) {
        return {
            text: `${t('misc.online')} · ${processCount} background process${processCount > 1 ? 'es' : ''}`,
            color: 'text-[var(--app-fg)]',
            dotColor: 'bg-[var(--app-fg)]',
            isPulsing: false
        }
    }

    return {
        text: t('misc.online'),
        color: 'text-[var(--app-fg)]',
        dotColor: 'bg-[var(--app-fg)]',
        isPulsing: false
    }
}

export function getContextWarning(contextSize: number, maxContextSize: number): { color: string } {
    const percentageUsed = (contextSize / maxContextSize) * 100

    if (percentageUsed >= CONTEXT_DANGER_THRESHOLD_PERCENT) {
        return { color: 'text-red-500' }
    } else if (percentageUsed >= CONTEXT_WARNING_THRESHOLD_PERCENT) {
        return { color: 'text-amber-500' }
    } else {
        return { color: 'text-[var(--app-hint)]' }
    }
}

function formatTokenCount(value: number): string {
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
    if (value >= 1_000) return `${Math.round(value / 1_000)}k`
    return String(value)
}

function getContextPercentages(contextSize: number, maxContextSize: number): {
    usedPercentage: number
    remainingPercentage: number
} {
    const usedPercentage = Math.min(100, Math.max(0, Math.round((contextSize / maxContextSize) * 100)))
    return { usedPercentage, remainingPercentage: 100 - usedPercentage }
}

export function formatContextUsageLabel(contextSize: number, maxContextSize: number | null | undefined): string {
    if (!maxContextSize) return `${formatTokenCount(contextSize)} used`
    const { usedPercentage } = getContextPercentages(contextSize, maxContextSize)
    return `${usedPercentage}% · ${formatTokenCount(contextSize)} / ${formatTokenCount(maxContextSize)}`
}

export function formatCompactContextUsageLabel(contextSize: number, maxContextSize: number | null | undefined): string {
    if (!maxContextSize) return `ctx ${formatTokenCount(contextSize)}`
    const { remainingPercentage } = getContextPercentages(contextSize, maxContextSize)
    return `ctx ${formatTokenCount(maxContextSize)} (${remainingPercentage}% left)`
}

export function getContextUsageDetails(
    contextSize: number,
    maxContextSize: number | null | undefined,
    contextCacheRead: number | null | undefined
): {
    cacheRead: string | null
    used: string
    usedPercentage: number | null
    remaining: string | null
    remainingPercentage: number | null
} {
    if (!maxContextSize) {
        return {
            cacheRead: contextCacheRead && contextCacheRead > 0 ? formatTokenCount(contextCacheRead) : null,
            used: formatTokenCount(contextSize),
            usedPercentage: null,
            remaining: null,
            remainingPercentage: null
        }
    }

    const { usedPercentage, remainingPercentage } = getContextPercentages(contextSize, maxContextSize)
    return {
        cacheRead: contextCacheRead && contextCacheRead > 0 ? formatTokenCount(contextCacheRead) : null,
        used: formatTokenCount(contextSize),
        usedPercentage,
        remaining: formatTokenCount(Math.max(0, maxContextSize - contextSize)),
        remainingPercentage
    }
}

export function shouldShowCodexFastBadge(
    agentFlavor: string | null | undefined,
    serviceTier: string | null | undefined
): boolean {
    return agentFlavor === 'codex' && isFastServiceTier(serviceTier)
}

export function StatusBar(props: {
    active: boolean
    thinking: boolean
    /** Enables the live turn timer and progress while `thinking`. */
    sessionId?: string
    /** Hub clock; null when the hub did not see the turn start. */
    activeTurnStartedAt?: number | null
    /** A stopped session is starting again for a sent message. */
    resuming?: boolean
    agentState: AgentState | null | undefined
    backgroundTaskCount?: number
    backgroundAgentCount?: number
    contextSize?: number
    contextCacheRead?: number
    contextWindow?: number | null
    /**
     * Model to use for the context-window fallback heuristic when
     * contextWindow is absent. Falls back to `model`. Callers pass the
     * usage-bearing message's own model here so local Claude sessions (whose
     * session.model is often null) still resolve a plausible window.
     */
    contextModel?: string | null
    model?: string | null
    modelReasoningEffort?: string | null
    effort?: string | null
    serviceTier?: string | null
    permissionMode?: PermissionMode
    collaborationMode?: CodexCollaborationMode
    copilotAgentMode?: import('@hapi/protocol').CopilotAgentMode
    agentFlavor?: string | null
    voiceStatus?: ConversationStatus
}) {
    const { t } = useTranslation()
    const backgroundAgentCount = backgroundAgentCountOf(props)
    const backgroundTaskCount = props.backgroundTaskCount ?? 0
    const processCount = Math.max(0, backgroundTaskCount - backgroundAgentCount)
    const hasPermissions = Boolean(props.agentState?.requests && Object.keys(props.agentState.requests).length > 0)
    const isCalmOnline = props.active
        && !props.thinking
        && !(props.resuming ?? false)
        && props.voiceStatus !== 'connecting'
        && !hasPermissions
        && backgroundAgentCount === 0
        && processCount === 0

    const connectionStatus = useMemo(
        () => getConnectionStatus(
            props.resuming ?? false,
            props.active,
            props.thinking,
            props.agentState,
            props.voiceStatus,
            backgroundTaskCount,
            backgroundAgentCount,
            t
        ),
        [props.resuming, props.active, props.thinking, props.agentState, props.voiceStatus, backgroundTaskCount, backgroundAgentCount, t]
    )

    const contextHeuristicModel = props.contextModel ?? props.model
    const maxContextSize = useMemo(() => {
        if (props.contextSize === undefined) return null
        return props.contextWindow ?? getContextBudgetTokens(contextHeuristicModel, props.agentFlavor)
    }, [props.contextSize, props.contextWindow, contextHeuristicModel, props.agentFlavor])

    const contextPercentUsed = useMemo(() => {
        if (props.contextSize === undefined || !maxContextSize || maxContextSize <= 0) return null
        return (props.contextSize / maxContextSize) * 100
    }, [props.contextSize, maxContextSize])

    const showContextWarning = contextPercentUsed !== null && contextPercentUsed >= CONTEXT_WARNING_THRESHOLD_PERCENT

    const contextWarning = useMemo(
        () => {
            if (!showContextWarning || props.contextSize === undefined || !maxContextSize) return null
            return getContextWarning(props.contextSize, maxContextSize)
        },
        [showContextWarning, props.contextSize, maxContextSize]
    )
    const contextUsageLabel = useMemo(() => {
        if (!showContextWarning || props.contextSize === undefined) return null
        return formatContextUsageLabel(props.contextSize, maxContextSize)
    }, [showContextWarning, props.contextSize, maxContextSize])
    const compactContextUsageLabel = useMemo(() => {
        if (!showContextWarning || props.contextSize === undefined) return null
        return formatCompactContextUsageLabel(props.contextSize, maxContextSize)
    }, [showContextWarning, props.contextSize, maxContextSize])
    const contextUsageDetails = useMemo(() => {
        if (!showContextWarning || props.contextSize === undefined) return null
        return getContextUsageDetails(props.contextSize, maxContextSize, props.contextCacheRead)
    }, [showContextWarning, props.contextSize, props.contextCacheRead, maxContextSize])
    const contextUsedPercentage = contextUsageDetails?.usedPercentage ?? null

    const permissionMode = props.permissionMode
    const displayPermissionMode = permissionMode
        && isPermissionModeAllowedForFlavor(permissionMode, props.agentFlavor)
        && getPermissionModeTone(permissionMode) === 'danger'
        ? permissionMode
        : null

    const permissionModeLabel = displayPermissionMode ? getPermissionModeLabel(displayPermissionMode) : null
    const permissionModeTone = displayPermissionMode ? getPermissionModeTone(displayPermissionMode) : null
    const permissionModeColor = permissionModeTone ? PERMISSION_TONE_CLASSES[permissionModeTone] : 'text-[var(--app-hint)]'
    const showTurnProgress = props.active && props.thinking && Boolean(props.sessionId)

    // The agent is working on its own (not waiting on a permission answer):
    // the turn line replaces the filler word and the running rule moves.
    const agentWorking = showTurnProgress && Boolean(connectionStatus.filler)
    const showConnectionStatus = !isCalmOnline

    if (!showConnectionStatus && !contextUsageLabel && !displayPermissionMode) {
        return null
    }

    return (
        <div className="relative flex min-w-0 items-baseline justify-between gap-2 px-2 pb-1">
            {agentWorking ? (
                <span aria-hidden="true" data-testid="running-rule" className="pw-running-rule pointer-events-none absolute inset-x-0 -top-1.5" />
            ) : null}
            <div className="flex min-w-0 items-baseline gap-2">
                {showConnectionStatus ? (
                    <div className="relative top-px sm:top-0.5 flex shrink-0 items-center gap-1.5">
                        <span
                            className={`h-2 w-2 rounded-full ${connectionStatus.dotColor} ${connectionStatus.isPulsing ? 'animate-pulse' : ''}`}
                        />
                        <span className={`whitespace-nowrap text-xs ${connectionStatus.color} ${agentWorking ? 'hidden' : ''}`}>
                            {connectionStatus.text}
                        </span>
                    </div>
                ) : null}
                {showTurnProgress ? (
                    <TurnProgress sessionId={props.sessionId ?? ''} turnStartedAt={props.activeTurnStartedAt ?? null} />
                ) : null}
                {contextUsageLabel ? (
                    <Popover.Root>
                        <Popover.Trigger asChild>
                            <button
                                type="button"
                                aria-label={t('misc.contextDetails')}
                                className={`shrink-0 cursor-pointer whitespace-nowrap rounded-sm bg-transparent p-0 text-[10px] leading-4 outline-none focus-visible:ring-1 focus-visible:ring-[var(--app-link)] ${contextWarning?.color ?? 'text-[var(--app-hint)]'}`}
                            >
                                <span className="sm:hidden">{compactContextUsageLabel}</span>
                                <span className="hidden items-center gap-2 sm:inline-flex">
                                    {contextUsedPercentage !== null ? (
                                        <span
                                            aria-hidden="true"
                                            className="h-1 w-12 shrink-0 overflow-hidden rounded-full bg-[var(--app-link-muted)]"
                                        >
                                            <span
                                                className="block h-full rounded-full bg-current"
                                                style={{ width: `${contextUsedPercentage}%` }}
                                            />
                                        </span>
                                    ) : null}
                                    <span>{contextUsageLabel}</span>
                                </span>
                            </button>
                        </Popover.Trigger>
                        <Popover.Portal>
                            <Popover.Content
                                side="top"
                                align="start"
                                sideOffset={6}
                                collisionPadding={8}
                                className="z-50 rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 shadow-lg"
                            >
                                <div className="flex max-w-[min(22rem,calc(100vw-1rem))] flex-col gap-1 text-xs leading-tight text-[var(--app-fg)]">
                                    {contextUsageDetails?.cacheRead ? (
                                        <span className="break-words">
                                            {t('misc.contextCache', { value: contextUsageDetails.cacheRead })}
                                        </span>
                                    ) : null}
                                    <span className="break-words">
                                        {contextUsageDetails?.usedPercentage === null
                                            ? t('misc.contextUsedTokens', { value: contextUsageDetails.used })
                                            : t('misc.contextUsed', {
                                                value: contextUsageDetails?.used ?? '',
                                                percent: contextUsageDetails?.usedPercentage ?? 0
                                            })}
                                    </span>
                                    {contextUsageDetails?.remaining && contextUsageDetails.remainingPercentage !== null ? (
                                        <span className="break-words">
                                            {t('misc.contextRemaining', {
                                                value: contextUsageDetails.remaining,
                                                percent: contextUsageDetails.remainingPercentage
                                            })}
                                        </span>
                                    ) : null}
                                </div>
                            </Popover.Content>
                        </Popover.Portal>
                    </Popover.Root>
                ) : null}
            </div>

            {displayPermissionMode ? (
                <div className="flex min-w-0 shrink-0 items-baseline gap-2">
                    <span className={`whitespace-nowrap text-xs font-medium ${permissionModeColor}`}>
                        {permissionModeLabel}
                    </span>
                </div>
            ) : null}
        </div>
    )
}
