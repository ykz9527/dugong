import { useCallback, useContext, useEffect, useRef, useState, type RefObject } from 'react'
import type { Terminal } from '@xterm/xterm'
import { I18nContext } from '@/lib/i18n-context'
import { ensureBuiltinFontLoaded, getFontProvider } from '@/lib/terminalFont'
import { loadXterm, type XtermModules } from '@/lib/xtermLoader'
import { getInitialTerminalFontSize } from '@/hooks/useTerminalFontSize'

type XtermLoadState = 'loading' | 'ready' | 'error'

type MountShellTerminalOptions = {
    container: HTMLDivElement
    modules: XtermModules
    disableStdin: boolean
    terminalRef: RefObject<Terminal | null>
    onMountRef: RefObject<((terminal: Terminal) => void) | undefined>
    onResizeRef: RefObject<((cols: number, rows: number) => void) | undefined>
    isDisposed: () => boolean
}

function resolveThemeColors(): { background: string; foreground: string; selectionBackground: string } {
    const styles = getComputedStyle(document.documentElement)
    const background = styles.getPropertyValue('--app-bg').trim() || '#000000'
    const foreground = styles.getPropertyValue('--app-fg').trim() || '#ffffff'
    const selectionBackground = styles.getPropertyValue('--app-subtle-bg').trim() || 'rgba(255, 255, 255, 0.2)'
    return { background, foreground, selectionBackground }
}

function formatXtermLoadError(error: unknown): string {
    if (error instanceof Error && error.message.trim().length > 0) {
        return error.message.trim()
    }
    return 'Failed to load terminal'
}

function mountShellTerminal(options: MountShellTerminalOptions): () => void {
    const { container, modules, disableStdin, terminalRef, onMountRef, onResizeRef, isDisposed } = options
    const abortController = new AbortController()
    let fitRafId: number | null = null
    let fontRafId: number | null = null

    const fontProvider = getFontProvider()
    const fontSize = getInitialTerminalFontSize()
    const { background, foreground, selectionBackground } = resolveThemeColors()

    // Use xterm v6's built-in DOM renderer (matching AgentTerminalView):
    // @xterm/addon-canvas was deprecated/removed for xterm 6 and relies on
    // xterm 5 private internals plus 2D canvas texture-atlas paths that can
    // fail or leave a blank canvas across browser/GPU environments.
    const terminal = new modules.Terminal({
        cursorBlink: true,
        disableStdin,
        fontFamily: fontProvider.getFontFamily(),
        fontSize,
        theme: {
            background,
            foreground,
            cursor: foreground,
            selectionBackground
        },
        convertEol: true,
        customGlyphs: true
    })

    let fitAddon: InstanceType<XtermModules['FitAddon']> | null = null
    let webLinksAddon: InstanceType<XtermModules['WebLinksAddon']> | null = null
    let observer: ResizeObserver | null = null
    let themeObserver: MutationObserver | null = null
    let syncTheme: (() => void) | null = null

    const cleanup = () => {
        if (abortController.signal.aborted) return
        abortController.abort()
        if (fitRafId !== null) {
            cancelAnimationFrame(fitRafId)
            fitRafId = null
        }
        if (fontRafId !== null) {
            cancelAnimationFrame(fontRafId)
            fontRafId = null
        }
        observer?.disconnect()
        observer = null
        themeObserver?.disconnect()
        themeObserver = null
        if (syncTheme) {
            window.removeEventListener('hapi-color-theme-change', syncTheme)
            syncTheme = null
        }
        fitAddon?.dispose()
        fitAddon = null
        webLinksAddon?.dispose()
        webLinksAddon = null
        terminal.dispose()
        if (terminalRef.current === terminal) {
            terminalRef.current = null
        }
    }

    try {
        fitAddon = new modules.FitAddon()
        webLinksAddon = new modules.WebLinksAddon()
        terminal.loadAddon(fitAddon)
        terminal.loadAddon(webLinksAddon)
        terminal.open(container)
        terminalRef.current = terminal

        const activeFitAddon = fitAddon
        const isInactive = () => abortController.signal.aborted || isDisposed()

        const fitAndNotify = () => {
            if (isInactive()) return
            const rect = container.getBoundingClientRect()
            if (rect.width <= 0 || rect.height <= 0) return
            activeFitAddon.fit()
            onResizeRef.current?.(terminal.cols, terminal.rows)
        }

        const scheduleFit = () => {
            if (isInactive()) return
            if (fitRafId !== null) {
                cancelAnimationFrame(fitRafId)
            }
            fitRafId = requestAnimationFrame(() => {
                fitRafId = null
                fitAndNotify()
            })
        }

        observer = new ResizeObserver(() => {
            scheduleFit()
        })
        observer.observe(container)

        syncTheme = () => {
            if (isInactive()) return
            const next = resolveThemeColors()
            terminal.options.theme = {
                background: next.background,
                foreground: next.foreground,
                cursor: next.foreground,
                selectionBackground: next.selectionBackground
            }
        }

        themeObserver = new MutationObserver(syncTheme)
        themeObserver.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['data-theme', 'data-color-theme', 'style']
        })
        window.addEventListener('hapi-color-theme-change', syncTheme)

        const refreshFont = (forceRemeasure = false) => {
            if (isInactive()) return
            const nextFamily = fontProvider.getFontFamily()

            if (forceRemeasure && terminal.options.fontFamily === nextFamily) {
                terminal.options.fontFamily = `${nextFamily}, "__dugong_font_refresh__"`
                if (fontRafId !== null) {
                    cancelAnimationFrame(fontRafId)
                }
                fontRafId = requestAnimationFrame(() => {
                    fontRafId = null
                    if (isInactive()) return
                    terminal.options.fontFamily = nextFamily
                    if (terminal.rows > 0) {
                        terminal.refresh(0, terminal.rows - 1)
                    }
                    fitAndNotify()
                })
                return
            }

            terminal.options.fontFamily = nextFamily
            if (terminal.rows > 0) {
                terminal.refresh(0, terminal.rows - 1)
            }
            fitAndNotify()
        }

        void ensureBuiltinFontLoaded().then(loaded => {
            if (!loaded || isInactive()) return
            refreshFont(true)
        })

        scheduleFit()
        onMountRef.current?.(terminal)

        return cleanup
    } catch (error) {
        cleanup()
        throw error
    }
}

export function TerminalView(props: {
    onMount?: (terminal: Terminal) => void
    onResize?: (cols: number, rows: number) => void
    className?: string
    disableStdin?: boolean
}) {
    const i18n = useContext(I18nContext)
    const containerRef = useRef<HTMLDivElement | null>(null)
    const terminalRef = useRef<Terminal | null>(null)
    const onMountRef = useRef(props.onMount)
    const onResizeRef = useRef(props.onResize)
    const disableStdinRef = useRef(props.disableStdin ?? false)
    const [loadState, setLoadState] = useState<XtermLoadState>('loading')
    const [loadError, setLoadError] = useState<string | null>(null)
    const [loadAttempt, setLoadAttempt] = useState(0)

    useEffect(() => {
        onMountRef.current = props.onMount
    }, [props.onMount])

    useEffect(() => {
        onResizeRef.current = props.onResize
    }, [props.onResize])

    useEffect(() => {
        const disabled = props.disableStdin ?? false
        disableStdinRef.current = disabled
        const terminal = terminalRef.current
        if (!terminal) return
        terminal.options.disableStdin = disabled
        if (disabled) {
            terminal.blur()
        }
    }, [props.disableStdin])

    useEffect(() => {
        const container = containerRef.current
        if (!container) return

        let disposed = false
        let cleanupTerminal: (() => void) | null = null
        setLoadState('loading')
        setLoadError(null)

        void loadXterm()
            .then((modules) => {
                if (disposed) return
                const mountedCleanup = mountShellTerminal({
                    container,
                    modules,
                    disableStdin: disableStdinRef.current,
                    terminalRef,
                    onMountRef,
                    onResizeRef,
                    isDisposed: () => disposed
                })
                if (disposed) {
                    mountedCleanup()
                    return
                }
                cleanupTerminal = mountedCleanup
                setLoadState('ready')
            })
            .catch((error: unknown) => {
                if (disposed) return
                setLoadError(formatXtermLoadError(error))
                setLoadState('error')
            })

        return () => {
            disposed = true
            cleanupTerminal?.()
            cleanupTerminal = null
        }
    }, [loadAttempt])

    const handleRetryLoad = useCallback(() => {
        setLoadAttempt((attempt) => attempt + 1)
    }, [])

    const loadingLabel = i18n?.t('loading') ?? 'Loading…'
    const retryLabel = i18n?.t('terminal.retry') ?? 'Retry'

    return (
        <div className={`relative h-full w-full ${props.className ?? ''}`}>
            <div ref={containerRef} className="h-full w-full" />
            {loadState === 'loading' ? (
                <div
                    role="status"
                    aria-live="polite"
                    className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[var(--app-bg)] text-xs text-[var(--app-hint)]"
                >
                    {loadingLabel}
                </div>
            ) : null}
            {loadState === 'error' ? (
                <div
                    role="alert"
                    className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[var(--app-bg)] px-4 text-center"
                >
                    <span className="text-xs text-[var(--app-accent)]">{loadError}</span>
                    <button
                        type="button"
                        onClick={handleRetryLoad}
                        className="pw-ghost-sweep inline-flex h-7 items-center rounded-full border border-[var(--app-fg)] px-3 text-xs font-semibold text-[var(--app-fg)]"
                    >
                        {retryLabel}
                    </button>
                </div>
            ) : null}
        </div>
    )
}
