import { useState } from 'react'
import { AUTH_PASSWORD_MIN_LENGTH, type AuthUser } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { readableError } from '@/api/client'
import { Button } from '@/components/ui/button'
import { settingsFieldClass, settingsFieldLabelClass } from '@/components/settings/SettingsPrimitives'
import { useTranslation } from '@/lib/use-translation'

export function ForcePasswordChangeScreen(props: {
    api: ApiClient
    user: AuthUser
    onChanged: (user: AuthUser) => void
    onLogout: () => Promise<void>
}) {
    const { t } = useTranslation()
    const [currentPassword, setCurrentPassword] = useState('')
    const [newPassword, setNewPassword] = useState('')
    const [confirmPassword, setConfirmPassword] = useState('')
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState<string | null>(null)

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault()
        setError(null)
        if (!currentPassword) {
            setError(t('settings.account.enterCurrentPassword'))
            return
        }
        if (newPassword.length < AUTH_PASSWORD_MIN_LENGTH) {
            setError(t('login.error.passwordMinLength'))
            return
        }
        if (newPassword !== confirmPassword) {
            setError(t('login.error.passwordMismatch'))
            return
        }
        setSaving(true)
        try {
            const res = await props.api.changePassword({ currentPassword, newPassword })
            props.onChanged(res.user)
        } catch (err) {
            setError(readableError(err))
        } finally {
            setSaving(false)
        }
    }

    return (
        <div className="flex h-full items-center justify-center bg-[var(--app-bg)] p-4 text-[var(--app-fg)]">
            <div className="w-full max-w-md border border-[var(--app-rule)] bg-[var(--app-bg)] p-6">
                <p className="pw-eyebrow text-[var(--app-accent)]">{t('settings.account.passwordRequired')}</p>
                <h1 className="pw-title mt-1">{t('settings.account.changePassword')}</h1>
                <p className="mt-2 text-[13px] text-[var(--app-hint)]">
                    {props.user.name} (@{props.user.username})
                </p>

                <form onSubmit={handleSubmit} className="mt-6 space-y-5">
                    <label className="block space-y-1.5">
                        <span className={settingsFieldLabelClass}>{t('settings.account.currentPassword')}</span>
                        <input
                            type="password"
                            value={currentPassword}
                            onChange={(e) => setCurrentPassword(e.target.value)}
                            autoComplete="current-password"
                            disabled={saving}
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
                            disabled={saving}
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
                            disabled={saving}
                            className={settingsFieldClass}
                        />
                    </label>

                    {error ? (
                        <div role="alert" className="text-[13px] text-[var(--app-accent)]">
                            {error}
                        </div>
                    ) : null}

                    <div className="flex items-center gap-3 pt-2">
                        <Button type="submit" disabled={saving}>
                            {saving ? t('common.saving') : t('settings.account.updatePassword')}
                        </Button>
                        <Button type="button" variant="outline" disabled={saving} onClick={() => void props.onLogout()}>
                            {t('settings.account.logout')}
                        </Button>
                    </div>
                </form>
            </div>
        </div>
    )
}
