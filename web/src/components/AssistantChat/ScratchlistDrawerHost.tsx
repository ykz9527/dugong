import { useCallback } from 'react'
import { flushSync } from 'react-dom'
import { useAui } from '@assistant-ui/react'
import { isHubScratchlistAttachmentPath, type MessageDeliveryMode } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import type { AttachmentMetadata } from '@/types/api'
import type { SendMessageAcceptance } from '@/hooks/mutations/useSendMessage'
import type { ScratchlistEntry } from '@/lib/scratchlist'
import type { useHubScratchlist } from '@/lib/use-hub-scratchlist'
import {
    rehydrateScratchlistAttachmentsToComposer,
    stageScratchlistAttachmentsForComposeSend,
} from '@/lib/scratchlistAttachmentFlow'
import { ScratchlistDrawer } from '@/components/AssistantChat/ScratchlistPanel'

/**
 * True if the keystroke matches the scratchlist-mode toggle shortcut
 * (Ctrl/Cmd + Shift + S, no Alt). Pure / exported for unit tests.
 */
export function isScratchlistToggleHotkey(e: {
    metaKey: boolean
    ctrlKey: boolean
    shiftKey: boolean
    altKey: boolean
    key: string
}): boolean {
    if (!(e.metaKey || e.ctrlKey)) return false
    if (!e.shiftKey) return false
    if (e.altKey) return false
    return e.key === 'S' || e.key === 's'
}

/**
 * True when the scratchlist hotkey should be SKIPPED for the given event
 * target (dialogs, single-line inputs, selects, contentEditable hosts).
 * Textareas remain allowed so the shortcut works from the composer.
 */
export function isScratchlistHotkeyBlockedTarget(
    target: EventTarget | null,
    boundary?: HTMLElement | null,
): boolean {
    if (!(target instanceof HTMLElement)) return false
    const dialog = target.closest('[role="dialog"]')
    if (dialog !== null && (!boundary || boundary.contains(dialog))) return true
    if (target.closest('[data-testid="rich-composer-input"]') !== null) return false
    if (target instanceof HTMLInputElement) return true
    if (target instanceof HTMLSelectElement) return true
    if (target.isContentEditable === true) return true
    return target.getAttribute('contenteditable') === 'true'
}

/**
 * Decide whether a submit should be routed to the per-session scratchlist
 * or to the regular chat send. Scratchlist entries support text and hub-
 * stored attachments; scheduled sends still fall through to chat.
 */
export function shouldRouteToScratchlist(
    scratchlistMode: boolean,
    attachments: AttachmentMetadata[] | undefined,
    scheduledAt: number | null | undefined,
): boolean {
    if (!scratchlistMode) return false
    if (scheduledAt != null) return false
    return (attachments ?? []).every((att) => isHubScratchlistAttachmentPath(att.path))
}

/**
 * Mounts the per-session scratchlist drawer above a composer. Shared by
 * SessionChat and AssistantChat so AssistantChat does not pull the lazy
 * SessionChat chunk into the main bundle.
 */
export function ScratchlistDrawerHost(props: {
    sessionId: string
    api: ApiClient
    entries: ReturnType<typeof useHubScratchlist>['entries']
    onMove: ReturnType<typeof useHubScratchlist>['move']
    onDelete: ReturnType<typeof useHubScratchlist>['remove']
    onSend: (
        text: string,
        attachments?: AttachmentMetadata[],
        scheduledAt?: number | null,
        deliveryMode?: MessageDeliveryMode,
    ) => Promise<boolean | SendMessageAcceptance>
    onExitScratchlistMode: () => void
    /** Optional resolver for inactive sessions (e.g. waking a stopped assistant before upload). */
    resolveUploadSessionId?: () => Promise<string>
    disabled?: boolean
}) {
    const assistantApi = useAui()
    const handlePromoteToComposer = useCallback(async (entry: ScratchlistEntry) => {
        if (props.disabled) return
        assistantApi.composer().setText(entry.text)
        // Exit scratchlist mode before rehydrating attachments so addAttachment
        // uses the normal chat upload adapter (not the scratchlist hub adapter).
        flushSync(() => {
            props.onExitScratchlistMode()
        })
        if (entry.attachments && entry.attachments.length > 0) {
            await rehydrateScratchlistAttachmentsToComposer(
                props.api,
                props.sessionId,
                entry.attachments,
                assistantApi.composer()
            )
        }
    }, [assistantApi, props.api, props.disabled, props.onExitScratchlistMode, props.sessionId])
    const handlePromoteToQueue = useCallback(async (entry: ScratchlistEntry) => {
        if (props.disabled) return false
        let attachments: AttachmentMetadata[] | undefined
        if (entry.attachments && entry.attachments.length > 0) {
            const uploadSessionId = props.resolveUploadSessionId
                ? await props.resolveUploadSessionId()
                : props.sessionId
            attachments = await stageScratchlistAttachmentsForComposeSend(
                props.api,
                uploadSessionId,
                entry.attachments
            )
        }
        // This action is explicitly labelled “Send to queue”. It must retain
        // that contract even when the Pi session is actively thinking.
        const accepted = await props.onSend(entry.text, attachments, undefined, 'queue')
        if (accepted) {
            props.onExitScratchlistMode()
        }
        return Boolean(accepted)
    }, [props.api, props.disabled, props.onSend, props.onExitScratchlistMode, props.resolveUploadSessionId, props.sessionId])
    return (
        <ScratchlistDrawer
            entries={props.entries}
            sessionId={props.sessionId}
            api={props.api}
            onMove={props.onMove}
            onDelete={props.onDelete}
            onPromoteToComposer={handlePromoteToComposer}
            onPromoteToQueue={handlePromoteToQueue}
            disabled={props.disabled}
        />
    )
}
