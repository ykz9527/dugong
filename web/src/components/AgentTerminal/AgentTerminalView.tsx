import { useCallback, useContext, useEffect, useRef, useState, type RefObject } from 'react'
import type { FitAddon } from '@xterm/addon-fit'
import type { Terminal } from '@xterm/xterm'
import { useAgentTerminalSocket } from '@/hooks/useAgentTerminalSocket'
import { useQuickKeyInput, QuickKeyRows } from '@/components/QuickKeys/QuickKeys'
import { useAppContext } from '@/lib/app-context'
import { I18nContext } from '@/lib/i18n-context'
import { loadXterm, type XtermModules } from '@/lib/xtermLoader'

const MAX_PENDING_OUTPUT_CHARS = 256 * 1024

type XtermLoadState = 'idle' | 'loading' | 'ready' | 'error'

type PendingOutputQueue = {
    chunks: string[]
    chars: number
}

type MountAgentTerminalOptions = {
    container: HTMLDivElement
    modules: XtermModules
    terminalRef: RefObject<Terminal | null>
    fitAddonRef: RefObject<FitAddon | null>
    pendingOutputRef: RefObject<PendingOutputQueue>
    visibleRef: RefObject<boolean>
    resizeRef: RefObject<(cols: number, rows: number) => void>
    dispatchRef: RefObject<(data: string) => void>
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

function enqueuePendingOutput(queue: PendingOutputQueue, data: string): void {
    if (!data) return
    if (data.length >= MAX_PENDING_OUTPUT_CHARS) {
        const tail = data.slice(data.length - MAX_PENDING_OUTPUT_CHARS)
        queue.chunks = [tail]
        queue.chars = tail.length
        return
    }
    queue.chunks.push(data)
    queue.chars += data.length
    while (queue.chars > MAX_PENDING_OUTPUT_CHARS && queue.chunks.length > 1) {
        const overflow = queue.chars - MAX_PENDING_OUTPUT_CHARS
        const head = queue.chunks[0]
        if (head.length <= overflow) {
            queue.chunks.shift()
            queue.chars -= head.length
        } else {
            queue.chunks[0] = head.slice(overflow)
            queue.chars -= overflow
        }
    }
}

function flushPendingOutput(terminal: Terminal, queue: PendingOutputQueue): void {
    if (queue.chunks.length === 0) return
    const queued = queue.chunks
    queue.chunks = []
    queue.chars = 0
    for (const chunk of queued) {
        terminal.write(chunk)
    }
}

function mountAgentTerminal(options: MountAgentTerminalOptions): () => void {
    const {
        container,
        modules,
        terminalRef,
        fitAddonRef,
        pendingOutputRef,
        visibleRef,
        resizeRef,
        dispatchRef,
        isDisposed
    } = options
    const abortController = new AbortController()
    const { background, foreground, selectionBackground } = resolveThemeColors()
    const terminal = new modules.Terminal({
        cursorBlink: true,
        fontSize: 13,
        theme: {
            background,
            foreground,
            cursor: foreground,
            selectionBackground,
        },
        convertEol: true,
        customGlyphs: true,
        cols: 80,
        rows: 12,
    })

    let fitAddon: FitAddon | null = null
    let observer: ResizeObserver | null = null
    let inputDisposable: { dispose: () => void } | null = null
    let fitRafId: number | null = null

    const cleanup = () => {
        if (abortController.signal.aborted) return
        abortController.abort()
        if (fitRafId !== null) {
            cancelAnimationFrame(fitRafId)
            fitRafId = null
        }
        observer?.disconnect()
        observer = null
        inputDisposable?.dispose()
        inputDisposable = null
        const activeFitAddon = fitAddon
        fitAddon?.dispose()
        fitAddon = null
        terminal.dispose()
        if (terminalRef.current === terminal) {
            terminalRef.current = null
        }
        if (fitAddonRef.current === activeFitAddon) {
            fitAddonRef.current = null
        }
    }

    try {
        fitAddon = new modules.FitAddon()
        fitAddonRef.current = fitAddon
        terminal.loadAddon(fitAddon)
        terminal.open(container)

        const activeFitAddon = fitAddon
        const isInactive = () => abortController.signal.aborted || isDisposed()

        const scheduleFit = () => {
            if (isInactive()) return
            if (fitRafId !== null) {
                cancelAnimationFrame(fitRafId)
            }
            fitRafId = requestAnimationFrame(() => {
                fitRafId = null
                if (isInactive() || !visibleRef.current) return
                activeFitAddon.fit()
                // Push the fitted size to the agent PTY so the TUI re-renders at
                // the viewer's dimensions (and repaints — no black screen).
                resizeRef.current(terminal.cols, terminal.rows)
            })
        }

        observer = new ResizeObserver(() => {
            scheduleFit()
        })
        observer.observe(container)

        // Interactive: forward typed keystrokes to the agent PTY (with sticky
        // modifiers applied) so a viewer can drive TUI screens the chat composer
        // cannot express (e.g. escape a /usage screen, answer a dialog).
        inputDisposable = terminal.onData((data) => {
            dispatchRef.current(data)
        })

        terminalRef.current = terminal
        flushPendingOutput(terminal, pendingOutputRef.current)
        scheduleFit()

        return cleanup
    } catch (error) {
        cleanup()
        throw error
    }
}

type AgentTerminalViewProps = {
    sessionId: string
    visible: boolean
    className?: string
}

// Interactive view of the agent PTY. The chat composer remains the primary way
// to send messages (multiline, IME, mobile), but this terminal also accepts raw
// keystrokes + quick keys so a viewer can drive TUI screens the composer cannot
// express (escape a /usage screen, answer a /model dialog, send Ctrl-C).
export function AgentTerminalView(props: AgentTerminalViewProps) {
    const { sessionId, visible, className } = props
    const i18n = useContext(I18nContext)
    const { token, baseUrl } = useAppContext()
    const containerRef = useRef<HTMLDivElement | null>(null)
    const terminalRef = useRef<Terminal | null>(null)
    const fitAddonRef = useRef<FitAddon | null>(null)
    const pendingOutputRef = useRef<PendingOutputQueue>({ chunks: [], chars: 0 })
    const visibleRef = useRef(visible)
    const [activated, setActivated] = useState(visible)
    const [loadState, setLoadState] = useState<XtermLoadState>(visible ? 'loading' : 'idle')
    const [loadError, setLoadError] = useState<string | null>(null)
    const [loadAttempt, setLoadAttempt] = useState(0)

    const {
        state,
        connect,
        disconnect,
        resubscribe,
        unsubscribe,
        onOutput,
        resize,
        sendInput,
    } = useAgentTerminalSocket({
        baseUrl,
        token,
        sessionId,
    })

    // Raw keystrokes (terminal typing AND quick keys) share one sticky-modifier
    // state, then go to the agent PTY via sendInput.
    const { ctrlActive, altActive, dispatch, toggleModifier } = useQuickKeyInput({ onSend: sendInput })

    const resizeRef = useRef(resize)
    useEffect(() => {
        resizeRef.current = resize
    }, [resize])

    // Dispatch is stable, but the terminal is created once (first activation), so
    // read it through a ref to avoid re-creating the terminal on identity change.
    const dispatchRef = useRef(dispatch)
    useEffect(() => {
        dispatchRef.current = dispatch
    }, [dispatch])

    useEffect(() => {
        visibleRef.current = visible
        if (visible) {
            setActivated(true)
        }
    }, [visible])

    useEffect(() => {
        pendingOutputRef.current.chunks = []
        pendingOutputRef.current.chars = 0
    }, [sessionId])

    useEffect(() => {
        return () => {
            pendingOutputRef.current.chunks = []
            pendingOutputRef.current.chars = 0
        }
    }, [])

    // Register output handler immediately so replay data arriving while xterm
    // loads is buffered in arrival order and flushed once Terminal opens.
    useEffect(() => {
        onOutput((data) => {
            const terminal = terminalRef.current
            if (terminal) {
                terminal.write(data)
                return
            }
            enqueuePendingOutput(pendingOutputRef.current, data)
        })
    }, [onOutput])

    useEffect(() => {
        if (!activated) return
        const container = containerRef.current
        if (!container) return

        let disposed = false
        let cleanupTerminal: (() => void) | null = null
        setLoadState('loading')
        setLoadError(null)

        void loadXterm()
            .then((modules) => {
                if (disposed) return
                const mountedCleanup = mountAgentTerminal({
                    container,
                    modules,
                    terminalRef,
                    fitAddonRef,
                    pendingOutputRef,
                    visibleRef,
                    resizeRef,
                    dispatchRef,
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
    }, [activated, loadAttempt])

    useEffect(() => {
        connect()
        return () => disconnect()
    }, [connect, disconnect])

    useEffect(() => {
        if (!visible) return
        resubscribe()
        const rafId = requestAnimationFrame(() => {
            fitAddonRef.current?.fit()
            const terminal = terminalRef.current
            if (terminal) {
                // On (re)entry: sync size and trigger a repaint so the current
                // screen shows instead of a stale/black buffer replay.
                resizeRef.current(terminal.cols, terminal.rows)
            }
        })
        // Leaving the terminal view (hidden or unmounted) → unsubscribe so the
        // CLI can stop streaming the PTY when no viewers remain.
        return () => {
            cancelAnimationFrame(rafId)
            unsubscribe()
        }
    }, [visible, resubscribe, unsubscribe])

    const handleRetryLoad = useCallback(() => {
        setLoadAttempt((attempt) => attempt + 1)
    }, [])

    const statusColor = state.status === 'connected'
        ? 'bg-[var(--app-fg)]'
        : state.status === 'connecting'
            ? 'bg-[var(--app-fg)] animate-pulse'
            : state.status === 'error'
                ? 'bg-[var(--app-accent)]'
                : 'bg-[var(--p-grey-3)]'

    const loadingLabel = i18n?.t('loading') ?? 'Loading…'
    const retryLabel = i18n?.t('terminal.retry') ?? 'Retry'

    return (
        <div className={`flex flex-col min-h-0 ${className ?? ''}`}>
            <div className="flex items-center gap-2 px-3 py-1.5 border-b border-[var(--app-border)]">
                <span className={`h-2 w-2 rounded-full ${statusColor}`} />
                <span className={`pw-eyebrow ${state.status === 'error' ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>
                    {state.status === 'connected' ? 'Agent terminal connected' :
                     state.status === 'connecting' ? 'Connecting...' :
                     state.status === 'error' ? `Error: ${state.error}` :
                     'Disconnected'}
                </span>
            </div>

            <div className="relative flex-1 min-h-0 p-2 bg-[var(--app-bg)]">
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

            <div className="flex flex-col gap-1 px-2 pb-2 pt-1">
                <QuickKeyRows
                    ctrlActive={ctrlActive}
                    altActive={altActive}
                    disabled={state.status !== 'connected'}
                    onPress={(sequence) => {
                        dispatch(sequence)
                        terminalRef.current?.focus()
                    }}
                    onToggleModifier={(modifier) => {
                        toggleModifier(modifier)
                        terminalRef.current?.focus()
                    }}
                />
            </div>
        </div>
    )
}
