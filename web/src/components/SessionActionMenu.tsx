import {
    useCallback,
    useEffect,
    useId,
    useLayoutEffect,
    useRef,
    useState,
    type CSSProperties
} from 'react'
import { useTranslation } from '@/lib/use-translation'
import { BugReportIcon } from '@/components/BugReport/BugReportIcon'
import { HoverTooltip } from '@/components/HoverTooltip'
import { safeCopyToClipboard } from '@/lib/clipboard'
import { buildSessionReferenceText } from '@/lib/sessionReference'
import { usePlatform } from '@/hooks/usePlatform'
import { CopyIcon } from '@/components/icons'

type SessionActionMenuProps = {
    isOpen: boolean
    onClose: () => void
    sessionId: string
    sessionTitle: string
    sessionActive: boolean
    onRename: () => void
    sessionPinned?: boolean
    sessionGlobalPinned?: boolean
    onSetPinMode?: (mode: 'none' | 'project' | 'global') => void
    onToggleOutline?: () => void
    outlineActive?: boolean
    onToggleTerminal?: () => void
    terminalActive?: boolean
    onHandOff?: () => void
    onExport?: () => void
    onReportBug?: () => void
    onMarkUnread?: () => void
    onSyncCodex?: () => void
    onSyncPi?: () => void
    onArchive: () => void
    onReopen?: () => void
    reopenDisabledReason?: string
    /** Soft-fail tip when reopen is allowed but chat-store probe could not verify. */
    reopenHint?: string
    onDelete: () => void
    anchorPoint: { x: number; y: number }
    menuId?: string
}

function EditIcon(props: { className?: string }) {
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
            className={props.className}
        >
            <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
            <path d="m15 5 4 4" />
        </svg>
    )
}

function UnreadIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            className={props.className}
        >
            <circle cx="12" cy="12" r="4" fill="currentColor" />
        </svg>
    )
}

function PinIcon(props: { className?: string; filled?: boolean }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24"
            fill={props.filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2"
            strokeLinecap="round" strokeLinejoin="round" className={props.className}>
            <path d="M12 17v5" />
            <path d="M5 17h14" />
            <path d="M7 4V2h10v2l-2 5v4l2 2H7l2-2V9Z" />
        </svg>
    )
}

function ArchiveIcon(props: { className?: string }) {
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
            className={props.className}
        >
            <rect width="20" height="5" x="2" y="3" rx="1" />
            <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
            <path d="M10 12h4" />
        </svg>
    )
}

function DownloadIcon(props: { className?: string }) {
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
            className={props.className}
        >
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" x2="12" y1="15" y2="3" />
        </svg>
    )
}

function HandOffIcon(props: { className?: string }) {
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
            className={props.className}
        >
            <path d="m17 2 4 4-4 4" />
            <path d="M3 11v-1a4 4 0 0 1 4-4h14" />
            <path d="m7 22-4-4 4-4" />
            <path d="M21 13v1a4 4 0 0 1-4 4H3" />
        </svg>
    )
}

function ReopenIcon(props: { className?: string }) {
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
            className={props.className}
        >
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
        </svg>
    )
}

function SyncIcon(props: { className?: string }) {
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
            className={props.className}
        >
            <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
            <path d="M21 3v5h-5" />
            <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
            <path d="M3 21v-5h5" />
        </svg>
    )
}

function TrashIcon(props: { className?: string }) {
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
            className={props.className}
        >
            <path d="M3 6h18" />
            <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
            <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
            <line x1="10" x2="10" y1="11" y2="17" />
            <line x1="14" x2="14" y1="11" y2="17" />
        </svg>
    )
}

function OutlineIcon(props: { className?: string }) {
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
            className={props.className}
        >
            <path d="M8 6h13" />
            <path d="M8 12h13" />
            <path d="M8 18h13" />
            <path d="M3 6h.01" />
            <path d="M3 12h.01" />
            <path d="M3 18h.01" />
        </svg>
    )
}

function TerminalIcon(props: { className?: string }) {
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
            className={props.className}
        >
            <polyline points="4 17 10 11 4 5" />
            <line x1="12" y1="19" x2="20" y2="19" />
        </svg>
    )
}

function ChevronIcon(props: { open: boolean; className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={`transition-transform duration-200 ${props.open ? 'rotate-180' : ''} ${props.className ?? ''}`}
        >
            <polyline points="6 9 12 15 18 9" />
        </svg>
    )
}

type MenuPosition = {
    top: number
    left: number
    transformOrigin: string
}

export function SessionActionMenu(props: SessionActionMenuProps) {
    const { t } = useTranslation()
    const { haptic } = usePlatform()
    const {
        isOpen,
        onClose,
        sessionId,
        sessionTitle,
        sessionActive,
        onRename,
        sessionPinned = false,
        sessionGlobalPinned = false,
        onSetPinMode,
        onToggleOutline,
        outlineActive = false,
        onToggleTerminal,
        terminalActive = false,
        onHandOff,
        onExport,
        onReportBug,
        onMarkUnread,
        onSyncCodex,
        onSyncPi,
        onArchive,
        onReopen,
        reopenDisabledReason,
        reopenHint,
        onDelete,
        anchorPoint,
        menuId
    } = props
    const menuRef = useRef<HTMLDivElement | null>(null)
    const [menuPosition, setMenuPosition] = useState<MenuPosition | null>(null)
    const [moreToolsOpen, setMoreToolsOpen] = useState(false)
    const internalId = useId()
    const resolvedMenuId = menuId ?? `session-action-menu-${internalId}`
    const headingId = `${resolvedMenuId}-heading`
    const moreToolsPanelId = `${resolvedMenuId}-more-tools`

    const handleRename = () => {
        onClose()
        onRename()
    }

    const handleCopyReference = async () => {
        onClose()
        try {
            await safeCopyToClipboard(buildSessionReferenceText(sessionTitle, sessionId))
            haptic.notification('success')
        } catch {
            haptic.notification('error')
        }
    }

    const handleSetPinMode = (mode: 'none' | 'project' | 'global') => {
        onClose()
        onSetPinMode?.(mode)
    }

    const handleToggleOutline = () => {
        onClose()
        onToggleOutline?.()
    }

    const handleToggleTerminal = () => {
        onClose()
        onToggleTerminal?.()
    }

    const handleArchive = () => {
        onClose()
        onArchive()
    }

    const handleReopen = () => {
        onClose()
        onReopen?.()
    }

    const handleReportBug = () => {
        onClose()
        onReportBug?.()
    }

    const handleHandOff = () => {
        onClose()
        onHandOff?.()
    }

    const handleExport = () => {
        onClose()
        onExport?.()
    }

    const handleMarkUnread = () => {
        onClose()
        onMarkUnread?.()
    }

    const handleSyncCodex = () => {
        onClose()
        onSyncCodex?.()
    }

    const handleSyncPi = () => {
        onClose()
        onSyncPi?.()
    }

    const handleDelete = () => {
        onClose()
        onDelete()
    }

    const updatePosition = useCallback(() => {
        const menuEl = menuRef.current
        if (!menuEl) return

        const menuRect = menuEl.getBoundingClientRect()
        const viewportWidth = window.innerWidth
        const viewportHeight = window.innerHeight
        const padding = 8
        const gap = 8

        const spaceBelow = viewportHeight - anchorPoint.y
        const spaceAbove = anchorPoint.y
        const openAbove = spaceBelow < menuRect.height + gap && spaceAbove > spaceBelow

        let top = openAbove ? anchorPoint.y - menuRect.height - gap : anchorPoint.y + gap
        // Keep the menu centered on the trigger, then clamp it only when it would leave the viewport.
        let left = anchorPoint.x - menuRect.width / 2
        const transformOrigin = openAbove ? 'bottom center' : 'top center'

        top = Math.min(Math.max(top, padding), viewportHeight - menuRect.height - padding)
        left = Math.min(Math.max(left, padding), viewportWidth - menuRect.width - padding)

        setMenuPosition({ top, left, transformOrigin })
    }, [anchorPoint])

    useLayoutEffect(() => {
        if (!isOpen) return
        updatePosition()
    }, [isOpen, moreToolsOpen, updatePosition])

    useEffect(() => {
        if (!isOpen) {
            setMenuPosition(null)
            setMoreToolsOpen(false)
            return
        }

        const handlePointerDown = (event: PointerEvent) => {
            const target = event.target as Node
            if (menuRef.current?.contains(target)) return
            onClose()
        }

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                onClose()
            }
        }

        const handleReflow = () => {
            updatePosition()
        }

        document.addEventListener('pointerdown', handlePointerDown)
        document.addEventListener('keydown', handleKeyDown)
        window.addEventListener('resize', handleReflow)
        window.addEventListener('scroll', handleReflow, true)

        return () => {
            document.removeEventListener('pointerdown', handlePointerDown)
            document.removeEventListener('keydown', handleKeyDown)
            window.removeEventListener('resize', handleReflow)
            window.removeEventListener('scroll', handleReflow, true)
        }
    }, [isOpen, onClose, updatePosition])

    useEffect(() => {
        if (!isOpen) return

        const frame = window.requestAnimationFrame(() => {
            const firstItem = menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')
            firstItem?.focus()
        })

        return () => window.cancelAnimationFrame(frame)
    }, [isOpen])

    if (!isOpen) return null

    const menuStyle: CSSProperties | undefined = menuPosition
        ? {
            top: `max(${menuPosition.top}px, calc(env(safe-area-inset-top) + 8px))`,
            left: menuPosition.left,
            transformOrigin: menuPosition.transformOrigin
        }
        : undefined

    // The left text inset includes the icon and gap; mirror it on the right so
    // the text-to-border distance is symmetric without counting the icon twice.
    const baseItemClassName =
        'pw-row-fill flex w-full items-center gap-3 border-t border-[var(--app-border)] py-2.5 pl-3 pr-[42px] text-left text-[15px] focus-visible:outline-offset-[-2px]'

    return (
        <div
            ref={menuRef}
            className="fixed z-50 box-border max-h-[calc(100vh-16px)] w-max max-w-[calc(100vw-16px)] overflow-y-auto border border-[var(--app-rule)] bg-[var(--app-bg)] text-[var(--app-fg)] animate-menu-pop"
            style={menuStyle}
        >
            <div
                id={headingId}
                className="pw-eyebrow px-3 pb-2 pt-2.5 text-[var(--app-hint)]"
            >
                {t('session.more')}
            </div>
            <div
                id={resolvedMenuId}
                role="menu"
                aria-labelledby={headingId}
                className="flex flex-col"
            >
                <button
                    type="button"
                    role="menuitem"
                    className={baseItemClassName}
                    onClick={handleRename}
                >
                    <EditIcon className="h-[18px] w-[18px] shrink-0 text-[var(--app-hint)]" />
                    {t('session.action.rename')}
                </button>

                {onSetPinMode ? (
                    <button
                        type="button"
                        role="menuitem"
                        className={baseItemClassName}
                        onClick={() => handleSetPinMode(sessionPinned ? 'none' : 'project')}
                    >
                        <PinIcon filled={sessionPinned} className="h-[18px] w-[18px] shrink-0 text-[var(--app-hint)]" />
                        {t(sessionPinned ? 'session.action.unpinProject' : 'session.action.pinProject')}
                    </button>
                ) : null}

                {sessionActive ? (
                    <button
                        type="button"
                        role="menuitem"
                        className={`${baseItemClassName} text-[var(--app-accent)]`}
                        onClick={handleArchive}
                    >
                        <ArchiveIcon className="h-[18px] w-[18px] shrink-0" />
                        {t('session.action.archive')}
                    </button>
                ) : (
                    <>
                        {onReopen || reopenDisabledReason || reopenHint ? (
                            <HoverTooltip
                                id={`${resolvedMenuId}-reopen-tooltip`}
                                className="w-full [&>span:first-child]:w-full"
                                align="start"
                                revealOnParentFocusClass="group-focus-within:opacity-100 group-focus-within:visible"
                                target={(
                                    <button
                                        type="button"
                                        role="menuitem"
                                        aria-disabled={reopenDisabledReason ? true : undefined}
                                        aria-describedby={
                                            reopenDisabledReason || reopenHint
                                                ? `${resolvedMenuId}-reopen-tooltip`
                                                : undefined
                                        }
                                        className={`${baseItemClassName} ${reopenDisabledReason
                                            ? 'cursor-not-allowed opacity-50'
                                            : ''}`}
                                        onClick={reopenDisabledReason ? undefined : handleReopen}
                                    >
                                        <ReopenIcon className="h-[18px] w-[18px] shrink-0 text-[var(--app-hint)]" />
                                        {t('session.action.reopen')}
                                    </button>
                                )}
                            >
                                {reopenDisabledReason ?? reopenHint ?? t('session.action.reopen')}
                            </HoverTooltip>
                        ) : null}
                        <button
                            type="button"
                            role="menuitem"
                            className={`${baseItemClassName} text-[var(--app-accent)]`}
                            onClick={handleDelete}
                        >
                            <TrashIcon className="h-[18px] w-[18px] shrink-0" />
                            {t('session.action.delete')}
                        </button>
                    </>
                )}

                <button
                    type="button"
                    data-testid="session-menu-more-tools"
                    aria-expanded={moreToolsOpen}
                    aria-controls={moreToolsPanelId}
                    className="pw-row-fill flex w-full items-center justify-between gap-3 border-t border-[var(--app-rule)] px-3 py-2 text-left text-[13px] font-medium text-[var(--app-hint)] hover:text-[var(--app-fg)] focus-visible:outline-offset-[-2px]"
                    onClick={() => setMoreToolsOpen((open) => !open)}
                >
                    <span>{t('session.action.moreTools')}</span>
                    <ChevronIcon open={moreToolsOpen} className="shrink-0" />
                </button>

                {moreToolsOpen ? (
                    <div id={moreToolsPanelId} className="flex flex-col">
                        {onToggleOutline ? (
                            <button
                                type="button"
                                role="menuitem"
                                className={baseItemClassName}
                                onClick={handleToggleOutline}
                            >
                                <OutlineIcon className="h-[18px] w-[18px] shrink-0 text-[var(--app-hint)]" />
                                {t(outlineActive ? 'session.outline.close' : 'session.outline.open')}
                            </button>
                        ) : null}

                        {onToggleTerminal ? (
                            <button
                                type="button"
                                role="menuitem"
                                className={baseItemClassName}
                                onClick={handleToggleTerminal}
                            >
                                <TerminalIcon className="h-[18px] w-[18px] shrink-0 text-[var(--app-hint)]" />
                                {t(terminalActive ? 'session.terminal.close' : 'session.terminal.open')}
                            </button>
                        ) : null}

                        <button
                            type="button"
                            role="menuitem"
                            className={baseItemClassName}
                            onClick={() => void handleCopyReference()}
                        >
                            <CopyIcon className="h-[18px] w-[18px] shrink-0 text-[var(--app-hint)]" />
                            {t('session.action.copyReference')}
                        </button>

                        {onMarkUnread ? (
                            <button
                                type="button"
                                role="menuitem"
                                className={baseItemClassName}
                                onClick={handleMarkUnread}
                            >
                                <UnreadIcon className="h-[18px] w-[18px] shrink-0 text-[var(--app-hint)]" />
                                {t('session.action.markUnread')}
                            </button>
                        ) : null}

                        {onSetPinMode ? (
                            <button
                                type="button"
                                role="menuitem"
                                className={baseItemClassName}
                                onClick={() => handleSetPinMode(sessionGlobalPinned ? 'none' : 'global')}
                            >
                                <PinIcon filled={sessionGlobalPinned} className="h-[18px] w-[18px] shrink-0 text-[var(--app-hint)]" />
                                {t(sessionGlobalPinned ? 'session.action.unpinGlobal' : 'session.action.pinGlobal')}
                            </button>
                        ) : null}

                        {onHandOff ? (
                            <button
                                type="button"
                                role="menuitem"
                                className={baseItemClassName}
                                onClick={handleHandOff}
                            >
                                <HandOffIcon className="h-[18px] w-[18px] shrink-0 text-[var(--app-hint)]" />
                                {t('session.action.handoff')}
                            </button>
                        ) : null}

                        {onExport ? (
                            <button
                                type="button"
                                role="menuitem"
                                className={baseItemClassName}
                                onClick={handleExport}
                            >
                                <DownloadIcon className="h-[18px] w-[18px] shrink-0 text-[var(--app-hint)]" />
                                {t('session.action.export')}
                            </button>
                        ) : null}

                        {onReportBug ? (
                            <button
                                type="button"
                                role="menuitem"
                                className={baseItemClassName}
                                onClick={handleReportBug}
                            >
                                <BugReportIcon className="h-[18px] w-[18px] shrink-0 text-[var(--app-hint)]" />
                                {t('bugReport.menuItem')}
                            </button>
                        ) : null}

                        {onSyncCodex ? (
                            <button
                                type="button"
                                role="menuitem"
                                className={baseItemClassName}
                                onClick={handleSyncCodex}
                            >
                                <SyncIcon className="h-[18px] w-[18px] shrink-0 text-[var(--app-hint)]" />
                                {t('session.action.syncCodex')}
                            </button>
                        ) : null}

                        {onSyncPi ? (
                            <button
                                type="button"
                                role="menuitem"
                                className={baseItemClassName}
                                onClick={handleSyncPi}
                            >
                                <SyncIcon className="h-[18px] w-[18px] shrink-0 text-[var(--app-hint)]" />
                                {t('session.action.syncPi')}
                            </button>
                        ) : null}
                    </div>
                ) : null}
            </div>
        </div>
    )
}
