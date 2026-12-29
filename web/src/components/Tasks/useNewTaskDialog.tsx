import { useState, type ReactNode } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import {
    isGoalLeadFlavor,
    isPathOwnedBy,
    mergeRecentWorkdirs
} from '@hapi/protocol'
import type {
    CreateTaskRequest,
    UpdateWorkspaceUserPreferencesRequest
} from '@hapi/protocol/apiTypes'
import type { ApiClient } from '@/api/client'
import { useMachines } from '@/hooks/queries/useMachines'
import { useTasks } from '@/hooks/queries/useTasks'
import { useActiveWorkspaceUser, useWorkspaceUserPreferences } from '@/hooks/queries/useWorkspaceUsers'
import { useTaskActions, type AdoptTaskInput } from '@/hooks/mutations/useTaskActions'
import { useWorkspaceUserActions } from '@/hooks/mutations/useWorkspaceUserActions'
import { queryKeys } from '@/lib/query-keys'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { NewTaskDialog, type NewGoalInput, type NewTaskSubmitMeta } from './NewTaskDialog'

/** Where a composer opened from a folder starts. */
export type NewTaskDialogInitial = {
    workdir?: string
    machineId?: string
}

/**
 * The new-task composer.
 *
 * The sidebar and the folder browser both open it, and it has to be
 * the same composer everywhere: what the dialog asks, how a failed create keeps
 * the prompt, how preferences sync across devices, and how adopting a session
 * is chained are decisions about the task, not about where the button happens to sit.
 */
export function useNewTaskDialog(
    api: ApiClient | null,
    options?: { onCreated?: () => void }
): {
    open: (initial?: NewTaskDialogInitial) => void
    dialog: ReactNode
} {
    const [isOpen, setIsOpen] = useState(false)
    const [initial, setInitial] = useState<NewTaskDialogInitial | undefined>(undefined)
    // The task was made but its start failed. Kept in the dialog: the task
    // exists, so it must not be submitted again, and nothing else would say
    // why it is not running.
    const [startFailure, setStartFailure] = useState<string | null>(null)
    const { machines } = useMachines(api, true)
    const { tasks: existingTasks } = useTasks(api, { includeArchived: false })
    const { activeId, activeUser, isLoading: activeUserLoading } = useActiveWorkspaceUser(api)
    const { preferences, isLoading: preferencesLoading } = useWorkspaceUserPreferences(api, activeUser?.id ?? null)
    const isUserContextLoading = Boolean((activeId && activeUserLoading) || preferencesLoading)
    // Its own mutation set, so a create that failed is reported inside the
    // dialog and nowhere else — the host's error line stays about the host's
    // own actions.
    const actions = useTaskActions(api)
    const userActions = useWorkspaceUserActions(api)
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const [goalPending, setGoalPending] = useState(false)
    const [goalError, setGoalError] = useState<string | null>(null)

    const savePreferences = (patch: UpdateWorkspaceUserPreferencesRequest) => {
        if (!api || !activeUser || typeof api.updateWorkspaceUserPreferences !== 'function') return
        void api.updateWorkspaceUserPreferences(activeUser.id, patch)
            .then((updated) => {
                queryClient.setQueryData(queryKeys.workspaceUserPreferences(activeUser.id), updated)
            })
            .catch(() => {
                // Preference sync is best-effort and must never interrupt creation.
            })
    }

    // Starting work in a directory is what makes it yours. Claiming it here,
    // before the task exists, means the list never has to show a task it is
    // about to hide — and nobody has to visit the user list to make a project.
    const claimWorkdir = async (workdir: string) => {
        if (!workdir || !activeUser || isPathOwnedBy(workdir, activeUser.paths)) return
        await userActions.updateWorkspaceUser({
            id: activeUser.id,
            patch: { paths: [...activeUser.paths, workdir] }
        })
    }

    const handleCreate = async (input: CreateTaskRequest, meta: NewTaskSubmitMeta) => {
        try {
            await claimWorkdir(input.workdir)
            const created = await actions.createTask(input)
            savePreferences({
                lastWorkdir: input.workdir,
                recentWorkdirs: mergeRecentWorkdirs(preferences?.recentWorkdirs, input.workdir),
                lastFlavor: input.spawn.flavor,
                ...(meta.machineExplicitlyChanged ? { lastMachineId: meta.explicitMachineId } : {})
            })
            if (created.start && created.start.outcome !== 'started') {
                setStartFailure(created.start.message ?? created.start.outcome)
                return
            }
            setIsOpen(false)
            options?.onCreated?.()
            const sessionId = created.start?.outcome === 'started'
                ? (created.task?.currentSessionId ?? created.start.sessionId)
                : null
            if (sessionId) {
                void navigate({
                    to: '/sessions/$sessionId',
                    params: { sessionId },
                    ...PRESERVE_SESSION_SIDEBAR_SCROLL
                })
            }
        } catch {
            // Kept open so the operator does not lose the prompt they typed;
            // the reason is rendered inside the dialog.
        }
    }

    // Goals (pilot): the lead conversation starts right away; the goal page is where it is talked to.
    const handleCreateGoal = async (input: NewGoalInput, meta: NewTaskSubmitMeta) => {
        if (!api || !activeUser) return
        setGoalPending(true)
        setGoalError(null)
        try {
            await claimWorkdir(input.workdir)
            const { goal } = await api.createTaskGoal({ workspaceUserId: activeUser.id, ...input })
            savePreferences({
                lastWorkdir: input.workdir,
                recentWorkdirs: mergeRecentWorkdirs(preferences?.recentWorkdirs, input.workdir),
                ...(input.spawn?.flavor && isGoalLeadFlavor(input.spawn.flavor)
                    ? { lastGoalFlavor: input.spawn.flavor }
                    : {}),
                lastGoalModel: input.spawn?.model ?? 'auto',
                ...(meta.machineExplicitlyChanged ? { lastMachineId: meta.explicitMachineId } : {})
            })
            await queryClient.invalidateQueries({ queryKey: queryKeys.taskGoals(activeUser.id) })
            setIsOpen(false)
            void navigate({ to: '/sessions/goals/$goalId', params: { goalId: goal.id } })
        } catch (error) {
            setGoalError(error instanceof Error ? error.message : String(error))
        } finally {
            setGoalPending(false)
        }
    }

    const handleAdopt = async (input: AdoptTaskInput, workdir: string, meta: NewTaskSubmitMeta) => {
        try {
            await claimWorkdir(workdir)
            const adopted = await actions.adoptTask(input)
            if (workdir || meta.machineExplicitlyChanged) {
                savePreferences({
                    ...(workdir ? {
                        lastWorkdir: workdir,
                        recentWorkdirs: mergeRecentWorkdirs(preferences?.recentWorkdirs, workdir)
                    } : {}),
                    ...(meta.machineExplicitlyChanged ? { lastMachineId: meta.explicitMachineId } : {})
                })
            }
            setIsOpen(false)
            options?.onCreated?.()
            const sessionId = adopted?.task?.currentSessionId
            if (sessionId) {
                void navigate({
                    to: '/sessions/$sessionId',
                    params: { sessionId },
                    ...PRESERVE_SESSION_SIDEBAR_SCROLL
                })
            }
        } catch {
            // Same as create: the dialog stays open and renders the reason,
            // rather than dropping the session the operator just picked.
        }
    }

    return {
        open: (next) => {
            // A failure from the last time it was open is not about this one.
            actions.reset()
            setStartFailure(null)
            setGoalError(null)
            setInitial(next)
            setIsOpen(true)
        },
        dialog: isOpen ? (
            <NewTaskDialog
                machines={machines}
                existingTasks={existingTasks}
                initialWorkdir={initial?.workdir}
                initialMachineId={initial?.machineId}
                activeUser={activeUser}
                preferences={preferences}
                isUserContextLoading={isUserContextLoading}
                isPending={actions.isPending || userActions.isPending || goalPending}
                error={actions.error ?? userActions.error ?? goalError}
                startFailure={startFailure}
                onSubmit={(input, meta) => void handleCreate(input, meta)}
                onAdopt={(input, workdir, meta) => void handleAdopt(input, workdir, meta)}
                onCreateGoal={activeUser?.pilot === true ? (input, meta) => void handleCreateGoal(input, meta) : undefined}
                onClose={() => {
                    setIsOpen(false)
                    if (startFailure !== null) options?.onCreated?.()
                }}
            />
        ) : null
    }
}
