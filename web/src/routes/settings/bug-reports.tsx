import { useState } from 'react'
import { BugReportDialog } from '@/components/BugReport/BugReportDialog'
import { BugReportList } from '@/components/BugReport/BugReportList'
import { SettingsPageContent, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { Button } from '@/components/ui/button'
import { useBugReportList } from '@/hooks/queries/useBugReports'
import { useActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import { useAppContext } from '@/lib/app-context'
import { useTranslation } from '@/lib/use-translation'

export default function SettingsBugReportsPage() {
    const { t } = useTranslation()
    const { api } = useAppContext()
    const workspaceUserId = useActiveWorkspaceUserId()
    const [dialogOpen, setDialogOpen] = useState(false)
    const mine = useBugReportList(api, workspaceUserId, 'mine')
    const isAdmin = mine.data?.isAdmin === true
    const all = useBugReportList(isAdmin ? api : null, workspaceUserId, 'all')

    return (
        <SettingsPageContent>
            <div>
                <Button type="button" onClick={() => setDialogOpen(true)}>{t('bugReport.title')}</Button>
            </div>

            <SettingsSection title={t('bugReport.mine')}>
                {mine.isError ? (
                    <div className="pw-ledger py-3 text-[13px] text-[var(--app-accent)]">{t('bugReport.loadError')}</div>
                ) : mine.data ? (
                    <BugReportList
                        api={api}
                        reports={mine.data.reports}
                        workspaceUserId={workspaceUserId}
                        isAdmin={isAdmin}
                        emptyText={t('bugReport.emptyMine')}
                    />
                ) : (
                    <div className="pw-ledger py-3 text-[13px] text-[var(--app-hint)]">{t('loading')}</div>
                )}
            </SettingsSection>

            {isAdmin ? (
                <SettingsSection title={t('bugReport.all')}>
                    {all.data ? (
                        <BugReportList
                            api={api}
                            reports={all.data.reports}
                            workspaceUserId={workspaceUserId}
                            isAdmin
                            showReporter
                            emptyText={t('bugReport.emptyAll')}
                        />
                    ) : (
                        <div className="pw-ledger py-3 text-[13px] text-[var(--app-hint)]">{t('loading')}</div>
                    )}
                </SettingsSection>
            ) : null}

            <BugReportDialog isOpen={dialogOpen} onClose={() => setDialogOpen(false)} api={api} />
        </SettingsPageContent>
    )
}
