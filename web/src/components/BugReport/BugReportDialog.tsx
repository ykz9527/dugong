import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type FormEvent, type KeyboardEvent } from 'react'
import {
    BUG_REPORT_MAX_SCREENSHOT_BYTES,
    BUG_REPORT_MAX_SCREENSHOTS,
    BUG_REPORT_MAX_TEXT,
    BUG_REPORT_SCREENSHOT_TYPES,
    type BugReport
} from '@hapi/protocol'
import { ApiError, type ApiClient } from '@/api/client'
import { Button } from '@/components/ui/button'
import { CloseIcon } from '@/components/icons'
import { AttachmentIcon } from '@/components/AssistantChat/ComposerButtons'
import { FileDropZone } from '@/components/AssistantChat/DragDropZone'
import { AttachmentRemoveIcon, ImageAttachmentTile, imageAttachmentRemoveClass } from '@/components/AssistantChat/ImageAttachmentTile'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { settingsFieldLabelClass, settingsSelectClass } from '@/components/settings/SettingsPrimitives'
import { useCreateBugReport } from '@/hooks/queries/useBugReports'
import { useSession } from '@/hooks/queries/useSession'
import { useWorkspaceUsers } from '@/hooks/queries/useWorkspaceUsers'
import { useActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import { closeBugReport, openBugReportDetail, setStoredReporterId, useBugReportRequest, useStoredReporterId } from '@/lib/bugReportOpener'
import { buildClientContext } from '@/lib/errorRing'
import { isImeComposing } from '@/lib/ime'
import { getSessionTitle } from '@/lib/sessionTitle'
import { useTranslation } from '@/lib/use-translation'
import { shrinkScreenshot, type ScreenshotType } from './shrinkScreenshot'

type Shot = { blob: Blob; url: string; name: string; mimeType: ScreenshotType }

function isScreenshotType(type: string): type is ScreenshotType {
    return (BUG_REPORT_SCREENSHOT_TYPES as readonly string[]).includes(type)
}

async function toBase64(blob: Blob): Promise<string> {
    const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(reader.error ?? new Error('read failed'))
        reader.readAsDataURL(blob)
    })
    return dataUrl.slice(dataUrl.indexOf(',') + 1)
}

function errorKey(error: unknown): string {
    if (typeof navigator !== 'undefined' && !navigator.onLine) return 'bugReport.errorOffline'
    if (error instanceof ApiError) {
        if (error.status === 429) return 'bugReport.errorTooMany'
        if (error.status === 413) return 'bugReport.screenshotTooLarge'
        return 'bugReport.error'
    }
    // fetch() itself threw: no answer from the hub.
    return error instanceof TypeError ? 'bugReport.errorOffline' : 'bugReport.error'
}

/**
 * The report form. Mounted once at the app root and opened with
 * `openBugReport()`. What the person wrote survives closing it by accident:
 * the draft is only cleared once a report has been sent.
 */
export function BugReportDialog(props: { api: ApiClient | null }) {
    const { t } = useTranslation()
    const request = useBugReportRequest()
    const activeUserId = useActiveWorkspaceUserId()
    const storedReporterId = useStoredReporterId()
    const { workspaceUsers } = useWorkspaceUsers(request && !activeUserId ? props.api : null)
    const create = useCreateBugReport(props.api)
    const [text, setText] = useState('')
    const [shots, setShots] = useState<Shot[]>([])
    const [attachSession, setAttachSession] = useState(true)
    const [includeBodies, setIncludeBodies] = useState(false)
    const [showDetails, setShowDetails] = useState(false)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [filed, setFiled] = useState<BugReport | null>(null)
    const fileInputRef = useRef<HTMLInputElement>(null)
    const textRef = useRef(text)
    textRef.current = text

    // Object URLs of the previews: revoked on removal, after sending, and on unmount.
    const urlsRef = useRef<Set<string>>(new Set())
    const revokeAll = () => {
        for (const url of urlsRef.current) URL.revokeObjectURL(url)
        urlsRef.current.clear()
    }
    useEffect(() => revokeAll, [])

    // A new request: attach its session again, show the form, and start from
    // the error it carries unless there is a draft already.
    useEffect(() => {
        if (!request) return
        setAttachSession(true)
        setIncludeBodies(false)
        setShowDetails(false)
        setError(null)
        setFiled(null)
        if (request.prefill && textRef.current.trim().length === 0) setText(request.prefill)
    }, [request?.nonce])

    const reporterId = activeUserId
        ?? (storedReporterId && workspaceUsers.some((user) => user.id === storedReporterId) ? storedReporterId : null)
    const sessionId = request?.sessionId && attachSession ? request.sessionId : undefined
    // The session page has this cached; from elsewhere it is one fetch.
    const { session: attachedSession } = useSession(props.api, request?.sessionId ?? null)
    const sessionTitle = attachedSession
        ? getSessionTitle(attachedSession)
        : request?.sessionId?.slice(0, 8) ?? null

    const preview = useMemo(
        () => (showDetails ? JSON.stringify(buildClientContext(), null, 2) : ''),
        [showDetails]
    )

    const addFiles = async (files: readonly File[]) => {
        setError(null)
        const room = BUG_REPORT_MAX_SCREENSHOTS - shots.length
        const next: Shot[] = []
        const images = files.filter((entry) => entry.type.startsWith('image/'))
        if (images.length < files.length) setError(t('bugReport.imagesOnly'))
        for (const file of images.slice(0, room)) {
            const shrunk = await shrinkScreenshot(file)
            if (!shrunk || !isScreenshotType(shrunk.mimeType) || shrunk.blob.size > BUG_REPORT_MAX_SCREENSHOT_BYTES) {
                setError(t('bugReport.screenshotTooLarge'))
                continue
            }
            const url = URL.createObjectURL(shrunk.blob)
            urlsRef.current.add(url)
            next.push({ blob: shrunk.blob, url, name: file.name || 'screenshot', mimeType: shrunk.mimeType })
        }
        if (next.length > 0) setShots((current) => [...current, ...next].slice(0, BUG_REPORT_MAX_SCREENSHOTS))
    }

    const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
        const files = Array.from(event.clipboardData.files)
        if (files.length === 0) return
        event.preventDefault()
        void addFiles(files)
    }

    const submit = async () => {
        if (!text.trim() || busy) return
        setBusy(true)
        setError(null)
        try {
            const screenshots = await Promise.all(shots.map(async (shot) => ({
                mimeType: shot.mimeType,
                content: await toBase64(shot.blob)
            })))
            const report = await create.mutateAsync({
                text: text.trim(),
                workspaceUserId: reporterId,
                sessionId,
                includeMessageBodies: sessionId ? includeBodies : undefined,
                client: buildClientContext(),
                screenshots
            })
            setFiled(report)
            setText('')
            setShots([])
            revokeAll()
        } catch (caught) {
            setError(t(errorKey(caught)))
        } finally {
            setBusy(false)
        }
    }

    const handleSubmit = (event: FormEvent) => {
        event.preventDefault()
        void submit()
    }

    const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
        if (isImeComposing(event)) return
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            void submit()
        }
    }

    const removeShot = (index: number) => {
        const shot = shots[index]
        if (shot) {
            URL.revokeObjectURL(shot.url)
            urlsRef.current.delete(shot.url)
        }
        setShots((current) => current.filter((_, i) => i !== index))
    }

    return (
        <Dialog open={request !== null} onOpenChange={(open) => !open && closeBugReport()}>
            <DialogContent className="max-w-md">
                <DialogHeader className="pr-0">
                    <DialogTitle className="min-h-6 px-10 text-center leading-6">
                        {filed ? t('bugReport.received') : t('bugReport.title')}
                    </DialogTitle>
                </DialogHeader>
                {filed ? (
                    <div className="mt-4 flex flex-col gap-4">
                        <p className="whitespace-pre-wrap text-[15px] text-[var(--app-fg)]">{filed.text}</p>
                        <p className="text-[13px] text-[var(--app-hint)]">{filed.reporterId ? t('bugReport.receivedHintPush') : t('bugReport.receivedHint')}</p>
                        <div className="flex items-center justify-between gap-2">
                            <Button type="button" variant="outline" onClick={closeBugReport}>{t('button.close')}</Button>
                            <Button
                                type="button"
                                onClick={() => {
                                    const reportId = filed.id
                                    closeBugReport()
                                    openBugReportDetail(reportId)
                                }}
                            >
                                {t('bugReport.viewDetail')}
                            </Button>
                        </div>
                    </div>
                ) : (
                    <form onSubmit={handleSubmit} className="mt-4 flex flex-col gap-4">
                        {/* Same box as the chat composer: images on top, text, paperclip below;
                            paste or drop images anywhere on it. */}
                        <FileDropZone className="relative" disabled={busy} onFiles={addFiles}>
                            <div className="overflow-hidden border border-[var(--app-rule)] bg-[var(--app-dialog-bg)] transition-[border-color] duration-300 focus-within:border-[var(--app-accent)]">
                                {shots.length > 0 ? (
                                    <div className="flex flex-wrap gap-2 px-4 pt-3">
                                        {shots.map((shot, index) => (
                                            <ImageAttachmentTile
                                                key={shot.url}
                                                previewUrl={shot.url}
                                                name={shot.name}
                                                galleryId="bug-report-screenshots"
                                                remove={(
                                                    <button
                                                        type="button"
                                                        onClick={() => removeShot(index)}
                                                        className={imageAttachmentRemoveClass}
                                                        aria-label={t('bugReport.removeScreenshot')}
                                                        title={t('bugReport.removeScreenshot')}
                                                    >
                                                        <AttachmentRemoveIcon />
                                                    </button>
                                                )}
                                            />
                                        ))}
                                    </div>
                                ) : null}
                                <div className="px-4 py-3">
                                    <textarea
                                        value={text}
                                        onChange={(event) => setText(event.target.value)}
                                        onPaste={handlePaste}
                                        onKeyDown={handleKeyDown}
                                        placeholder={t('bugReport.placeholder')}
                                        aria-label={t('bugReport.textLabel')}
                                        maxLength={BUG_REPORT_MAX_TEXT}
                                        rows={3}
                                        autoFocus
                                        className="block w-full resize-none bg-transparent text-base leading-snug text-[var(--app-fg)] placeholder-[var(--app-hint)] focus:outline-none"
                                    />
                                </div>
                                <div className="flex shrink-0 items-center gap-1 px-2 pb-2">
                                    <button
                                        type="button"
                                        onClick={() => fileInputRef.current?.click()}
                                        disabled={busy || shots.length >= BUG_REPORT_MAX_SCREENSHOTS}
                                        aria-label={t('bugReport.addScreenshot')}
                                        title={t('bugReport.addScreenshot')}
                                        className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-fg)]/60 transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] disabled:cursor-not-allowed disabled:opacity-50"
                                    >
                                        <AttachmentIcon />
                                    </button>
                                    <input
                                        ref={fileInputRef}
                                        type="file"
                                        accept="image/*"
                                        multiple
                                        className="hidden"
                                        onChange={(event) => {
                                            void addFiles(Array.from(event.target.files ?? []))
                                            event.target.value = ''
                                        }}
                                    />
                                </div>
                            </div>
                        </FileDropZone>

                        {request?.sessionId && attachSession ? (
                            <div className="flex flex-col gap-2">
                                <span className="inline-flex max-w-full items-center gap-2 self-start rounded-full border border-[var(--app-border)] py-1 pl-3 pr-1 text-[13px] text-[var(--app-fg)]">
                                    <span className="truncate">{t('bugReport.sessionAttached', { title: sessionTitle ?? '' })}</span>
                                    <button
                                        type="button"
                                        aria-label={t('bugReport.detachSession')}
                                        onClick={() => setAttachSession(false)}
                                        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors duration-300 hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                                    >
                                        <CloseIcon className="h-3 w-3" />
                                    </button>
                                </span>
                                <label className="flex cursor-pointer items-start gap-2 text-[13px] text-[var(--app-fg)]">
                                    <input
                                        type="checkbox"
                                        checked={includeBodies}
                                        onChange={(event) => setIncludeBodies(event.target.checked)}
                                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--app-fg)]"
                                    />
                                    <span>{t('bugReport.includeBodies')}</span>
                                </label>
                            </div>
                        ) : null}

                        {!activeUserId && workspaceUsers.length > 0 ? (
                            <label className="flex flex-col gap-1.5">
                                <span className={settingsFieldLabelClass}>{t('bugReport.reporter')}</span>
                                <select
                                    value={reporterId ?? ''}
                                    onChange={(event) => setStoredReporterId(event.target.value || null)}
                                    className={`${settingsSelectClass} w-full`}
                                >
                                    <option value="">{t('bugReport.reporterNone')}</option>
                                    {workspaceUsers.map((user) => (
                                        <option key={user.id} value={user.id}>{user.name}</option>
                                    ))}
                                </select>
                            </label>
                        ) : null}

                        <div>
                            <button
                                type="button"
                                onClick={() => setShowDetails((value) => !value)}
                                className="pw-eyebrow inline-flex items-center gap-2 text-[var(--app-hint)] transition-colors duration-300 hover:text-[var(--app-fg)]"
                                aria-expanded={showDetails}
                            >
                                <span className="pw-plus" data-open={showDetails || undefined} aria-hidden="true" />
                                {t('bugReport.attached')}
                            </button>
                            {showDetails ? (
                                <div className="mt-2 flex flex-col gap-2">
                                    <p className="text-[13px] text-[var(--app-hint)]">
                                        {sessionId ? t('bugReport.attachedHubSession') : t('bugReport.attachedHub')}
                                    </p>
                                    <pre className="max-h-48 overflow-auto bg-[var(--app-subtle-bg)] p-2 font-mono text-[11px] leading-snug text-[var(--app-fg)]">
                                        {preview}
                                    </pre>
                                </div>
                            ) : null}
                        </div>

                        {error ? (
                            <div role="alert" className="text-[13px] text-[var(--app-accent)]">{error}</div>
                        ) : null}

                        <div className="flex items-center justify-between gap-2">
                            <Button type="button" variant="outline" onClick={closeBugReport} disabled={busy}>
                                {t('button.cancel')}
                            </Button>
                            <Button type="submit" disabled={busy || !text.trim()} title={t('bugReport.sendShortcut')}>
                                {busy ? t('bugReport.sending') : t('bugReport.send')}
                            </Button>
                        </div>
                    </form>
                )}
            </DialogContent>
        </Dialog>
    )
}
