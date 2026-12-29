import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { ApiClient } from '@/api/client'
import { GitHubStarMenuItem } from '@/components/GitHubStar'
import { MoreHorizontalIcon } from '@/components/icons'
import { useTranslation } from '@/lib/use-translation'

/**
 * Title row of the sidebar: the task list's name, how many cards wait on a
 * human, and the sidebar's actions.
 *
 * There used to be a Sessions / Tasks switch here. Every conversation now
 * belongs to a card, so there is only one list to show.
 */
export function SidebarHeader(props: {
    /** Cards waiting on a human, so the count is visible at a glance. */
    attentionCount: number
    actions?: ReactNode
}) {
    const { t } = useTranslation()

    return (
        <div className="pw-sidebar-header @container/sidebar flex min-w-0 items-center gap-1.5 px-3 pb-1 pt-3">
            <div className="pw-sidebar-brand flex shrink-0 items-center gap-1.5">
                <DugongMark />
                {/* One line whatever the sidebar width: the actions give way first.
                    No negative tracking — it crowds CJK titles. */}
                <span className="pw-sidebar-title shrink-0 whitespace-nowrap text-2xl font-medium leading-none text-[var(--app-fg)]">{t('sidebar.title')}</span>
                {props.attentionCount > 0 ? (
                    <span
                        key={props.attentionCount}
                        className="pw-bump shrink-0 self-start text-xs font-semibold tabular-nums text-[var(--app-accent)]"
                        title={t('sidebar.tasks.attention', { count: props.attentionCount })}
                    >
                        {props.attentionCount}
                    </span>
                ) : null}
            </div>
            {props.actions}
        </div>
    )
}

const DUGONG_BODY = 'M 10 68 C 8 58, 14 50, 24 46 C 36 41, 54 38, 70 40 C 84 42, 96 48, 104 54 C 110 50, 117 46, 125 45 C 121 51, 117 56, 113 60 C 117 64, 121 69, 125 76 C 117 74, 110 70, 104 66 C 94 78, 78 87, 58 88 C 44 89, 34 87, 28 83 C 26 89, 20 93, 14 92 C 8 90, 7 80, 10 68 Z'
const DUGONG_FLIPPER = 'M 44 85 C 46 93, 50 99, 58 102 C 59 95, 56 89, 52 85 Z'

/**
 * dugong's mark, the same as `public/icon.svg` but in the theme's colours: a
 * disc with a dugong carrying a three-row task list, the middle row red.
 */
export function DugongMark() {
    const fg = { fill: 'var(--app-fg)' }
    const bg = { fill: 'var(--app-bg)' }
    return (
        <svg aria-hidden="true" viewBox="0 0 128 128" className="pw-sidebar-mark h-8 w-8 shrink-0">
            <circle cx="64" cy="64" r="64" style={fg} />
            <g transform="translate(64 64) scale(0.8) translate(-67 -71)">
                <path d={DUGONG_BODY} style={bg} />
                <path d={DUGONG_FLIPPER} style={bg} />
                <circle cx="23" cy="58" r="2.8" style={fg} />
                <rect x="40" y="52" width="48" height="8" rx="4" style={fg} />
                <rect x="40" y="64" width="36" height="8" rx="4" style={{ fill: 'var(--app-accent)' }} />
                <rect x="40" y="76" width="24" height="8" rx="4" style={fg} />
            </g>
        </svg>
    )
}

function SidebarSettingsIcon(props: { className?: string }) {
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
            aria-hidden="true"
        >
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
    )
}

function SidebarFolderIcon(props: { className?: string }) {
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
            aria-hidden="true"
        >
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        </svg>
    )
}

/**
 * Restrained bottom utility strip of the sidebar: houses Settings on the left
 * and a compact `⋯` overflow menu on the right for infrequent actions
 * (workspace file browser when enabled, and GitHub Star).
 */
export function SidebarFooter(props: {
    api?: ApiClient | null
    accountName?: string | null
    canBrowse: boolean
    onOpenSettings: () => void
    onOpenBrowse: () => void
}) {
    const { t } = useTranslation()
    const [menuOpen, setMenuOpen] = useState(false)
    const menuId = useId()
    const menuContainerRef = useRef<HTMLDivElement>(null)
    const moreButtonRef = useRef<HTMLButtonElement>(null)
    const settingsLabel = t('settings.title')
    const settingsTitle = props.accountName ? `${settingsLabel} · ${props.accountName}` : settingsLabel
    const moreLabel = t('sidebar.footer.more')

    useEffect(() => {
        if (!menuOpen) return
        const handleOutsidePress = (event: Event) => {
            const target = event.target as Node | null
            if (target && menuContainerRef.current?.contains(target)) return
            setMenuOpen(false)
        }
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            setMenuOpen(false)
            moreButtonRef.current?.focus()
        }
        document.addEventListener('pointerdown', handleOutsidePress, true)
        document.addEventListener('mousedown', handleOutsidePress, true)
        document.addEventListener('keydown', handleKeyDown, true)
        return () => {
            document.removeEventListener('pointerdown', handleOutsidePress, true)
            document.removeEventListener('mousedown', handleOutsidePress, true)
            document.removeEventListener('keydown', handleKeyDown, true)
        }
    }, [menuOpen])

    return (
        <div
            data-testid="sidebar-footer"
            className="pw-sidebar-footer shrink-0 border-t border-[var(--app-border)] bg-[var(--app-bg)] pb-[env(safe-area-inset-bottom)]"
        >
            {/* Reserve bottom-right room on phone where the floating assistant pill sits. */}
            <div className="mx-auto flex w-full max-w-content items-center justify-between gap-2 py-1.5 pl-3 pr-36 split:px-3">
                <button
                    type="button"
                    onClick={props.onOpenSettings}
                    title={settingsTitle}
                    aria-label={settingsLabel}
                    className="flex h-9 min-w-0 items-center gap-2 rounded-full px-2 text-left text-[13px] font-medium text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] split:h-8"
                >
                    <SidebarSettingsIcon className="h-4 w-4 shrink-0" />
                    <span className="truncate text-[var(--app-fg)]">{settingsLabel}</span>
                    {props.accountName ? (
                        <span className="hidden truncate text-xs font-normal text-[var(--app-hint)] split:inline">
                            {props.accountName}
                        </span>
                    ) : null}
                </button>
                <div ref={menuContainerRef} className="relative shrink-0">
                    <button
                        ref={moreButtonRef}
                        type="button"
                        data-testid="sidebar-footer-more"
                        onClick={() => setMenuOpen((open) => !open)}
                        title={moreLabel}
                        aria-label={moreLabel}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        aria-controls={menuOpen ? menuId : undefined}
                        className={`flex h-9 w-9 items-center justify-center rounded-full transition-colors split:h-8 split:w-8 ${
                            menuOpen
                                ? 'bg-[var(--app-subtle-bg)] text-[var(--app-fg)]'
                                : 'text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
                        }`}
                    >
                        <MoreHorizontalIcon className="h-4 w-4" />
                    </button>
                    {menuOpen ? (
                        <div
                            id={menuId}
                            role="menu"
                            data-testid="sidebar-footer-menu"
                            data-state="open"
                            aria-label={moreLabel}
                            className="pw-pop absolute bottom-[calc(100%+6px)] right-0 z-50 flex min-w-[188px] max-w-[calc(100vw-24px)] flex-col rounded-none border border-[var(--app-rule)] bg-[var(--app-bg)] py-1"
                        >
                            {props.canBrowse ? (
                                <button
                                    type="button"
                                    role="menuitem"
                                    data-testid="sidebar-footer-browse"
                                    onClick={() => {
                                        setMenuOpen(false)
                                        props.onOpenBrowse()
                                    }}
                                    className="pw-row-fill flex w-full cursor-pointer items-center gap-2 whitespace-nowrap px-3 py-2 text-left text-[13px] text-[var(--app-fg)] focus:bg-[var(--app-subtle-bg)] focus:outline-none"
                                >
                                    <SidebarFolderIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)]" />
                                    <span className="min-w-0 flex-1 truncate">{t('sidebar.footer.browseFiles')}</span>
                                </button>
                            ) : null}
                            <GitHubStarMenuItem
                                api={props.api ?? null}
                                onSelect={() => setMenuOpen(false)}
                            />
                        </div>
                    ) : null}
                </div>
            </div>
        </div>
    )
}
