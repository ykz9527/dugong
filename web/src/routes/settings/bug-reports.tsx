import { useEffect, useRef } from 'react'
import { useNavigate, useSearch } from '@tanstack/react-router'
import { BugReportList } from '@/components/BugReport/BugReportList'
import { SettingsPageContent, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { useBugReportList } from '@/hooks/queries/useBugReports'
import { useAppContext } from '@/lib/app-context'
import { useBugReporterId } from '@/lib/bugReportOpener'
import { useTranslation } from '@/lib/use-translation'

/**
 * Legacy compatibility landing route for historical `/settings/bug-reports?report=...`
 * bookmarks and Web Push notifications:
 * - Admins redirect to `/console/reports` (preserving `?report=`).
 * - Regular reporters redirect to `/sessions` (preserving `?report=` so the
 *   sidebar detail drawer opens immediately).
 */
export default function SettingsBugReportsPage() {
    const { t } = useTranslation()
    const { api } = useAppContext()
    const navigate = useNavigate()
    const reporterId = useBugReporterId()
    const mine = useBugReportList(api, reporterId, 'mine')
    const { report: openReportId } = useSearch({ strict: false }) as { report?: string }
    const isAdmin = mine.data?.isAdmin
    const redirectedRef = useRef<string | null>(null)

    useEffect(() => {
        if (isAdmin === undefined) return
        const target = isAdmin ? '/console/reports' : '/sessions'
        const key = `${target}|${openReportId ?? ''}`
        if (redirectedRef.current === key) return
        redirectedRef.current = key
        void navigate({
            to: target,
            search: openReportId ? { report: openReportId } : {},
            replace: true
        })
    }, [isAdmin, navigate, openReportId])

    if (mine.isError) {
        return (
            <SettingsPageContent>
                <SettingsSection title={t('bugReport.mine')}>
                    <div className="pw-ledger py-3 text-[13px] text-[var(--app-accent)]">{t('bugReport.loadError')}</div>
                    <BugReportList
                        api={api}
                        reports={[]}
                        workspaceUserId={reporterId}
                        isAdmin={false}
                        openId={openReportId}
                        emptyText={t('bugReport.emptyMine')}
                    />
                </SettingsSection>
            </SettingsPageContent>
        )
    }

    return (
        <SettingsPageContent>
            <div className="pw-ledger py-3 text-[13px] text-[var(--app-hint)]">{t('loading')}</div>
        </SettingsPageContent>
    )
}
