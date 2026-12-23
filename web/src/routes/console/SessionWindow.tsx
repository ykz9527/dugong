import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { TaskSummary } from '@hapi/protocol'
import { SessionView } from '@/components/SessionView'
import { useTranslation } from '@/lib/use-translation'

/** Space kept between the window and the edges of the scrolling page. */
const WINDOW_MARGIN = 12

/**
 * A card's conversation, opened in place of its row on the dispatch page.
 *
 * Framed with a black title bar so it never reads as part of the console, and
 * as tall as the page's visible area, so the thread scrolls inside while the
 * composer stays put. Folds itself once the person has answered (`onSettled`).
 */
export function SessionWindow(props: {
    task: TaskSummary
    sessionId: string
    /** What the card is waiting for, e.g. "In review · dugong". */
    caption: string
    onClose: () => void
    onSettled: () => void
    onSessionChange: (sessionId: string) => void
    onOpenFull: () => void
    onOpenDetails: () => void
}) {
    const { t } = useTranslation()
    const { onClose } = props
    const frameRef = useRef<HTMLElement>(null)
    const [height, setHeight] = useState<number | null>(null)

    useLayoutEffect(() => {
        const page = frameRef.current?.closest<HTMLElement>('main')
        if (!page || typeof ResizeObserver === 'undefined') return
        const measure = () => setHeight(page.clientHeight - WINDOW_MARGIN * 2)
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(page)
        return () => observer.disconnect()
    }, [])

    const measured = height !== null
    useEffect(() => {
        const frame = frameRef.current
        const page = frame?.closest<HTMLElement>('main')
        if (!measured || !frame || !page) return
        // Layout offsets, not on-screen ones: the section around the window may
        // still be sliding in, and scrollIntoView would aim at where it is now.
        let top = 0
        for (let node: HTMLElement | null = frame; node && node !== page; node = node.offsetParent as HTMLElement | null) {
            top += node.offsetTop
        }
        page.scrollTop = top - WINDOW_MARGIN
    }, [measured])

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            // The composer claims Escape while it has something to cancel, and
            // an open dialog closes first.
            if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
            if (document.querySelector('[role="dialog"]')) return
            onClose()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [onClose])

    const barButtonClass = 'shrink-0 cursor-pointer rounded-full transition-colors duration-300 hover:bg-[var(--app-bg)] hover:text-[var(--app-fg)] focus-visible:outline-[var(--app-bg)]'

    return (
        <section
            ref={frameRef}
            aria-label={t('console.dispatch.window.label', { title: props.task.title })}
            data-testid="dispatch-session-window"
            className="my-3 flex animate-[pw-fade-in_300ms_var(--ease-out)] h-[80dvh] flex-col border border-[var(--app-fg)] bg-[var(--app-bg)]"
            style={height !== null ? { height } : undefined}
        >
            <header className="flex shrink-0 items-center gap-2 bg-[var(--app-fg)] py-2.5 pl-4 pr-2.5 text-[var(--app-bg)] sm:pl-6">
                <div className="min-w-0 flex-1">
                    <p className="truncate text-[12px] font-semibold opacity-70">{props.caption}</p>
                    <h4 className="truncate text-[16px] font-medium tracking-[-0.02em]" title={props.task.title}>
                        {props.task.title}
                    </h4>
                </div>
                <button
                    type="button"
                    onClick={props.onOpenDetails}
                    aria-label={t('console.dispatch.window.details')}
                    title={t('console.dispatch.window.details')}
                    className={`flex h-8 w-8 items-center justify-center ${barButtonClass}`}
                >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="h-[18px] w-[18px]" aria-hidden="true">
                        <circle cx="12" cy="12" r="9" />
                        <path d="M12 11v5M12 8h.01" />
                    </svg>
                </button>
                <button
                    type="button"
                    onClick={props.onOpenFull}
                    aria-label={t('console.dispatch.window.openFull')}
                    title={t('console.dispatch.window.openFull')}
                    className={`flex h-8 items-center justify-center whitespace-nowrap text-[12.5px] font-semibold max-sm:w-8 sm:border sm:border-current sm:px-3 ${barButtonClass}`}
                >
                    <span className="max-sm:hidden">{t('console.dispatch.window.openFull')}</span>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 sm:hidden" aria-hidden="true">
                        <path d="M14 4h6v6M20 4l-8 8M10 20H4v-6M4 20l8-8" />
                    </svg>
                </button>
                <button
                    type="button"
                    onClick={onClose}
                    aria-label={t('console.dispatch.window.close')}
                    title={t('console.dispatch.window.close')}
                    className={`flex h-8 w-8 items-center justify-center ${barButtonClass}`}
                >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="h-[18px] w-[18px]" aria-hidden="true">
                        <path d="M5 12h14" />
                    </svg>
                </button>
            </header>
            <div className="min-h-0 flex-1">
                <SessionView
                    embedded
                    sessionId={props.sessionId}
                    onBack={onClose}
                    onSessionChange={props.onSessionChange}
                    onSettled={props.onSettled}
                />
            </div>
        </section>
    )
}
