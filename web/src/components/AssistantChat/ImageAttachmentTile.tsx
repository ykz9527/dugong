import type { ReactNode } from 'react'
import { ImagePreview } from '@/components/ImagePreview'
import { Spinner } from '@/components/Spinner'

export function AttachmentRemoveIcon() {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <line x1="3" y1="3" x2="9" y2="9" />
            <line x1="9" y1="3" x2="3" y2="9" />
        </svg>
    )
}

/** The × in the corner of an image tile; for whatever element removes it. */
export const imageAttachmentRemoveClass = 'absolute right-1 top-1 z-10 flex h-6 w-6 items-center justify-center rounded-full bg-black/65 text-white transition-colors hover:bg-black/85 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-white'

/**
 * An attached image as the composer shows it: a 96×64 tile that opens the
 * zoomable preview, the file name over a fade, a spinner while it uploads,
 * and a remove button in the corner. Shared by the chat composer and the
 * problem report form so attaching looks and works the same in both.
 */
export function ImageAttachmentTile(props: {
    previewUrl: string
    name: string
    galleryId: string
    uploading?: boolean
    /** The remove control, already styled with `imageAttachmentRemoveClass`. */
    remove?: ReactNode
    root?: (children: ReactNode, className: string) => ReactNode
}) {
    const className = 'group relative h-16 w-24 overflow-hidden rounded-lg bg-[var(--app-subtle-bg)]'
    const children = (
        <>
            <ImagePreview
                src={props.previewUrl}
                fileName={props.name}
                label={props.name}
                galleryId={props.galleryId}
                buttonClassName="group h-full w-full cursor-zoom-in overflow-hidden rounded-lg text-left"
                imageClassName="h-full w-full object-cover transition-opacity group-hover:opacity-85"
                caption={(
                    <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/70 to-transparent px-1.5 pb-1 pt-3">
                        <span className="block truncate text-[10px] leading-tight text-white">{props.name}</span>
                    </div>
                )}
            />
            {props.uploading ? (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/40">
                    <Spinner size="sm" label={null} className="text-white" />
                </div>
            ) : null}
            {props.remove}
        </>
    )
    return props.root ? props.root(children, className) : <div className={className}>{children}</div>
}
