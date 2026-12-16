import { useEffect, useState } from 'react'
import { BUG_REPORT_STATUSES, type BugReportStatus, type BugReportSummary } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { Button } from '@/components/ui/button'
import { settingsFieldClass, settingsSelectClass } from '@/components/settings/SettingsPrimitives'
import { useAddBugReportEvent, useBugReport } from '@/hooks/queries/useBugReports'
import { useTranslation } from '@/lib/use-translation'

function formatTime(at: number): string {
    return new Date(at).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function isOpenStatus(status: BugReportStatus): boolean {
    return status !== 'closed' && status !== 'not_ours' && status !== 'duplicate'
}

function Screenshot(props: { api: ApiClient | null; reportId: string; index: number; workspaceUserId: string | null }) {
    const [url, setUrl] = useState<string | null>(null)
    useEffect(() => {
        if (!props.api) return
        let objectUrl: string | null = null
        let cancelled = false
        props.api.fetchBugReportScreenshot(props.reportId, props.index, props.workspaceUserId)
            .then((blob) => {
                if (cancelled) return
                objectUrl = URL.createObjectURL(blob)
                setUrl(objectUrl)
            })
            .catch(() => {})
        return () => {
            cancelled = true
            if (objectUrl) URL.revokeObjectURL(objectUrl)
        }
    }, [props.api, props.reportId, props.index, props.workspaceUserId])
    if (!url) return <span className="block h-20 w-20 border border-[var(--app-border)]" />
    return (
        <a href={url} target="_blank" rel="noopener noreferrer" className="block h-20 w-20 border border-[var(--app-border)]">
            <img src={url} alt="" className="h-full w-full object-cover" />
        </a>
    )
}

function AdminControls(props: { api: ApiClient | null; reportId: string; status: BugReportStatus; workspaceUserId: string | null }) {
    const { t } = useTranslation()
    const addEvent = useAddBugReportEvent(props.api, props.reportId)
    const [status, setStatus] = useState<BugReportStatus>(props.status)
    const [note, setNote] = useState('')
    useEffect(() => setStatus(props.status), [props.status])
    const changed = status !== props.status || note.trim().length > 0

    return (
        <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
                event.preventDefault()
                if (!changed) return
                addEvent.mutate({
                    workspaceUserId: props.workspaceUserId,
                    status: status !== props.status ? status : undefined,
                    note: note.trim() || undefined
                }, { onSuccess: () => setNote('') })
            }}
        >
            <select
                value={status}
                onChange={(event) => setStatus(event.target.value as BugReportStatus)}
                aria-label={t('bugReport.statusLabel')}
                className={settingsSelectClass}
            >
                {BUG_REPORT_STATUSES.map((value) => (
                    <option key={value} value={value}>{t(`bugReport.status.${value}`)}</option>
                ))}
            </select>
            <input
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder={t('bugReport.notePlaceholder')}
                aria-label={t('bugReport.notePlaceholder')}
                className={settingsFieldClass}
            />
            {addEvent.isError ? <div role="alert" className="text-[13px] text-[var(--app-accent)]">{t('bugReport.updateError')}</div> : null}
            <div>
                <Button type="submit" size="sm" disabled={!changed || addEvent.isPending}>{t('button.save')}</Button>
            </div>
        </form>
    )
}

function BugReportDetail(props: { api: ApiClient | null; id: string; workspaceUserId: string | null; isAdmin: boolean }) {
    const { t } = useTranslation()
    const { data: report, isLoading, isError } = useBugReport(props.api, props.id, props.workspaceUserId)
    const [showContext, setShowContext] = useState(false)

    if (isLoading) return <div className="py-3 text-[13px] text-[var(--app-hint)]">{t('loading')}</div>
    if (isError || !report) return <div className="py-3 text-[13px] text-[var(--app-accent)]">{t('bugReport.loadError')}</div>

    return (
        <div className="flex flex-col gap-4 pb-4 pt-1">
            <p className="whitespace-pre-wrap text-[15px] text-[var(--app-fg)]">{report.text}</p>
            {report.screenshotCount > 0 ? (
                <div className="flex flex-wrap gap-2">
                    {Array.from({ length: report.screenshotCount }, (_, index) => (
                        <Screenshot key={index} api={props.api} reportId={report.id} index={index} workspaceUserId={props.workspaceUserId} />
                    ))}
                </div>
            ) : null}
            <ol className="flex flex-col gap-1.5">
                {report.events.map((event) => (
                    <li key={event.id} className="flex gap-3 text-[13px]">
                        <span className="w-24 shrink-0 tabular-nums text-[var(--app-hint)]">{formatTime(event.at)}</span>
                        <span className="min-w-0 text-[var(--app-fg)]">
                            {event.status ? t(`bugReport.status.${event.status}`) : null}
                            {event.note ? <span className="whitespace-pre-wrap">{event.status ? ' · ' : ''}{event.note}</span> : null}
                            {event.actorName ? <span className="text-[var(--app-hint)]"> · {event.actorName}</span> : null}
                        </span>
                    </li>
                ))}
            </ol>
            {props.isAdmin ? (
                <>
                    <AdminControls api={props.api} reportId={report.id} status={report.status} workspaceUserId={props.workspaceUserId} />
                    <div>
                        <button
                            type="button"
                            onClick={() => setShowContext((value) => !value)}
                            aria-expanded={showContext}
                            className="pw-eyebrow text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                        >
                            {showContext ? '−' : '+'} {t('bugReport.context')}
                        </button>
                        {showContext ? (
                            <pre className="mt-2 max-h-96 overflow-auto bg-[var(--app-subtle-bg)] p-2 font-mono text-[11px] leading-snug text-[var(--app-fg)]">
                                {JSON.stringify(report.context, null, 2)}
                            </pre>
                        ) : null}
                    </div>
                </>
            ) : null}
        </div>
    )
}

export function BugReportList(props: {
    api: ApiClient | null
    reports: BugReportSummary[]
    workspaceUserId: string | null
    isAdmin: boolean
    /** Admin view: show who filed it and on which hub. */
    showReporter?: boolean
    emptyText: string
}) {
    const { t } = useTranslation()
    const [openId, setOpenId] = useState<string | null>(null)

    if (props.reports.length === 0) {
        return <div className="pw-ledger py-3 text-[13px] text-[var(--app-hint)]">{props.emptyText}</div>
    }

    return (
        <ul>
            {props.reports.map((report) => {
                const open = openId === report.id
                return (
                    <li key={report.id} className="pw-ledger">
                        <button
                            type="button"
                            onClick={() => setOpenId(open ? null : report.id)}
                            aria-expanded={open}
                            className="flex min-h-12 w-full items-center gap-3 py-3 text-left"
                        >
                            <span
                                aria-hidden="true"
                                className={`h-2 w-2 shrink-0 rounded-full ${isOpenStatus(report.status) ? 'bg-[var(--app-fg)]' : 'border border-[var(--app-hint)]'}`}
                            />
                            <span className="min-w-0 flex-1">
                                <span className="block truncate text-[15px] text-[var(--app-fg)]">{report.text}</span>
                                {props.showReporter ? (
                                    <span className="block truncate text-[12px] text-[var(--app-hint)]">
                                        {report.reporterName ?? t('bugReport.anonymous')} · {report.sourceHub} · {report.namespace}
                                    </span>
                                ) : null}
                            </span>
                            <span className="shrink-0 text-right text-[12px] font-semibold text-[var(--app-hint)]">
                                <span className="block">{t(`bugReport.status.${report.status}`)}</span>
                                <span className="block font-normal tabular-nums">{formatTime(report.createdAt)}</span>
                            </span>
                        </button>
                        {open ? (
                            <BugReportDetail api={props.api} id={report.id} workspaceUserId={props.workspaceUserId} isAdmin={props.isAdmin} />
                        ) : null}
                    </li>
                )
            })}
        </ul>
    )
}
