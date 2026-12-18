import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { normalizeSkillRepoSubdir, type SkillRepo, type SkillRepoScope } from '@hapi/protocol'

/**
 * Team and personal Git skill repositories (schema v45, F9).
 *
 * - `scope = 'team'`, `workspace_user_id IS NULL`: shared across everyone in the namespace.
 * - `scope = 'user'`, `workspace_user_id = <id>`: isolated to a single workspace user
 *   (ON DELETE CASCADE mirrors `assistant_memories`).
 */
export const SKILL_REPO_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS skill_repos (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL DEFAULT 'default',
        scope TEXT NOT NULL,
        workspace_user_id TEXT REFERENCES workspace_users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        repo_url TEXT NOT NULL,
        branch TEXT NOT NULL DEFAULT 'main',
        subdir TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_synced_at INTEGER,
        last_commit_sha TEXT,
        last_error TEXT,
        skill_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_skill_repos_namespace_scope
        ON skill_repos(namespace, scope, workspace_user_id);
`

type DbSkillRepoRow = {
    id: string
    namespace: string
    scope: string
    workspace_user_id: string | null
    name: string
    repo_url: string
    branch: string
    subdir: string | null
    enabled: number
    last_synced_at: number | null
    last_commit_sha: string | null
    last_error: string | null
    skill_count: number
    created_at: number
    updated_at: number
}

function toSkillRepo(row: DbSkillRepoRow): SkillRepo {
    return {
        id: row.id,
        namespace: row.namespace,
        scope: row.scope === 'user' ? 'user' : 'team',
        workspaceUserId: row.workspace_user_id,
        name: row.name,
        repoUrl: row.repo_url,
        branch: row.branch,
        subdir: row.subdir,
        enabled: row.enabled !== 0,
        lastSyncedAt: row.last_synced_at,
        lastCommitSha: row.last_commit_sha,
        lastError: row.last_error,
        skillCount: row.skill_count,
        createdAt: row.created_at,
        updatedAt: row.updated_at
    }
}

export class SkillRepoStore {
    constructor(private readonly db: Database) {}

    /** Lists team repos and (optionally) personal repos for specific workspace users. */
    listForScope(namespace: string, workspaceUserIds: readonly string[] = []): SkillRepo[] {
        const teamRows = this.db.prepare(`
            SELECT * FROM skill_repos
            WHERE namespace = ? AND scope = 'team'
            ORDER BY name COLLATE NOCASE ASC, created_at ASC
        `).all(namespace) as DbSkillRepoRow[]

        const uniqueUserIds = Array.from(new Set(workspaceUserIds.filter((id) => id.trim().length > 0)))
        if (uniqueUserIds.length === 0) {
            return teamRows.map(toSkillRepo)
        }

        const placeholders = uniqueUserIds.map(() => '?').join(', ')
        const userRows = this.db.prepare(`
            SELECT * FROM skill_repos
            WHERE namespace = ? AND scope = 'user' AND workspace_user_id IN (${placeholders})
            ORDER BY name COLLATE NOCASE ASC, created_at ASC
        `).all(namespace, ...uniqueUserIds) as DbSkillRepoRow[]

        return [...userRows, ...teamRows].map(toSkillRepo)
    }

    listAllEnabled(): SkillRepo[] {
        const rows = this.db.prepare(`
            SELECT * FROM skill_repos
            WHERE enabled = 1
            ORDER BY created_at ASC
        `).all() as DbSkillRepoRow[]
        return rows.map(toSkillRepo)
    }

    get(id: string, namespace: string): SkillRepo | null {
        const row = this.db.prepare(`
            SELECT * FROM skill_repos
            WHERE id = ? AND namespace = ?
            LIMIT 1
        `).get(id, namespace) as DbSkillRepoRow | undefined
        return row ? toSkillRepo(row) : null
    }

    create(input: {
        namespace: string
        scope: SkillRepoScope
        workspaceUserId: string | null
        name: string
        repoUrl: string
        branch: string
        subdir?: string | null
    }): SkillRepo {
        const now = Date.now()
        const row: DbSkillRepoRow = {
            id: randomUUID(),
            namespace: input.namespace,
            scope: input.scope,
            workspace_user_id: input.scope === 'user' ? input.workspaceUserId : null,
            name: input.name.trim(),
            repo_url: input.repoUrl.trim(),
            branch: input.branch.trim(),
            subdir: normalizeSkillRepoSubdir(input.subdir),
            enabled: 1,
            last_synced_at: null,
            last_commit_sha: null,
            last_error: null,
            skill_count: 0,
            created_at: now,
            updated_at: now
        }
        this.db.prepare(`
            INSERT INTO skill_repos (
                id, namespace, scope, workspace_user_id, name, repo_url, branch, subdir,
                enabled, last_synced_at, last_commit_sha, last_error, skill_count, created_at, updated_at
            ) VALUES (
                @id, @namespace, @scope, @workspace_user_id, @name, @repo_url, @branch, @subdir,
                @enabled, @last_synced_at, @last_commit_sha, @last_error, @skill_count, @created_at, @updated_at
            )
        `).run(row)
        return toSkillRepo(row)
    }

    update(
        id: string,
        namespace: string,
        patch: {
            name?: string
            repoUrl?: string
            branch?: string
            subdir?: string | null
            enabled?: boolean
        }
    ): SkillRepo | null {
        const existing = this.get(id, namespace)
        if (!existing) return null

        const name = patch.name === undefined ? existing.name : patch.name.trim()
        const repoUrl = patch.repoUrl === undefined ? existing.repoUrl : patch.repoUrl.trim()
        const branch = patch.branch === undefined ? existing.branch : patch.branch.trim()
        const subdir = patch.subdir === undefined ? existing.subdir : normalizeSkillRepoSubdir(patch.subdir)
        const enabled = patch.enabled === undefined ? existing.enabled : patch.enabled
        const updatedAt = Date.now()

        this.db.prepare(`
            UPDATE skill_repos
            SET name = @name,
                repo_url = @repo_url,
                branch = @branch,
                subdir = @subdir,
                enabled = @enabled,
                updated_at = @updated_at
            WHERE id = @id AND namespace = @namespace
        `).run({
            id,
            namespace,
            name,
            repo_url: repoUrl,
            branch,
            subdir,
            enabled: enabled ? 1 : 0,
            updated_at: updatedAt
        })

        return { ...existing, name, repoUrl, branch, subdir, enabled, updatedAt }
    }

    recordSyncResult(
        id: string,
        namespace: string,
        result: {
            syncedAt: number
            branch?: string
            commitSha?: string | null
            skillCount?: number
            error: string | null
        }
    ): SkillRepo | null {
        const existing = this.get(id, namespace)
        if (!existing) return null

        const branch = result.branch !== undefined ? result.branch.trim() : existing.branch
        const commitSha = result.commitSha !== undefined ? result.commitSha : existing.lastCommitSha
        const skillCount = result.skillCount !== undefined ? result.skillCount : existing.skillCount
        const updatedAt = Date.now()

        this.db.prepare(`
            UPDATE skill_repos
            SET branch = @branch,
                last_synced_at = @last_synced_at,
                last_commit_sha = @last_commit_sha,
                last_error = @last_error,
                skill_count = @skill_count,
                updated_at = @updated_at
            WHERE id = @id AND namespace = @namespace
        `).run({
            id,
            namespace,
            branch,
            last_synced_at: result.syncedAt,
            last_commit_sha: commitSha,
            last_error: result.error,
            skill_count: skillCount,
            updated_at: updatedAt
        })

        return {
            ...existing,
            branch,
            lastSyncedAt: result.syncedAt,
            lastCommitSha: commitSha,
            lastError: result.error,
            skillCount,
            updatedAt
        }
    }

    delete(id: string, namespace: string): boolean {
        const result = this.db.prepare(
            'DELETE FROM skill_repos WHERE id = ? AND namespace = ?'
        ).run(id, namespace)
        return result.changes > 0
    }
}
