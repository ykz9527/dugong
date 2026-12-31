import type { Database } from 'bun:sqlite'
import type { UpdateWorkspaceUserPreferencesRequest } from '@hapi/protocol'

import type { StoredWorkspaceUser } from './types'
import {
    createWorkspaceUser,
    deleteWorkspaceUser,
    getWorkspaceUser,
    getWorkspaceUserPreferences,
    listAllWorkspaceUsers,
    listWorkspaceUsers,
    patchWorkspaceUserPreferences,
    updateWorkspaceUser,
    type StoredWorkspaceUserPreferences
} from './workspaceUsers'

export class WorkspaceUserStore {
    private readonly db: Database

    constructor(db: Database) {
        this.db = db
    }

    list(namespace: string): StoredWorkspaceUser[] {
        return listWorkspaceUsers(this.db, namespace)
    }

    listAll(): StoredWorkspaceUser[] {
        return listAllWorkspaceUsers(this.db)
    }

    get(id: string, namespace: string): StoredWorkspaceUser | null {
        return getWorkspaceUser(this.db, id, namespace)
    }

    create(input: { id?: string; namespace: string; name: string; paths: readonly string[] }): StoredWorkspaceUser {
        return createWorkspaceUser(this.db, input)
    }

    update(
        id: string,
        namespace: string,
        patch: { name?: string; paths?: readonly string[] }
    ): StoredWorkspaceUser | null {
        return updateWorkspaceUser(this.db, id, namespace, patch)
    }

    delete(id: string, namespace: string): boolean {
        return deleteWorkspaceUser(this.db, id, namespace)
    }

    getPreferences(workspaceUserId: string, namespace: string): StoredWorkspaceUserPreferences | null {
        return getWorkspaceUserPreferences(this.db, workspaceUserId, namespace)
    }

    patchPreferences(
        workspaceUserId: string,
        namespace: string,
        patch: UpdateWorkspaceUserPreferencesRequest
    ): StoredWorkspaceUserPreferences | null {
        return patchWorkspaceUserPreferences(this.db, workspaceUserId, namespace, patch)
    }
}
