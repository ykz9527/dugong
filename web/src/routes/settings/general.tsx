import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
    AUTH_PASSWORD_MIN_LENGTH,
    WORKSPACE_USER_MAX_PATHS,
    normalizeWorkspacePath
} from '@hapi/protocol'
import { readableError } from '@/api/client'
import { DirectoryPicker } from '@/components/Tasks/DirectoryPicker'
import { useTranslation, type Locale } from '@/lib/use-translation'
import { useAppContext } from '@/lib/app-context'
import { useMachines } from '@/hooks/queries/useMachines'
import { useWorkspaceUsers } from '@/hooks/queries/useWorkspaceUsers'
import { useWorkspaceUserActions } from '@/hooks/mutations/useWorkspaceUserActions'
import {
    SettingsChoiceGroup,
    SettingsPageContent,
    SettingsRow,
    SettingsSection,
    SettingsSwitch,
    settingsFieldClass,
    settingsFieldLabelClass,
    settingsRowClass
} from '@/components/settings/SettingsPrimitives'
import { Button } from '@/components/ui/button'
import { SelectControl } from '@/components/ui/select-control'
import { resolveIsAdmin } from '@/components/settings/SettingsNav'
import { queryKeys } from '@/lib/query-keys'
import { DisplayAdvancedControls, DisplayBasicSection } from './display'
import { useSettingsHashScroll } from './useSettingsHashScroll'

const locales: ReadonlyArray<{ value: Locale; label: string }> = [
    { value: 'en', label: 'English' },
    { value: 'zh-CN', label: '简体中文' },
]

export default function SettingsGeneralPage() {
    const { t, locale, setLocale } = useTranslation()
    const { api, token, authUser, isAdmin: ctxIsAdmin, logout, updateAuthUser } = useAppContext()
    const isAdmin = resolveIsAdmin(ctxIsAdmin, token)
    const queryClient = useQueryClient()
    useSettingsHashScroll(true)

    const [passwordFormOpen, setPasswordFormOpen] = useState(false)
    const [currentPassword, setCurrentPassword] = useState('')
    const [newPassword, setNewPassword] = useState('')
    const [confirmPassword, setConfirmPassword] = useState('')
    const [passwordError, setPasswordError] = useState<string | null>(null)
    const [passwordSaved, setPasswordSaved] = useState(false)

    // Self-service workspace directories (open to both members and admins)
    const { workspaceUsers } = useWorkspaceUsers(authUser ? api : null)
    const { updateWorkspaceUser, isPending: savingPaths } = useWorkspaceUserActions(authUser ? api : null)
    const { machines } = useMachines(authUser ? api : null, true)
    const activeMachines = useMemo(() => machines.filter((m) => m.active), [machines])
    const [newPathInput, setNewPathInput] = useState('')
    const [pathError, setPathError] = useState<string | null>(null)
    const [pickerOpen, setPickerOpen] = useState(false)
    const [pickerMachineId, setPickerMachineId] = useState('')

    const myWorkspaceUser = useMemo(
        () => (authUser ? workspaceUsers.find((u) => u.id === authUser.workspaceUserId) ?? null : null),
        [authUser, workspaceUsers]
    )
    const myPaths = myWorkspaceUser?.paths ?? []
    const effectiveMachineId = pickerMachineId && activeMachines.some((m) => m.id === pickerMachineId)
        ? pickerMachineId
        : (activeMachines[0]?.id ?? '')
    const pickerMachine = activeMachines.find((m) => m.id === effectiveMachineId) ?? null
    const pickerRoots = pickerMachine?.metadata?.workspaceRoots ?? []

    const saveMyPaths = async (nextPaths: string[]) => {
        if (!authUser) return
        setPathError(null)
        try {
            await updateWorkspaceUser({ id: authUser.workspaceUserId, patch: { paths: nextPaths } })
        } catch (err) {
            setPathError(readableError(err))
        }
    }

    const handleAddPath = async (rawPath: string) => {
        const normalized = normalizeWorkspacePath(rawPath)
        if (!normalized) return
        if (myPaths.includes(normalized)) {
            setPathError(t('settings.workspacePaths.duplicate'))
            return
        }
        if (myPaths.length >= WORKSPACE_USER_MAX_PATHS) return
        setNewPathInput('')
        setPickerOpen(false)
        await saveMyPaths([...myPaths, normalized])
    }

    const handleRemovePath = async (targetPath: string) => {
        await saveMyPaths(myPaths.filter((p) => p !== targetPath))
    }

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
        if (newPassword.length < AUTH_PASSWORD_MIN_LENGTH) {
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
                <div id="account" className="scroll-mt-6">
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
                </div>
            ) : null}

            {authUser ? (
                <div id="workspace-paths" className="scroll-mt-6">
                    <SettingsSection
                        title={t('settings.workspacePaths.title')}
                        description={t('settings.workspacePaths.description')}
                    >
                        {myPaths.length === 0 ? (
                            <div className="pw-ledger py-3 text-[13px] text-[var(--app-accent)]">
                                {t('workspaceUser.noPaths')}
                            </div>
                        ) : (
                            myPaths.map((path) => (
                                <div key={path} className="pw-ledger flex items-center justify-between gap-3 py-2.5">
                                    <span className="min-w-0 flex-1 break-all font-mono text-[13px] text-[var(--app-fg)]">
                                        {path}
                                    </span>
                                    <button
                                        type="button"
                                        disabled={savingPaths}
                                        onClick={() => void handleRemovePath(path)}
                                        className="shrink-0 cursor-pointer text-xs font-semibold text-[var(--app-hint)] transition-colors hover:text-[var(--app-accent)] disabled:opacity-50"
                                    >
                                        {t('workspaceUser.removePath')}
                                    </button>
                                </div>
                            ))
                        )}

                        <form
                            onSubmit={(e) => {
                                e.preventDefault()
                                void handleAddPath(newPathInput)
                            }}
                            className="pw-ledger space-y-3 py-3"
                        >
                            <div className="flex flex-wrap items-end gap-2">
                                <input
                                    type="text"
                                    value={newPathInput}
                                    onChange={(e) => {
                                        setNewPathInput(e.target.value)
                                        setPathError(null)
                                    }}
                                    placeholder={t('settings.workspacePaths.placeholder')}
                                    aria-label={t('settings.workspacePaths.title')}
                                    disabled={savingPaths || myPaths.length >= WORKSPACE_USER_MAX_PATHS}
                                    className={`${settingsFieldClass} min-w-[200px] flex-1 font-mono text-[13px]`}
                                />
                                <Button
                                    type="submit"
                                    size="sm"
                                    variant="outline"
                                    disabled={savingPaths || !newPathInput.trim() || myPaths.length >= WORKSPACE_USER_MAX_PATHS}
                                >
                                    {t('settings.users.addPath')}
                                </Button>
                                {activeMachines.length > 1 ? (
                                    <SelectControl
                                        chevronClassName="right-0"
                                        value={effectiveMachineId}
                                        onChange={(e) => setPickerMachineId(e.target.value)}
                                        aria-label={t('workspaceUser.browseMachine')}
                                        className="rounded-none border-0 border-b border-[var(--app-rule)] bg-transparent pb-1 pr-6 pt-1 text-[13px] text-[var(--app-fg)]"
                                    >
                                        {activeMachines.map((m) => (
                                            <option key={m.id} value={m.id}>
                                                {m.metadata?.displayName || m.metadata?.host || m.id}
                                            </option>
                                        ))}
                                    </SelectControl>
                                ) : null}
                                {pickerMachine && (isAdmin || pickerRoots.length > 0 || myPaths.length > 0) ? (
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        disabled={savingPaths || myPaths.length >= WORKSPACE_USER_MAX_PATHS}
                                        onClick={() => setPickerOpen(true)}
                                    >
                                        {t('settings.workspacePaths.browse')}
                                    </Button>
                                ) : null}
                            </div>

                            {pickerOpen && pickerMachine ? (
                                <DirectoryPicker
                                    api={api}
                                    machineId={pickerMachine.id}
                                    roots={!isAdmin && pickerRoots.length === 0 ? myPaths : pickerRoots}
                                    initialPath={pickerRoots[0] || myPaths[0] || pickerMachine.metadata?.homeDir || '/'}
                                    onPick={(picked) => void handleAddPath(picked)}
                                    onClose={() => setPickerOpen(false)}
                                />
                            ) : null}

                            {pathError ? (
                                <p role="alert" className="text-[13px] text-[var(--app-accent)]">{pathError}</p>
                            ) : null}
                        </form>
                    </SettingsSection>
                </div>
            ) : null}

            <DisplayBasicSection />

            <div id="language" className="scroll-mt-6">
                <SettingsSection title={t('settings.language.label')}>
                    <SettingsChoiceGroup hideLabel label={t('settings.language.label')} value={locale} options={locales} onChange={setLocale} />
                </SettingsSection>
            </div>

            <SettingsSection>
                <details className={`group ${settingsRowClass}`} data-testid="general-advanced-options">
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-4 [&::-webkit-details-marker]:hidden">
                        <span className="min-w-0">
                            <span className="block text-[15px] text-[var(--app-fg)]">{t('settings.advanced.title')}</span>
                            <span className="mt-0.5 block text-[13px] leading-snug text-[var(--app-hint)]">{t('settings.general.advanced.description')}</span>
                        </span>
                        <span className="flex shrink-0 items-center gap-3 text-[13px] text-[var(--app-hint)]">
                            <span className="pw-plus text-[var(--app-fg)]" aria-hidden="true" />
                        </span>
                    </summary>

                    <div className="mt-4 space-y-6 border-t border-[var(--app-border)] pt-4">
                        <DisplayAdvancedControls />

                        {isAdmin && hubSettingsQuery.data ? (
                            <div>
                                <h3 className="pw-eyebrow mb-2 text-[var(--app-hint)]">{t('settings.general.agents.title')}</h3>
                                <div className="border-b border-[var(--app-border)]">
                                    <details className={`group ${settingsRowClass}`} data-testid="general-agent-contract-advanced">
                                        <summary className="flex cursor-pointer list-none items-center justify-between gap-4 [&::-webkit-details-marker]:hidden">
                                            <span className="min-w-0">
                                                <span className="block text-[15px] text-[var(--app-fg)]">{t('settings.general.agents.advancedTitle')}</span>
                                                <span className="mt-0.5 block text-[13px] leading-snug text-[var(--app-hint)]">{t('settings.general.agents.description')}</span>
                                            </span>
                                            <span className="flex shrink-0 items-center gap-3 text-[13px] text-[var(--app-hint)]">
                                                <span>
                                                    {hubSettingsQuery.data.sessionSummaryContract && hubSettingsQuery.data.sessionSummaryInChat
                                                        ? t('settings.general.agents.statusOnWithChat')
                                                        : hubSettingsQuery.data.sessionSummaryContract
                                                            ? t('settings.general.agents.statusOn')
                                                            : hubSettingsQuery.data.sessionSummaryInChat
                                                                ? t('settings.general.agents.statusChatOnly')
                                                                : t('settings.general.agents.statusOff')}
                                                </span>
                                                <span className="pw-plus text-[var(--app-fg)]" aria-hidden="true" />
                                            </span>
                                        </summary>
                                        <div className="pt-3">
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
                                        </div>
                                    </details>
                                </div>
                            </div>
                        ) : null}
                    </div>
                </details>
            </SettingsSection>
        </SettingsPageContent>
    )
}
