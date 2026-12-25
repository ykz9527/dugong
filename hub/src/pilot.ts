import { isOwnedByWorkspaceUser } from '@hapi/protocol'
import { GIT_HOST_OWNER_NAMESPACE } from './gitHost'
import type { StoredTask, StoredWorkspaceUser } from './store'
import type { WorkspaceUserStore } from './store/workspaceUserStore'

/**
 * Who gets the dugong 2.0 behaviour (`docs/dugong-2.0/README.md`).
 *
 * When embedded user accounts (`auth_user`) are enabled, the per-user `pilot`
 * toggle in the database is authoritative (seeded from `DUGONG_PILOT_USERS` on
 * initial migration so existing pilot users keep their access). When no
 * `auth_user` row exists (e.g. unit tests without auth state), falls back to
 * the `DUGONG_PILOT_USERS` list.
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

export function createPilot(
    workspaceUsers: Pick<WorkspaceUserStore, 'list'>,
    entries: readonly string[],
    isPilotFromDb?: (userId: string) => boolean | null
): Pilot {
    const enabled = entries.length > 0 || Boolean(isPilotFromDb)
    const includesUser: Pilot['includesUser'] = (user) => {
        if (!enabled || user.namespace !== GIT_HOST_OWNER_NAMESPACE) return false
        if (isPilotFromDb) {
            const dbFlag = isPilotFromDb(user.id)
            if (dbFlag !== null) {
                return dbFlag
            }
        }
        return entries.includes(user.id) || entries.includes(user.name)
    }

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
