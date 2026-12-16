import { AttachmentPrimitive, useThreadComposerAttachment } from '@assistant-ui/react'
import type { PendingAttachment } from '@assistant-ui/react'
import { AttachmentRemoveIcon as RemoveIcon, ImageAttachmentTile, imageAttachmentRemoveClass } from '@/components/AssistantChat/ImageAttachmentTile'
import { Spinner } from '@/components/Spinner'
import { useComposerParking } from '@/components/AssistantChat/composerParkingContext'

type ComposerAttachmentWithPreview = PendingAttachment & {
    previewUrl?: string
}

function ErrorIcon() {
    return (
        <svg className="h-4 w-4" viewBox="0 0 16 16" fill="none">
            <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
            <path d="M8 5v4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            <circle cx="8" cy="11" r="0.75" fill="currentColor" />
        </svg>
    )
}

export function AttachmentItem() {
    const { name, status, previewUrl } = useThreadComposerAttachment() as ComposerAttachmentWithPreview
    const isParking = useComposerParking()
    const isUploading = status.type === 'running'
    const isError = status.type === 'incomplete'

    if (previewUrl && !isError) {
        return (
            <ImageAttachmentTile
                previewUrl={previewUrl}
                name={name}
                galleryId="composer-attachments"
                uploading={isUploading}
                root={(children, className) => <AttachmentPrimitive.Root className={className}>{children}</AttachmentPrimitive.Root>}
                remove={!isParking ? (
                    <AttachmentPrimitive.Remove
                        className={imageAttachmentRemoveClass}
                        aria-label="Remove attachment"
                        title="Remove attachment"
                    >
                        <RemoveIcon />
                    </AttachmentPrimitive.Remove>
                ) : null}
            />
        )
    }

    return (
        <AttachmentPrimitive.Root className="flex items-center gap-2 rounded-lg bg-[var(--app-subtle-bg)] px-3 py-2 text-base text-[var(--app-fg)]">
            {isUploading ? <Spinner size="sm" label={null} className="text-[var(--app-hint)]" /> : null}
            {isError ? (
                <span className="text-red-500">
                    <ErrorIcon />
                </span>
            ) : null}
            <span className={`max-w-[150px] truncate ${isError ? 'text-red-500 line-through' : ''}`}>{name}</span>
            {isError ? <span className="text-xs text-red-500 whitespace-nowrap">Upload failed</span> : null}
            {!isParking ? (
                <AttachmentPrimitive.Remove
                    className="ml-auto flex h-5 w-5 items-center justify-center rounded text-[var(--app-hint)] transition-colors hover:text-[var(--app-fg)]"
                    aria-label="Remove attachment"
                    title="Remove attachment"
                >
                    <RemoveIcon />
                </AttachmentPrimitive.Remove>
            ) : null}
        </AttachmentPrimitive.Root>
    )
}
