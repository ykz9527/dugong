import * as DialogPrimitive from '@radix-ui/react-dialog'
import { Link } from '@tanstack/react-router'
import type { BugReportStatus } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { Button } from '@/components/ui/button'
import { useBugReport, useDeployRuns } from '@/hooks/queries/useBugReports'
import { openBugReport } from '@/lib/bugReportOpener'
import { formatRelativeTime } from '@/lib/relativeTime'
import { useTranslation } from '@/lib/use-translation'
import { BugReportDetailBody } from './BugReportList'
import {
    BUG_REPORT_LIFECYCLE_STEPS,
    getBugReportLifecycleProgress,
    getBugReportStatusTone
} from './bugReportStatus'

function ReportLifecycleBar(props: { status: BugReportStatus }) {
    const { t } = useTranslation()
    const progress = getBugReportLifecycleProgress(props.status)
    const reach = `${((progress.stepIndex + 1) / BUG_REPORT_LIFECYCLE_STEPS.length) * 100}%`
    const barClass = progress.terminalNonDeploy
        ? 'bg-[var(--p-grey-3)]'
        : progress.waiting
            ? 'bg-[var(--app-accent)]'
            : 'bg-[var(--app-fg)]'

    return (
        <div className="mt-5">
            <div aria-hidden="true" className="relative h-1 w-full bg-[var(--app-border)]">
                <div className={`h-full transition-all duration-300 ${barClass}`} style={{ width: reach }} />
            </div>
            <ol className="mt-2 grid grid-cols-4 gap-1">
                {BUG_REPORT_LIFECYCLE_STEPS.map((step, index) => {
                    const active = index === progress.stepIndex
                    const passed = index <= progress.stepIndex
                    const label = index === BUG_REPORT_LIFECYCLE_STEPS.length - 1 && progress.terminalNonDeploy
                        ? t(`bugReport.status.${props.status}`)
                        : t(`bugReport.stage.${step}`)
                    return (
                        <li
                            key={step}
                            aria-current={active ? 'step' : undefined}
                            className="flex min-w-0 flex-col gap-0.5"
                        >
                            <span className={`pw-eyebrow tabular-nums ${
                                active && progress.waiting
                                    ? 'text-[var(--app-accent)]'
                                    : passed && !progress.terminalNonDeploy
                                        ? 'text-[var(--app-fg)]'
                                        : 'text-[var(--app-hint)]'
                            }`}>
                                {String(index + 1).padStart(2, '0')}
                            </span>
                            <span className={`truncate text-[12px] font-medium ${
                                passed ? 'text-[var(--app-fg)]' : 'text-[var(--app-hint)]'
                            }`}>
                                {label}
                            </span>
                        </li>
                    )
                })}
            </ol>
        </div>
    )
}

/**
 * Right-side slide-over detail drawer for a single bug/feature report, opened
 * directly from the reporter's left sidebar (or from a push deep link) so they
 * never have to leave their workspace or dig through Settings.
 */
export function BugReportDetailPanel(props: {
    api: ApiClient | null
    reportId: string
    workspaceUserId: string | null
    isAdmin: boolean
    onClose: () => void
}) {
    const { t } = useTranslation()
    const { data: report, isLoading, isError } = useBugReport(props.api, props.reportId, props.workspaceUserId)
    const deploys = useDeployRuns(props.isAdmin ? props.api : null, props.workspaceUserId)
    const tone = report ? getBugReportStatusTone(report.status, props.isAdmin ? 'admin' : 'reporter') : null
    const statusText = report
        ? (report.forwarding === 'pending' && report.status === 'received'
            ? t('bugReport.waitingForward')
            : report.status === 'awaiting_deploy' && report.fix?.pullRequestState === 'open'
                ? t('bugReport.prAwaitingMerge')
                : report.status === 'awaiting_deploy' && report.fix?.pullRequestState === 'merged'
                    ? t('bugReport.readyToDeploy')
                    : t(`bugReport.status.${report.status}`))
        : ''
    const isReporter = report
        ? (report.reporterId === null
            ? props.workspaceUserId === null
            : report.reporterId === props.workspaceUserId)
        : false

    return (
        <DialogPrimitive.Root open onOpenChange={(open) => { if (!open) props.onClose() }}>
            <DialogPrimitive.Portal>
                <DialogPrimitive.Overlay className="pw-overlay fixed inset-0 z-50 bg-black/20" />
                <DialogPrimitive.Content asChild aria-modal="true" aria-describedby={undefined}>
                    <aside
                        data-testid="bug-report-detail-panel"
                        className="pw-panel-in fixed inset-y-0 right-0 z-50 flex h-full w-full max-w-md flex-col overflow-hidden border-l border-[var(--app-rule)] bg-[var(--app-bg)] focus:outline-none"
                    >
                        <header className="border-b border-[var(--app-rule)] px-5 pb-5 pt-4">
                            <div className="flex items-start gap-3">
                                <div className="min-w-0 flex-1">
                                    <p className="pw-eyebrow flex items-center gap-2 text-[var(--app-hint)]">
                                        {tone ? (
                                            <span aria-hidden="true" className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${tone.dot}`} />
                                        ) : null}
                                        <span className={tone?.isHot ? 'text-[var(--app-accent)]' : undefined}>
                                            {report ? statusText : t('bugReport.settingsTitle')}
                                        </span>
                                        {report ? (
                                            <span className="tabular-nums text-[var(--app-hint)]">
                                                · {formatRelativeTime(report.updatedAt || report.createdAt, t)}
                                            </span>
                                        ) : null}
                                    </p>
                                    <DialogPrimitive.Title className="mt-1.5 line-clamp-2 break-words text-[18px] font-medium leading-[1.3] tracking-[-0.02em] text-[var(--app-fg)]">
                                        {report ? report.text : t('bugReport.settingsTitle')}
                                    </DialogPrimitive.Title>
                                </div>
                                <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    onClick={props.onClose}
                                    aria-label={t('board.detail.close')}
                                    className="w-8 shrink-0 px-0"
                                >
                                    ✕
                                </Button>
                            </div>
                            {report ? <ReportLifecycleBar status={report.status} /> : null}
                        </header>

                        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-6 pt-5">
                            {isLoading ? (
                                <div className="py-3 text-[13px] text-[var(--app-hint)]">{t('loading')}</div>
                            ) : isError || !report ? (
                                <div className="py-3 text-[13px] text-[var(--app-accent)]">{t('bugReport.loadError')}</div>
                            ) : (
                                <BugReportDetailBody
                                    api={props.api}
                                    report={report}
                                    workspaceUserId={props.workspaceUserId}
                                    isAdmin={props.isAdmin}
                                    isReporter={isReporter}
                                    showAdminControls={props.isAdmin}
                                    deployRuns={deploys.data?.runs}
                                    deployConfigured={deploys.data?.configured}
                                    onNavigateSession={props.onClose}
                                />
                            )}
                        </div>

                        <footer className="flex flex-wrap items-center gap-2 border-t border-[var(--app-rule)] px-5 py-4">
                            {props.isAdmin && report ? (
                                <Button asChild variant="outline" size="sm">
                                    <Link
                                        to="/console/reports"
                                        search={{ report: report.id }}
                                        onClick={props.onClose}
                                    >
                                        {t('bugReport.manageInConsole')}
                                    </Link>
                                </Button>
                            ) : null}
                            <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                    props.onClose()
                                    openBugReport()
                                }}
                            >
                                {t('bugReport.title')}
                            </Button>
                            <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="ml-auto"
                                onClick={props.onClose}
                            >
                                {t('button.close')}
                            </Button>
                        </footer>
                    </aside>
                </DialogPrimitive.Content>
            </DialogPrimitive.Portal>
        </DialogPrimitive.Root>
    )
}
