import { isOwnedByWorkspaceUser } from '@hapi/protocol'
import type { StoredTask, StoredWorkspaceUser } from './store'
import type { WorkspaceUserStore } from './store/workspaceUserStore'

/**
 * Default-on eligibility policy for dugong 2.0 automation (`docs/dugong-2.0/README.md`).
 *
 * Automation is enabled by default for all active workspace users across
 * namespaces; capabilities that depend on the hub owner's Git Host tokens
 * (`taskPrSync`, `taskReview`, `taskTriggers`) enforce `isGitHostOwner(namespace)`
 * explicitly at their own boundary.
 *
 * When embedded Better Auth accounts (`auth_user`) are present, `isActiveFromDb`
 * still rejects banned accounts (`false`) while allowing all active members
 * regardless of the legacy `auth_user.pilot` column.
 */
export type Pilot = {
    readonly enabled: boolean
    includesUser(user: Pick<StoredWorkspaceUser, 'id' | 'name' | 'namespace'>): boolean
    /** The card belongs to an active workspace (not exclusively owned by a banned account). */
    includesTask(task: Pick<StoredTask, 'namespace' | 'workdir' | 'worktreePath'>): boolean
}

export function readPilotUsers(env: NodeJS.ProcessEnv = process.env): string[] {
    return (env.DUGONG_PILOT_USERS ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
}

export function createPilot(
    workspaceUsers: Pick<WorkspaceUserStore, 'list'>,
    _entries: readonly string[] = [],
    isActiveFromDb?: (userId: string) => boolean | null
): Pilot {
    const includesUser: Pilot['includesUser'] = (user) => {
        if (!user.id || !user.namespace) return false
        if (isActiveFromDb) {
            const dbActive = isActiveFromDb(user.id)
            if (dbActive !== null) {
                return dbActive
            }
        }
        return true
    }

    return {
        enabled: true,
        includesUser,
        includesTask: (task) => {
            if (!task.namespace) return false
            const users = workspaceUsers.list(task.namespace)
            if (users.length === 0) return true
            const owners = users.filter((user) =>
                isOwnedByWorkspaceUser([task.workdir, task.worktreePath], user.paths)
            )
            if (owners.length === 0) return true
            return owners.some((user) => includesUser(user))
        }
    }
}
