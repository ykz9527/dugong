import { useAppContext } from '@/lib/app-context'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { SettingsPageContent, SettingsRow, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { WeixinChannelSection } from '@/components/Assistant/WeixinChannelSection'
import { useTranslation } from '@/lib/use-translation'

export default function SettingsWeixinPage() {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const { activeUser } = useActiveWorkspaceUser(api)

    if (!api || !activeUser) {
        return (
            <SettingsPageContent>
                <SettingsSection title={t('weixin.title')}>
                    <SettingsRow
                        label={t('weixin.pickUser.title')}
                        description={t('weixin.pickUser.body')}
                    />
                </SettingsSection>
            </SettingsPageContent>
        )
    }

    return (
        <SettingsPageContent>
            <WeixinChannelSection
                api={api}
                workspaceUserId={activeUser.id}
                workspaceUserName={activeUser.name}
            />
        </SettingsPageContent>
    )
}
