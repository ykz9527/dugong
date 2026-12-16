import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { Link } from '@tanstack/react-router'
import {
    BUG_REPORT_CLASSIFICATIONS,
    BUG_REPORT_SEVERITIES,
    BUG_REPORT_STATUSES,
    type BugReport,
    type BugReportClassification,
    type BugReportSeverity,
    type BugReportStatus,
    type BugReportSummary
} from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { ImageAttachmentTile } from '@/components/AssistantChat/ImageAttachmentTile'
import { Button } from '@/components/ui/button'
import { settingsFieldClass, settingsFieldLabelClass, settingsSelectClass } from '@/components/settings/SettingsPrimitives'
import { useAddBugReportEvent, useBugReport, useReplyToBugReport, useUpdateBugReportTriage } from '@/hooks/queries/useBugReports'
import { formatMessageTimestamp } from '@/chat/presentation'
import { formatRelativeTime } from '@/lib/relativeTime'
import { useTranslation } from '@/lib/use-translation'

type Tone = { dot: string; text: string }

const HOT: Tone = { dot: 'bg-[var(--app-accent)]', text: 'text-[var(--app-accent)]' }
const LIVE: Tone = { dot: 'bg-[var(--app-fg)] animate-pulse', text: 'text-[var(--app-hint)]' }
const READY: Tone = { dot: 'bg-[var(--app-fg)]', text: 'text-[var(--app-hint)]' }
const QUIET: Tone = { dot: 'bg-[var(--p-grey-3)]', text: 'text-[var(--app-hint)]' }

/** The three tones of DESIGN.md §2.3: red wants a human, black is live, grey is over. */
const STATUS_TONES: Record<BugReportStatus, Tone> = {
    received: READY,
    queued: READY,
    triaging: LIVE,
    needs_info: HOT,
    needs_human: HOT,
    reproducing: LIVE,
    fixing: LIVE,
    cannot_reproduce: HOT,
    awaiting_deploy: HOT,
    deployed: QUIET,
    closed: QUIET,
    not_ours: QUIET,
    duplicate: QUIET
}

function Screenshot(props: { api: ApiClient | null; reportId: string; index: number; workspaceUserId: string | null }) {
    const { t } = useTranslation()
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
    const name = t('bugReport.screenshotN', { n: props.index + 1 })
    if (!url) return <span className="block h-16 w-24 bg-[var(--app-subtle-bg)]" />
    return <ImageAttachmentTile previewUrl={url} name={name} galleryId={`bug-report-${props.reportId}`} />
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
            <label className="flex flex-col gap-1.5">
                <span className={settingsFieldLabelClass}>{t('bugReport.statusLabel')}</span>
                <select
                    value={status}
                    onChange={(event) => setStatus(event.target.value as BugReportStatus)}
                    className={settingsSelectClass}
                >
                    {BUG_REPORT_STATUSES.map((value) => (
                        <option key={value} value={value}>{t(`bugReport.status.${value}`)}</option>
                    ))}
                </select>
            </label>
            <label className="flex flex-col gap-1.5">
                <span className={settingsFieldLabelClass}>{t('bugReport.noteLabel')}</span>
                <input
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                    placeholder={t('bugReport.notePlaceholder')}
                    className={settingsFieldClass}
                />
            </label>
            {addEvent.isError ? <div role="alert" className="text-[13px] text-[var(--app-accent)]">{t('bugReport.updateError')}</div> : null}
            <div>
                <Button type="submit" size="sm" disabled={!changed || addEvent.isPending}>{t('button.save')}</Button>
            </div>
        </form>
    )
}

function TriageBlock(props: { api: ApiClient | null; report: BugReport; workspaceUserId: string | null }) {
    const { t } = useTranslation()
    const update = useUpdateBugReportTriage(props.api, props.report.id)
    const triage = props.report.triage
    const [classification, setClassification] = useState<BugReportClassification | ''>(triage?.classification ?? '')
    const [severity, setSeverity] = useState<BugReportSeverity>(triage?.severity ?? 'S2')
    useEffect(() => {
        setClassification(triage?.classification ?? '')
        setSeverity(triage?.severity ?? 'S2')
    }, [triage?.classification, triage?.severity])
    const changed = classification !== '' && (classification !== triage?.classification
        || (classification === 'dugong_bug' && severity !== triage?.severity))

    return (
        <div className="flex flex-col gap-3">
            <span className={settingsFieldLabelClass}>{t('bugReport.triage')}</span>
            {triage ? (
                <div className="flex flex-col gap-1 text-[13px]">
                    <span className="text-[var(--app-fg)]">
                        {triage.classification ? t(`bugReport.class.${triage.classification}`) : t('bugReport.triageNone')}
                        {triage.severity ? ` · ${triage.severity}` : ''}
                        {triage.by ? <span className="text-[var(--app-hint)]"> · {t(`bugReport.triageBy.${triage.by}`)}</span> : null}
                    </span>
                    {triage.summary ? <span className="text-[var(--app-fg)]">{triage.summary}</span> : null}
                    {triage.knownIssue ? <span className="text-[var(--app-hint)]">{t('bugReport.knownIssue', { id: triage.knownIssue })}</span> : null}
                    {triage.duplicateOf ? <span className="text-[var(--app-hint)]">{t('bugReport.duplicateOf', { id: triage.duplicateOf.slice(0, 8) })}</span> : null}
                    {triage.error ? <span className="text-[var(--app-accent)]">{triage.error}</span> : null}
                </div>
            ) : (
                <span className="text-[13px] text-[var(--app-hint)]">{t('bugReport.triagePending')}</span>
            )}
            <form
                className="flex flex-wrap items-end gap-4"
                onSubmit={(event) => {
                    event.preventDefault()
                    if (!changed) return
                    update.mutate({
                        workspaceUserId: props.workspaceUserId,
                        classification,
                        severity: classification === 'dugong_bug' ? severity : undefined
                    })
                }}
            >
                <label className="flex flex-col gap-1.5">
                    <span className={settingsFieldLabelClass}>{t('bugReport.classLabel')}</span>
                    <select
                        value={classification}
                        onChange={(event) => setClassification(event.target.value as BugReportClassification)}
                        className={settingsSelectClass}
                    >
                        {classification === '' ? <option value="" disabled>{t('bugReport.triageNone')}</option> : null}
                        {BUG_REPORT_CLASSIFICATIONS.map((value) => (
                            <option key={value} value={value}>{t(`bugReport.class.${value}`)}</option>
                        ))}
                    </select>
                </label>
                {classification === 'dugong_bug' ? (
                    <label className="flex flex-col gap-1.5">
                        <span className={settingsFieldLabelClass}>{t('bugReport.severityLabel')}</span>
                        <select
                            value={severity}
                            onChange={(event) => setSeverity(event.target.value as BugReportSeverity)}
                            className={settingsSelectClass}
                        >
                            {BUG_REPORT_SEVERITIES.map((value) => (
                                <option key={value} value={value}>{t(`bugReport.severity.${value}`)}</option>
                            ))}
                        </select>
                    </label>
                ) : null}
                <Button type="submit" size="sm" disabled={!changed || update.isPending}>{t('button.save')}</Button>
                <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={update.isPending || props.report.status === 'triaging'}
                    onClick={() => update.mutate({ workspaceUserId: props.workspaceUserId, retriage: true })}
                >
                    {t('bugReport.retriage')}
                </Button>
            </form>
            {update.isError ? <div role="alert" className="text-[13px] text-[var(--app-accent)]">{t('bugReport.updateError')}</div> : null}
        </div>
    )
}

function ReplyBox(props: { api: ApiClient | null; reportId: string; workspaceUserId: string | null }) {
    const { t } = useTranslation()
    const reply = useReplyToBugReport(props.api, props.reportId)
    const [text, setText] = useState('')
    return (
        <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
                event.preventDefault()
                const trimmed = text.trim()
                if (!trimmed) return
                reply.mutate({ workspaceUserId: props.workspaceUserId, text: trimmed }, { onSuccess: () => setText('') })
            }}
        >
            <label className="flex flex-col gap-1.5">
                <span className={settingsFieldLabelClass}>{t('bugReport.replyLabel')}</span>
                <input
                    value={text}
                    onChange={(event) => setText(event.target.value)}
                    placeholder={t('bugReport.replyPlaceholder')}
                    className={settingsFieldClass}
                />
            </label>
            {reply.isError ? <div role="alert" className="text-[13px] text-[var(--app-accent)]">{t('bugReport.replyError')}</div> : null}
            <div>
                <Button type="submit" size="sm" disabled={!text.trim() || reply.isPending}>{t('bugReport.send')}</Button>
            </div>
        </form>
    )
}

function BugReportDetail(props: { api: ApiClient | null; id: string; workspaceUserId: string | null; isAdmin: boolean; isReporter: boolean }) {
    const { t } = useTranslation()
    const { data: report, isLoading, isError } = useBugReport(props.api, props.id, props.workspaceUserId)
    const [showContext, setShowContext] = useState(false)

    if (isLoading) return <div className="py-3 text-[13px] text-[var(--app-hint)]">{t('loading')}</div>
    if (isError || !report) return <div className="py-3 text-[13px] text-[var(--app-accent)]">{t('bugReport.loadError')}</div>

    return (
        <div className="flex flex-col gap-4 pb-4 pl-[1.125rem] pt-1">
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
                        <span className="shrink-0 whitespace-nowrap tabular-nums text-[var(--app-hint)]">{formatMessageTimestamp(new Date(event.at))}</span>
                        <span className="min-w-0 text-[var(--app-fg)]">
                            {event.status ? t(`bugReport.status.${event.status}`) : event.kind === 'reply' ? t('bugReport.replied') : null}
                            {event.note ? <span className="whitespace-pre-wrap">{event.status || event.kind === 'reply' ? ' · ' : ''}{event.note}</span> : null}
                            {event.actorName ? <span className="text-[var(--app-hint)]"> · {event.actorName}</span> : null}
                        </span>
                    </li>
                ))}
            </ol>
            {props.isAdmin && report.fix ? (
                <p className="flex flex-wrap gap-x-4 gap-y-1 text-[13px]">
                    {report.fix.sessionId ? (
                        <Link to="/sessions/$sessionId" params={{ sessionId: report.fix.sessionId }} className="pw-underline text-[var(--app-fg)]">
                            {t('bugReport.fixCard')}
                        </Link>
                    ) : (
                        <span className="text-[var(--app-hint)]">{t('bugReport.fixCard')}</span>
                    )}
                    {report.fix.pullRequestUrl ? (
                        <a href={report.fix.pullRequestUrl} target="_blank" rel="noreferrer" className="pw-underline text-[var(--app-fg)]">
                            {t('bugReport.pullRequest')}
                        </a>
                    ) : null}
                </p>
            ) : null}
            {props.isReporter && report.status === 'needs_info' ? (
                <ReplyBox api={props.api} reportId={report.id} workspaceUserId={props.workspaceUserId} />
            ) : null}
            {props.isAdmin && report.forwarding !== null ? (
                <p className="text-[13px] text-[var(--app-hint)]">{t('bugReport.handledOnCenter')}</p>
            ) : null}
            {props.isAdmin ? (
                <>
                    {report.forwarding === null ? (
                        <>
                            <TriageBlock api={props.api} report={report} workspaceUserId={props.workspaceUserId} />
                            <AdminControls api={props.api} reportId={report.id} status={report.status} workspaceUserId={props.workspaceUserId} />
                        </>
                    ) : null}
                    <div>
                        <button
                            type="button"
                            onClick={() => setShowContext((value) => !value)}
                            aria-expanded={showContext}
                            className="pw-eyebrow inline-flex items-center gap-2 text-[var(--app-hint)] transition-colors duration-300 hover:text-[var(--app-fg)]"
                        >
                            <span className="pw-plus" data-open={showContext || undefined} aria-hidden="true" />
                            {t('bugReport.context')}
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
    /** Open this report and scroll to it (from a push). */
    openId?: string
    emptyText: string
}) {
    const { t } = useTranslation()
    const [openId, setOpenId] = useState<string | null>(props.openId ?? null)
    const openRowRef = useRef<HTMLLIElement>(null)
    const present = props.reports.some((report) => report.id === props.openId)
    useEffect(() => {
        if (!props.openId || !present) return
        setOpenId(props.openId)
        requestAnimationFrame(() => openRowRef.current?.scrollIntoView({ block: 'start' }))
    }, [props.openId, present])

    if (props.reports.length === 0) {
        return <div className="pw-ledger py-3 text-[13px] text-[var(--app-hint)]">{props.emptyText}</div>
    }

    return (
        <ul>
            {props.reports.map((report, index) => {
                const open = openId === report.id
                const tone = STATUS_TONES[report.status]
                return (
                    <li key={report.id} ref={open ? openRowRef : undefined} className="pw-ledger scroll-mt-4" style={{ '--i': index } as CSSProperties}>
                        <button
                            type="button"
                            onClick={() => setOpenId(open ? null : report.id)}
                            aria-expanded={open}
                            className="pw-row-fill flex min-h-12 w-full items-center gap-3 py-3 text-left"
                        >
                            <span aria-hidden="true" className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${tone.dot}`} />
                            <span className="min-w-0 flex-1">
                                <span className="block truncate text-[15px] text-[var(--app-fg)]">{report.text}</span>
                                {props.showReporter ? (
                                    <span className="mt-0.5 block truncate text-xs text-[var(--app-hint)]">
                                        {report.reporterName ?? t('bugReport.anonymous')} · {report.sourceHub} · {report.namespace}
                                    </span>
                                ) : null}
                            </span>
                            <span className="shrink-0 text-right text-xs">
                                <span className={`block font-semibold ${tone.text}`}>
                                    {report.forwarding === 'pending' && report.status === 'received'
                                        ? t('bugReport.waitingForward')
                                        : t(`bugReport.status.${report.status}`)}
                                </span>
                                <span className="block text-[var(--app-hint)]" title={new Date(report.createdAt).toLocaleString()}>{formatRelativeTime(report.createdAt, t)}</span>
                            </span>
                            <span className="pw-plus text-[var(--app-fg)]" data-open={open || undefined} aria-hidden="true" />
                        </button>
                        {open ? (
                            <BugReportDetail api={props.api} id={report.id} workspaceUserId={props.workspaceUserId} isAdmin={props.isAdmin} isReporter={!props.showReporter} />
                        ) : null}
                    </li>
                )
            })}
        </ul>
    )
}
