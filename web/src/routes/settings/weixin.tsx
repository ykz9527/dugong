import { useAppContext } from '@/lib/app-context'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { SettingsPageContent, SettingsRow, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { AssistantChannelsHub } from '@/components/Assistant/AssistantChannelsHub'
import { useTranslation } from '@/lib/use-translation'

export function WeixinSettingsSection() {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const { activeUser } = useActiveWorkspaceUser(api)

    if (!api || !activeUser) {
        return (
            <SettingsSection title={t('channels.title')}>
                <SettingsRow
                    label={t('weixin.pickUser.title')}
                    description={t('channels.pickUser.body')}
                />
            </SettingsSection>
        )
    }

    return (
        <div className="space-y-4">
            <div className="pw-eyebrow text-[var(--app-hint)]">{t('channels.title')}</div>
            <AssistantChannelsHub
                api={api}
                workspaceUserId={activeUser.id}
                workspaceUserName={activeUser.name}
            />
        </div>
    )
}

export default function SettingsWeixinPage() {
    return (
        <SettingsPageContent>
            <WeixinSettingsSection />
        </SettingsPageContent>
    )
}
