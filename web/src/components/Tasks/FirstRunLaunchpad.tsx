import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
    CREATABLE_AGENT_FLAVORS,
    WORKSPACE_USER_RECENT_WORKDIRS_MAX,
    getDefaultPermissionModeForFlavor,
    isPathOwnedBy,
    mergeRecentWorkdirs,
    normalizeRecentWorkdirs,
    type AgentFlavor
} from '@hapi/protocol'
import { buildGoalViewForSession, isLiveGoal } from '@/components/Goals/goalView'
import { LoadingState } from '@/components/LoadingState'
import { DugongMark } from '@/components/SidebarHeader'
import { Button } from '@/components/ui/button'
import { useTaskActions } from '@/hooks/mutations/useTaskActions'
import { useWorkspaceUserActions } from '@/hooks/mutations/useWorkspaceUserActions'
import { useMachines } from '@/hooks/queries/useMachines'
import { useSessions } from '@/hooks/queries/useSessions'
import { useTaskGoals } from '@/hooks/queries/useTaskGoals'
import { useTasks } from '@/hooks/queries/useTasks'
import { useActiveWorkspaceUser, useWorkspaceUserPreferences } from '@/hooks/queries/useWorkspaceUsers'
import { useAppContext } from '@/lib/app-context'
import { isImeComposing } from '@/lib/ime'
import { queryKeys } from '@/lib/query-keys'
import { getSessionLastSeenAt, getSessionManualUnreadAt, useSessionLastSeenVersion } from '@/lib/sessionLastSeen'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { useTranslation } from '@/lib/use-translation'
import { DirectoryPicker } from './DirectoryPicker'
import {
    buildRecentWorkdirPills,
    countRunningTasksByMachine,
    formatRecentWorkdirLabel,
    selectBestMachine
} from './machineSelection'
import { countAttentionTasks } from './TaskSwitcher'
import {
    hasActiveTaskInDirectory,
    normalizeWorkdirKey,
    readRememberedIsolation,
    recommendTaskIsolation,
    rememberIsolation
} from './taskIsolation'

function isCreatableFlavor(value: AgentFlavor | undefined): value is AgentFlavor {
    return value !== undefined && CREATABLE_AGENT_FLAVORS.includes(value)
}

function buildGitMarkerPath(workdir: string): string {
    const trimmed = workdir.trim()
    if (trimmed === '/') return '/.git'
    const sep = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/'
    return `${trimmed.replace(/[\\/]+$/, '')}${sep}.git`
}

/**
 * Pick the most sensible project directory automatically so a first-time user
 * can start typing immediately without configuring paths by hand.
 *
 * Priority:
 * 1. Saved `preferences.lastWorkdir`
 * 2. User's own available `userPaths` when there is exactly one
 * 3. Most recent directory from preferences / live tasks
 * 4. The machine's sole workspace root when there is only one
 */
export function resolveAutoWorkdir(input: {
    lastWorkdir?: string | null
    userPaths?: readonly string[]
    recentWorkdirs?: readonly string[]
    machineRoots?: readonly string[]
}): string {
    const last = input.lastWorkdir?.trim() ?? ''
    if (last) return last
    const owned = (input.userPaths ?? []).map((entry) => entry.trim()).filter(Boolean)
    if (owned.length === 1) return owned[0]
    const recent = (input.recentWorkdirs ?? []).map((entry) => entry.trim()).filter(Boolean)
    if (recent.length > 0) return recent[0]
    const roots = (input.machineRoots ?? []).map((entry) => entry.trim()).filter(Boolean)
    if (roots.length === 1) return roots[0]
    return ''
}

/**
 * Desktop index canvas when no conversation is selected.
 *
 * - With zero active (unarchived) tasks: renders a clean, jargon-free
 *   "pick project -> describe request -> start" launchpad that auto-selects
 *   the best online machine, isolation, and default permission mode behind the
 *   scenes, binds the directory, updates preferences, and jumps straight into
 *   the created session.
 * - With existing tasks: renders a calm welcome guide pointing to the task list
 *   on the left, with a one-click entry to open the same quick-start form.
 */
export function FirstRunLaunchpad() {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const navigate = useNavigate()
    const queryClient = useQueryClient()

    const { tasks, isLoading: tasksLoading } = useTasks(api, { includeArchived: false })
    const { sessions } = useSessions(api)
    const { goals } = useTaskGoals(api && typeof api.getTaskGoals === 'function' ? api : null)
    const lastSeenVersion = useSessionLastSeenVersion()
    const { machines } = useMachines(api, true)
    const { activeUser, isLoading: activeUserLoading } = useActiveWorkspaceUser(api)
    const { preferences } = useWorkspaceUserPreferences(api, activeUser?.id ?? null)
    const actions = useTaskActions(api)
    const userActions = useWorkspaceUserActions(api)

    const [workdir, setWorkdir] = useState('')
    const [workdirTouched, setWorkdirTouched] = useState(false)
    const [workdirIsGitRepo, setWorkdirIsGitRepo] = useState<boolean | undefined>(undefined)
    const [prompt, setPrompt] = useState('')
    const [isPicking, setIsPicking] = useState(false)
    const [composingNew, setComposingNew] = useState(false)
    const [startFailure, setStartFailure] = useState<string | null>(null)
    const [savedNotice, setSavedNotice] = useState(false)

    // Reset auto-probed directory state when switching workspace user perspective.
    const activeUserId = activeUser?.id ?? null
    const prevUserIdRef = useRef<string | null>(activeUserId)
    useEffect(() => {
        if (prevUserIdRef.current === activeUserId) return
        prevUserIdRef.current = activeUserId
        setWorkdir('')
        setWorkdirTouched(false)
        setWorkdirIsGitRepo(undefined)
        setStartFailure(null)
        setSavedNotice(false)
    }, [activeUserId])

    const activeTasks = useMemo(
        () => tasks.filter((task) => task.archivedAt === null),
        [tasks]
    )
    const onlineMachines = useMemo(
        () => machines.filter((machine) => machine.active !== false),
        [machines]
    )
    const hasOnlineMachine = onlineMachines.length > 0
    const trimmedWorkdir = workdir.trim()
    const trimmedPrompt = prompt.trim()

    const runningTaskCounts = useMemo(
        () => countRunningTasksByMachine(activeTasks),
        [activeTasks]
    )

    const machineIdsKey = useMemo(
        () => onlineMachines.map((machine) => machine.id).sort().join(','),
        [onlineMachines]
    )
    const workdirProbeQuery = useQuery({
        queryKey: ['launchpad-machine-workdir-exists', machineIdsKey, trimmedWorkdir],
        queryFn: async (): Promise<Record<string, boolean | undefined>> => {
            const entries = await Promise.all(
                onlineMachines.map(async (machine): Promise<[string, boolean | undefined]> => {
                    try {
                        const result = await api.checkMachinePathsExists(machine.id, [trimmedWorkdir])
                        return [machine.id, result?.exists?.[trimmedWorkdir]]
                    } catch {
                        return [machine.id, undefined]
                    }
                })
            )
            return Object.fromEntries(entries)
        },
        enabled: Boolean(
            api
            && typeof api.checkMachinePathsExists === 'function'
            && onlineMachines.length > 1
            && trimmedWorkdir.length > 0
        ),
        staleTime: 15_000
    })

    const effectiveMachine = useMemo(
        () => selectBestMachine({
            machines: onlineMachines,
            workdir: trimmedWorkdir,
            workdirExistsByMachine: workdirProbeQuery.data,
            runningTaskCounts,
            preferredMachineId: preferences?.lastMachineId ?? null
        }),
        [onlineMachines, trimmedWorkdir, workdirProbeQuery.data, runningTaskCounts, preferences?.lastMachineId]
    )
    const effectiveMachineId = effectiveMachine?.id ?? ''
    const machineRoots = effectiveMachine?.metadata?.workspaceRoots ?? []

    const allUserPaths = activeUser?.paths ?? []
    const userPathsHere = useQuery({
        queryKey: ['machine-paths-exist', effectiveMachineId, allUserPaths],
        queryFn: async () => await api.checkMachinePathsExists(effectiveMachineId, [...allUserPaths]),
        enabled: Boolean(
            api
            && typeof api.checkMachinePathsExists === 'function'
            && effectiveMachineId
            && allUserPaths.length > 0
        )
    })
    const userPaths = useMemo(() => {
        if (allUserPaths.length === 0) return []
        if (!hasOnlineMachine || !effectiveMachineId || typeof api?.checkMachinePathsExists !== 'function') {
            return [...allUserPaths]
        }
        if (!userPathsHere.data) return []
        return allUserPaths.filter((path) => userPathsHere.data?.exists?.[path] === true)
    }, [allUserPaths, hasOnlineMachine, effectiveMachineId, api, userPathsHere.data])

    const recentWorkdirs = useMemo(
        () => buildRecentWorkdirPills({
            preferencesRecent: preferences?.recentWorkdirs,
            lastWorkdir: preferences?.lastWorkdir,
            existingTasks: activeTasks
        }),
        [preferences?.recentWorkdirs, preferences?.lastWorkdir, activeTasks]
    )

    const autoWorkdir = useMemo(
        () => resolveAutoWorkdir({
            lastWorkdir: preferences?.lastWorkdir,
            userPaths,
            recentWorkdirs,
            machineRoots
        }),
        [preferences?.lastWorkdir, userPaths, recentWorkdirs, machineRoots]
    )

    const isAutoWorkdirWaiting = !preferences?.lastWorkdir?.trim() && Boolean(
        activeUserLoading
        || (allUserPaths.length > 0 && Boolean(effectiveMachineId) && userPathsHere.isLoading)
    )

    useEffect(() => {
        if (workdirTouched || isAutoWorkdirWaiting || !autoWorkdir) return
        if (autoWorkdir !== workdir) {
            setWorkdir(autoWorkdir)
        }
    }, [autoWorkdir, isAutoWorkdirWaiting, workdirTouched, workdir])

    const quickPills = useMemo(() => {
        const merged = normalizeRecentWorkdirs(
            [...recentWorkdirs, ...userPaths],
            WORKSPACE_USER_RECENT_WORKDIRS_MAX
        )
        if (merged.length > 0) return merged
        return normalizeRecentWorkdirs(machineRoots, WORKSPACE_USER_RECENT_WORKDIRS_MAX)
    }, [recentWorkdirs, userPaths, machineRoots])

    const gitMarkerPath = trimmedWorkdir ? buildGitMarkerPath(trimmedWorkdir) : ''
    const gitProbeQuery = useQuery({
        queryKey: ['workdir-git-probe', effectiveMachineId, gitMarkerPath],
        queryFn: async () => {
            const result = await api.checkMachinePathsExists(effectiveMachineId, [gitMarkerPath])
            const value = result?.exists?.[gitMarkerPath]
            return typeof value === 'boolean' ? value : undefined
        },
        enabled: Boolean(
            api
            && typeof api.checkMachinePathsExists === 'function'
            && workdirIsGitRepo === undefined
            && trimmedWorkdir.length > 0
            && effectiveMachineId.length > 0
        ),
        staleTime: 30_000
    })
    const resolvedWorkdirIsGitRepo = workdirIsGitRepo ?? gitProbeQuery.data

    const autoIsolation = useMemo(
        () => recommendTaskIsolation({
            workdir: trimmedWorkdir,
            prompt: trimmedPrompt,
            isGitRepo: resolvedWorkdirIsGitRepo,
            remembered: readRememberedIsolation(trimmedWorkdir),
            hasActiveTaskInDir: hasActiveTaskInDirectory(activeTasks, trimmedWorkdir)
        }),
        [trimmedWorkdir, trimmedPrompt, resolvedWorkdirIsGitRepo, activeTasks]
    )

    const pendingBySession = useMemo(
        () => new Map(sessions.map((session) => [session.id, session.pendingRequestsCount ?? 0])),
        [sessions]
    )
    const goalViews = useMemo(() => {
        if (goals.length === 0) return []
        const tasksById = new Map(activeTasks.map((task) => [task.id, task]))
        const sessionsById = new Map(sessions.map((session) => [session.id, session]))
        return goals.map((goal) => buildGoalViewForSession(goal, tasksById, sessionsById, {
            getLastSeenAt: getSessionLastSeenAt,
            getManualUnreadAt: getSessionManualUnreadAt
        }))
    }, [goals, activeTasks, sessions, lastSeenVersion])
    const attentionCount = useMemo(
        () => countAttentionTasks(activeTasks, { pendingBySession, goalViews }),
        [activeTasks, pendingBySession, goalViews]
    )

    const flavor: AgentFlavor = isCreatableFlavor(preferences?.lastFlavor)
        ? preferences.lastFlavor
        : CREATABLE_AGENT_FLAVORS[0]
    const permissionMode = getDefaultPermissionModeForFlavor(flavor)

    const isPending = actions.isPending || userActions.isPending
    const canSubmit = trimmedPrompt.length > 0 && trimmedWorkdir.length > 0 && !isPending
    const willBindWorkdir = Boolean(
        activeUser && trimmedWorkdir && !isPathOwnedBy(trimmedWorkdir, activeUser.paths)
    )
    const pickerStart = trimmedWorkdir || userPaths[0] || machineRoots[0] || effectiveMachine?.metadata?.homeDir || '/'

    const selectWorkdir = (nextPath: string, isGit?: boolean) => {
        setWorkdir(nextPath)
        setWorkdirTouched(true)
        setWorkdirIsGitRepo(isGit)
        setStartFailure(null)
    }

    const handleSubmit = async () => {
        if (!canSubmit) return
        setStartFailure(null)
        setSavedNotice(false)
        actions.reset()

        try {
            if (activeUser && !isPathOwnedBy(trimmedWorkdir, activeUser.paths)) {
                await userActions.updateWorkspaceUser({
                    id: activeUser.id,
                    patch: { paths: [...activeUser.paths, trimmedWorkdir] }
                })
            }

            rememberIsolation(trimmedWorkdir, autoIsolation.mode)
            const created = await actions.createTask({
                prompt: trimmedPrompt,
                workdir: trimmedWorkdir,
                spawn: { flavor, permissionMode },
                machineId: effectiveMachineId || undefined,
                isolation: autoIsolation.mode,
                start: hasOnlineMachine
            })

            if (api && activeUser && typeof api.updateWorkspaceUserPreferences === 'function') {
                void api.updateWorkspaceUserPreferences(activeUser.id, {
                    lastWorkdir: trimmedWorkdir,
                    recentWorkdirs: mergeRecentWorkdirs(preferences?.recentWorkdirs, trimmedWorkdir),
                    lastFlavor: flavor
                })
                    .then((updated) => {
                        queryClient.setQueryData(queryKeys.workspaceUserPreferences(activeUser.id), updated)
                    })
                    .catch(() => {
                        // Preference sync is best-effort and must not block launch.
                    })
            }

            if (hasOnlineMachine) {
                if (created.start && created.start.outcome !== 'started') {
                    setStartFailure(created.start.message ?? created.start.outcome)
                    return
                }
                const nextSessionId = created.start?.sessionId ?? created.task.currentSessionId
                setPrompt('')
                if (nextSessionId) {
                    void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
                    void navigate({
                        to: '/sessions/$sessionId',
                        params: { sessionId: nextSessionId },
                        ...PRESERVE_SESSION_SIDEBAR_SCROLL
                    })
                    return
                }
            }

            setPrompt('')
            setSavedNotice(true)
            setComposingNew(false)
        } catch {
            // Mutation error is surfaced inline via actions.error / userActions.error.
        }
    }

    const handlePromptKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (event.key !== 'Enter' || isImeComposing(event)) return
        if (event.metaKey || event.ctrlKey || (!event.shiftKey && !event.altKey)) {
            event.preventDefault()
            void handleSubmit()
        }
    }

    if (tasksLoading && activeTasks.length === 0) {
        return (
            <div className="flex h-full flex-1 items-center justify-center p-6">
                <LoadingState className="text-sm" />
            </div>
        )
    }

    if ((activeTasks.length > 0 || goals.some(isLiveGoal)) && !composingNew) {
        return (
            <div
                data-testid="launchpad-welcome"
                className="flex h-full min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-8 py-12"
            >
                <div className="w-full max-w-[440px] space-y-6">
                    <DugongMark />
                    <div className="space-y-2">
                        <h1 className="text-2xl font-medium tracking-[-0.02em] text-[var(--app-fg)]">
                            {t('launchpad.welcome.title')}
                        </h1>
                        <p className="text-[15px] leading-relaxed text-[var(--app-hint)]">
                            {t('launchpad.welcome.subtitle')}
                        </p>
                    </div>

                    {attentionCount > 0 ? (
                        <p className="text-[13px] font-semibold text-[var(--app-accent)]">
                            {t('launchpad.welcome.attention', { count: attentionCount })}
                        </p>
                    ) : null}

                    {savedNotice ? (
                        <p role="status" className="text-[13px] text-[var(--app-hint)]">
                            {t('launchpad.savedToBacklog')}
                        </p>
                    ) : null}

                    <div className="flex items-center gap-3 pt-1">
                        <Button
                            type="button"
                            onClick={() => {
                                setSavedNotice(false)
                                setStartFailure(null)
                                setComposingNew(true)
                            }}
                        >
                            {t('launchpad.welcome.newTask')}
                        </Button>
                    </div>
                </div>
            </div>
        )
    }

    const errorMessage = startFailure ?? actions.error ?? userActions.error

    return (
        <div
            data-testid="first-run-launchpad"
            className="flex h-full min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-8 py-10"
        >
            <div className="w-full max-w-[540px] space-y-7">
                <div className="space-y-3">
                    <div className="flex items-center justify-between gap-3">
                        <DugongMark />
                        {activeTasks.length > 0 ? (
                            <button
                                type="button"
                                onClick={() => setComposingNew(false)}
                                className="text-xs font-semibold text-[var(--app-hint)] transition-colors hover:text-[var(--app-fg)]"
                            >
                                {t('common.back')}
                            </button>
                        ) : null}
                    </div>
                    <h1 className="text-2xl font-medium tracking-[-0.02em] text-[var(--app-fg)]">
                        {t('launchpad.title')}
                    </h1>
                    <p className="text-[15px] leading-relaxed text-[var(--app-hint)]">
                        {t('launchpad.subtitle')}
                    </p>
                </div>

                <div className="space-y-5">
                    <div className="space-y-2">
                        <label htmlFor="launchpad-workdir" className="pw-eyebrow block text-[var(--app-fg)]">
                            {t('launchpad.workdir')}
                        </label>
                        <div className="flex items-end gap-3">
                            <input
                                id="launchpad-workdir"
                                type="text"
                                value={workdir}
                                onChange={(event) => {
                                    setWorkdir(event.target.value)
                                    setWorkdirTouched(true)
                                    setWorkdirIsGitRepo(undefined)
                                    setStartFailure(null)
                                }}
                                placeholder={t('launchpad.workdirPlaceholder')}
                                disabled={isPending}
                                className="w-full min-w-0 rounded-none border-0 border-b border-[var(--app-rule)] bg-transparent pb-[7px] pt-1.5 font-mono text-[13px] leading-[1.5] text-[var(--app-fg)] outline-none transition-colors placeholder:text-[var(--app-hint)] focus:border-[var(--app-accent)]"
                            />
                            <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={!effectiveMachineId || userPathsHere.isLoading || isPending}
                                onClick={() => setIsPicking(true)}
                                className="shrink-0"
                            >
                                {t('board.new.browse')}
                            </Button>
                        </div>

                        {quickPills.length > 0 ? (
                            <div
                                className="flex flex-wrap items-center gap-1.5 pt-1"
                                role="group"
                                aria-label={t('launchpad.recentProjects')}
                            >
                                {quickPills.map((path) => {
                                    const isCurrent = normalizeWorkdirKey(trimmedWorkdir) === normalizeWorkdirKey(path)
                                    return (
                                        <button
                                            key={path}
                                            type="button"
                                            title={path}
                                            aria-pressed={isCurrent}
                                            onClick={() => selectWorkdir(path)}
                                            className={`h-7 max-w-[200px] cursor-pointer truncate rounded-full border px-2.5 text-xs font-semibold transition-colors duration-300 ${
                                                isCurrent
                                                    ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                                    : 'border-[var(--app-border)] text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)]'
                                            }`}
                                        >
                                            {formatRecentWorkdirLabel(path, quickPills)}
                                        </button>
                                    )
                                })}
                            </div>
                        ) : null}

                        {willBindWorkdir && activeUser ? (
                            <p className="text-[13px] text-[var(--app-hint)]">
                                {t('launchpad.workdirWillBind', { name: activeUser.name })}
                            </p>
                        ) : null}
                    </div>

                    <label className="block space-y-2">
                        <span className="pw-eyebrow block text-[var(--app-fg)]">
                            {t('launchpad.prompt')}
                        </span>
                        <textarea
                            autoFocus
                            rows={4}
                            value={prompt}
                            onChange={(event) => {
                                setPrompt(event.target.value)
                                setStartFailure(null)
                                setSavedNotice(false)
                            }}
                            onKeyDown={handlePromptKeyDown}
                            disabled={isPending}
                            placeholder={t('launchpad.promptPlaceholder')}
                            className="w-full resize-y rounded-none border border-[var(--app-rule)] bg-transparent px-3.5 py-3 text-[15px] leading-[1.55] text-[var(--app-fg)] transition-colors duration-300 placeholder:text-[var(--app-hint)] focus:border-[var(--app-accent)] focus-visible:outline-none disabled:opacity-50"
                        />
                    </label>

                    {!hasOnlineMachine ? (
                        <p className="border-l-2 border-[var(--app-accent)] pl-3 text-[13px] leading-snug text-[var(--app-hint)]">
                            {t('launchpad.offlineNotice')}
                        </p>
                    ) : null}

                    {errorMessage ? (
                        <p role="alert" className="text-[13px] text-[var(--app-accent)]">
                            {errorMessage}
                        </p>
                    ) : null}

                    {savedNotice ? (
                        <p role="status" className="text-[13px] text-[var(--app-hint)]">
                            {t('launchpad.savedToBacklog')}
                        </p>
                    ) : null}

                    <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                        <span className="text-xs text-[var(--app-hint)]">
                            {hasOnlineMachine ? t('launchpad.shortcutHint') : t('launchpad.offlineShortcutHint')}
                        </span>
                        <Button
                            type="button"
                            disabled={!canSubmit}
                            onClick={() => void handleSubmit()}
                        >
                            {isPending
                                ? t(hasOnlineMachine ? 'launchpad.starting' : 'launchpad.saving')
                                : t(hasOnlineMachine ? 'launchpad.start' : 'launchpad.saveToBacklog')}
                        </Button>
                    </div>
                </div>
            </div>

            {isPicking && effectiveMachine ? (
                <DirectoryPicker
                    api={api}
                    machineId={effectiveMachine.id}
                    roots={machineRoots}
                    initialPath={pickerStart}
                    shortcuts={userPaths}
                    allowCreate
                    onPick={(picked, meta) => {
                        selectWorkdir(picked, meta?.isGitRepo)
                        setIsPicking(false)
                    }}
                    onClose={() => setIsPicking(false)}
                />
            ) : null}
        </div>
    )
}
