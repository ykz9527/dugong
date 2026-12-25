import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { parseSkillRepoInput, type SkillRepo, type SkillRepoScope, type SyncedSkillEntry } from '@hapi/protocol'
import { readableError } from '@/api/client'
import { Button } from '@/components/ui/button'
import {
    SettingsPageContent,
    SettingsRow,
    SettingsSection
} from '@/components/settings/SettingsPrimitives'
import { resolveIsAdmin } from '@/components/settings/SettingsNav'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { useFue } from '@/lib/use-fue'
import { useTranslation } from '@/lib/use-translation'

const SUPERPOWERS_PRESET_URL = 'obra/superpowers'

type RepoFormState = {
    name: string
    repoUrl: string
    branch: string
    subdir: string
}

const EMPTY_FORM: RepoFormState = {
    name: '',
    repoUrl: '',
    branch: '',
    subdir: ''
}

export default function SettingsSkillsPage() {
    const { api, isAdmin: ctxIsAdmin, token } = useAppContext()
    const isAdmin = resolveIsAdmin(ctxIsAdmin, token)
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const { activeUser } = useActiveWorkspaceUser(api)
    const skillsFue = useFue('skill-repos')
    const workspaceUserId = activeUser?.id ?? null

    const { status: fueStatus, dismiss: dismissFue } = skillsFue
    useEffect(() => {
        if (fueStatus !== 'acknowledged') {
            dismissFue()
        }
    }, [fueStatus, dismissFue])

    const query = useQuery({
        queryKey: queryKeys.skillRepos(workspaceUserId),
        queryFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.getSkillRepos(workspaceUserId)
        },
        enabled: Boolean(api),
        staleTime: 15_000,
        refetchOnWindowFocus: false
    })

    const [addingScope, setAddingScope] = useState<SkillRepoScope | null>(null)
    const [showAdvanced, setShowAdvanced] = useState(false)
    const [form, setForm] = useState<RepoFormState>(EMPTY_FORM)
    const [formError, setFormError] = useState<string | null>(null)
    const [expandedRepoIds, setExpandedRepoIds] = useState<Record<string, boolean>>({})
    const [busyRepoId, setBusyRepoId] = useState<string | null>(null)
    const [repoActionError, setRepoActionError] = useState<string | null>(null)

    const invalidateSkills = async () => {
        await Promise.all([
            queryClient.invalidateQueries({ queryKey: queryKeys.skillRepos(workspaceUserId) }),
            queryClient.invalidateQueries({ queryKey: ['skills'] })
        ])
    }

    const createMutation = useMutation({
        mutationFn: async (scope: SkillRepoScope) => {
            if (!api) throw new Error('API unavailable')
            const parsed = parseSkillRepoInput(form.repoUrl)
            const resolvedName = form.name.trim() || parsed?.name || ''
            const resolvedBranch = form.branch.trim() || parsed?.branch || ''
            const resolvedSubdir = form.subdir.trim() || parsed?.subdir || null
            return await api.createSkillRepo({
                scope,
                ...(scope === 'user' ? { workspaceUserId } : {}),
                ...(resolvedName ? { name: resolvedName } : {}),
                repoUrl: parsed?.repoUrl ?? form.repoUrl.trim(),
                ...(resolvedBranch ? { branch: resolvedBranch } : {}),
                subdir: resolvedSubdir
            })
        },
        onSuccess: async () => {
            setForm(EMPTY_FORM)
            setShowAdvanced(false)
            setFormError(null)
            setAddingScope(null)
            await invalidateSkills()
        },
        onError: (error) => {
            setFormError(readableError(error))
        }
    })

    const handleSync = async (repo: SkillRepo) => {
        if (!api || busyRepoId) return
        setBusyRepoId(repo.id)
        setRepoActionError(null)
        try {
            await api.syncSkillRepo(repo.id)
            await invalidateSkills()
        } catch (error) {
            setRepoActionError(readableError(error))
        } finally {
            setBusyRepoId(null)
        }
    }

    const handleToggleEnabled = async (repo: SkillRepo) => {
        if (!api || busyRepoId) return
        setBusyRepoId(repo.id)
        setRepoActionError(null)
        try {
            await api.updateSkillRepo(repo.id, { enabled: !repo.enabled })
            await invalidateSkills()
        } catch (error) {
            setRepoActionError(readableError(error))
        } finally {
            setBusyRepoId(null)
        }
    }

    const handleDelete = async (repo: SkillRepo) => {
        if (!api || busyRepoId) return
        setBusyRepoId(repo.id)
        setRepoActionError(null)
        try {
            await api.deleteSkillRepo(repo.id)
            await invalidateSkills()
        } catch (error) {
            setRepoActionError(readableError(error))
        } finally {
            setBusyRepoId(null)
        }
    }

    const repos = query.data?.repos ?? []
    const skills = query.data?.skills ?? []

    const teamRepos = useMemo(() => repos.filter((r) => r.scope === 'team'), [repos])
    const personalRepos = useMemo(
        () => repos.filter((r) => r.scope === 'user' && r.workspaceUserId === workspaceUserId),
        [repos, workspaceUserId]
    )

    const skillsByRepoId = useMemo(() => {
        const grouped = new Map<string, SyncedSkillEntry[]>()
        for (const skill of skills) {
            const list = grouped.get(skill.repoId) ?? []
            list.push(skill)
            grouped.set(skill.repoId, list)
        }
        return grouped
    }, [skills])

    const openAddForm = (scope: SkillRepoScope) => {
        setAddingScope((current) => (current === scope ? null : scope))
        setShowAdvanced(false)
        setForm(EMPTY_FORM)
        setFormError(null)
    }

    const renderRepoForm = (scope: SkillRepoScope) => {
        const parsedPreview = parseSkillRepoInput(form.repoUrl)
        const canSubmit = !createMutation.isPending
            && form.repoUrl.trim().length > 0
            && (scope === 'team' || Boolean(workspaceUserId))

        const previewName = form.name.trim() || parsedPreview?.name || null
        const previewBranch = form.branch.trim() || parsedPreview?.branch || null
        const previewSubdir = form.subdir.trim() || parsedPreview?.subdir || null

        return (
            <form
                data-testid={`skill-repo-form-${scope}`}
                onSubmit={(event) => {
                    event.preventDefault()
                    if (canSubmit) createMutation.mutate(scope)
                }}
                className="space-y-3 border-t border-[var(--app-border)] py-3"
            >
                <label className="block">
                    <span className="pw-eyebrow text-[var(--app-hint)]">{t('settings.skills.form.repoUrl')}</span>
                    <input
                        type="text"
                        autoFocus
                        value={form.repoUrl}
                        onChange={(e) => setForm((prev) => ({ ...prev, repoUrl: e.target.value }))}
                        placeholder={t('settings.skills.form.repoUrlPlaceholder')}
                        disabled={createMutation.isPending}
                        className="mt-1 w-full border-0 border-b border-[var(--app-rule)] bg-transparent py-1 font-mono text-xs text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:border-[var(--app-accent)] focus:outline-none"
                    />
                </label>

                {parsedPreview && previewName ? (
                    <p className="text-xs text-[var(--app-hint)]">
                        {t('settings.skills.form.autoPreview', {
                            name: previewName,
                            branch: previewBranch ?? t('settings.skills.form.branchAuto'),
                            subdir: previewSubdir ? ` · ${previewSubdir}` : ''
                        })}
                    </p>
                ) : null}

                {showAdvanced ? (
                    <div className="space-y-3 border-t border-[var(--app-border)] pt-3">
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <label className="block">
                                <span className="pw-eyebrow text-[var(--app-hint)]">{t('settings.skills.form.name')}</span>
                                <input
                                    type="text"
                                    value={form.name}
                                    onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                                    placeholder={parsedPreview?.name ?? t('settings.skills.form.nameAutoPlaceholder')}
                                    disabled={createMutation.isPending}
                                    className="mt-1 w-full border-0 border-b border-[var(--app-rule)] bg-transparent py-1 text-sm text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:border-[var(--app-accent)] focus:outline-none"
                                />
                            </label>
                            <label className="block">
                                <span className="pw-eyebrow text-[var(--app-hint)]">{t('settings.skills.form.branch')}</span>
                                <input
                                    type="text"
                                    value={form.branch}
                                    onChange={(e) => setForm((prev) => ({ ...prev, branch: e.target.value }))}
                                    placeholder={parsedPreview?.branch ?? t('settings.skills.form.branchAutoPlaceholder')}
                                    disabled={createMutation.isPending}
                                    className="mt-1 w-full border-0 border-b border-[var(--app-rule)] bg-transparent py-1 text-sm text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:border-[var(--app-accent)] focus:outline-none"
                                />
                            </label>
                        </div>

                        <label className="block">
                            <span className="pw-eyebrow text-[var(--app-hint)]">{t('settings.skills.form.subdir')}</span>
                            <input
                                type="text"
                                value={form.subdir}
                                onChange={(e) => setForm((prev) => ({ ...prev, subdir: e.target.value }))}
                                placeholder={parsedPreview?.subdir ?? t('settings.skills.form.subdirPlaceholder')}
                                disabled={createMutation.isPending}
                                className="mt-1 w-full border-0 border-b border-[var(--app-rule)] bg-transparent py-1 font-mono text-xs text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:border-[var(--app-accent)] focus:outline-none"
                            />
                        </label>
                    </div>
                ) : null}

                {formError ? (
                    <p role="alert" className="text-xs text-[var(--app-accent)]">{formError}</p>
                ) : null}

                <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button type="submit" size="sm" disabled={!canSubmit}>
                        {createMutation.isPending ? t('settings.skills.form.submitting') : t('settings.skills.form.submit')}
                    </Button>
                    {scope === 'team' ? (
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={createMutation.isPending}
                            onClick={() => setForm((prev) => ({ ...prev, repoUrl: SUPERPOWERS_PRESET_URL }))}
                        >
                            {t('settings.skills.form.presetSuperpowers')}
                        </Button>
                    ) : null}
                    <button
                        type="button"
                        aria-expanded={showAdvanced}
                        disabled={createMutation.isPending}
                        onClick={() => setShowAdvanced((prev) => !prev)}
                        className="cursor-pointer px-2 py-1 text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                    >
                        {showAdvanced ? t('settings.skills.form.advancedHide') : t('settings.skills.form.advancedShow')}
                    </button>
                    <button
                        type="button"
                        disabled={createMutation.isPending}
                        onClick={() => {
                            setAddingScope(null)
                            setShowAdvanced(false)
                            setFormError(null)
                        }}
                        className="cursor-pointer px-2 py-1 text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                    >
                        {t('handoff.action.cancel')}
                    </button>
                </div>
            </form>
        )
    }

    const renderRepoRow = (repo: SkillRepo) => {
        const repoSkills = skillsByRepoId.get(repo.id) ?? []
        const expanded = expandedRepoIds[repo.id] === true
        const isBusy = busyRepoId === repo.id
        const shortSha = repo.lastCommitSha ? repo.lastCommitSha.slice(0, 7) : null

        const branchLabel = repo.branch || t('settings.skills.form.branchAuto')
        const metaParts = [
            `${repo.repoUrl} (${branchLabel}${repo.subdir ? ` · ${repo.subdir}` : ''})`
        ]
        const statusParts: string[] = []
        if (!repo.enabled) {
            statusParts.push(t('settings.skills.repo.disabled'))
        } else if (repo.lastSyncedAt) {
            statusParts.push(t('settings.skills.repo.skillsCount', { count: repo.skillCount }))
            if (shortSha) statusParts.push(shortSha)
        } else {
            statusParts.push(t('settings.skills.repo.neverSynced'))
        }

        const canManageRepo = repo.scope === 'team' ? isAdmin : true

        return (
            <div
                key={repo.id}
                data-testid={`skill-repo-row-${repo.id}`}
                className="pw-ledger border-t border-[var(--app-border)] py-3"
            >
                <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[15px] font-medium text-[var(--app-fg)]">{repo.name}</span>
                            <span className="text-xs text-[var(--app-hint)]">{statusParts.join(' · ')}</span>
                        </div>
                        <div className="mt-0.5 truncate font-mono text-xs text-[var(--app-hint)]">
                            {metaParts[0]}
                        </div>
                        {repo.lastError ? (
                            <p role="alert" className="mt-1 text-xs text-[var(--app-accent)]">
                                {repo.lastError}
                            </p>
                        ) : null}
                        {repoSkills.length > 0 ? (
                            <button
                                type="button"
                                onClick={() => setExpandedRepoIds((prev) => ({ ...prev, [repo.id]: !prev[repo.id] }))}
                                className="pw-underline mt-1.5 cursor-pointer text-xs font-semibold text-[var(--app-fg)]"
                            >
                                {expanded
                                    ? t('settings.skills.repo.hideSkills')
                                    : t('settings.skills.repo.showSkills', { count: repoSkills.length })}
                            </button>
                        ) : null}
                    </div>

                    {canManageRepo ? (
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                            <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={busyRepoId !== null}
                                onClick={() => void handleSync(repo)}
                            >
                                {isBusy ? t('settings.skills.repo.syncing') : t('settings.skills.repo.sync')}
                            </Button>
                            <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={busyRepoId !== null}
                                onClick={() => void handleToggleEnabled(repo)}
                            >
                                {repo.enabled ? t('settings.skills.repo.disable') : t('settings.skills.repo.enable')}
                            </Button>
                            <button
                                type="button"
                                disabled={busyRepoId !== null}
                                onClick={() => void handleDelete(repo)}
                                className="cursor-pointer px-2 py-1 text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-accent)] disabled:opacity-50"
                            >
                                {t('settings.skills.repo.remove')}
                            </button>
                        </div>
                    ) : null}
                </div>

                {expanded && repoSkills.length > 0 ? (
                    <ul className="mt-2.5 divide-y divide-[var(--app-border)] border-t border-[var(--app-border)]">
                        {repoSkills.map((skill) => (
                            <li key={skill.name} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 py-1.5 text-xs">
                                <span className="font-mono font-semibold text-[var(--app-fg)]">${skill.name}</span>
                                {skill.description ? (
                                    <span className="text-[var(--app-hint)]">{skill.description}</span>
                                ) : null}
                            </li>
                        ))}
                    </ul>
                ) : null}
            </div>
        )
    }

    return (
        <SettingsPageContent>
            <p className="text-xs text-[var(--app-hint)]">{t('settings.skills.priorityHint')}</p>

            {repoActionError ? (
                <p role="alert" className="text-xs text-[var(--app-accent)]">{repoActionError}</p>
            ) : null}

            {query.isLoading ? (
                <p className="text-sm text-[var(--app-hint)]">{t('settings.skills.loading')}</p>
            ) : query.isError ? (
                <p role="alert" className="text-sm text-[var(--app-accent)]">
                    {t('settings.skills.error')}: {readableError(query.error)}
                </p>
            ) : (
                <>
                    {/* Team Skill Repositories */}
                    <SettingsSection
                        title={t('settings.skills.team.title')}
                        description={t('settings.skills.team.hint')}
                    >
                        {teamRepos.length === 0 ? (
                            <SettingsRow label={t('settings.skills.team.empty')} />
                        ) : (
                            teamRepos.map(renderRepoRow)
                        )}

                        {isAdmin ? (
                            addingScope === 'team' ? (
                                renderRepoForm('team')
                            ) : (
                                <div className="border-t border-[var(--app-border)] pt-3">
                                    <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        onClick={() => openAddForm('team')}
                                    >
                                        {t('settings.skills.team.add')}
                                    </Button>
                                </div>
                            )
                        ) : null}
                    </SettingsSection>

                    {/* Personal Skill Repositories */}
                    <SettingsSection
                        title={t('settings.skills.personal.title')}
                        description={activeUser
                            ? t('settings.skills.personal.hint', { user: activeUser.name })
                            : undefined}
                    >
                        {!activeUser ? (
                            <SettingsRow
                                label={t('settings.skills.personal.selectUser')}
                                description={t('settings.skills.personal.selectUserHint')}
                            />
                        ) : (
                            <>
                                {personalRepos.length === 0 ? (
                                    <SettingsRow label={t('settings.skills.personal.empty', { user: activeUser.name })} />
                                ) : (
                                    personalRepos.map(renderRepoRow)
                                )}

                                {addingScope === 'user' ? (
                                    renderRepoForm('user')
                                ) : (
                                    <div className="border-t border-[var(--app-border)] pt-3">
                                        <Button
                                            type="button"
                                            variant="outline"
                                            size="sm"
                                            onClick={() => openAddForm('user')}
                                        >
                                            {t('settings.skills.personal.add')}
                                        </Button>
                                    </div>
                                )}
                            </>
                        )}
                    </SettingsSection>
                </>
            )}
        </SettingsPageContent>
    )
}
