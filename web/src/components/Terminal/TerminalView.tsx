import { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import { ensureBuiltinFontLoaded, getFontProvider } from '@/lib/terminalFont'
import { getInitialTerminalFontSize } from '@/hooks/useTerminalFontSize'

function resolveThemeColors(): { background: string; foreground: string; selectionBackground: string } {
    const styles = getComputedStyle(document.documentElement)
    const background = styles.getPropertyValue('--app-bg').trim() || '#000000'
    const foreground = styles.getPropertyValue('--app-fg').trim() || '#ffffff'
    const selectionBackground = styles.getPropertyValue('--app-subtle-bg').trim() || 'rgba(255, 255, 255, 0.2)'
    return { background, foreground, selectionBackground }
}

export function TerminalView(props: {
    onMount?: (terminal: Terminal) => void
    onResize?: (cols: number, rows: number) => void
    className?: string
    disableStdin?: boolean
}) {
    const containerRef = useRef<HTMLDivElement | null>(null)
    const terminalRef = useRef<Terminal | null>(null)
    const onMountRef = useRef(props.onMount)
    const onResizeRef = useRef(props.onResize)

    useEffect(() => {
        onMountRef.current = props.onMount
    }, [props.onMount])

    useEffect(() => {
        onResizeRef.current = props.onResize
    }, [props.onResize])

    useEffect(() => {
        const terminal = terminalRef.current
        if (!terminal) return
        terminal.options.disableStdin = props.disableStdin ?? false
        if (props.disableStdin) {
            terminal.blur()
        }
    }, [props.disableStdin])

    useEffect(() => {
        const container = containerRef.current
        if (!container) return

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
        const terminal = new Terminal({
            cursorBlink: true,
            disableStdin: props.disableStdin ?? false,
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

        const fitAddon = new FitAddon()
        const webLinksAddon = new WebLinksAddon()
        terminal.loadAddon(fitAddon)
        terminal.loadAddon(webLinksAddon)
        terminal.open(container)
        terminalRef.current = terminal

        const fitAndNotify = () => {
            if (abortController.signal.aborted) return
            const rect = container.getBoundingClientRect()
            if (rect.width <= 0 || rect.height <= 0) return
            fitAddon.fit()
            onResizeRef.current?.(terminal.cols, terminal.rows)
        }

        const scheduleFit = () => {
            if (abortController.signal.aborted) return
            if (fitRafId !== null) {
                cancelAnimationFrame(fitRafId)
            }
            fitRafId = requestAnimationFrame(() => {
                fitRafId = null
                fitAndNotify()
            })
        }

        const observer = new ResizeObserver(() => {
            scheduleFit()
        })
        observer.observe(container)

        const syncTheme = () => {
            if (abortController.signal.aborted) return
            const next = resolveThemeColors()
            terminal.options.theme = {
                background: next.background,
                foreground: next.foreground,
                cursor: next.foreground,
                selectionBackground: next.selectionBackground
            }
        }

        const themeObserver = new MutationObserver(syncTheme)
        themeObserver.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['data-theme', 'data-color-theme', 'style']
        })
        window.addEventListener('hapi-color-theme-change', syncTheme)

        const refreshFont = (forceRemeasure = false) => {
            if (abortController.signal.aborted) return
            const nextFamily = fontProvider.getFontFamily()

            if (forceRemeasure && terminal.options.fontFamily === nextFamily) {
                terminal.options.fontFamily = `${nextFamily}, "__hapi_font_refresh__"`
                if (fontRafId !== null) {
                    cancelAnimationFrame(fontRafId)
                }
                fontRafId = requestAnimationFrame(() => {
                    fontRafId = null
                    if (abortController.signal.aborted) return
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
            if (!loaded) return
            refreshFont(true)
        })

        // Cleanup on abort
        abortController.signal.addEventListener('abort', () => {
            if (fitRafId !== null) {
                cancelAnimationFrame(fitRafId)
                fitRafId = null
            }
            if (fontRafId !== null) {
                cancelAnimationFrame(fontRafId)
                fontRafId = null
            }
            observer.disconnect()
            themeObserver.disconnect()
            window.removeEventListener('hapi-color-theme-change', syncTheme)
            fitAddon.dispose()
            webLinksAddon.dispose()
            terminal.dispose()
            terminalRef.current = null
        })

        scheduleFit()
        onMountRef.current?.(terminal)

        return () => abortController.abort()
    }, [])

    return (
        <div
            ref={containerRef}
            className={`h-full w-full ${props.className ?? ''}`}
        />
    )
}
