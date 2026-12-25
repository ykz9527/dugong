import { Hono } from 'hono'
import {
    CreateSkillRepoRequestSchema,
    parseSkillRepoInput,
    UpdateSkillRepoRequestSchema,
    type SkillRepoListResponse,
    type SkillRepoResponse
} from '@hapi/protocol'
import type { SkillRepoService } from '../../skills/skillRepoService'
import type { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'
import { getAuthUser, requireAdmin } from '../middleware/authz'

/**
 * Team & personal Git skill repositories (`/api/skill-repos`, F9).
 *
 * Isolation rules:
 * - `scope = 'team'`: shared across the entire namespace.
 * - `scope = 'user'`: bound to one `workspaceUserId`; `GET /api/skill-repos`
 *   only returns personal repos when `?workspaceUser=<id>` is specified, and
 *   never includes another user's personal repos.
 */
export function createSkillRepoRoutes(options: {
    store: Store
    skillRepoService: SkillRepoService
}): Hono<WebAppEnv> {
    const { store, skillRepoService } = options
    const app = new Hono<WebAppEnv>()

    app.get('/skill-repos', async (c) => {
        const namespace = c.get('namespace')
        const authUser = getAuthUser(c)
        const rawUserId = authUser && authUser.role !== 'admin'
            ? authUser.workspaceUserId
            : c.req.query('workspaceUser')?.trim()
        const userIds: string[] = []
        if (rawUserId) {
            const user = store.workspaceUsers.get(rawUserId, namespace)
            if (!user) {
                return c.json({ error: 'Workspace user not found', code: 'workspace_user_not_found' }, 404)
            }
            userIds.push(user.id)
        }

        const repos = store.skillRepos.listForScope(namespace, userIds)
        const skills = await skillRepoService.listSkillsForScope(namespace, userIds)
        const response: SkillRepoListResponse = { repos, skills }
        return c.json(response)
    })

    app.post('/skill-repos', async (c) => {
        const namespace = c.get('namespace')
        const body = await c.req.json().catch(() => null)
        const parsed = CreateSkillRepoRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }

        if (parsed.data.scope === 'team') {
            const denied = requireAdmin(c, 'Only administrators can manage team skill repositories')
            if (denied) return denied
        }
        const authUser = getAuthUser(c)
        const targetWorkspaceUserId = parsed.data.scope === 'user'
            ? (authUser && authUser.role !== 'admin' ? authUser.workspaceUserId : (parsed.data.workspaceUserId ?? ''))
            : null
        if (parsed.data.scope === 'user') {
            if (authUser && authUser.role !== 'admin' && parsed.data.workspaceUserId && parsed.data.workspaceUserId !== authUser.workspaceUserId) {
                return c.json({ error: 'Access denied' }, 403)
            }
            const owner = store.workspaceUsers.get(targetWorkspaceUserId ?? '', namespace)
            if (!owner) {
                return c.json({ error: 'Workspace user not found', code: 'workspace_user_not_found' }, 404)
            }
        }

        const derived = parseSkillRepoInput(parsed.data.repoUrl)
        if (!derived) {
            return c.json({ error: 'Invalid repository URL' }, 400)
        }

        const name = parsed.data.name?.trim() || derived.name
        const branch = parsed.data.branch?.trim() || derived.branch || ''
        const subdir = parsed.data.subdir?.trim() || derived.subdir || null

        const created = store.skillRepos.create({
            namespace,
            scope: parsed.data.scope,
            workspaceUserId: parsed.data.scope === 'user' ? targetWorkspaceUserId : null,
            name,
            repoUrl: derived.repoUrl,
            branch,
            subdir
        })

        const outcome = await skillRepoService.syncRepo(created)
        const response: SkillRepoResponse = {
            repo: outcome.repo,
            skills: outcome.skills
        }
        return c.json(response, 201)
    })

    const assertCanModifyRepo = (c: import('hono').Context<WebAppEnv>, existing: { scope: string; workspaceUserId: string | null }): Response | null => {
        if (existing.scope === 'team') {
            return requireAdmin(c, 'Only administrators can manage team skill repositories')
        }
        const authUser = getAuthUser(c)
        if (authUser && authUser.role !== 'admin' && existing.workspaceUserId !== authUser.workspaceUserId) {
            return c.json({ error: 'Access denied' }, 403)
        }
        return null
    }

    app.patch('/skill-repos/:id', async (c) => {
        const namespace = c.get('namespace')
        const id = c.req.param('id') ?? ''
        const existing = store.skillRepos.get(id, namespace)
        if (!existing) {
            return c.json({ error: 'Skill repository not found' }, 404)
        }
        const denied = assertCanModifyRepo(c, existing)
        if (denied) return denied

        const body = await c.req.json().catch(() => null)
        const parsed = UpdateSkillRepoRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }

        const updated = store.skillRepos.update(id, namespace, parsed.data)
        if (!updated) {
            return c.json({ error: 'Skill repository not found' }, 404)
        }

        const sourceChanged = updated.repoUrl !== existing.repoUrl
            || updated.branch !== existing.branch
            || updated.subdir !== existing.subdir
        const newlyEnabledWithoutSync = updated.enabled && !existing.enabled && updated.lastSyncedAt === null

        if (sourceChanged || newlyEnabledWithoutSync) {
            skillRepoService.invalidateRepoCache(updated.id)
            const outcome = await skillRepoService.syncRepo(updated)
            const response: SkillRepoResponse = {
                repo: outcome.repo,
                skills: outcome.skills
            }
            return c.json(response)
        }

        const skills = updated.enabled ? await skillRepoService.listSkillsForRepo(updated) : []
        const response: SkillRepoResponse = { repo: updated, skills }
        return c.json(response)
    })

    app.post('/skill-repos/:id/sync', async (c) => {
        const namespace = c.get('namespace')
        const id = c.req.param('id') ?? ''
        const existing = store.skillRepos.get(id, namespace)
        if (!existing) {
            return c.json({ error: 'Skill repository not found' }, 404)
        }
        const denied = assertCanModifyRepo(c, existing)
        if (denied) return denied

        const outcome = await skillRepoService.syncRepo(existing)
        const response: SkillRepoResponse = {
            repo: outcome.repo,
            skills: outcome.skills
        }
        return c.json(response)
    })

    app.delete('/skill-repos/:id', async (c) => {
        const namespace = c.get('namespace')
        const id = c.req.param('id') ?? ''
        const existing = store.skillRepos.get(id, namespace)
        if (!existing) {
            return c.json({ error: 'Skill repository not found' }, 404)
        }
        const denied = assertCanModifyRepo(c, existing)
        if (denied) return denied
        const removed = store.skillRepos.delete(id, namespace)
        if (!removed) {
            return c.json({ error: 'Skill repository not found' }, 404)
        }
        await skillRepoService.removeRepoCheckout(id)
        return c.json({ ok: true })
    })

    return app
}
