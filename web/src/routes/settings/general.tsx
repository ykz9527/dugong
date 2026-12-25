import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { readableError } from '@/api/client'
import { useTranslation, type Locale } from '@/lib/use-translation'
import { useAppContext } from '@/lib/app-context'
import {
    SettingsChoiceGroup,
    SettingsPageContent,
    SettingsRow,
    SettingsSection,
    SettingsSwitch,
    settingsFieldClass,
    settingsFieldLabelClass
} from '@/components/settings/SettingsPrimitives'
import { Button } from '@/components/ui/button'
import { resolveIsAdmin } from '@/components/settings/SettingsNav'
import { queryKeys } from '@/lib/query-keys'

const locales: ReadonlyArray<{ value: Locale; label: string }> = [
    { value: 'en', label: 'English' },
    { value: 'zh-CN', label: '简体中文' },
]

export default function SettingsGeneralPage() {
    const { t, locale, setLocale } = useTranslation()
    const { api, token, authUser, isAdmin: ctxIsAdmin, logout, updateAuthUser } = useAppContext()
    const isAdmin = resolveIsAdmin(ctxIsAdmin, token)
    const queryClient = useQueryClient()

    const [passwordFormOpen, setPasswordFormOpen] = useState(false)
    const [currentPassword, setCurrentPassword] = useState('')
    const [newPassword, setNewPassword] = useState('')
    const [confirmPassword, setConfirmPassword] = useState('')
    const [passwordError, setPasswordError] = useState<string | null>(null)
    const [passwordSaved, setPasswordSaved] = useState(false)

    const hubSettingsQuery = useQuery({
        queryKey: queryKeys.hubSettings,
        queryFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.getHubSettings()
        },
        enabled: Boolean(api) && isAdmin,
        staleTime: 30_000,
        retry: false,
    })

    const hubSettingsMutation = useMutation({
        mutationFn: async (patch: { sessionSummaryContract?: boolean; sessionSummaryInChat?: boolean }) => {
            if (!api) throw new Error('API unavailable')
            return await api.updateHubSettings(patch)
        },
        onSuccess: (data) => {
            queryClient.setQueryData(queryKeys.hubSettings, data)
        },
    })

    const changePasswordMutation = useMutation({
        mutationFn: async () => await api.changePassword({ currentPassword, newPassword }),
        onSuccess: (res) => {
            updateAuthUser(res.user)
            setCurrentPassword('')
            setNewPassword('')
            setConfirmPassword('')
            setPasswordError(null)
            setPasswordSaved(true)
            setPasswordFormOpen(false)
        },
        onError: (err) => setPasswordError(readableError(err))
    })

    const handleChangePassword = (e: React.FormEvent) => {
        e.preventDefault()
        setPasswordError(null)
        setPasswordSaved(false)
        if (!currentPassword) {
            setPasswordError(t('settings.account.enterCurrentPassword'))
            return
        }
        if (newPassword.length < 6) {
            setPasswordError(t('login.error.passwordMinLength'))
            return
        }
        if (newPassword !== confirmPassword) {
            setPasswordError(t('login.error.passwordMismatch'))
            return
        }
        changePasswordMutation.mutate()
    }

    return (
        <SettingsPageContent>
            {authUser ? (
                <SettingsSection title={t('settings.account.title')}>
                    <SettingsRow
                        label={authUser.name}
                        description={`@${authUser.username} · ${authUser.role === 'admin' ? t('settings.users.role.admin') : t('settings.users.role.member')}`}
                        trailing={(
                            <div className="flex items-center gap-2">
                                <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={() => {
                                        setPasswordFormOpen((prev) => !prev)
                                        setPasswordError(null)
                                        setPasswordSaved(false)
                                    }}
                                >
                                    {t('settings.account.changePassword')}
                                </Button>
                                <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={() => void logout()}
                                >
                                    {t('settings.account.logout')}
                                </Button>
                            </div>
                        )}
                    />
                    {passwordSaved ? (
                        <div className="pw-ledger py-2 text-[13px] text-[var(--app-hint)]">
                            {t('settings.account.passwordUpdated')}
                        </div>
                    ) : null}
                    {passwordFormOpen ? (
                        <form onSubmit={handleChangePassword} className="pw-ledger space-y-4 py-4">
                            <label className="block space-y-1.5">
                                <span className={settingsFieldLabelClass}>{t('settings.account.currentPassword')}</span>
                                <input
                                    type="password"
                                    value={currentPassword}
                                    onChange={(e) => setCurrentPassword(e.target.value)}
                                    autoComplete="current-password"
                                    disabled={changePasswordMutation.isPending}
                                    className={settingsFieldClass}
                                />
                            </label>
                            <label className="block space-y-1.5">
                                <span className={settingsFieldLabelClass}>{t('login.password.new')}</span>
                                <input
                                    type="password"
                                    value={newPassword}
                                    onChange={(e) => setNewPassword(e.target.value)}
                                    autoComplete="new-password"
                                    disabled={changePasswordMutation.isPending}
                                    className={settingsFieldClass}
                                />
                            </label>
                            <label className="block space-y-1.5">
                                <span className={settingsFieldLabelClass}>{t('login.password.confirm')}</span>
                                <input
                                    type="password"
                                    value={confirmPassword}
                                    onChange={(e) => setConfirmPassword(e.target.value)}
                                    autoComplete="new-password"
                                    disabled={changePasswordMutation.isPending}
                                    className={settingsFieldClass}
                                />
                            </label>
                            {passwordError ? (
                                <p role="alert" className="text-[13px] text-[var(--app-accent)]">{passwordError}</p>
                            ) : null}
                            <div className="flex items-center gap-2">
                                <Button type="submit" size="sm" disabled={changePasswordMutation.isPending}>
                                    {changePasswordMutation.isPending ? t('common.saving') : t('settings.account.updatePassword')}
                                </Button>
                                <Button type="button" size="sm" variant="outline" onClick={() => setPasswordFormOpen(false)}>
                                    {t('common.cancel')}
                                </Button>
                            </div>
                        </form>
                    ) : null}
                </SettingsSection>
            ) : null}

            <SettingsSection title={t('settings.language.label')}>
                <SettingsChoiceGroup hideLabel label={t('settings.language.label')} value={locale} options={locales} onChange={setLocale} />
            </SettingsSection>

            {isAdmin ? (
                <SettingsSection title={t('settings.general.agents.title')} description={t('settings.general.agents.description')}>
                    {hubSettingsQuery.data ? (
                        <>
                            <SettingsSwitch
                                label={t('settings.general.sessionSummaryContract')}
                                description={t('settings.general.sessionSummaryContract.desc')}
                                checked={hubSettingsQuery.data.sessionSummaryContract}
                                onChange={(checked) => {
                                    if (hubSettingsMutation.isPending) return
                                    hubSettingsMutation.mutate({ sessionSummaryContract: checked })
                                }}
                            />
                            <SettingsSwitch
                                label={t('settings.general.sessionSummaryInChat')}
                                description={t('settings.general.sessionSummaryInChat.desc')}
                                checked={hubSettingsQuery.data.sessionSummaryInChat}
                                onChange={(checked) => {
                                    if (hubSettingsMutation.isPending) return
                                    hubSettingsMutation.mutate({ sessionSummaryInChat: checked })
                                }}
                            />
                        </>
                    ) : null}
                </SettingsSection>
            ) : null}
        </SettingsPageContent>
    )
}
