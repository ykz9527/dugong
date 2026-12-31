import { useEffect, useId, useRef } from 'react'
import { createPortal } from 'react-dom'
import type { ApiClient } from '@/api/client'
import { CloseIcon } from '@/components/icons'
import { useTranslation } from '@/lib/use-translation'
import { AssistantChannelsHub } from './AssistantChannelsHub'

export function WeixinChannelDialog(props: {
    open: boolean
    api: ApiClient
    workspaceUserId: string
    workspaceUserName: string
    onClose: () => void
    onOpenFullSettings: () => void
}) {
    const { t } = useTranslation()
    const titleId = useId()
    const panelRef = useRef<HTMLDivElement>(null)

    useEffect(() => {
        if (!props.open) return
        const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
        panelRef.current?.focus()
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault()
                event.stopImmediatePropagation()
                props.onClose()
            }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => {
            document.removeEventListener('keydown', onKeyDown, true)
            previous?.focus()
        }
    }, [props.open, props.onClose])

    if (!props.open || typeof document === 'undefined') return null

    return createPortal(
        <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--app-fg)]/30 p-4"
            onClick={(event) => {
                if (event.target === event.currentTarget) props.onClose()
            }}
        >
            <div
                ref={panelRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                tabIndex={-1}
                className="pw-pop flex max-h-[85vh] w-full max-w-xl flex-col border border-[var(--app-rule)] bg-[var(--app-bg)] focus:outline-none"
            >
                <div className="flex items-center justify-between gap-3 border-b border-[var(--app-rule)] px-5 py-3.5">
                    <h2 id={titleId} className="text-[17px] font-medium tracking-[-0.02em] text-[var(--app-fg)]">
                        {t('channels.title')}
                    </h2>
                    <button
                        type="button"
                        onClick={props.onClose}
                        aria-label={t('button.close')}
                        className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors duration-300 hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                    >
                        <CloseIcon className="h-4 w-4" />
                    </button>
                </div>
                <div className="app-scroll-y min-h-0 flex-1 px-5 py-5">
                    <AssistantChannelsHub
                        api={props.api}
                        workspaceUserId={props.workspaceUserId}
                        workspaceUserName={props.workspaceUserName}
                        compact
                        onOpenFullSettings={() => {
                            props.onClose()
                            props.onOpenFullSettings()
                        }}
                    />
                </div>
            </div>
        </div>,
        document.body
    )
}
