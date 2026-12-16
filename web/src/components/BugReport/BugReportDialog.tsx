import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type FormEvent } from 'react'
import { useNavigate } from '@tanstack/react-router'
import {
    BUG_REPORT_MAX_SCREENSHOT_BYTES,
    BUG_REPORT_MAX_SCREENSHOTS,
    BUG_REPORT_MAX_TEXT,
    BUG_REPORT_SCREENSHOT_TYPES,
    type BugReport
} from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useCreateBugReport } from '@/hooks/queries/useBugReports'
import { useActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import { buildClientContext } from '@/lib/errorRing'
import { useTranslation } from '@/lib/use-translation'

type ScreenshotType = typeof BUG_REPORT_SCREENSHOT_TYPES[number]

type Shot = { file: File; url: string; mimeType: ScreenshotType }

function isScreenshotType(type: string): type is ScreenshotType {
    return (BUG_REPORT_SCREENSHOT_TYPES as readonly string[]).includes(type)
}

async function toBase64(file: File): Promise<string> {
    const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(reader.error ?? new Error('read failed'))
        reader.readAsDataURL(file)
    })
    return dataUrl.slice(dataUrl.indexOf(',') + 1)
}

export function BugReportDialog(props: {
    isOpen: boolean
    onClose: () => void
    api: ApiClient | null
    /** The session the report is about; attaches its state and recent messages. */
    sessionId?: string
}) {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const workspaceUserId = useActiveWorkspaceUserId()
    const create = useCreateBugReport(props.api)
    const [text, setText] = useState('')
    const [shots, setShots] = useState<Shot[]>([])
    const [includeBodies, setIncludeBodies] = useState(false)
    const [showDetails, setShowDetails] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [filed, setFiled] = useState<BugReport | null>(null)
    const fileInputRef = useRef<HTMLInputElement>(null)

    // Object URLs of the previews, revoked when a shot is removed, the dialog
    // reopens, or the component goes away.
    const urlsRef = useRef<Set<string>>(new Set())
    const revokeAll = () => {
        for (const url of urlsRef.current) URL.revokeObjectURL(url)
        urlsRef.current.clear()
    }
    useEffect(() => revokeAll, [])

    useEffect(() => {
        if (!props.isOpen) return
        revokeAll()
        setText('')
        setShots([])
        setIncludeBodies(false)
        setShowDetails(false)
        setError(null)
        setFiled(null)
    }, [props.isOpen])

    const preview = useMemo(
        () => (showDetails ? JSON.stringify(buildClientContext(), null, 2) : ''),
        [showDetails]
    )

    const addFiles = (files: readonly File[]) => {
        const next: Shot[] = []
        for (const file of files) {
            if (shots.length + next.length >= BUG_REPORT_MAX_SCREENSHOTS) break
            if (!isScreenshotType(file.type)) continue
            if (file.size > BUG_REPORT_MAX_SCREENSHOT_BYTES) {
                setError(t('bugReport.screenshotTooLarge'))
                continue
            }
            const url = URL.createObjectURL(file)
            urlsRef.current.add(url)
            next.push({ file, url, mimeType: file.type })
        }
        if (next.length > 0) setShots((current) => [...current, ...next])
    }

    const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
        const files = Array.from(event.clipboardData.files)
        if (files.length === 0) return
        event.preventDefault()
        addFiles(files)
    }

    const handleSubmit = async (event: FormEvent) => {
        event.preventDefault()
        if (!text.trim() || create.isPending) return
        setError(null)
        try {
            const screenshots = await Promise.all(shots.map(async (shot) => ({
                mimeType: shot.mimeType,
                content: await toBase64(shot.file)
            })))
            const report = await create.mutateAsync({
                text: text.trim(),
                workspaceUserId,
                sessionId: props.sessionId,
                includeMessageBodies: props.sessionId ? includeBodies : undefined,
                client: buildClientContext(),
                screenshots
            })
            setFiled(report)
        } catch {
            setError(t('bugReport.error'))
        }
    }

    return (
        <Dialog open={props.isOpen} onOpenChange={(open) => !open && props.onClose()}>
            <DialogContent className="max-w-md">
                <DialogHeader className="pr-0">
                    <DialogTitle className="min-h-6 px-10 text-center leading-6">
                        {filed ? t('bugReport.received') : t('bugReport.title')}
                    </DialogTitle>
                </DialogHeader>
                {filed ? (
                    <div className="mt-4 flex flex-col gap-4">
                        <p className="text-[15px] text-[var(--app-fg)]">{filed.text}</p>
                        <p className="text-[13px] text-[var(--app-hint)]">{t('bugReport.receivedHint')}</p>
                        <div className="flex items-center justify-between gap-2">
                            <Button type="button" variant="outline" onClick={props.onClose}>{t('button.close')}</Button>
                            <Button
                                type="button"
                                onClick={() => {
                                    props.onClose()
                                    void navigate({ to: '/settings/bug-reports' })
                                }}
                            >
                                {t('bugReport.viewMine')}
                            </Button>
                        </div>
                    </div>
                ) : (
                    <form onSubmit={(event) => void handleSubmit(event)} className="mt-4 flex flex-col gap-4">
                        <textarea
                            value={text}
                            onChange={(event) => setText(event.target.value)}
                            onPaste={handlePaste}
                            placeholder={t('bugReport.placeholder')}
                            aria-label={t('bugReport.title')}
                            maxLength={BUG_REPORT_MAX_TEXT}
                            rows={3}
                            autoFocus
                            className="w-full resize-none rounded-none border-0 border-b border-[var(--app-rule)] bg-transparent pb-2 pt-2 text-[17px] leading-[1.35] text-[var(--app-fg)] outline-none placeholder:text-[var(--app-hint)] focus:border-[var(--app-accent)]"
                        />

                        <div className="flex flex-wrap items-center gap-2">
                            {shots.map((shot, index) => (
                                <span key={shot.url} className="relative h-14 w-14 shrink-0 border border-[var(--app-border)]">
                                    <img src={shot.url} alt="" className="h-full w-full object-cover" />
                                    <button
                                        type="button"
                                        aria-label={t('bugReport.removeScreenshot')}
                                        onClick={() => {
                                            URL.revokeObjectURL(shot.url)
                                            urlsRef.current.delete(shot.url)
                                            setShots((current) => current.filter((_, i) => i !== index))
                                        }}
                                        className="absolute -right-2 -top-2 flex h-5 w-5 items-center justify-center rounded-full bg-[var(--app-fg)] text-[11px] text-[var(--app-bg)]"
                                    >
                                        ×
                                    </button>
                                </span>
                            ))}
                            {shots.length < BUG_REPORT_MAX_SCREENSHOTS ? (
                                <Button type="button" variant="secondary" size="sm" onClick={() => fileInputRef.current?.click()}>
                                    {t('bugReport.addScreenshot')}
                                </Button>
                            ) : null}
                            <input
                                ref={fileInputRef}
                                type="file"
                                accept={BUG_REPORT_SCREENSHOT_TYPES.join(',')}
                                multiple
                                className="hidden"
                                onChange={(event) => {
                                    addFiles(Array.from(event.target.files ?? []))
                                    event.target.value = ''
                                }}
                            />
                        </div>

                        {props.sessionId ? (
                            <label className="flex cursor-pointer items-start gap-2 text-[13px] text-[var(--app-fg)]">
                                <input
                                    type="checkbox"
                                    checked={includeBodies}
                                    onChange={(event) => setIncludeBodies(event.target.checked)}
                                    className="mt-0.5 accent-[var(--app-fg)]"
                                />
                                <span>{t('bugReport.includeBodies')}</span>
                            </label>
                        ) : null}

                        {workspaceUserId ? null : (
                            <p className="text-[13px] text-[var(--app-badge-warning-text)]">{t('bugReport.noUser')}</p>
                        )}

                        <div>
                            <button
                                type="button"
                                onClick={() => setShowDetails((value) => !value)}
                                className="pw-eyebrow text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                                aria-expanded={showDetails}
                            >
                                {showDetails ? '−' : '+'} {t('bugReport.attached')}
                            </button>
                            {showDetails ? (
                                <div className="mt-2 flex flex-col gap-2">
                                    <p className="text-[13px] text-[var(--app-hint)]">
                                        {props.sessionId ? t('bugReport.attachedHubSession') : t('bugReport.attachedHub')}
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
                            <Button type="button" variant="outline" onClick={props.onClose} disabled={create.isPending}>
                                {t('button.cancel')}
                            </Button>
                            <Button type="submit" disabled={create.isPending || !text.trim()}>
                                {create.isPending ? t('bugReport.sending') : t('bugReport.send')}
                            </Button>
                        </div>
                    </form>
                )}
            </DialogContent>
        </Dialog>
    )
}
