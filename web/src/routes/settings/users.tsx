import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
    AUTH_PASSWORD_MIN_LENGTH,
    WORKSPACE_USER_MAX_PATHS,
    normalizeWorkspacePath,
    type AdminUser,
    type AuthUserRole,
    type Machine
} from '@hapi/protocol'
import { readableError } from '@/api/client'
import { DirectoryPicker } from '@/components/Tasks/DirectoryPicker'
import {
    SettingsPageContent,
    SettingsRow,
    SettingsSection,
    SwitchControl,
    settingsFieldClass,
    settingsFieldLabelClass,
    settingsPillClass,
    settingsRowClass
} from '@/components/settings/SettingsPrimitives'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { SelectControl } from '@/components/ui/select-control'
import { useMachines } from '@/hooks/queries/useMachines'
import { resolveIsAdmin } from '@/components/settings/SettingsNav'
import { useAppContext } from '@/lib/app-context'
import { safeCopyToClipboard } from '@/lib/clipboard'
import { isImeComposing } from '@/lib/ime'
import { queryKeys } from '@/lib/query-keys'
import { useTranslation } from '@/lib/use-translation'

function buildActivationUrl(token: string): string {
    if (typeof window === 'undefined') return `/?activate=${encodeURIComponent(token)}`
    return `${window.location.origin}/?activate=${encodeURIComponent(token)}`
}

function PathsEditor(props: {
    api: ReturnType<typeof useAppContext>['api']
    machines: Machine[]
    paths: string[]
    onChange: (next: string[]) => void
    disabled?: boolean
}) {
    const { t } = useTranslation()
    const [manualPath, setManualPath] = useState('')
    const [pickerOpen, setPickerOpen] = useState(false)
    const [machineId, setMachineId] = useState(props.machines[0]?.id ?? '')

    const machine = useMemo(
        () => props.machines.find((entry) => entry.id === machineId) ?? props.machines[0] ?? null,
        [props.machines, machineId]
    )
    const roots = machine?.metadata?.workspaceRoots ?? []

    const addPath = (raw: string) => {
        const normalized = normalizeWorkspacePath(raw)
        if (!normalized || props.paths.includes(normalized) || props.paths.length >= WORKSPACE_USER_MAX_PATHS) return
        props.onChange([...props.paths, normalized])
    }

    const removePath = (target: string) => {
        props.onChange(props.paths.filter((entry) => entry !== target))
    }

    return (
        <div className="space-y-3">
            <div className={settingsFieldLabelClass}>{t('settings.users.paths')}</div>
            <ul className="space-y-1.5">
                {props.paths.length === 0 ? (
                    <li className="text-[13px] text-[var(--app-hint)]">{t('workspaceUser.noPaths')}</li>
                ) : (
                    props.paths.map((path) => (
                        <li key={path} className="flex items-center gap-2 border-b border-[var(--app-border)] pb-1.5">
                            <span className="min-w-0 flex-1 break-all font-mono text-[13px] text-[var(--app-fg)]">{path}</span>
                            <button
                                type="button"
                                disabled={props.disabled}
                                onClick={() => removePath(path)}
                                className="shrink-0 text-xs font-semibold text-[var(--app-hint)] transition-colors hover:text-[var(--app-accent)] disabled:opacity-50"
                            >
                                {t('workspaceUser.removePath')}
                            </button>
                        </li>
                    ))
                )}
            </ul>

            <div className="flex items-end gap-2">
                <input
                    type="text"
                    value={manualPath}
                    onChange={(e) => setManualPath(e.target.value)}
                    onKeyDown={(e) => {
                        if (isImeComposing(e)) return
                        if (e.key === 'Enter') {
                            e.preventDefault()
                            addPath(manualPath)
                            setManualPath('')
                        }
                    }}
                    placeholder="/home/user/workspace"
                    disabled={props.disabled}
                    className={settingsFieldClass}
                />
                <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={props.disabled || !manualPath.trim()}
                    onClick={() => {
                        addPath(manualPath)
                        setManualPath('')
                    }}
                >
                    {t('settings.users.addPath')}
                </Button>
            </div>

            {props.machines.length > 0 && props.paths.length < WORKSPACE_USER_MAX_PATHS ? (
                <div className="flex flex-wrap items-end gap-3 pt-1">
                    {props.machines.length > 1 ? (
                        <SelectControl
                            chevronClassName="right-0"
                            value={machine?.id ?? ''}
                            onChange={(event) => setMachineId(event.target.value)}
                            aria-label={t('workspaceUser.browseMachine')}
                            className="rounded-none border-0 border-b border-[var(--app-rule)] bg-transparent pb-1 pr-6 pt-1 text-[13px] text-[var(--app-fg)]"
                        >
                            {props.machines.map((entry) => (
                                <option key={entry.id} value={entry.id}>
                                    {entry.metadata?.displayName || entry.metadata?.host || entry.id}
                                </option>
                            ))}
                        </SelectControl>
                    ) : null}
                    <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={props.disabled}
                        onClick={() => setPickerOpen(true)}
                    >
                        {t('workspaceUser.addPath')}
                    </Button>
                </div>
            ) : null}

            {pickerOpen && machine ? (
                <DirectoryPicker
                    api={props.api}
                    machineId={machine.id}
                    initialPath={roots[0] ?? '/'}
                    roots={roots}
                    onPick={(selectedPath) => {
                        addPath(selectedPath)
                        setPickerOpen(false)
                    }}
                    onClose={() => setPickerOpen(false)}
                />
            ) : null}
        </div>
    )
}

export function UsersSettingsSection() {
    const { api, authUser, token, isAdmin: ctxIsAdmin } = useAppContext()
    const isAdmin = resolveIsAdmin(ctxIsAdmin, token)
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const { machines } = useMachines(isAdmin ? api : null, true)

    const [bannerLink, setBannerLink] = useState<{ label: string; url: string } | null>(null)
    const [copied, setCopied] = useState(false)
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

    // Create / Edit modal state
    const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null)
    const [editingUser, setEditingUser] = useState<AdminUser | null>(null)
    const [formUsername, setFormUsername] = useState('')
    const [formName, setFormName] = useState('')
    const [formRole, setFormRole] = useState<AuthUserRole>('member')
    const [formPilot, setFormPilot] = useState(false)
    const [formPaths, setFormPaths] = useState<string[]>([])
    const [formPasswordMode, setFormPasswordMode] = useState<'link' | 'password'>('link')
    const [formPassword, setFormPassword] = useState('')
    const [formMustChange, setFormMustChange] = useState(true)
    const [formError, setFormError] = useState<string | null>(null)

    // Reset password modal state
    const [resetTarget, setResetTarget] = useState<AdminUser | null>(null)
    const [resetMode, setResetMode] = useState<'link' | 'password'>('link')
    const [resetPassword, setResetPassword] = useState('')
    const [resetMustChange, setResetMustChange] = useState(true)
    const [resetError, setResetError] = useState<string | null>(null)

    const usersQuery = useQuery({
        queryKey: queryKeys.adminUsers,
        queryFn: async () => await api.listAdminUsers(),
        enabled: isAdmin,
        staleTime: 10_000
    })

    const invalidateAll = () => {
        void queryClient.invalidateQueries({ queryKey: queryKeys.adminUsers })
        void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceUsers })
    }

    const createMutation = useMutation({
        mutationFn: async () => await api.createAdminUser({
            username: formUsername.trim(),
            name: formName.trim(),
            role: formRole,
            pilot: formPilot,
            paths: formPaths,
            mustChangePassword: formPasswordMode === 'password' ? formMustChange : false,
            ...(formPasswordMode === 'password' ? { password: formPassword } : {})
        }),
        onSuccess: (res) => {
            invalidateAll()
            setEditorMode(null)
            if (res.activationToken) {
                setBannerLink({
                    label: `${res.user.name} (@${res.user.username})`,
                    url: buildActivationUrl(res.activationToken)
                })
                setCopied(false)
            }
        },
        onError: (err) => setFormError(readableError(err))
    })

    const updateMutation = useMutation({
        mutationFn: async (input: { id: string; patch: Parameters<typeof api.updateAdminUser>[1] }) =>
            await api.updateAdminUser(input.id, input.patch),
        onSuccess: () => {
            invalidateAll()
            setEditorMode(null)
            setEditingUser(null)
        },
        onError: (err) => setFormError(readableError(err))
    })

    const resetMutation = useMutation({
        mutationFn: async () => {
            if (!resetTarget) throw new Error('No user selected')
            return await api.resetAdminUserPassword(resetTarget.id, resetMode === 'password'
                ? { password: resetPassword, mustChangePassword: resetMustChange }
                : { mustChangePassword: false })
        },
        onSuccess: (res) => {
            invalidateAll()
            const label = resetTarget ? `${resetTarget.name} (@${resetTarget.username})` : res.user.name
            setResetTarget(null)
            setResetPassword('')
            if (res.activationToken) {
                setBannerLink({ label, url: buildActivationUrl(res.activationToken) })
                setCopied(false)
            }
        },
        onError: (err) => setResetError(readableError(err))
    })

    const revokeMutation = useMutation({
        mutationFn: async (id: string) => await api.revokeAdminUserSessions(id),
        onSuccess: invalidateAll
    })

    const deleteMutation = useMutation({
        mutationFn: async (id: string) => await api.deleteAdminUser(id),
        onSuccess: () => {
            setConfirmDeleteId(null)
            invalidateAll()
        }
    })

    const openCreate = () => {
        setEditingUser(null)
        setFormUsername('')
        setFormName('')
        setFormRole('member')
        setFormPilot(false)
        setFormPaths([])
        setFormPasswordMode('link')
        setFormPassword('')
        setFormMustChange(true)
        setFormError(null)
        setEditorMode('create')
    }

    const openEdit = (user: AdminUser) => {
        setEditingUser(user)
        setFormUsername(user.username)
        setFormName(user.name)
        setFormRole(user.role)
        setFormPilot(user.pilot)
        setFormPaths(user.paths)
        setFormError(null)
        setEditorMode('edit')
    }

    const openReset = (user: AdminUser) => {
        setResetTarget(user)
        setResetMode('link')
        setResetPassword('')
        setResetMustChange(true)
        setResetError(null)
    }

    const handleCopyLink = async () => {
        if (!bannerLink) return
        try {
            await safeCopyToClipboard(bannerLink.url)
            setCopied(true)
        } catch {
            // Clipboard may be blocked on HTTP; input stays selectable
        }
    }

    if (!isAdmin) {
        return (
            <SettingsSection>
                <SettingsRow
                    label={t('console.users.adminOnly')}
                    description={t('settings.users.adminOnlyHint')}
                />
            </SettingsSection>
        )
    }

    const users = usersQuery.data?.users ?? []
    const isEditorPending = createMutation.isPending || updateMutation.isPending

    return (
        <>
            {bannerLink ? (
                <div className="border border-[var(--app-rule)] p-4 space-y-2.5">
                    <div className="flex items-center justify-between gap-3">
                        <span className="pw-eyebrow text-[var(--app-accent)]">
                            {t('settings.users.activationLinkReady')} · {bannerLink.label}
                        </span>
                        <button
                            type="button"
                            onClick={() => setBannerLink(null)}
                            className="text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                        >
                            {t('common.close')}
                        </button>
                    </div>
                    <p className="text-[13px] text-[var(--app-hint)]">{t('settings.users.activationLinkHint')}</p>
                    <div className="flex flex-wrap items-center gap-2">
                        <input
                            type="text"
                            readOnly
                            value={bannerLink.url}
                            onFocus={(e) => e.currentTarget.select()}
                            className="min-w-0 flex-1 border-0 border-b border-[var(--app-rule)] bg-transparent py-1 font-mono text-[13px] text-[var(--app-fg)]"
                        />
                        <Button type="button" size="sm" onClick={() => void handleCopyLink()}>
                            {copied ? t('settings.users.copied') : t('settings.users.copyLink')}
                        </Button>
                    </div>
                </div>
            ) : null}

            <SettingsSection
                title={t('settings.users.sectionTitle')}
                description={t('settings.users.description')}
            >
                <div className={`flex items-center justify-between gap-4 ${settingsRowClass}`}>
                    <span className="text-[13px] text-[var(--app-hint)]">
                        {t('settings.users.count', { count: users.length })}
                    </span>
                    <Button type="button" size="sm" onClick={openCreate}>
                        {t('settings.users.create')}
                    </Button>
                </div>

                {usersQuery.error ? (
                    <div className={`${settingsRowClass} text-[13px] text-[var(--app-accent)]`}>
                        {readableError(usersQuery.error)}
                    </div>
                ) : null}

                {users.map((user) => {
                    const isSelf = authUser?.id === user.id
                    const busy = updateMutation.isPending || revokeMutation.isPending || deleteMutation.isPending
                    return (
                        <div key={user.id} className={`${settingsRowClass} space-y-2.5`}>
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="min-w-0">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <span className="text-[15px] font-medium text-[var(--app-fg)]">{user.name}</span>
                                        <span className="font-mono text-[13px] text-[var(--app-hint)]">@{user.username}</span>
                                        <span className="rounded-full border border-[var(--app-border)] px-2 py-0.5 text-[11px] font-semibold text-[var(--app-fg)]">
                                            {user.role === 'admin' ? t('settings.users.role.admin') : t('settings.users.role.member')}
                                        </span>
                                        {user.pilot ? (
                                            <span className="rounded-full border border-[var(--app-border)] px-2 py-0.5 text-[11px] font-semibold text-[var(--app-hint)]">
                                                {t('settings.users.pilotBadge')}
                                            </span>
                                        ) : null}
                                        {!user.activated ? (
                                            <span className="text-[12px] font-semibold text-[var(--app-hint)]">
                                                {t('settings.users.status.unactivated')}
                                            </span>
                                        ) : null}
                                        {user.banned ? (
                                            <span className="text-[12px] font-semibold text-[var(--app-accent)]">
                                                {t('settings.users.status.disabled')}
                                            </span>
                                        ) : null}
                                    </div>
                                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[var(--app-hint)]">
                                        <span>{t('settings.users.sessionsCount', { count: user.activeSessionsCount })}</span>
                                        {user.paths.length > 0 ? (
                                            <span className="truncate font-mono">{user.paths.join(' · ')}</span>
                                        ) : (
                                            <span className="text-[var(--app-accent)]">{t('workspaceUser.noPaths')}</span>
                                        )}
                                    </div>
                                </div>

                                <div className="flex flex-wrap items-center gap-1.5">
                                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => openEdit(user)}>
                                        {t('settings.users.edit')}
                                    </Button>
                                    <Button type="button" size="sm" variant="outline" disabled={busy || user.banned} onClick={() => openReset(user)}>
                                        {user.activated ? t('settings.users.resetPassword') : t('settings.users.activateLink')}
                                    </Button>
                                    {user.activeSessionsCount > 0 ? (
                                        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => revokeMutation.mutate(user.id)}>
                                            {t('settings.users.revokeSessions')}
                                        </Button>
                                    ) : null}
                                    {!isSelf ? (
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="outline"
                                            disabled={busy}
                                            onClick={() => updateMutation.mutate({ id: user.id, patch: { banned: !user.banned } })}
                                        >
                                            {user.banned ? t('settings.users.enable') : t('settings.users.disable')}
                                        </Button>
                                    ) : null}
                                    {!isSelf ? (
                                        confirmDeleteId === user.id ? (
                                            <>
                                                <Button
                                                    type="button"
                                                    size="sm"
                                                    variant="destructive"
                                                    disabled={busy}
                                                    onClick={() => deleteMutation.mutate(user.id)}
                                                >
                                                    {t('workspaceUser.deleteConfirm')}
                                                </Button>
                                                <Button type="button" size="sm" variant="outline" onClick={() => setConfirmDeleteId(null)}>
                                                    {t('common.cancel')}
                                                </Button>
                                            </>
                                        ) : (
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="outline"
                                                disabled={busy}
                                                onClick={() => setConfirmDeleteId(user.id)}
                                            >
                                                {t('workspaceUser.delete')}
                                            </Button>
                                        )
                                    ) : null}
                                </div>
                            </div>
                        </div>
                    )
                })}
            </SettingsSection>

            {/* Create / Edit user dialog */}
            <Dialog open={editorMode !== null} onOpenChange={(open) => { if (!open) setEditorMode(null) }}>
                <DialogContent className="max-h-[88vh] max-w-lg overflow-y-auto">
                    <DialogHeader>
                        <DialogTitle>
                            {editorMode === 'create' ? t('settings.users.createTitle') : t('settings.users.editTitle')}
                        </DialogTitle>
                        <DialogDescription>
                            {editorMode === 'create' ? t('settings.users.createDesc') : t('settings.users.editDesc')}
                        </DialogDescription>
                    </DialogHeader>

                    <form
                        className="space-y-5"
                        onSubmit={(e) => {
                            e.preventDefault()
                            setFormError(null)
                            if (formUsername.trim().length < 2) {
                                setFormError(t('login.error.enterUsername'))
                                return
                            }
                            if (!formName.trim()) {
                                setFormError(t('settings.users.enterName'))
                                return
                            }
                            if (editorMode === 'create') {
                                if (formPasswordMode === 'password' && formPassword.length < AUTH_PASSWORD_MIN_LENGTH) {
                                    setFormError(t('login.error.passwordMinLength'))
                                    return
                                }
                                createMutation.mutate()
                            } else if (editingUser) {
                                updateMutation.mutate({
                                    id: editingUser.id,
                                    patch: {
                                        username: formUsername.trim(),
                                        name: formName.trim(),
                                        role: formRole,
                                        pilot: formPilot,
                                        paths: formPaths
                                    }
                                })
                            }
                        }}
                    >
                        <label className="block space-y-1.5">
                            <span className={settingsFieldLabelClass}>{t('login.username')}</span>
                            <input
                                type="text"
                                value={formUsername}
                                onChange={(e) => setFormUsername(e.target.value)}
                                placeholder="alice"
                                disabled={isEditorPending}
                                className={settingsFieldClass}
                            />
                        </label>

                        <label className="block space-y-1.5">
                            <span className={settingsFieldLabelClass}>{t('login.displayName')}</span>
                            <input
                                type="text"
                                value={formName}
                                onChange={(e) => setFormName(e.target.value)}
                                placeholder="Alice"
                                disabled={isEditorPending}
                                className={settingsFieldClass}
                            />
                        </label>

                        <div className="space-y-2">
                            <div className={settingsFieldLabelClass}>{t('settings.users.roleLabel')}</div>
                            <div className="flex flex-wrap gap-2">
                                {(['member', 'admin'] as const).map((role) => (
                                    <button
                                        key={role}
                                        type="button"
                                        onClick={() => setFormRole(role)}
                                        className={settingsPillClass(formRole === role)}
                                    >
                                        {role === 'admin' ? t('settings.users.role.admin') : t('settings.users.role.member')}
                                    </button>
                                ))}
                            </div>
                        </div>

                        <label className="flex cursor-pointer items-center justify-between gap-4 border-y border-[var(--app-border)] py-3">
                            <span>
                                <span className="block text-[15px] text-[var(--app-fg)]">{t('settings.users.pilotLabel')}</span>
                                <span className="block text-[13px] text-[var(--app-hint)]">{t('settings.users.pilotHint')}</span>
                            </span>
                            <SwitchControl label={t('settings.users.pilotLabel')} checked={formPilot} onChange={setFormPilot} />
                        </label>

                        {editorMode === 'create' ? (
                            <div className="space-y-3">
                                <div className={settingsFieldLabelClass}>{t('settings.users.initialAccess')}</div>
                                <div className="flex flex-wrap gap-2">
                                    <button
                                        type="button"
                                        onClick={() => setFormPasswordMode('link')}
                                        className={settingsPillClass(formPasswordMode === 'link')}
                                    >
                                        {t('settings.users.modeActivationLink')}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setFormPasswordMode('password')}
                                        className={settingsPillClass(formPasswordMode === 'password')}
                                    >
                                        {t('settings.users.modeTempPassword')}
                                    </button>
                                </div>
                                {formPasswordMode === 'password' ? (
                                    <div className="space-y-3 pt-1">
                                        <label className="block space-y-1.5">
                                            <span className={settingsFieldLabelClass}>{t('login.password')}</span>
                                            <input
                                                type="password"
                                                value={formPassword}
                                                onChange={(e) => setFormPassword(e.target.value)}
                                                autoComplete="new-password"
                                                disabled={isEditorPending}
                                                className={settingsFieldClass}
                                            />
                                        </label>
                                        <label className="flex cursor-pointer items-center justify-between gap-4">
                                            <span className="text-[13px] text-[var(--app-hint)]">{t('settings.users.mustChangePassword')}</span>
                                            <SwitchControl
                                                label={t('settings.users.mustChangePassword')}
                                                checked={formMustChange}
                                                onChange={setFormMustChange}
                                            />
                                        </label>
                                    </div>
                                ) : null}
                            </div>
                        ) : null}

                        <PathsEditor
                            api={api}
                            machines={machines}
                            paths={formPaths}
                            onChange={setFormPaths}
                            disabled={isEditorPending}
                        />

                        {formError ? (
                            <p role="alert" className="text-[13px] text-[var(--app-accent)]">{formError}</p>
                        ) : null}

                        <div className="flex items-center justify-end gap-2 pt-2">
                            <Button type="button" variant="outline" onClick={() => setEditorMode(null)}>
                                {t('common.cancel')}
                            </Button>
                            <Button type="submit" disabled={isEditorPending}>
                                {isEditorPending ? t('common.saving') : t('common.save')}
                            </Button>
                        </div>
                    </form>
                </DialogContent>
            </Dialog>

            {/* Reset password / generate activation link dialog */}
            <Dialog open={resetTarget !== null} onOpenChange={(open) => { if (!open) setResetTarget(null) }}>
                <DialogContent className="max-w-md">
                    <DialogHeader>
                        <DialogTitle>{t('settings.users.resetTitle')}</DialogTitle>
                        <DialogDescription>
                            {resetTarget ? `${resetTarget.name} (@${resetTarget.username})` : ''}
                        </DialogDescription>
                    </DialogHeader>

                    <form
                        className="space-y-5"
                        onSubmit={(e) => {
                            e.preventDefault()
                            setResetError(null)
                            if (resetMode === 'password' && resetPassword.length < AUTH_PASSWORD_MIN_LENGTH) {
                                setResetError(t('login.error.passwordMinLength'))
                                return
                            }
                            resetMutation.mutate()
                        }}
                    >
                        <div className="flex flex-wrap gap-2">
                            <button
                                type="button"
                                onClick={() => setResetMode('link')}
                                className={settingsPillClass(resetMode === 'link')}
                            >
                                {t('settings.users.modeActivationLink')}
                            </button>
                            <button
                                type="button"
                                onClick={() => setResetMode('password')}
                                className={settingsPillClass(resetMode === 'password')}
                            >
                                {t('settings.users.modeTempPassword')}
                            </button>
                        </div>

                        {resetMode === 'password' ? (
                            <div className="space-y-3">
                                <label className="block space-y-1.5">
                                    <span className={settingsFieldLabelClass}>{t('login.password.new')}</span>
                                    <input
                                        type="password"
                                        value={resetPassword}
                                        onChange={(e) => setResetPassword(e.target.value)}
                                        autoComplete="new-password"
                                        disabled={resetMutation.isPending}
                                        className={settingsFieldClass}
                                    />
                                </label>
                                <label className="flex cursor-pointer items-center justify-between gap-4">
                                    <span className="text-[13px] text-[var(--app-hint)]">{t('settings.users.mustChangePassword')}</span>
                                    <SwitchControl
                                        label={t('settings.users.mustChangePassword')}
                                        checked={resetMustChange}
                                        onChange={setResetMustChange}
                                    />
                                </label>
                            </div>
                        ) : (
                            <p className="text-[13px] text-[var(--app-hint)]">{t('settings.users.resetLinkDesc')}</p>
                        )}

                        {resetError ? (
                            <p role="alert" className="text-[13px] text-[var(--app-accent)]">{resetError}</p>
                        ) : null}

                        <div className="flex items-center justify-end gap-2 pt-2">
                            <Button type="button" variant="outline" onClick={() => setResetTarget(null)}>
                                {t('common.cancel')}
                            </Button>
                            <Button type="submit" disabled={resetMutation.isPending}>
                                {resetMutation.isPending ? t('common.saving') : t('common.confirm')}
                            </Button>
                        </div>
                    </form>
                </DialogContent>
            </Dialog>
        </>
    )
}

export default function SettingsUsersPage() {
    return (
        <SettingsPageContent>
            <UsersSettingsSection />
        </SettingsPageContent>
    )
}
