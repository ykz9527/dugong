import { useEffect, useMemo, useState } from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { useQuery } from '@tanstack/react-query'
import {
    CREATABLE_AGENT_FLAVORS,
    GOAL_LEAD_FLAVORS,
    TASK_KINDS,
    deriveTaskTitle,
    getDefaultPermissionModeForFlavor,
    getFlavorLabel,
    getPermissionModeOptionsForFlavor,
    isGoalLeadFlavor,
    isPathOwnedBy,
    isPermissionModeAllowedForFlavor,
    type AgentFlavor,
    type GoalLeadFlavor,
    type PermissionMode,
    type TaskIsolation,
    type TaskKind,
    type TaskSpawnConfig,
    type TaskSummary,
    type WorkspaceUserPreferences
} from '@hapi/protocol'
import type { CreateTaskRequest } from '@hapi/protocol/apiTypes'
import type { Machine } from '@/types/api'
import { AgentFlavorIcon } from '@/components/AgentFlavorIcon'
import { getClaudeNewSessionModelOptions } from '@/components/AssistantChat/claudeModelOptions'
import { MODEL_OPTIONS } from '@/components/NewSession/types'
import type { AdoptTaskInput } from '@/hooks/mutations/useTaskActions'
import { useAgyModels } from '@/hooks/queries/useAgyModels'
import { useClaudeModels } from '@/hooks/queries/useClaudeModels'
import { useAppContext } from '@/lib/app-context'
import { useTranslation } from '@/lib/use-translation'
import { Button } from '@/components/ui/button'
import { SelectControl } from '@/components/ui/select-control'
import { DirectoryPicker } from './DirectoryPicker'
import { ADOPTABLE_FLAVORS, AdoptSessionPicker, type AdoptableFlavor, type AdoptableSession } from './AdoptSessionPicker'
import {
    buildRecentWorkdirPills,
    countRunningTasksByMachine,
    formatRecentWorkdirLabel,
    getMachineDisplayName,
    selectBestMachine
} from './machineSelection'
import {
    hasActiveTaskInDirectory,
    normalizeWorkdirKey,
    readRememberedIsolation,
    recommendTaskIsolation,
    rememberIsolation,
    type TaskIsolationMode
} from './taskIsolation'

/**
 * Compose a task or goal.
 *
 * The default view keeps only prompt + project directory + one compact summary
 * line, starting immediately on the best online machine unless the user saves
 * to backlog or opens More options to override machine, agent, model,
 * permissions, isolation, title, type, or adopt an existing session.
 */
export type NewGoalInput = {
    text: string
    title?: string
    machineId?: string
    workdir: string
    isolation?: TaskIsolation
    spawn?: TaskSpawnConfig
}

export type NewTaskSubmitMeta = {
    /** True only when the user explicitly changed the machine dropdown. */
    machineExplicitlyChanged: boolean
    /** Selected machine id when explicitly changed (`null` means Auto). */
    explicitMachineId: string | null
}

function isCreatableFlavor(value: AgentFlavor | undefined): value is AgentFlavor {
    return value !== undefined && CREATABLE_AGENT_FLAVORS.includes(value)
}

function buildGitMarkerPath(workdir: string): string {
    const trimmed = workdir.trim()
    if (trimmed === '/') return '/.git'
    const sep = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/'
    return `${trimmed.replace(/[\\/]+$/, '')}${sep}.git`
}

export function NewTaskDialog(props: {
    machines: Machine[]
    /** Existing non-archived tasks so auto-isolation and auto-machine selection see live load. */
    existingTasks?: readonly Pick<TaskSummary, 'workdir' | 'column' | 'archivedAt' | 'machineId'>[]
    /** The workspace user being looked through, if any; their directories are the task's natural home. */
    activeUser: { id: string; name: string; paths: readonly string[] } | null
    /** Cross-device persisted preferences for `activeUser`. */
    preferences?: WorkspaceUserPreferences | null
    isPending: boolean
    error: string | null
    /** Set once the task exists but did not start; the dialog then only closes. */
    startFailure?: string | null
    onSubmit: (input: CreateTaskRequest, meta: NewTaskSubmitMeta) => void
    /** `workdir` is where the adopted conversation ran; empty when the session did not say. */
    onAdopt: (input: AdoptTaskInput, workdir: string, meta: NewTaskSubmitMeta) => void
    /** Pilot users: the same + also makes a goal (a lead conversation that opens cards). */
    onCreateGoal?: (input: NewGoalInput, meta: NewTaskSubmitMeta) => void
    onClose: () => void
    /** Prefill from where the composer was opened, e.g. a browsed folder. */
    initialWorkdir?: string
    initialMachineId?: string
}) {
    const { t } = useTranslation()
    const { api } = useAppContext()

    const initialTaskFlavor: AgentFlavor = isCreatableFlavor(props.preferences?.lastFlavor)
        ? props.preferences.lastFlavor
        : 'claude'
    const initialGoalFlavor: GoalLeadFlavor = isGoalLeadFlavor(props.preferences?.lastGoalFlavor)
        ? props.preferences.lastGoalFlavor
        : 'claude'
    const initialLockedMachine = props.initialMachineId
        ?? (props.preferences?.lastMachineId && props.machines.some((m) => m.id === props.preferences?.lastMachineId)
            ? props.preferences.lastMachineId
            : '')

    const [isPicking, setIsPicking] = useState(false)
    const [showMore, setShowMore] = useState(false)
    const [prompt, setPrompt] = useState('')
    const [workdir, setWorkdir] = useState(props.initialWorkdir ?? props.preferences?.lastWorkdir ?? '')
    const [workdirTouched, setWorkdirTouched] = useState(Boolean(props.initialWorkdir))
    const [workdirIsGitRepo, setWorkdirIsGitRepo] = useState<boolean | undefined>(undefined)
    const [title, setTitle] = useState('')
    // Empty string represents Auto machine selection; non-empty pins a specific machine id.
    const [machineSelection, setMachineSelection] = useState(initialLockedMachine)
    const [machineExplicitlyChanged, setMachineExplicitlyChanged] = useState(false)
    const [taskFlavor, setTaskFlavor] = useState<AgentFlavor>(initialTaskFlavor)
    const [taskFlavorTouched, setTaskFlavorTouched] = useState(false)
    const [goalFlavor, setGoalFlavor] = useState<GoalLeadFlavor>(initialGoalFlavor)
    const [goalFlavorTouched, setGoalFlavorTouched] = useState(false)
    const [goalModel, setGoalModel] = useState<string>(props.preferences?.lastGoalModel ?? 'auto')
    const [goalModelTouched, setGoalModelTouched] = useState(false)
    const [permissionMode, setPermissionMode] = useState<PermissionMode>(
        () => getDefaultPermissionModeForFlavor(initialTaskFlavor)
    )
    const [permissionModeTouched, setPermissionModeTouched] = useState(false)
    const [isolation, setIsolation] = useState<TaskIsolationMode>('simple')
    const [manualIsolation, setManualIsolation] = useState(false)
    const [goalIsolation, setGoalIsolation] = useState<TaskIsolation>('worktree')
    const [manualGoalIsolation, setManualGoalIsolation] = useState(false)
    const [baseRef, setBaseRef] = useState('')
    // Two ways to make a task: describe work that has not happened, or take
    // over a conversation that already did.
    const [source, setSource] = useState<'prompt' | 'adopt'>('prompt')
    const [kind, setKind] = useState<TaskKind>('task')
    const [adoptFlavor, setAdoptFlavor] = useState<AdoptableFlavor>('claude')
    const [adopted, setAdopted] = useState<AdoptableSession | null>(null)
    const [mode, setMode] = useState<'task' | 'goal'>('task')

    // Apply preferences if they finish loading after the dialog opens, without
    // clobbering any field the operator has already edited.
    useEffect(() => {
        const prefs = props.preferences
        if (!prefs) return
        if (!workdirTouched && !props.initialWorkdir && !workdir && prefs.lastWorkdir) {
            setWorkdir(prefs.lastWorkdir)
        }
        if (!taskFlavorTouched && isCreatableFlavor(prefs.lastFlavor)) {
            setTaskFlavor(prefs.lastFlavor)
            if (!permissionModeTouched) {
                setPermissionMode(getDefaultPermissionModeForFlavor(prefs.lastFlavor))
            }
        }
        if (!goalFlavorTouched && isGoalLeadFlavor(prefs.lastGoalFlavor)) {
            setGoalFlavor(prefs.lastGoalFlavor)
        }
        if (!goalModelTouched && prefs.lastGoalModel) {
            setGoalModel(prefs.lastGoalModel)
        }
        if (
            !machineExplicitlyChanged
            && !props.initialMachineId
            && !machineSelection
            && prefs.lastMachineId
            && props.machines.some((machine) => machine.id === prefs.lastMachineId)
        ) {
            setMachineSelection(prefs.lastMachineId)
        }
    }, [
        props.preferences,
        props.initialWorkdir,
        props.initialMachineId,
        props.machines,
        workdir,
        workdirTouched,
        taskFlavorTouched,
        permissionModeTouched,
        goalFlavorTouched,
        goalModelTouched,
        machineExplicitlyChanged,
        machineSelection
    ])

    // If a pinned machine goes offline (and the user didn't just select it),
    // gracefully fall back to Auto selection rather than leaving Browse dead.
    useEffect(() => {
        if (
            machineSelection
            && !machineExplicitlyChanged
            && props.machines.length > 0
            && !props.machines.some((machine) => machine.id === machineSelection)
        ) {
            setMachineSelection('')
        }
    }, [machineSelection, machineExplicitlyChanged, props.machines])

    const isGoal = mode === 'goal' && Boolean(props.onCreateGoal)
    const isAdopting = !isGoal && source === 'adopt'
    const created = props.startFailure != null
    const hasOnlineMachine = props.machines.length > 0
    const existingTasks = props.existingTasks ?? []
    const trimmedWorkdir = workdir.trim()

    const runningTaskCounts = useMemo(
        () => countRunningTasksByMachine(existingTasks),
        [existingTasks]
    )

    // Probe candidate online machines for `workdir` existence in Auto mode when
    // multiple machines are connected so the live preview matches hub selection.
    const machineIdsKey = useMemo(
        () => props.machines.map((machine) => machine.id).sort().join(','),
        [props.machines]
    )
    const workdirProbeQuery = useQuery({
        queryKey: ['auto-machine-workdir-exists', machineIdsKey, trimmedWorkdir],
        queryFn: async (): Promise<Record<string, boolean | undefined>> => {
            const entries = await Promise.all(
                props.machines.map(async (machine): Promise<[string, boolean | undefined]> => {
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
            && !machineSelection
            && props.machines.length > 1
            && trimmedWorkdir.length > 0
        ),
        staleTime: 15_000
    })

    const autoSelectedMachine = useMemo(
        () => selectBestMachine({
            machines: props.machines,
            workdir: trimmedWorkdir,
            workdirExistsByMachine: workdirProbeQuery.data,
            runningTaskCounts,
            preferredMachineId: props.preferences?.lastMachineId ?? null
        }),
        [props.machines, trimmedWorkdir, workdirProbeQuery.data, runningTaskCounts, props.preferences?.lastMachineId]
    )

    const isAutoMachine = machineSelection === ''
    const effectiveMachine = isAutoMachine
        ? autoSelectedMachine
        : (props.machines.find((machine) => machine.id === machineSelection) ?? autoSelectedMachine)
    const effectiveMachineId = effectiveMachine?.id ?? ''
    const autoMachineName = autoSelectedMachine ? getMachineDisplayName(autoSelectedMachine) : ''
    const effectiveMachineName = effectiveMachine ? getMachineDisplayName(effectiveMachine) : ''

    // Probe `<workdir>/.git` for prefilled or quick-pill directories so
    // auto-isolation knows whether it is a Git repository.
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

    const canSubmit = created ? false : isGoal
        ? prompt.trim().length > 0 && trimmedWorkdir.length > 0 && hasOnlineMachine && !props.isPending
        : isAdopting
        ? Boolean(adopted && effectiveMachineId) && !props.isPending
        : prompt.trim().length > 0 && trimmedWorkdir.length > 0 && !props.isPending
    const derivedTitle = isAdopting ? adopted?.title ?? '' : deriveTaskTitle(prompt)

    const selectedAgentFlavor: AgentFlavor = isAdopting ? adoptFlavor : isGoal ? goalFlavor : taskFlavor
    const permissionFlavor: AgentFlavor = isAdopting ? adoptFlavor : taskFlavor
    const permissionOptions = getPermissionModeOptionsForFlavor(permissionFlavor)
    const selectedPermissionOption = permissionOptions.find((option) => option.mode === permissionMode)
    const permissionModeTone = selectedPermissionOption?.tone ?? 'neutral'

    const goalClaudeModels = useClaudeModels({
        api,
        machineId: effectiveMachineId || null,
        enabled: isGoal && goalFlavor === 'claude' && Boolean(effectiveMachineId) && typeof api?.getMachineClaudeModels === 'function'
    })
    const goalAgyModels = useAgyModels({
        api,
        machineId: effectiveMachineId || null,
        enabled: isGoal && goalFlavor === 'agy' && Boolean(effectiveMachineId) && typeof api?.getMachineAgyModels === 'function'
    })
    const goalModelOptions = useMemo<Array<{ value: string; label: string; group?: string }>>(() => {
        if (goalFlavor === 'claude') {
            const dynamic = getClaudeNewSessionModelOptions(goalClaudeModels, t('misc.modelOtherVersions'))
            if (dynamic && dynamic.length > 0) return dynamic
            return MODEL_OPTIONS.claude
        }
        if (goalAgyModels.availableModels.length > 0) {
            return [
                { value: 'auto', label: t('goals.new.modelDefault') },
                ...goalAgyModels.availableModels.map((item) => ({
                    value: item.modelId,
                    label: item.name || item.modelId
                }))
            ]
        }
        return MODEL_OPTIONS.agy
    }, [goalFlavor, goalClaudeModels, goalAgyModels.availableModels, t])

    const goalModelOptionsWithCurrent = useMemo(() => {
        if (!goalModel || goalModel === 'auto' || goalModelOptions.some((option) => option.value === goalModel)) {
            return goalModelOptions
        }
        return [...goalModelOptions, { value: goalModel, label: goalModel }]
    }, [goalModel, goalModelOptions])

    const groupedGoalModelOptions = useMemo(() => {
        return goalModelOptionsWithCurrent.reduce<Record<string, typeof goalModelOptionsWithCurrent>>((groups, option) => {
            const group = option.group ?? ''
            ;(groups[group] ??= []).push(option)
            return groups
        }, {})
    }, [goalModelOptionsWithCurrent])

    const selectedGoalModelLabel = useMemo(() => {
        if (!goalModel || goalModel === 'auto') return null
        return goalModelOptionsWithCurrent.find((option) => option.value === goalModel)?.label ?? goalModel
    }, [goalModel, goalModelOptionsWithCurrent])

    const allUserPaths = props.activeUser?.paths ?? []
    const userPathsHere = useQuery({
        queryKey: ['machine-paths-exist', effectiveMachineId, allUserPaths],
        queryFn: async () => await api.checkMachinePathsExists(effectiveMachineId, [...allUserPaths]),
        enabled: Boolean(api && typeof api.checkMachinePathsExists === 'function' && effectiveMachineId && allUserPaths.length > 0)
    })
    const userPaths = allUserPaths.filter((path) => userPathsHere.data?.exists[path])
    const roots = effectiveMachine?.metadata?.workspaceRoots ?? []
    const pickerStart = trimmedWorkdir || userPaths[0] || roots[0] || effectiveMachine?.metadata?.homeDir || '/'

    const willBindWorkdir = Boolean(
        props.activeUser && trimmedWorkdir && !isPathOwnedBy(trimmedWorkdir, props.activeUser.paths)
    )

    const recentWorkdirs = useMemo(
        () => buildRecentWorkdirPills({
            preferencesRecent: props.preferences?.recentWorkdirs,
            lastWorkdir: props.preferences?.lastWorkdir,
            existingTasks
        }),
        [props.preferences?.recentWorkdirs, props.preferences?.lastWorkdir, existingTasks]
    )

    const autoIsolation = useMemo(
        () => recommendTaskIsolation({
            workdir,
            prompt,
            isGitRepo: resolvedWorkdirIsGitRepo,
            remembered: readRememberedIsolation(workdir),
            hasActiveTaskInDir: hasActiveTaskInDirectory(existingTasks, workdir)
        }),
        [workdir, prompt, resolvedWorkdirIsGitRepo, existingTasks]
    )
    useEffect(() => {
        if (!manualIsolation) {
            setIsolation(autoIsolation.mode)
        }
    }, [autoIsolation.mode, manualIsolation])

    const goalAutoIsolation: TaskIsolation = resolvedWorkdirIsGitRepo === false ? 'simple' : 'worktree'
    useEffect(() => {
        if (!manualGoalIsolation) {
            setGoalIsolation(goalAutoIsolation)
        }
    }, [goalAutoIsolation, manualGoalIsolation])

    const submitMeta: NewTaskSubmitMeta = {
        machineExplicitlyChanged,
        explicitMachineId: machineSelection || null
    }

    const submit = (startNow: boolean) => {
        if (!canSubmit) return
        if (isGoal) {
            const resolvedIsolation: TaskIsolation | undefined = manualGoalIsolation
                ? goalIsolation
                : resolvedWorkdirIsGitRepo === false
                    ? 'simple'
                    : resolvedWorkdirIsGitRepo === true
                        ? 'worktree'
                        : undefined
            props.onCreateGoal?.({
                text: prompt.trim(),
                title: title.trim() || undefined,
                ...(machineSelection ? { machineId: machineSelection } : {}),
                workdir: trimmedWorkdir,
                spawn: {
                    flavor: goalFlavor,
                    ...(goalModel && goalModel !== 'auto' ? { model: goalModel } : {})
                },
                ...(resolvedIsolation ? { isolation: resolvedIsolation } : {})
            }, submitMeta)
            return
        }
        if (isAdopting) {
            if (!adopted || !effectiveMachineId) return
            props.onAdopt({
                flavor: adoptFlavor,
                nativeSessionId: adopted.id,
                machineId: effectiveMachineId,
                title: title.trim() || undefined,
                permissionMode,
                ...(kind === 'conversation' ? { kind } : {}),
                force: adopted.force
            }, trimmedWorkdir, submitMeta)
            return
        }
        rememberIsolation(trimmedWorkdir, isolation)
        props.onSubmit({
            prompt: prompt.trim(),
            workdir: trimmedWorkdir,
            spawn: { flavor: taskFlavor, permissionMode, ...(kind === 'conversation' ? { kind } : {}) },
            title: title.trim() || undefined,
            machineId: machineSelection || undefined,
            isolation,
            baseRef: baseRef.trim() || undefined,
            start: startNow && hasOnlineMachine
        }, submitMeta)
    }

    const handlePromptKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault()
            submit(hasOnlineMachine)
        }
    }

    const selectWorkdir = (nextPath: string, isGit?: boolean) => {
        setWorkdir(nextPath)
        setWorkdirTouched(true)
        setWorkdirIsGitRepo(isGit)
        setManualIsolation(false)
        setManualGoalIsolation(false)
    }

    const handleSourceChange = (nextSource: 'prompt' | 'adopt') => {
        setSource(nextSource)
        const nextFlavor: AgentFlavor = nextSource === 'adopt' ? adoptFlavor : taskFlavor
        if (!isPermissionModeAllowedForFlavor(permissionMode, nextFlavor)) {
            setPermissionMode(getDefaultPermissionModeForFlavor(nextFlavor))
        }
    }

    // Summary line pieces reflecting current auto or explicit decisions.
    const machineSummaryLabel = !hasOnlineMachine
        ? t('board.new.summaryNoMachine')
        : isAutoMachine
            ? t('board.new.summaryAutoMachine', { name: effectiveMachineName })
            : effectiveMachineName
    const agentSummaryLabel = isGoal && selectedGoalModelLabel
        ? `${getFlavorLabel(selectedAgentFlavor)} · ${selectedGoalModelLabel}`
        : getFlavorLabel(selectedAgentFlavor)
    const activeIsolation = isGoal ? goalIsolation : isolation
    const isAutoIsolation = isGoal ? !manualGoalIsolation : !manualIsolation
    const isolationShortLabel = t(`board.new.isolationShort.${activeIsolation}`)
    const isolationSummaryLabel = isAutoIsolation
        ? t('board.new.summaryIsolationAuto', { mode: isolationShortLabel })
        : t(`board.new.isolation.${activeIsolation}`)

    // Template `.m-field`: label above, no box, one rule underneath.
    const fieldClass = 'w-full min-w-0 rounded-none border-0 border-b border-[var(--app-rule)] bg-transparent pb-[7px] pt-1.5 text-[15px] leading-[1.3] text-[var(--app-fg)] placeholder:text-[var(--app-hint)]'
    const selectClass = `${fieldClass} pr-6`
    const labelClass = 'pw-eyebrow text-[var(--app-fg)]'

    return (
        <DialogPrimitive.Root open onOpenChange={(open) => { if (!open) props.onClose() }}>
            <DialogPrimitive.Portal>
                <DialogPrimitive.Overlay className="pw-overlay fixed inset-0 z-50 bg-black/40" />
                <DialogPrimitive.Content
                    aria-modal="true"
                    aria-describedby={undefined}
                    // A stray click beside the dialog must not throw away a typed prompt.
                    onPointerDownOutside={(event) => event.preventDefault()}
                    className="pw-pop fixed inset-x-0 bottom-0 z-50 mx-auto flex max-h-[100dvh] w-full max-w-lg flex-col overflow-hidden border-t border-[var(--app-rule)] bg-[var(--app-dialog-bg)] text-[var(--app-fg)] focus:outline-none sm:inset-0 sm:m-auto sm:h-fit sm:max-h-[calc(100%-2rem)] sm:border"
                >
                    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-5 pb-3 pt-5">
                        <DialogPrimitive.Title className="text-[17px] font-medium tracking-[-0.02em] text-[var(--app-fg)]">
                            {t(isGoal ? 'goals.new.title' : 'board.new.title')}
                        </DialogPrimitive.Title>

                        {props.onCreateGoal ? (
                            <div className="flex items-center gap-1.5" role="group" aria-label={t('goals.new.mode')}>
                                {(['task', 'goal'] as const).map((value) => (
                                    <button
                                        key={value}
                                        type="button"
                                        data-testid={`new-mode-${value}`}
                                        aria-pressed={mode === value}
                                        onClick={() => setMode(value)}
                                        className={`h-7 cursor-pointer rounded-full border px-3 text-xs font-semibold transition-colors duration-300 ${
                                            mode === value
                                                ? 'border-[var(--app-button)] bg-[var(--app-button)] text-[var(--app-button-text)]'
                                                : 'border-[var(--app-border)] text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)]'
                                        }`}
                                    >
                                        {t(`goals.new.mode.${value}`)}
                                    </button>
                                ))}
                            </div>
                        ) : null}
                    </div>

                    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-x-hidden overflow-y-auto px-5 pb-3.5 pt-1">
                        {isAdopting ? (
                            <div className="flex flex-col gap-2">
                                <div className="flex items-center justify-between gap-2">
                                    <span className={labelClass}>{t('board.new.adoptSession')}</span>
                                    <button
                                        type="button"
                                        onClick={() => handleSourceChange('prompt')}
                                        className="cursor-pointer text-xs font-semibold text-[var(--app-hint)] transition-colors hover:text-[var(--app-fg)]"
                                    >
                                        {t('board.new.backToPrompt')}
                                    </button>
                                </div>
                                <AdoptSessionPicker
                                    api={api}
                                    flavor={adoptFlavor}
                                    machineId={effectiveMachineId}
                                    activeUser={props.activeUser}
                                    selectedId={adopted?.id ?? null}
                                    onSelect={(session) => {
                                        setAdopted(session)
                                        setWorkdir(session?.cwd ?? '')
                                        setWorkdirTouched(true)
                                    }}
                                />
                            </div>
                        ) : (
                            <label className="flex flex-col gap-1.5">
                                <div className="flex items-baseline justify-between gap-2">
                                    <span className={labelClass}>{t(isGoal ? 'goals.new.prompt' : 'board.new.prompt')}</span>
                                    <span className="hidden text-[11px] text-[var(--app-hint)] sm:inline">
                                        {t('board.new.shortcutHint')}
                                    </span>
                                </div>
                                <textarea
                                    autoFocus
                                    rows={4}
                                    value={prompt}
                                    onChange={(event) => setPrompt(event.target.value)}
                                    onKeyDown={handlePromptKeyDown}
                                    placeholder={t(isGoal ? 'goals.new.promptPlaceholder' : 'board.new.promptPlaceholder')}
                                    // Framed like the chat composer: square 0px box, 1px black rule, red focus border.
                                    className="w-full resize-y rounded-none border border-[var(--app-rule)] bg-transparent px-3 py-2.5 text-[15px] leading-[1.5] text-[var(--app-fg)] transition-colors duration-300 placeholder:text-[var(--app-hint)] focus:border-[var(--app-accent)] focus-visible:outline-none"
                                />
                            </label>
                        )}

                        <div className="flex flex-col gap-1.5">
                            <span className={labelClass}>{t('board.new.workdir')}</span>
                            <div className="flex items-end gap-3">
                                <output
                                    className={`block w-full min-w-0 truncate border-b border-[var(--app-rule)] pb-[7px] pt-1.5 font-mono text-[13px] leading-[1.5] ${trimmedWorkdir ? 'text-[var(--app-fg)]' : 'text-[var(--app-hint)]'}`}
                                    title={trimmedWorkdir}
                                >
                                    {trimmedWorkdir || t(isAdopting ? 'board.adopt.workdirFromSession' : 'board.new.workdirEmpty')}
                                </output>
                                {isAdopting ? null : (
                                    <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        disabled={!effectiveMachineId || userPathsHere.isLoading}
                                        onClick={() => setIsPicking(true)}
                                        className="shrink-0"
                                    >
                                        {t('board.new.browse')}
                                    </Button>
                                )}
                            </div>

                            {!isAdopting && recentWorkdirs.length > 0 ? (
                                <div
                                    className="flex flex-wrap items-center gap-1.5 pt-1"
                                    role="group"
                                    aria-label={t('board.new.recentWorkdirs')}
                                >
                                    {recentWorkdirs.map((path) => {
                                        const isCurrent = normalizeWorkdirKey(trimmedWorkdir) === normalizeWorkdirKey(path)
                                        return (
                                            <button
                                                key={path}
                                                type="button"
                                                title={path}
                                                aria-pressed={isCurrent}
                                                onClick={() => selectWorkdir(path)}
                                                className={`h-7 max-w-[180px] cursor-pointer truncate rounded-full border px-2.5 text-xs font-semibold transition-colors duration-300 ${
                                                    isCurrent
                                                        ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                                        : 'border-[var(--app-border)] text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)]'
                                                }`}
                                            >
                                                {formatRecentWorkdirLabel(path, recentWorkdirs)}
                                            </button>
                                        )
                                    })}
                                </div>
                            ) : null}

                            {!hasOnlineMachine ? (
                                <span className="text-[13px] text-[var(--app-badge-warning-text)]">
                                    {t('board.new.noMachines')}
                                </span>
                            ) : willBindWorkdir && props.activeUser ? (
                                <span className="text-[13px] text-[var(--app-hint)]">
                                    {t('board.new.workdirWillBind', { name: props.activeUser.name })}
                                </span>
                            ) : null}
                        </div>

                        {/* Compact summary row + collapsible More options toggle */}
                        <div className={`flex items-start justify-between gap-3 border-t border-[var(--app-border)] pt-3 sm:items-center ${showMore ? 'border-b pb-3' : ''}`}>
                            <div
                                data-testid="new-task-summary"
                                className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 gap-y-0.5 text-[13px] leading-[1.4] text-[var(--app-hint)]"
                            >
                                <span className={!hasOnlineMachine ? 'text-[var(--app-badge-warning-text)]' : 'text-[var(--app-fg)]'}>
                                    {machineSummaryLabel}
                                </span>
                                <span aria-hidden="true">·</span>
                                <span>{agentSummaryLabel}</span>
                                {!isAdopting ? (
                                    <>
                                        <span aria-hidden="true">·</span>
                                        <span>{isolationSummaryLabel}</span>
                                    </>
                                ) : null}
                                {!isGoal && selectedPermissionOption ? (
                                    <>
                                        <span aria-hidden="true">·</span>
                                        <span className={permissionModeTone === 'danger' ? 'text-[var(--app-accent)]' : undefined}>
                                            {selectedPermissionOption.label}
                                        </span>
                                    </>
                                ) : null}
                                {!isGoal && kind === 'conversation' ? (
                                    <>
                                        <span aria-hidden="true">·</span>
                                        <span>{t('board.kind.conversation')}</span>
                                    </>
                                ) : null}
                            </div>

                            <button
                                type="button"
                                data-testid="new-task-more-options"
                                aria-expanded={showMore}
                                onClick={() => setShowMore((value) => !value)}
                                className="inline-flex shrink-0 cursor-pointer items-center gap-1 text-[13px] font-semibold text-[var(--app-fg)] transition-colors duration-300 hover:text-[var(--app-accent)]"
                            >
                                <span>{t(showMore ? 'board.new.lessOptions' : 'board.new.moreOptions')}</span>
                                <svg
                                    viewBox="0 0 12 12"
                                    aria-hidden="true"
                                    className={`h-3 w-3 transition-transform duration-300 ${showMore ? 'rotate-180' : ''}`}
                                >
                                    <path
                                        d="M2.5 4.25L6 7.75L9.5 4.25"
                                        fill="none"
                                        stroke="currentColor"
                                        strokeWidth="1.5"
                                        strokeLinecap="square"
                                    />
                                </svg>
                            </button>
                        </div>

                        {/* Collapsible advanced controls: every existing option stays reachable */}
                        {showMore ? (
                            <div data-testid="new-task-advanced" className="flex flex-col gap-4">
                                {!isGoal ? (
                                    <div className="flex flex-col gap-1.5">
                                        <span className={labelClass}>{t('board.new.source.label')}</span>
                                        <div className="flex flex-wrap gap-2">
                                            {(['prompt', 'adopt'] as const).map((value) => (
                                                <button
                                                    key={value}
                                                    type="button"
                                                    onClick={() => handleSourceChange(value)}
                                                    aria-pressed={source === value}
                                                    className={`h-7 cursor-pointer rounded-full border px-3 text-xs font-semibold transition-colors duration-300 ${
                                                        source === value
                                                            ? 'border-[var(--app-button)] bg-[var(--app-button)] text-[var(--app-button-text)]'
                                                            : 'border-[var(--app-border)] text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)]'
                                                    }`}
                                                >
                                                    {t(`board.new.source.${value}`)}
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                ) : null}

                                {!isGoal ? (
                                    <div className="flex flex-col gap-1.5">
                                        <span className={labelClass}>{t('board.kind.label')}</span>
                                        <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('board.kind.label')}>
                                            {TASK_KINDS.map((value) => (
                                                <button
                                                    key={value}
                                                    type="button"
                                                    data-testid={`new-task-kind-${value}`}
                                                    aria-pressed={kind === value}
                                                    onClick={() => setKind(value)}
                                                    className={`h-7 cursor-pointer rounded-full border px-3 text-xs font-semibold transition-colors duration-300 ${
                                                        kind === value
                                                            ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                                            : 'border-[var(--app-border)] text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)]'
                                                    }`}
                                                >
                                                    {t(`board.kind.${value}`)}
                                                </button>
                                            ))}
                                        </div>
                                        <span className="text-[13px] text-[var(--app-hint)]">
                                            {t(`board.kind.hint.${kind}`)}
                                        </span>
                                    </div>
                                ) : null}

                                <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2">
                                    <label className="flex min-w-0 flex-col gap-1.5">
                                        <span className={labelClass}>{t('board.new.machine')}</span>
                                        <SelectControl
                                            chevronClassName="right-0"
                                            value={machineSelection}
                                            onChange={(event) => {
                                                const nextSelection = event.target.value
                                                const prevEffectiveId = effectiveMachineId
                                                setMachineSelection(nextSelection)
                                                setMachineExplicitlyChanged(true)
                                                if (nextSelection && nextSelection !== prevEffectiveId) {
                                                    // Switching to a different explicit machine invalidates a directory picked elsewhere.
                                                    setWorkdir('')
                                                    setWorkdirTouched(true)
                                                    setWorkdirIsGitRepo(undefined)
                                                    setManualIsolation(false)
                                                    setManualGoalIsolation(false)
                                                    setGoalModel('auto')
                                                    setGoalModelTouched(false)
                                                }
                                            }}
                                            className={selectClass}
                                        >
                                            <option value="">
                                                {!hasOnlineMachine
                                                    ? t('board.new.machineNoneAvailable')
                                                    : autoMachineName
                                                        ? t('board.new.machineAutoSelected', { name: autoMachineName })
                                                        : t('board.new.machineAuto')}
                                            </option>
                                            {props.machines.map((machine) => (
                                                <option key={machine.id} value={machine.id}>
                                                    {getMachineDisplayName(machine)}
                                                </option>
                                            ))}
                                        </SelectControl>
                                    </label>

                                    <label className="flex min-w-0 flex-col gap-1.5">
                                        <span className={labelClass}>{t('board.new.agent')}</span>
                                        <div className="flex min-w-0 items-center gap-2">
                                            <AgentFlavorIcon flavor={selectedAgentFlavor} className="h-4 w-4 shrink-0" />
                                            <SelectControl
                                                containerClassName="flex-1"
                                                chevronClassName="right-0"
                                                aria-label={t('board.new.agent')}
                                                value={selectedAgentFlavor}
                                                onChange={(event) => {
                                                    const next = event.target.value as AgentFlavor
                                                    if (isAdopting) {
                                                        setAdoptFlavor(next as AdoptableFlavor)
                                                        setAdopted(null)
                                                        setWorkdir('')
                                                        setWorkdirTouched(true)
                                                    } else if (isGoal && isGoalLeadFlavor(next)) {
                                                        setGoalFlavor(next)
                                                        setGoalFlavorTouched(true)
                                                        setGoalModel('auto')
                                                        setGoalModelTouched(true)
                                                    } else {
                                                        setTaskFlavor(next)
                                                        setTaskFlavorTouched(true)
                                                    }
                                                    if (!isPermissionModeAllowedForFlavor(permissionMode, next)) {
                                                        setPermissionMode(getDefaultPermissionModeForFlavor(next))
                                                    } else if (!permissionModeTouched && !isGoal) {
                                                        setPermissionMode(getDefaultPermissionModeForFlavor(next))
                                                    }
                                                }}
                                                className={selectClass}
                                            >
                                                {(isAdopting ? ADOPTABLE_FLAVORS : isGoal ? GOAL_LEAD_FLAVORS : CREATABLE_AGENT_FLAVORS).map((value) => (
                                                    <option key={value} value={value}>{getFlavorLabel(value)}</option>
                                                ))}
                                            </SelectControl>
                                        </div>
                                    </label>
                                </div>

                                {isGoal ? (
                                    <div className="flex flex-col gap-1.5">
                                        <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2">
                                            <label className="flex min-w-0 flex-col gap-1.5">
                                                <span className={labelClass}>{t('goals.new.model')}</span>
                                                <SelectControl
                                                    chevronClassName="right-0"
                                                    aria-label={t('goals.new.model')}
                                                    value={goalModel}
                                                    onChange={(event) => {
                                                        setGoalModel(event.target.value)
                                                        setGoalModelTouched(true)
                                                    }}
                                                    className={selectClass}
                                                >
                                                    {Object.entries(groupedGoalModelOptions).map(([group, options]) => (
                                                        group ? (
                                                            <optgroup key={group} label={group}>
                                                                {options.map((option) => (
                                                                    <option key={option.value} value={option.value}>
                                                                        {option.label}
                                                                    </option>
                                                                ))}
                                                            </optgroup>
                                                        ) : options.map((option) => (
                                                            <option key={option.value} value={option.value}>
                                                                {option.label}
                                                            </option>
                                                        ))
                                                    ))}
                                                </SelectControl>
                                            </label>

                                            <label className="flex min-w-0 flex-col gap-1.5">
                                                <span className={labelClass}>{t('goals.new.isolation')}</span>
                                                <SelectControl
                                                    chevronClassName="right-0"
                                                    aria-label={t('goals.new.isolation')}
                                                    value={goalIsolation}
                                                    onChange={(event) => {
                                                        setManualGoalIsolation(true)
                                                        setGoalIsolation(event.target.value as TaskIsolation)
                                                    }}
                                                    className={selectClass}
                                                >
                                                    <option value="worktree">{t('board.new.isolation.worktree')}</option>
                                                    <option value="simple">{t('board.new.isolation.simple')}</option>
                                                </SelectControl>
                                            </label>
                                        </div>
                                        {goalFlavor === 'agy' && goalAgyModels.isLoading ? (
                                            <span className="text-[13px] text-[var(--app-hint)]">{t('goals.new.modelsLoading')}</span>
                                        ) : null}
                                        {goalIsolation === 'simple' ? (
                                            <span className="text-[13px] text-[var(--app-hint)]">
                                                {t(resolvedWorkdirIsGitRepo === false ? 'goals.new.isolation.hint.notGitRepo' : 'goals.new.isolation.hint.simple')}
                                            </span>
                                        ) : null}
                                        <p className="text-[13px] text-[var(--app-hint)]">
                                            {t(goalIsolation === 'simple' ? 'goals.new.hint.simple' : 'goals.new.hint')}
                                        </p>
                                    </div>
                                ) : null}

                                {permissionOptions.length > 0 && !isGoal ? (
                                    <label className="flex flex-col gap-1.5">
                                        <span className={labelClass}>{t('board.new.permission')}</span>
                                        <SelectControl
                                            chevronClassName="right-0"
                                            aria-label={t('board.new.permission')}
                                            value={permissionMode}
                                            onChange={(event) => {
                                                setPermissionMode(event.target.value as PermissionMode)
                                                setPermissionModeTouched(true)
                                            }}
                                            className={selectClass}
                                        >
                                            {permissionOptions.map((option) => (
                                                <option key={option.mode} value={option.mode}>
                                                    {option.label}
                                                </option>
                                            ))}
                                        </SelectControl>
                                        <span className={`text-[13px] ${
                                            permissionModeTone === 'danger'
                                                ? 'text-[var(--app-accent)]'
                                                : permissionModeTone === 'warning'
                                                    ? 'text-[var(--app-fg)]'
                                                    : 'text-[var(--app-hint)]'
                                        }`}>
                                            {t(`board.new.permission.hint.${permissionModeTone}`)}
                                        </span>
                                    </label>
                                ) : null}

                                {!isAdopting && !isGoal ? (
                                    <div className="flex flex-col gap-1.5">
                                        <div className={isolation === 'worktree' ? 'grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2' : 'grid grid-cols-1'}>
                                            <label className="flex min-w-0 flex-col gap-1.5">
                                                <span className={labelClass}>{t('board.new.isolation')}</span>
                                                <SelectControl
                                                    chevronClassName="right-0"
                                                    aria-label={t('board.new.isolation')}
                                                    value={isolation}
                                                    onChange={(event) => {
                                                        setManualIsolation(true)
                                                        setIsolation(event.target.value as TaskIsolationMode)
                                                    }}
                                                    className={selectClass}
                                                >
                                                    <option value="worktree">{t('board.new.isolation.worktree')}</option>
                                                    <option value="simple">{t('board.new.isolation.simple')}</option>
                                                </SelectControl>
                                            </label>

                                            {isolation === 'worktree' ? (
                                                <label className="flex min-w-0 flex-col gap-1.5">
                                                    <span className={labelClass}>{t('board.new.baseRef')}</span>
                                                    <input
                                                        type="text"
                                                        value={baseRef}
                                                        onChange={(event) => setBaseRef(event.target.value)}
                                                        placeholder={t('board.new.baseRefPlaceholder')}
                                                        className={fieldClass}
                                                    />
                                                </label>
                                            ) : null}
                                        </div>
                                        {!manualIsolation && trimmedWorkdir ? (
                                            <span className="text-[13px] text-[var(--app-hint)]">
                                                {t(`board.new.isolation.hint.${autoIsolation.reason}`)}
                                            </span>
                                        ) : null}
                                    </div>
                                ) : null}

                                <label className="flex flex-col gap-1.5">
                                    <span className={labelClass}>{t('board.new.titleOptional')}</span>
                                    <input
                                        type="text"
                                        value={title}
                                        onChange={(event) => setTitle(event.target.value)}
                                        placeholder={derivedTitle || t('board.new.titlePlaceholder')}
                                        className={fieldClass}
                                    />
                                </label>
                            </div>
                        ) : null}

                        {props.error ? (
                            <p role="alert" className="text-[13px] text-[var(--app-accent)]">
                                {props.error}
                            </p>
                        ) : null}
                        {created ? (
                            <p role="alert" className="text-[13px] text-[var(--app-accent)]">
                                {t('board.new.startFailed', { message: props.startFailure ?? '' })}
                            </p>
                        ) : null}
                    </div>

                    {isPicking && effectiveMachineId ? (
                        <DirectoryPicker
                            api={api}
                            machineId={effectiveMachineId}
                            roots={roots}
                            shortcuts={userPaths}
                            allowCreate
                            initialPath={pickerStart}
                            onPick={(picked, meta) => {
                                selectWorkdir(picked, meta?.isGitRepo)
                                setIsPicking(false)
                            }}
                            onClose={() => setIsPicking(false)}
                        />
                    ) : null}

                    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--app-border)] px-5 py-3.5">
                        {created ? (
                            <div className="ml-auto">
                                <Button type="button" onClick={props.onClose}>
                                    {t('button.close')}
                                </Button>
                            </div>
                        ) : (
                            <>
                                <button
                                    type="button"
                                    onClick={props.onClose}
                                    className="h-9 cursor-pointer px-2 text-[13px] font-semibold text-[var(--app-hint)] transition-colors duration-300 hover:text-[var(--app-fg)]"
                                >
                                    {t('board.new.cancel')}
                                </button>

                                <div className="flex flex-wrap items-center justify-end gap-2">
                                    {!isGoal && !isAdopting && hasOnlineMachine ? (
                                        <>
                                            <Button
                                                type="button"
                                                variant="outline"
                                                disabled={!canSubmit}
                                                onClick={() => submit(false)}
                                            >
                                                {t('board.new.saveBacklog')}
                                            </Button>
                                            <Button
                                                type="button"
                                                disabled={!canSubmit}
                                                onClick={() => submit(true)}
                                            >
                                                {props.isPending ? t('board.new.creating') : t('board.new.createAndStart')}
                                            </Button>
                                        </>
                                    ) : (
                                        <Button
                                            type="button"
                                            disabled={!canSubmit}
                                            onClick={() => submit(isGoal)}
                                        >
                                            {props.isPending
                                                ? t('board.new.creating')
                                                : isGoal
                                                    ? t('goals.new.create')
                                                    : isAdopting
                                                        ? t('board.new.create')
                                                        : t('board.new.saveBacklog')}
                                        </Button>
                                    )}
                                </div>
                            </>
                        )}
                    </div>
                </DialogPrimitive.Content>
            </DialogPrimitive.Portal>
        </DialogPrimitive.Root>
    )
}
