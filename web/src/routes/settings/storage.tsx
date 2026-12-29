import { useQuery } from '@tanstack/react-query'
import { StorageUsagePie } from '@/components/settings/StorageUsagePie'
import { Button } from '@/components/ui/button'
import { SettingsPageContent, SettingsRow, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { resolveIsAdmin } from '@/components/settings/SettingsNav'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { useTranslation } from '@/lib/use-translation'

export function StorageSettingsSection(props?: { showTitle?: boolean }) {
    const { api, token, isAdmin: ctxIsAdmin } = useAppContext()
    const isAdmin = resolveIsAdmin(ctxIsAdmin, token)
    const { t } = useTranslation()
    const query = useQuery({
        queryKey: queryKeys.sqliteStorage,
        queryFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.getSqliteStorageUsage()
        },
        enabled: Boolean(api) && isAdmin,
        staleTime: 0,
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
    })

    if (!isAdmin) {
        return (
            <SettingsSection>
                <SettingsRow label={t('console.users.adminOnly')} />
            </SettingsSection>
        )
    }

    return (
        <div className="space-y-4">
            {props?.showTitle ? (
                <h2 className="pw-eyebrow">{t('settings.storage.title')}</h2>
            ) : null}
            {query.isLoading || query.error ? (
                <SettingsSection>
                    {query.isLoading ? <SettingsRow label={t('settings.storage.loading')} /> : null}
                    {query.error ? (
                        <SettingsRow
                            label={t('settings.storage.error')}
                            description={query.error instanceof Error ? query.error.message : undefined}
                        />
                    ) : null}
                </SettingsSection>
            ) : null}
            {query.data ? (
                <StorageUsagePie
                    usage={{
                        databaseBytes: query.data.databaseBytes,
                        walBytes: query.data.walBytes,
                        shmBytes: query.data.shmBytes,
                    }}
                    totalBytes={query.data.totalBytes}
                    path={query.data.path}
                    labels={{
                        title: t('settings.storage.chartTitle'),
                        empty: t('settings.storage.chartEmpty'),
                        database: t('settings.storage.database'),
                        wal: t('settings.storage.wal'),
                        shm: t('settings.storage.shm'),
                        total: t('settings.storage.total'),
                        path: t('settings.storage.path'),
                    }}
                />
            ) : null}
            <div className="flex justify-end">
                <Button
                    type="button"
                    size="sm"
                    onClick={() => void query.refetch()}
                    disabled={query.isFetching}
                >
                    {query.isFetching ? t('settings.storage.refreshing') : t('settings.storage.refresh')}
                </Button>
            </div>
        </div>
    )
}

export default function SettingsStoragePage() {
    return (
        <SettingsPageContent>
            <StorageSettingsSection />
        </SettingsPageContent>
    )
}
