import { useCallback } from 'react'
import { useAui } from '@assistant-ui/react'
import { useDragOver } from '@/hooks/useDragOver'
import { useTranslation } from '@/lib/use-translation'

/**
 * Drop files onto `children`: a dashed frame and "drop to attach" while files
 * are dragged over the window, `onFiles` on drop. The chat composer and the
 * problem report form both attach this way.
 */
export function FileDropZone({
    children,
    disabled,
    onFiles,
    className = 'relative flex min-h-0 flex-1 flex-col',
}: {
    children: React.ReactNode
    disabled?: boolean
    onFiles: (files: File[]) => void | Promise<void>
    className?: string
}) {
    const isDragging = useDragOver()
    const { t } = useTranslation()

    const onDragOver = useCallback((e: React.DragEvent) => {
        if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault()
            e.dataTransfer.dropEffect = disabled ? 'none' : 'copy'
        }
    }, [disabled])

    const onDrop = useCallback(
        async (e: React.DragEvent) => {
            // Let non-file drops (e.g. selected text into the composer) keep
            // their default browser behaviour instead of being cancelled.
            if (!e.dataTransfer.types.includes('Files')) return
            e.preventDefault()
            if (disabled) return
            const files = Array.from(e.dataTransfer.files)
            if (files.length === 0) return
            await onFiles(files)
        },
        [disabled, onFiles]
    )

    return (
        <div className={className} onDragOver={onDragOver} onDrop={onDrop}>
            {children}
            {isDragging && !disabled && (
                <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center rounded-lg border-2 border-dashed border-[var(--app-link)] bg-[var(--app-link)]/10">
                    <div className="rounded-lg bg-[var(--app-bg)] px-4 py-2 text-sm font-medium text-[var(--app-link)] shadow-lg">
                        {t('composer.dropToAttach')}
                    </div>
                </div>
            )}
        </div>
    )
}

export function DragDropZone({
    children,
    disabled,
}: {
    children: React.ReactNode
    disabled?: boolean
}) {
    const api = useAui()

    const onFiles = useCallback(async (files: File[]) => {
        try {
            for (const file of files) {
                await api.composer().addAttachment(file)
            }
        } catch (error) {
            console.error('Error adding dragged file:', error)
        }
    }, [api])

    return <FileDropZone disabled={disabled} onFiles={onFiles}>{children}</FileDropZone>
}
