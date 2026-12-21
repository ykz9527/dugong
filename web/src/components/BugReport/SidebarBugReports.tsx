import { useEffect, useRef, useState, type CSSProperties } from 'react'
import type { BugReportSummary } from '@hapi/protocol'
import { formatRelativeTime } from '@/lib/relativeTime'
import { useTranslation } from '@/lib/use-translation'
import { getBugReportStatusTone, partitionReporterBugReports } from './bugReportStatus'

function SidebarBugReportRow(props: {
    report: BugReportSummary
    index: number
    onSelect: (reportId: string) => void
}) {
    const { t } = useTranslation()
    const { report } = props
    const tone = getBugReportStatusTone(report.status, 'reporter')
    const statusLabel = report.forwarding === 'pending' && report.status === 'received'
        ? t('bugReport.waitingForward')
        : report.status === 'awaiting_deploy' && report.fixPullRequestState === 'open'
            ? t('bugReport.prAwaitingMerge')
            : report.status === 'awaiting_deploy' && report.fixPullRequestState === 'merged'
                ? t('bugReport.readyToDeploy')
                : t(`bugReport.status.${report.status}`)

    return (
        <button
            type="button"
            data-bug-report-id={report.id}
            onClick={() => props.onSelect(report.id)}
            className={`pw-ledger pw-row-fill flex w-full min-w-0 flex-col gap-0.5 overflow-hidden px-3 py-2.5 text-left text-[15px] transition-colors duration-300 ${
                tone.isSettled ? 'text-[var(--app-hint)]' : 'text-[var(--app-fg)]'
            }`}
            style={{ '--i': props.index } as CSSProperties}
        >
            <span className="flex min-w-0 items-center gap-2.5">
                <span aria-hidden="true" className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${tone.dot}`} />
                <span className="min-w-0 flex-1 truncate">{report.text}</span>
            </span>
            <span className="flex min-w-0 items-center gap-2 pl-4 text-xs leading-4">
                <span
                    className={`min-w-0 flex-1 truncate ${
                        tone.isHot ? 'font-semibold text-[var(--app-accent)]' : 'text-[var(--app-hint)]'
                    }`}
                >
                    {statusLabel}
                </span>
                <span className="shrink-0 tabular-nums text-[var(--app-hint)]">
                    {formatRelativeTime(report.updatedAt || report.createdAt, t)}
                </span>
            </span>
        </button>
    )
}

/**
 * Compact sidebar section showing the current user's own filed bug reports /
 * feature requests. Renders nothing when the user has not filed any reports.
 *
 * - Active reports: expanded by default; heading highlights red only when the
 *   reporter's reply is needed (`needs_info` / `cannot_reproduce`).
 * - Settled-only reports: collapsed by default (matching `Parked`) so finished
 *   history stays quiet and one tap away.
 */
export function SidebarBugReports(props: {
    reports: readonly BugReportSummary[]
    onSelectReport: (reportId: string) => void
}) {
    const { t } = useTranslation()
    const { active, settled, needsReplyCount } = partitionReporterBugReports(props.reports)
    const hasActive = active.length > 0
    const [expanded, setExpanded] = useState(hasActive)
    const [showSettled, setShowSettled] = useState(false)
    const prevActiveCountRef = useRef(active.length)

    // Auto-expand when a newly filed or reopened active report appears.
    useEffect(() => {
        if (active.length > 0 && prevActiveCountRef.current === 0) {
            setExpanded(true)
        }
        prevActiveCountRef.current = active.length
    }, [active.length])

    if (props.reports.length === 0) return null

    const displayCount = hasActive ? active.length : settled.length
    const headingTone = needsReplyCount > 0 ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'

    return (
        <section className="flex flex-col" data-testid="sidebar-bug-reports">
            <h3 className={`pw-eyebrow px-3 pb-2 pt-5 ${headingTone}`}>
                <button
                    type="button"
                    onClick={() => setExpanded((prev) => !prev)}
                    aria-expanded={expanded}
                    className="flex w-full items-baseline gap-2 text-left transition-colors duration-300 hover:text-[var(--app-fg)] focus:outline-none focus-visible:text-[var(--app-fg)]"
                >
                    <span>{t('sidebar.bugReports.title')}</span>
                    <span className={`tabular-nums ${needsReplyCount > 0 ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>
                        {displayCount}
                    </span>
                    <span aria-hidden="true" className="text-[10px] text-[var(--app-hint)]">{expanded ? '▾' : '▸'}</span>
                </button>
            </h3>
            {expanded ? (
                hasActive ? (
                    <>
                        {active.map((report, index) => (
                            <SidebarBugReportRow
                                key={report.id}
                                report={report}
                                index={index}
                                onSelect={props.onSelectReport}
                            />
                        ))}
                        {settled.length > 0 ? (
                            <>
                                <button
                                    type="button"
                                    onClick={() => setShowSettled((prev) => !prev)}
                                    aria-expanded={showSettled}
                                    className="pw-ledger flex w-full items-baseline gap-1.5 px-3 py-2 text-left text-xs font-medium text-[var(--app-hint)] transition-colors hover:text-[var(--app-fg)]"
                                >
                                    <span>{t('sidebar.bugReports.settled', { count: settled.length })}</span>
                                    <span aria-hidden="true" className="text-[10px]">{showSettled ? '▾' : '▸'}</span>
                                </button>
                                {showSettled ? settled.map((report, index) => (
                                    <SidebarBugReportRow
                                        key={report.id}
                                        report={report}
                                        index={active.length + index}
                                        onSelect={props.onSelectReport}
                                    />
                                )) : null}
                            </>
                        ) : null}
                    </>
                ) : (
                    settled.map((report, index) => (
                        <SidebarBugReportRow
                            key={report.id}
                            report={report}
                            index={index}
                            onSelect={props.onSelectReport}
                        />
                    ))
                )
            ) : null}
        </section>
    )
}
