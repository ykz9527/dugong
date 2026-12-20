import { useEffect, useState } from 'react'
import type { ErrorComponentProps } from '@tanstack/react-router'
import { Button } from '@/components/ui/button'
import {
    isChunkLoadError,
    isChunkReloadPending,
    triggerChunkReload,
} from '@/lib/chunkReload'
import { useTranslation } from '@/lib/use-translation'

function formatErrorDetails(error: unknown): string {
    if (error instanceof Error) {
        return error.stack && error.stack.includes(error.message)
            ? error.stack
            : [error.message, error.stack].filter(Boolean).join('\n\n')
    }
    if (typeof error === 'string') return error
    try {
        return JSON.stringify(error, null, 2)
    } catch {
        return String(error)
    }
}

/**
 * Router-wide error boundary replacing TanStack Router's default English
 * fallback. Stale lazy-chunk errors after a deploy automatically activate any
 * waiting service worker and reload once; repeated failures or genuine runtime
 * crashes stay on a monochrome recovery panel with manual reload and details.
 */
export function RouteErrorFallback({ error, reset }: ErrorComponentProps) {
    const { t } = useTranslation()
    const chunkError = isChunkLoadError(error)
    const [reloading, setReloading] = useState(() => chunkError && isChunkReloadPending())

    useEffect(() => {
        if (!chunkError) return
        const { started } = triggerChunkReload()
        if (started) {
            setReloading(true)
        }
    }, [chunkError])

    const handleManualReload = () => {
        setReloading(true)
        void triggerChunkReload({ force: true })
    }

    const details = formatErrorDetails(error)

    return (
        <div
            role="alert"
            className="flex min-h-full w-full flex-1 items-center justify-center bg-[var(--app-bg)] px-6 py-12 text-[var(--app-fg)]"
        >
            <div className="w-full max-w-md border-t border-[var(--app-rule)] pt-5">
                <p className="pw-eyebrow text-[var(--app-hint)]">
                    {chunkError ? t('routeError.chunk.eyebrow') : t('routeError.eyebrow')}
                </p>
                <h1 className="mt-2 text-xl font-medium tracking-[-0.02em] text-[var(--app-fg)]">
                    {reloading
                        ? t('routeError.chunk.reloadingTitle')
                        : chunkError
                            ? t('routeError.chunk.title')
                            : t('routeError.title')}
                </h1>
                <p className="mt-2 text-[14px] leading-[1.6] text-[var(--app-hint)]">
                    {reloading
                        ? t('routeError.chunk.reloadingBody')
                        : chunkError
                            ? t('routeError.chunk.body')
                            : t('routeError.body')}
                </p>

                {!reloading ? (
                    <div className="mt-5 flex flex-wrap items-center gap-2">
                        <Button type="button" size="sm" onClick={handleManualReload}>
                            {t('routeError.reload')}
                        </Button>
                        {!chunkError ? (
                            <Button type="button" variant="outline" size="sm" onClick={reset}>
                                {t('routeError.retry')}
                            </Button>
                        ) : null}
                    </div>
                ) : null}

                {!reloading && details ? (
                    <details className="mt-6 border-t border-[var(--app-border)] pt-3">
                        <summary className="cursor-pointer select-none text-xs text-[var(--app-hint)] hover:text-[var(--app-fg)]">
                            {t('routeError.details')}
                        </summary>
                        <pre className="mt-2 max-h-48 overflow-auto border-l border-[var(--app-border)] pl-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all text-[var(--app-hint)]">
                            {details}
                        </pre>
                    </details>
                ) : null}
            </div>
        </div>
    )
}
