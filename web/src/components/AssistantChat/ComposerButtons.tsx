import { ComposerPrimitive } from '@assistant-ui/react'
import type { ConversationStatus } from '@/realtime/types'
import { useTranslation } from '@/lib/use-translation'
import { ScheduleIcon } from '@/components/icons'
import { ScheduleTimePicker } from './ScheduleTimePicker'
import type { PendingSchedule } from './ScheduleTimePicker'
import {
    Children,
    isValidElement,
    useCallback,
    useEffect,
    useId,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type ReactElement,
    type ReactNode,
    type Ref,
} from 'react'
import { useComposerToolbarLayout, type ComposerToolbarItemId, type ComposerToolbarLayout } from '@/hooks/useComposerToolbarLayout'
import type { ComposerSendIntent } from '@/lib/messageDelivery'

const CONTEXTUAL_EMERGE_ORDER: readonly ComposerToolbarItemId[] = [
    'terminal',
    'scratchlist',
    'schedule',
    'switch',
    'voiceMic',
    'abort',
]

function resolveAdaptiveComposerLayout(
    layout: ComposerToolbarLayout,
    emerged: ReadonlySet<ComposerToolbarItemId>,
): ComposerToolbarLayout {
    const extra = CONTEXTUAL_EMERGE_ORDER.filter(
        (item) => layout.hidden.includes(item) && emerged.has(item),
    )
    if (extra.length === 0) return layout
    const extraSet = new Set(extra)
    return {
        ...layout,
        left: [...layout.left, ...extra],
        hidden: layout.hidden.filter((item) => !extraSet.has(item)),
    }
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
    if (!ref) return
    if (typeof ref === 'function') {
        ref(value)
    } else {
        (ref as { current: T | null }).current = value
    }
}

function MoreToolsIcon() {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="currentColor"
        >
            <circle cx="5" cy="12" r="1.75" />
            <circle cx="12" cy="12" r="1.75" />
            <circle cx="19" cy="12" r="1.75" />
        </svg>
    )
}

function ToolbarItemSlot(props: { item: ComposerToolbarItemId; children: ReactNode }) {
    return <>{props.children}</>
}

function OrderedToolbarItems(props: {
    layout: ComposerToolbarLayout
    trailingLeft?: ReactNode
    children: ReactNode
}) {
    const slots = Children.toArray(props.children).filter(
        (child): child is ReactElement<{ item: ComposerToolbarItemId; children: ReactNode }> => isValidElement(child),
    )
    const slotsByItem = new Map(slots.map((slot) => [slot.props.item, slot]))
    const renderItems = (items: ComposerToolbarItemId[]) => items.map((item) => {
        const slot = slotsByItem.get(item)
        if (!slot || slot.props.children == null) return null
        return <div key={item} className="shrink-0">{slot}</div>
    })

    if (props.layout.mode === 'split') {
        return (
            <>
                {renderItems(props.layout.left)}
                {props.trailingLeft}
                <span className="flex-1" aria-hidden="true" />
                {renderItems(props.layout.right)}
            </>
        )
    }
    return (
        <>
            {renderItems([...props.layout.left, ...props.layout.right])}
            {props.trailingLeft}
        </>
    )
}

export function getComposerToolbarJustifyContent(
    mode: ComposerToolbarLayout['mode'],
): 'safe center' | 'safe end' | 'flex-start' {
    return mode === 'center'
        ? 'safe center'
        : mode === 'right'
            ? 'safe end'
            : 'flex-start'
}

function VoiceAssistantIcon() {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            {/* 三条声波线，代表语音助手的输出 */}
            <path d="M12 6v12" />
            <path d="M8 9v6" />
            <path d="M16 9v6" />
            <path d="M4 11v2" />
            <path d="M20 11v2" />
        </svg>
    )
}

function SpeakerIcon(props: { muted?: boolean }) {
    if (props.muted) {
        // Speaker with X (muted)
        return (
            <svg
                xmlns="http://www.w3.org/2000/svg"
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
            >
                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                <line x1="22" y1="9" x2="16" y2="15" />
                <line x1="16" y1="9" x2="22" y2="15" />
            </svg>
        )
    }

    // Speaker with sound waves
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
            <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
            <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
        </svg>
    )
}

function SettingsIcon() {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
    )
}

function SwitchToRemoteIcon() {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <rect x="5" y="2" width="14" height="20" rx="2" ry="2" />
            <line x1="12" y1="18" x2="12.01" y2="18" />
        </svg>
    )
}

function TerminalIcon() {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <rect x="3" y="4" width="18" height="16" rx="2" ry="2" />
            <polyline points="7 9 10 12 7 15" />
            <line x1="12" y1="15" x2="17" y2="15" />
        </svg>
    )
}

export function AttachmentIcon() {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <path d="M21.44 11.05l-8.49 8.49a5.5 5.5 0 0 1-7.78-7.78l8.49-8.49a3.5 3.5 0 0 1 4.95 4.95l-8.49 8.49a1.5 1.5 0 0 1-2.12-2.12l7.78-7.78" />
        </svg>
    )
}

function ComposerExpandIcon(props: { expanded: boolean }) {
    return props.expanded ? (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <path d="M8 3v5H3" />
            <path d="m3 3 5 5" />
            <path d="M16 3v5h5" />
            <path d="m21 3-5 5" />
            <path d="M8 21v-5H3" />
            <path d="m3 21 5-5" />
            <path d="M16 21v-5h5" />
            <path d="m21 21-5-5" />
        </svg>
    ) : (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <path d="M8 3H3v5" />
            <path d="m3 3 5 5" />
            <path d="M16 3h5v5" />
            <path d="m21 3-5 5" />
            <path d="M8 21H3v-5" />
            <path d="m3 21 5-5" />
            <path d="M16 21h5v-5" />
            <path d="m21 21-5-5" />
        </svg>
    )
}

export function ComposerExpandButton(props: {
    expanded: boolean
    onToggle: () => void
}) {
    const { t } = useTranslation()
    const label = props.expanded ? t('composer.collapse') : t('composer.expand')

    return (
        <button
            type="button"
            aria-label={label}
            title={label}
            aria-pressed={props.expanded}
            className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
                props.expanded
                    ? 'bg-[var(--app-secondary-bg)] text-[var(--app-link)]'
                    : 'text-[var(--app-fg)]/60 hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
            }`}
            onClick={props.onToggle}
        >
            <ComposerExpandIcon expanded={props.expanded} />
        </button>
    )
}

function AbortIcon(props: { spinning: boolean }) {
    if (props.spinning) {
        return (
            <svg
                className="animate-spin"
                xmlns="http://www.w3.org/2000/svg"
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
            >
                <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
                <path d="M12 2a10 10 0 0 1 10 10" strokeOpacity="0.75" />
            </svg>
        )
    }

    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 16 16"
            fill="currentColor"
        >
            <path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Zm4-2.5a.5.5 0 0 1 .5-.5h4a.5.5 0 0 1 .5.5v4a.5.5 0 0 1-.5.5h-4a.5.5 0 0 1-.5-.5v-4Z" />
        </svg>
    )
}

function SendIcon() {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <line x1="12" y1="19" x2="12" y2="5" />
            <polyline points="5 12 12 5 19 12" />
        </svg>
    )
}

function ScratchlistToggleIcon() {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <g transform="translate(0.5 -0.5)">
                <path d="M3.5 2.5h6L12.5 5.5v8a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" />
                <path d="M9.5 2.5v3h3M5 8.5h6M5 11h4" />
            </g>
        </svg>
    )
}

export function ComposerToolbarItemPreview(props: { item: ComposerToolbarItemId; label: string }) {
    const icon = (() => {
        switch (props.item) {
            case 'attachment': return <AttachmentIcon />
            case 'settings': return <SettingsIcon />
            case 'expand': return <ComposerExpandIcon expanded={false} />
            case 'terminal': return <TerminalIcon />
            case 'abort': return <AbortIcon spinning={false} />
            case 'switch': return <SwitchToRemoteIcon />
            case 'voiceMic': return <SpeakerIcon />
            case 'scratchlist': return <ScratchlistToggleIcon />
            case 'schedule': return <ScheduleIcon className="h-[18px] w-[18px]" />
        }
    })()
    return (
        <span
            className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-fg)]/60"
            aria-hidden="true"
        >
            {icon}
        </span>
    )
}

export function ComposerSendButtonPreview() {
    return <span className="flex h-10 w-10 items-center justify-center rounded-full bg-black text-white dark:bg-white dark:text-black" aria-hidden="true"><SendIcon /></span>
}

/**
 * ScratchlistToggleButton — composer affordance for toggling scratchlist mode.
 * Displays an entry counter badge only when entries exist (>0).
 */
function ScratchlistToggleButton(props: {
    scratchlistMode: boolean
    scratchlistCount: number
    onScratchlistToggle: () => void
    controlsDisabled?: boolean
}) {
    const { t } = useTranslation()
    const showCounter = props.scratchlistCount > 0

    return (
        <button
            type="button"
            aria-label={t('scratchlist.toggleAriaLabel')}
            title={t('scratchlist.toggleTooltip')}
            aria-pressed={props.scratchlistMode ? true : false}
            disabled={props.controlsDisabled}
            onClick={props.onScratchlistToggle}
            className={`relative flex h-8 w-8 items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                props.scratchlistMode
                    ? 'bg-[var(--app-accent)] text-white hover:bg-[var(--app-accent-strong)]'
                    : 'text-[var(--app-fg)]/60 hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
            }`}
        >
            <ScratchlistToggleIcon />
            {showCounter ? (
                <span
                    aria-hidden="true"
                    className="absolute -top-0.5 -right-0.5 min-w-[12px] h-3 px-[3px] flex items-center justify-center rounded-full bg-[var(--app-accent)] text-white text-[9px] font-semibold leading-none tabular-nums"
                >
                    {props.scratchlistCount > 99 ? '99+' : props.scratchlistCount}
                </span>
            ) : null}
        </button>
    )
}

function StopIcon() {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="currentColor"
        >
            <rect x="6" y="6" width="12" height="12" rx="2" />
        </svg>
    )
}

function LoadingIcon() {
    return (
        <svg
            className="animate-spin"
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
        >
            <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
            <path d="M12 2a10 10 0 0 1 10 10" strokeOpacity="0.75" />
        </svg>
    )
}

export function UnifiedButton(props: {
    canSend: boolean
    voiceStatus: ConversationStatus
    voiceEnabled: boolean
    controlsDisabled: boolean
    onSend: (intent?: ComposerSendIntent) => void
    onVoiceToggle: () => void
    voiceLabel?: string
    /**
     * When true, the send button repaints red and the aria-label
     * announces "Send to scratchlist" instead of "Send message". The
     * actual routing happens in SessionChat's wrapped onSend - the
     * button itself is content-agnostic.
     *
     * Caller MUST compute this from the actual routing decision (mode
     * AND no-pending-schedule). Attachments in scratchlist mode still
     * route to scratchlist. If the toggle is on but a pending schedule
     * would fall back to chat, the button must look like a normal chat send.
     */
    routesToScratchlist?: boolean
}) {
    const { t } = useTranslation()

    const isConnecting = props.voiceStatus === 'connecting'
    const isConnected = props.voiceStatus === 'connected'
    const isVoiceActive = isConnecting || isConnected
    const hasText = props.canSend
    const routesToScratchlist = props.routesToScratchlist ?? false

    const handleClick = () => {
        if (isVoiceActive) {
            props.onVoiceToggle() // Stop voice
        } else if (hasText) {
            props.onSend('default') // Send message (or scratchlist add — wrapper decides)
        } else if (props.voiceEnabled && !routesToScratchlist) {
            props.onVoiceToggle() // Start voice (suppressed in scratchlist mode)
        }
    }

    let icon: React.ReactNode
    let className: string
    let ariaLabel: string

    if (isConnecting) {
        icon = <LoadingIcon />
        className = 'bg-[var(--app-button)] text-[var(--app-button-text)]'
        ariaLabel = t('voice.connecting')
    } else if (isConnected) {
        icon = <StopIcon />
        className = 'bg-[var(--app-button)] text-[var(--app-button-text)]'
        ariaLabel = t('composer.stop')
    } else if (routesToScratchlist) {
        // Red send button - the scratchlist toggle's colour.
        // Single visual signal carries the "this goes to the scratchlist"
        // contract; without it, the modal state is invisible to the user.
        icon = <SendIcon />
        className = 'bg-[var(--app-accent)] text-white hover:bg-[var(--app-accent-strong)]'
        ariaLabel = t('scratchlist.sendToScratchlist')
    } else if (hasText) {
        icon = <SendIcon />
        className = 'bg-[var(--app-button)] text-[var(--app-button-text)]'
        ariaLabel = t('composer.send')
    } else if (props.voiceEnabled) {
        icon = <VoiceAssistantIcon />
        className = 'bg-[var(--app-button)] text-[var(--app-button-text)]'
        ariaLabel = props.voiceLabel ?? t('composer.voice')
    } else {
        icon = <SendIcon />
        className = 'bg-[var(--app-subtle-bg)] text-[var(--app-hint)]'
        ariaLabel = t('composer.send')
    }

    // When the submission routes to scratchlist the send button is the
    // only path that does anything useful, so it must be enabled whenever
    // there is text - we deliberately do NOT fall back to voice-toggle-on-
    // empty-text. (When attachments / schedule force a chat fallback the
    // normal chat-send disable rules apply.)
    const isDisabled = props.controlsDisabled || (
        routesToScratchlist
            ? !hasText
            : !hasText && !props.voiceEnabled && !isVoiceActive
    )

    return (
        <button
            type="button"
            onClick={handleClick}
            disabled={isDisabled}
            aria-label={ariaLabel}
            title={ariaLabel}
            className={`ml-1 flex h-8 w-8 items-center justify-center rounded-full transition-[background-color,color,opacity] duration-300 disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
        >
            {icon}
        </button>
    )
}

export function DictationButton(props: {
    enabled: boolean
    canSend: boolean
    voiceEnabled: boolean
    voiceStatus: ConversationStatus
    controlsDisabled: boolean
    onVoiceToggle: () => void
}) {
    const { t } = useTranslation()
    if (
        !props.enabled
        || !props.canSend
        || !props.voiceEnabled
        || props.voiceStatus === 'connecting'
        || props.voiceStatus === 'connected'
    ) return null

    return (
        <button
            type="button"
            onClick={props.onVoiceToggle}
            disabled={props.controlsDisabled}
            aria-label={t('composer.dictate')}
            title={t('composer.dictate')}
            className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-fg)]/60 transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] disabled:cursor-not-allowed disabled:opacity-50"
        >
            <VoiceAssistantIcon />
        </button>
    )
}

export function ComposerButtons(props: {
    /** Drop the attach button where sends cannot carry files. */
    hideAttachment?: boolean
    canSend: boolean
    controlsDisabled: boolean
    showSettingsButton: boolean
    settingsOpen?: boolean
    settingsButtonRef?: Ref<HTMLButtonElement>
    settingsDisabled?: boolean
    onSettingsToggle: () => void
    expanded: boolean
    onExpandedToggle: () => void
    showTerminalButton: boolean
    terminalDisabled: boolean
    terminalLabel: string
    terminalActive?: boolean
    onTerminal: () => void
    showAbortButton: boolean
    abortDisabled: boolean
    isAborting: boolean
    onAbort: () => void
    showSwitchButton: boolean
    switchDisabled: boolean
    isSwitching: boolean
    onSwitch: () => void
    voiceEnabled: boolean
    dictationEnabled?: boolean
    voiceStatus: ConversationStatus
    voiceMicMuted?: boolean
    onVoiceToggle: () => void
    onVoiceMicToggle?: () => void
    onSend: (intent?: ComposerSendIntent) => void
    pendingSchedule?: PendingSchedule | null
    onSchedule?: (pending: PendingSchedule) => void
    onClearSchedule?: () => void
    // The backend rejects scheduled-send + attachment combinations (the per-CLI
    // upload directory is torn down before a mature emit could read the files).
    // The composer must surface that constraint at UI time so the user never
    // builds a submission the hub will reject — see hub/web/routes/messages.ts.
    hasAttachments?: boolean
    // Scratchlist drawer toggle. When `onScratchlistToggle` is provided, a
    // notepad icon appears next to the schedule-send icon. Click toggles
    // composer-send-routing between chat and scratchlist; SessionChat owns
    // the actual routing decision via its wrapped onSend.
    scratchlistMode?: boolean
    scratchlistCount?: number
    onScratchlistToggle?: () => void
}) {
    const { t } = useTranslation()
    const { layout } = useComposerToolbarLayout()
    const isVoiceConnected = props.voiceStatus === 'connected'
    const [showSchedulePicker, setShowSchedulePicker] = useState(false)
    const [moreToolsOpen, setMoreToolsOpen] = useState(false)
    const [moreToolsPosition, setMoreToolsPosition] = useState<{ top: number; left: number } | null>(null)
    const scheduleButtonRef = useRef<HTMLButtonElement>(null)
    const moreToolsButtonRef = useRef<HTMLButtonElement>(null)
    const moreToolsMenuRef = useRef<HTMLDivElement>(null)
    const activeScheduleAnchorRef = useRef<HTMLButtonElement | null>(null)
    const moreToolsMenuId = useId()

    const hasSchedule = props.pendingSchedule != null
    const hasAttachments = props.hasAttachments ?? false
    const scratchlistCount = props.scratchlistCount ?? 0

    const emergedItems = useMemo(() => {
        const next = new Set<ComposerToolbarItemId>()
        if (props.showAbortButton && (!props.abortDisabled || props.isAborting)) {
            next.add('abort')
        }
        if (props.showSwitchButton && !props.switchDisabled) {
            next.add('switch')
        }
        if (isVoiceConnected && Boolean(props.onVoiceMicToggle)) {
            next.add('voiceMic')
        }
        if (Boolean(props.onScratchlistToggle) && (Boolean(props.scratchlistMode) || scratchlistCount > 0)) {
            next.add('scratchlist')
        }
        if (Boolean(props.onSchedule) && hasSchedule) {
            next.add('schedule')
        }
        if (props.showTerminalButton && Boolean(props.terminalActive)) {
            next.add('terminal')
        }
        return next
    }, [
        props.showAbortButton,
        props.abortDisabled,
        props.isAborting,
        props.showSwitchButton,
        props.switchDisabled,
        isVoiceConnected,
        props.onVoiceMicToggle,
        props.onScratchlistToggle,
        props.scratchlistMode,
        scratchlistCount,
        props.onSchedule,
        hasSchedule,
        props.showTerminalButton,
        props.terminalActive,
    ])

    const effectiveLayout = useMemo(
        () => resolveAdaptiveComposerLayout(layout, emergedItems),
        [layout, emergedItems],
    )
    const visibleItems = useMemo(
        () => new Set<ComposerToolbarItemId>([...effectiveLayout.left, ...effectiveLayout.right]),
        [effectiveLayout],
    )

    const overflowMenuItems = useMemo(() => {
        const items: Array<{
            id: ComposerToolbarItemId
            label: string
            icon: ReactNode
            disabled: boolean
            onSelect: () => void
        }> = []

        if (!visibleItems.has('settings') && props.showSettingsButton) {
            items.push({
                id: 'settings',
                label: t('composer.tools.settings'),
                icon: <SettingsIcon />,
                disabled: Boolean(props.settingsDisabled ?? props.controlsDisabled),
                onSelect: () => {
                    setMoreToolsOpen(false)
                    props.onSettingsToggle()
                },
            })
        }

        if (!visibleItems.has('expand')) {
            items.push({
                id: 'expand',
                label: props.expanded ? t('composer.collapse') : t('composer.expand'),
                icon: <ComposerExpandIcon expanded={props.expanded} />,
                disabled: false,
                onSelect: () => {
                    setMoreToolsOpen(false)
                    props.onExpandedToggle()
                },
            })
        }

        if (!visibleItems.has('terminal') && props.showTerminalButton) {
            items.push({
                id: 'terminal',
                label: props.terminalLabel,
                icon: <TerminalIcon />,
                disabled: props.terminalDisabled,
                onSelect: () => {
                    setMoreToolsOpen(false)
                    props.onTerminal()
                },
            })
        }

        if (!visibleItems.has('scratchlist') && props.onScratchlistToggle) {
            items.push({
                id: 'scratchlist',
                label: t('scratchlist.title'),
                icon: <ScratchlistToggleIcon />,
                disabled: props.controlsDisabled,
                onSelect: () => {
                    setMoreToolsOpen(false)
                    props.onScratchlistToggle?.()
                },
            })
        }

        if (!visibleItems.has('schedule') && props.onSchedule) {
            items.push({
                id: 'schedule',
                label: t('composer.scheduleSend'),
                icon: <ScheduleIcon className="h-[18px] w-[18px]" />,
                disabled: props.controlsDisabled || hasAttachments,
                onSelect: () => {
                    setMoreToolsOpen(false)
                    if (hasSchedule && props.onClearSchedule) {
                        props.onClearSchedule()
                    } else {
                        activeScheduleAnchorRef.current = moreToolsButtonRef.current
                        setShowSchedulePicker(true)
                    }
                },
            })
        }

        if (!visibleItems.has('switch') && props.showSwitchButton) {
            items.push({
                id: 'switch',
                label: t('composer.switchRemote'),
                icon: <SwitchToRemoteIcon />,
                disabled: props.switchDisabled,
                onSelect: () => {
                    setMoreToolsOpen(false)
                    props.onSwitch()
                },
            })
        }

        return items
    }, [
        visibleItems,
        props.showSettingsButton,
        props.settingsDisabled,
        props.controlsDisabled,
        props.onSettingsToggle,
        props.expanded,
        props.onExpandedToggle,
        props.showTerminalButton,
        props.terminalLabel,
        props.terminalDisabled,
        props.onTerminal,
        props.onScratchlistToggle,
        props.onSchedule,
        hasAttachments,
        hasSchedule,
        props.onClearSchedule,
        props.showSwitchButton,
        props.switchDisabled,
        props.onSwitch,
        t,
    ])

    const showAttachmentInMoreTools = !visibleItems.has('attachment') && !props.hideAttachment
    const hasMoreTools = overflowMenuItems.length > 0 || showAttachmentInMoreTools
    const settingsInMoreTools = !visibleItems.has('settings') && props.showSettingsButton

    const setMoreToolsButtonRef = useCallback((node: HTMLButtonElement | null) => {
        moreToolsButtonRef.current = node
        if (settingsInMoreTools) {
            assignRef(props.settingsButtonRef, node)
        }
    }, [props.settingsButtonRef, settingsInMoreTools])

    useLayoutEffect(() => {
        if (settingsInMoreTools) {
            assignRef(props.settingsButtonRef, moreToolsButtonRef.current)
        }
    }, [props.settingsButtonRef, settingsInMoreTools, hasMoreTools])

    useEffect(() => {
        if (!hasMoreTools && moreToolsOpen) {
            setMoreToolsOpen(false)
        }
    }, [hasMoreTools, moreToolsOpen])

    const updateMoreToolsPosition = useCallback(() => {
        const buttonEl = moreToolsButtonRef.current
        const menuEl = moreToolsMenuRef.current
        if (!buttonEl || !menuEl) return
        const anchorRect = buttonEl.getBoundingClientRect()
        const menuRect = menuEl.getBoundingClientRect()
        const viewportWidth = window.innerWidth
        const viewportHeight = window.innerHeight
        const padding = 8
        const gap = 8
        const menuWidth = menuRect.width || 220
        const menuHeight = menuRect.height || 180

        const spaceAbove = anchorRect.top - gap - padding
        const spaceBelow = viewportHeight - anchorRect.bottom - gap - padding
        const openAbove = spaceAbove >= menuHeight || spaceAbove >= spaceBelow
        const rawTop = openAbove
            ? anchorRect.top - menuHeight - gap
            : anchorRect.bottom + gap
        const top = Math.min(Math.max(rawTop, padding), Math.max(padding, viewportHeight - menuHeight - padding))
        const left = Math.min(Math.max(anchorRect.left, padding), Math.max(padding, viewportWidth - menuWidth - padding))
        setMoreToolsPosition({ top, left })
    }, [])

    useLayoutEffect(() => {
        if (!moreToolsOpen) {
            setMoreToolsPosition(null)
            return
        }
        updateMoreToolsPosition()
    }, [moreToolsOpen, overflowMenuItems.length, showAttachmentInMoreTools, updateMoreToolsPosition])

    useEffect(() => {
        if (!moreToolsOpen) return

        const handlePointerDown = (event: PointerEvent) => {
            const target = event.target as Node
            if (moreToolsMenuRef.current?.contains(target)) return
            if (moreToolsButtonRef.current?.contains(target)) return
            setMoreToolsOpen(false)
        }

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            setMoreToolsOpen(false)
        }

        document.addEventListener('pointerdown', handlePointerDown, true)
        document.addEventListener('keydown', handleKeyDown, true)
        window.addEventListener('resize', updateMoreToolsPosition)
        window.addEventListener('scroll', updateMoreToolsPosition, true)
        return () => {
            document.removeEventListener('pointerdown', handlePointerDown, true)
            document.removeEventListener('keydown', handleKeyDown, true)
            window.removeEventListener('resize', updateMoreToolsPosition)
            window.removeEventListener('scroll', updateMoreToolsPosition, true)
        }
    }, [moreToolsOpen, updateMoreToolsPosition])

    const toolbarJustifyContent = getComposerToolbarJustifyContent(layout.mode)

    const moreToolsButton = hasMoreTools ? (
        <div className="shrink-0">
            <button
                ref={setMoreToolsButtonRef}
                type="button"
                data-testid="composer-more-tools-button"
                aria-label={t('composer.moreTools')}
                title={t('composer.moreTools')}
                aria-haspopup="menu"
                aria-expanded={moreToolsOpen || (settingsInMoreTools && Boolean(props.settingsOpen))}
                aria-controls={moreToolsOpen ? moreToolsMenuId : undefined}
                onClick={() => {
                    if (settingsInMoreTools && props.settingsOpen) {
                        props.onSettingsToggle()
                        return
                    }
                    if (showSchedulePicker) setShowSchedulePicker(false)
                    setMoreToolsOpen((open) => !open)
                }}
                className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
                    moreToolsOpen || (settingsInMoreTools && props.settingsOpen)
                        ? 'bg-[var(--app-secondary-bg)] text-[var(--app-fg)]'
                        : 'text-[var(--app-fg)]/60 hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
                }`}
            >
                <MoreToolsIcon />
            </button>
        </div>
    ) : null

    const abortActive = !props.abortDisabled || props.isAborting

    return (
        <div className="flex shrink-0 items-center gap-1 px-2 pb-2">
            <div
                data-testid="composer-toolbar-items"
                className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                style={{ justifyContent: toolbarJustifyContent }}
            >
                <OrderedToolbarItems layout={effectiveLayout} trailingLeft={moreToolsButton}>
                {props.hideAttachment ? null : <ToolbarItemSlot item="attachment">
                <ComposerPrimitive.AddAttachment
                    aria-label={t('composer.attach')}
                    title={t('composer.attach')}
                    disabled={props.controlsDisabled || hasSchedule}
                    className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-fg)]/60 transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                    <AttachmentIcon />
                </ComposerPrimitive.AddAttachment>
                </ToolbarItemSlot>}

                <ToolbarItemSlot item="settings">
                {props.showSettingsButton ? (
                    <button
                        ref={props.settingsButtonRef}
                        type="button"
                        aria-label={t('composer.settings')}
                        title={t('composer.settings')}
                        className="settings-button flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-fg)]/60 transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                        onClick={props.onSettingsToggle}
                        disabled={props.settingsDisabled ?? props.controlsDisabled}
                    >
                        <SettingsIcon />
                    </button>
                ) : null}
                </ToolbarItemSlot>

                <ToolbarItemSlot item="expand">
                <ComposerExpandButton
                    expanded={props.expanded}
                    onToggle={props.onExpandedToggle}
                />
                </ToolbarItemSlot>

                <ToolbarItemSlot item="terminal">
                {props.showTerminalButton ? (
                    <button
                        type="button"
                        aria-label={props.terminalLabel}
                        title={props.terminalLabel}
                        aria-pressed={props.terminalActive}
                        className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                            props.terminalActive
                                ? 'bg-[var(--app-secondary-bg)] text-[var(--app-link)]'
                                : 'text-[var(--app-fg)]/60 hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
                        }`}
                        onClick={props.onTerminal}
                        disabled={props.terminalDisabled}
                    >
                        <TerminalIcon />
                    </button>
                ) : null}
                </ToolbarItemSlot>

                <ToolbarItemSlot item="abort">
                {props.showAbortButton ? (
                    <button
                        type="button"
                        aria-label={t('composer.abort')}
                        title={t('composer.abort')}
                        disabled={props.abortDisabled}
                        className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                            abortActive
                                ? 'bg-[var(--app-accent-soft)] text-[var(--app-accent)] hover:bg-[var(--app-accent)] hover:text-white'
                                : 'text-[var(--app-fg)]/60 hover:bg-[var(--app-subtle-bg)] hover:text-red-500'
                        }`}
                        onClick={props.onAbort}
                    >
                        <AbortIcon spinning={props.isAborting} />
                    </button>
                ) : null}
                </ToolbarItemSlot>

                <ToolbarItemSlot item="switch">
                {props.showSwitchButton ? (
                    <button
                        type="button"
                        aria-label={t('composer.switchRemote')}
                        title={t('composer.switchRemote')}
                        disabled={props.switchDisabled}
                        className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-fg)]/60 transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] disabled:cursor-not-allowed disabled:opacity-50"
                        onClick={props.onSwitch}
                    >
                        <SwitchToRemoteIcon />
                    </button>
                ) : null}
                </ToolbarItemSlot>

                <ToolbarItemSlot item="voiceMic">
                {isVoiceConnected && props.onVoiceMicToggle ? (
                    <button
                        type="button"
                        aria-label={props.voiceMicMuted ? t('voice.unmute') : t('voice.mute')}
                        title={props.voiceMicMuted ? t('voice.unmute') : t('voice.mute')}
                        className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
                            props.voiceMicMuted
                                ? 'bg-gray-200 text-gray-600 hover:bg-gray-300'
                                : 'text-[var(--app-fg)]/60 hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
                        }`}
                        onClick={props.onVoiceMicToggle}
                    >
                        <SpeakerIcon muted={props.voiceMicMuted} />
                    </button>
                ) : null}
                </ToolbarItemSlot>

                <ToolbarItemSlot item="scratchlist">
                {props.onScratchlistToggle ? (
                    <div>
                        <ScratchlistToggleButton
                            scratchlistMode={props.scratchlistMode ?? false}
                            scratchlistCount={scratchlistCount}
                            onScratchlistToggle={props.onScratchlistToggle}
                            controlsDisabled={props.controlsDisabled}
                        />
                    </div>
                ) : null}
                </ToolbarItemSlot>

                {/* Schedule button — only shown when onSchedule handler is provided */}
                <ToolbarItemSlot item="schedule">
                {props.onSchedule ? (
                    <div>
                        <button
                            ref={scheduleButtonRef}
                            type="button"
                            aria-label={t('composer.scheduleSend')}
                            title={t('composer.scheduleSend')}
                            disabled={props.controlsDisabled || hasAttachments}
                            onClick={() => {
                                if (hasSchedule && props.onClearSchedule) {
                                    props.onClearSchedule()
                                } else {
                                    activeScheduleAnchorRef.current = scheduleButtonRef.current
                                    setShowSchedulePicker((v) => !v)
                                }
                            }}
                            className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                                hasSchedule
                                    ? 'bg-[var(--app-button)] text-[var(--app-button-text)]'
                                    : 'text-[var(--app-fg)]/60 hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
                            }`}
                        >
                            <ScheduleIcon className="h-[18px] w-[18px]" />
                        </button>
                    </div>
                ) : null}
                </ToolbarItemSlot>
                </OrderedToolbarItems>
            </div>

            {moreToolsOpen && hasMoreTools ? (
                <div
                    ref={moreToolsMenuRef}
                    id={moreToolsMenuId}
                    role="menu"
                    aria-label={t('composer.moreTools')}
                    data-testid="composer-more-tools-menu"
                    style={
                        moreToolsPosition
                            ? { top: moreToolsPosition.top, left: moreToolsPosition.left }
                            : { top: 0, left: 0, visibility: 'hidden' }
                    }
                    className="fixed z-50 box-border flex max-h-[calc(100vh-16px)] w-max min-w-[11rem] max-w-[calc(100vw-16px)] flex-col overflow-y-auto border border-[var(--app-rule)] bg-[var(--app-bg)] text-[var(--app-fg)] shadow-lg animate-menu-pop"
                >
                    {showAttachmentInMoreTools ? (
                        <ComposerPrimitive.AddAttachment
                            role="menuitem"
                            disabled={props.controlsDisabled || hasSchedule}
                            onClick={() => setMoreToolsOpen(false)}
                            className="pw-row-fill flex w-full items-center gap-3 border-t border-[var(--app-border)] px-3 py-2.5 text-left text-[14px] first:border-t-0 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            <span className="shrink-0 text-[var(--app-hint)]" aria-hidden="true">
                                <AttachmentIcon />
                            </span>
                            <span>{t('composer.attach')}</span>
                        </ComposerPrimitive.AddAttachment>
                    ) : null}
                    {overflowMenuItems.map((item) => (
                        <button
                            key={item.id}
                            type="button"
                            role="menuitem"
                            disabled={item.disabled}
                            onClick={item.onSelect}
                            className="pw-row-fill flex w-full items-center gap-3 border-t border-[var(--app-border)] px-3 py-2.5 text-left text-[14px] first:border-t-0 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            <span className="shrink-0 text-[var(--app-hint)]" aria-hidden="true">
                                {item.icon}
                            </span>
                            <span>{item.label}</span>
                        </button>
                    ))}
                </div>
            ) : null}

            {showSchedulePicker && props.onSchedule ? (
                <ScheduleTimePicker
                    anchorRef={activeScheduleAnchorRef}
                    onSchedule={(pending) => {
                        props.onSchedule!(pending)
                        setShowSchedulePicker(false)
                    }}
                    onClose={() => setShowSchedulePicker(false)}
                    pendingSchedule={props.pendingSchedule}
                />
            ) : null}

            <DictationButton
                enabled={props.dictationEnabled ?? false}
                canSend={props.canSend}
                voiceEnabled={props.voiceEnabled}
                voiceStatus={props.voiceStatus}
                controlsDisabled={props.controlsDisabled}
                onVoiceToggle={props.onVoiceToggle}
            />

            <UnifiedButton
                canSend={props.canSend}
                voiceStatus={props.voiceStatus}
                voiceEnabled={props.voiceEnabled}
                controlsDisabled={props.controlsDisabled}
                onSend={props.onSend}
                onVoiceToggle={props.onVoiceToggle}
                voiceLabel={props.dictationEnabled ? t('composer.dictate') : undefined}
                /*
                 * Derived, NOT raw scratchlistMode. Mirror SessionChat's
                 * shouldRouteToScratchlist: red + "Send to scratchlist"
                 * whenever mode is on and there is no pending schedule.
                 * Attachments route to scratchlist too (hub upload adapter).
                 */
                routesToScratchlist={
                    (props.scratchlistMode ?? false)
                    && props.pendingSchedule == null
                }
            />
        </div>
    )
}
