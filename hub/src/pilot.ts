import { isOwnedByWorkspaceUser } from '@hapi/protocol'
import { GIT_HOST_OWNER_NAMESPACE } from './gitHost'
import type { StoredTask, StoredWorkspaceUser } from './store'
import type { WorkspaceUserStore } from './store/workspaceUserStore'

/**
 * Who gets the dugong 2.0 behaviour (`docs/dugong-2.0/README.md`).
 *
 * 2.0 changes how a card moves (PR polling, CI feedback, automatic review,
 * lanes) on a hub other people use every day. Until it has earned its keep,
 * it runs only for the workspace users named in `DUGONG_PILOT_USERS`, and
 * every 2.0 code path asks this object first. Everyone else — and the
 * Everyone view — keeps today's behaviour.
 *
 * Unset means nobody: unlike `DUGONG_BUG_ADMINS`, an empty list switches 2.0
 * off rather than opening it to the whole namespace, because the safe default
 * for a behaviour change is "not yet".
 *
 * Only the owner namespace: that is where the git host token and the PR flow
 * live (`isGitHostOwner`), and names are only unique within a namespace.
 * Like the rest of workspace-user scoping this is a lens, not a login.
 */
export type Pilot = {
    readonly enabled: boolean
    includesUser(user: Pick<StoredWorkspaceUser, 'id' | 'name' | 'namespace'>): boolean
    /** The card runs under a directory claimed by a pilot user. */
    includesTask(task: Pick<StoredTask, 'namespace' | 'workdir' | 'worktreePath'>): boolean
}

export function readPilotUsers(env: NodeJS.ProcessEnv = process.env): string[] {
    return (env.DUGONG_PILOT_USERS ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
}

export function createPilot(workspaceUsers: Pick<WorkspaceUserStore, 'list'>, entries: readonly string[]): Pilot {
    const enabled = entries.length > 0
    const includesUser: Pilot['includesUser'] = (user) =>
        enabled
        && user.namespace === GIT_HOST_OWNER_NAMESPACE
        && (entries.includes(user.id) || entries.includes(user.name))

    return {
        enabled,
        includesUser,
        includesTask: (task) => {
            if (!enabled || task.namespace !== GIT_HOST_OWNER_NAMESPACE) return false
            return workspaceUsers.list(task.namespace).some((user) =>
                includesUser(user) && isOwnedByWorkspaceUser([task.workdir, task.worktreePath], user.paths)
            )
        }
    }
}
