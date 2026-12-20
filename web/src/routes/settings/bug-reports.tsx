import { useSearch } from '@tanstack/react-router'
import { BugReportList } from '@/components/BugReport/BugReportList'
import { DeployRunList } from '@/components/BugReport/DeployRunList'
import { SettingsPageContent, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { Button } from '@/components/ui/button'
import { useBugReportList, useDeployRuns } from '@/hooks/queries/useBugReports'
import { useAppContext } from '@/lib/app-context'
import { openBugReport, useBugReporterId } from '@/lib/bugReportOpener'
import { useTranslation } from '@/lib/use-translation'

export default function SettingsBugReportsPage() {
    const { t } = useTranslation()
    const { api } = useAppContext()
    const reporterId = useBugReporterId()
    const mine = useBugReportList(api, reporterId, 'mine')
    const isAdmin = mine.data?.isAdmin === true
    const all = useBugReportList(isAdmin ? api : null, reporterId, 'all')
    const deploys = useDeployRuns(isAdmin ? api : null, reporterId)
    const { report: openReportId } = useSearch({ strict: false }) as { report?: string }

    return (
        <SettingsPageContent>
            <div>
                <Button type="button" size="sm" onClick={() => openBugReport()}>{t('bugReport.title')}</Button>
            </div>

            <SettingsSection title={t('bugReport.mine')}>
                {mine.isError ? (
                    <div className="pw-ledger py-3 text-[13px] text-[var(--app-accent)]">{t('bugReport.loadError')}</div>
                ) : mine.data ? (
                    <BugReportList
                        api={api}
                        reports={mine.data.reports}
                        workspaceUserId={reporterId}
                        isAdmin={isAdmin}
                        openId={openReportId}
                        emptyText={t('bugReport.emptyMine')}
                    />
                ) : (
                    <div className="pw-ledger py-3 text-[13px] text-[var(--app-hint)]">{t('loading')}</div>
                )}
            </SettingsSection>

            {isAdmin && deploys.data?.configured ? (
                <SettingsSection title={t('deploy.section')}>
                    <DeployRunList api={api} workspaceUserId={reporterId} />
                </SettingsSection>
            ) : null}

            {isAdmin ? (
                <SettingsSection title={t('bugReport.all')}>
                    {all.data ? (
                        <BugReportList
                            api={api}
                            reports={all.data.reports}
                            workspaceUserId={reporterId}
                            isAdmin
                            showReporter
                            openId={mine.data?.reports.some((report) => report.id === openReportId) ? undefined : openReportId}
                            emptyText={t('bugReport.emptyAll')}
                        />
                    ) : (
                        <div className="pw-ledger py-3 text-[13px] text-[var(--app-hint)]">{t('loading')}</div>
                    )}
                </SettingsSection>
            ) : null}
        </SettingsPageContent>
    )
}
