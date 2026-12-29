import { SettingsPageContent } from '@/components/settings/SettingsPrimitives'
import { resolveIsAdmin } from '@/components/settings/SettingsNav'
import { useAppContext } from '@/lib/app-context'
import { useTranslation } from '@/lib/use-translation'
import { GitHostSettingsSection } from './git-host'
import { StorageSettingsSection } from './storage'
import { useSettingsHashScroll } from './useSettingsHashScroll'
import { UsersSettingsSection } from './users'
import { WeixinSettingsSection } from './weixin'

export default function SettingsConnectionsPage() {
    const { token, isAdmin: ctxIsAdmin } = useAppContext()
    const isAdmin = resolveIsAdmin(ctxIsAdmin, token)
    const { t } = useTranslation()
    useSettingsHashScroll(true)

    return (
        <SettingsPageContent>
            <div id="weixin" className="scroll-mt-6">
                <WeixinSettingsSection />
            </div>

            {isAdmin ? (
                <>
                    <div className="border-t border-[var(--app-rule)] pt-4">
                        <div className="pw-eyebrow text-[var(--app-hint)]">
                            {t('settings.connections.adminGroup')}
                        </div>
                    </div>

                    <div id="users" className="scroll-mt-6 space-y-6">
                        <UsersSettingsSection />
                    </div>

                    <div id="git-host" className="scroll-mt-6 space-y-9">
                        <GitHostSettingsSection />
                    </div>

                    <div id="storage" className="scroll-mt-6">
                        <StorageSettingsSection showTitle />
                    </div>
                </>
            ) : null}
        </SettingsPageContent>
    )
}
