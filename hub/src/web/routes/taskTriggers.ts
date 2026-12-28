import { Hono, type Context } from 'hono'
import {
    CREATABLE_AGENT_FLAVORS,
    TASK_TRIGGER_DEFAULT_BRANCH,
    TASK_TRIGGER_DEFAULT_LABEL,
    TASK_TRIGGER_DEFAULT_POLL_SEC,
    TaskTriggerCreateRequestSchema,
    TaskTriggerUpdateRequestSchema,
    defaultTriggerName,
    isOwnedByWorkspaceUser,
    normalizeTriggerRepoUrl,
    type DiscoverWorkspaceReposResponse,
    type TaskSpawnConfig,
    type TaskTriggerListResponse
} from '@hapi/protocol'
import { isGitHostOwner } from '../../gitHost'
import type { Pilot } from '../../pilot'
import type { Store, StoredWorkspaceUser } from '../../store'
import type { SyncEngine } from '../../sync/syncEngine'
import { hydrateTriggerEvent, type TaskTriggerService } from '../../sync/taskTriggerService'
import { discoverWorkspaceRepos, resolveRepoFromWorkdir } from '../../sync/workspaceRepoDiscovery'
import type { WebAppEnv } from '../middleware/auth'
import { getAuthUser, resolveCallerWorkspaceUserId } from '../middleware/authz'

/**
 * dugong 2.0 F10 external event trigger routes.
 *
 * Strictly scoped to the git-host owner namespace (`default`) and pilot
 * workspace users (`DUGONG_PILOT_USERS`). Every `workdir` is validated against
 * the user's configured workspace paths (`isOwnedByWorkspaceUser`).
 */

function sanitizeSpawn(spawn: TaskSpawnConfig | undefined): TaskSpawnConfig {
    if (!spawn) return { flavor: 'agy' }
    const { adoptedSessionId: _a, adoptedNativeSessionId: _b, sandbox: _c, ...clean } = spawn
    if (!(CREATABLE_AGENT_FLAVORS as readonly string[]).includes(clean.flavor)) {
        return { ...clean, flavor: 'agy' }
    }
    return clean
}

export function createTaskTriggerRoutes(options: {
    store: Store
    pilot: Pilot
    readTokens: () => Promise<Record<string, string> | undefined>
    getService: () => TaskTriggerService | null
    getSyncEngine?: () => SyncEngine | null
}): Hono<WebAppEnv> {
    const { store, pilot, readTokens, getService, getSyncEngine } = options
    const app = new Hono<WebAppEnv>()

    const requirePilotUser = (
        c: Context<WebAppEnv>,
        workspaceUserId: string | undefined
    ): { namespace: string; user: StoredWorkspaceUser } | Response => {
        const namespace = c.get('namespace')
        if (!isGitHostOwner(namespace)) {
            return c.json({ error: 'Triggers are only available in the default namespace' }, 403)
        }
        const resolvedId = resolveCallerWorkspaceUserId(c, workspaceUserId, { strict: true })
        if (resolvedId instanceof Response) return resolvedId
        if (!resolvedId) {
            return c.json({ error: 'workspaceUser query parameter is required' }, 400)
        }
        const user = store.workspaceUsers.get(resolvedId, namespace)
        if (!user) return c.json({ error: 'Workspace user not found' }, 404)
        if (!pilot.includesUser(user)) {
            return c.json({ error: 'Triggers are only enabled for pilot users' }, 403)
        }
        return { namespace, user }
    }

    const assertTriggerOwner = (c: Context<WebAppEnv>, workspaceUserId: string): Response | null => {
        const authUser = getAuthUser(c)
        if (authUser && authUser.role !== 'admin' && authUser.workspaceUserId !== workspaceUserId) {
            return c.json({ error: 'Access denied' }, 403)
        }
        return null
    }

    app.get('/triggers', async (c) => {
        const ctx = requirePilotUser(c, c.req.query('workspaceUser')?.trim())
        if (ctx instanceof Response) return ctx

        const triggers = store.taskTriggers.listForUser(ctx.namespace, ctx.user.id)
        const events = store.taskTriggers
            .listEventsForTriggers(triggers.map((t) => t.id), 40)
            .map((event) => hydrateTriggerEvent(store, event))
        const tokens = await readTokens().catch(() => undefined)
        const hasGithubToken = Boolean(tokens && Object.keys(tokens).length > 0)

        const response: TaskTriggerListResponse = {
            triggers,
            recentEvents: events,
            hasGithubToken
        }
        return c.json(response)
    })

    const handleDiscoverRepos = async (c: Context<WebAppEnv>) => {
        const ctx = requirePilotUser(c, c.req.query('workspaceUser')?.trim())
        if (ctx instanceof Response) return ctx

        const tasks = store.tasks.list(ctx.namespace, { includeArchived: true })
        const repos = await discoverWorkspaceRepos({
            userPaths: ctx.user.paths,
            tasks,
            namespace: ctx.namespace,
            syncEngine: getSyncEngine?.() ?? null
        })

        const response: DiscoverWorkspaceReposResponse = { repos }
        return c.json(response)
    }

    app.get('/task-triggers/discover-repos', handleDiscoverRepos)
    app.get('/triggers/discover-repos', handleDiscoverRepos)

    const handleCreateTrigger = async (c: Context<WebAppEnv>) => {
        const body = await c.req.json().catch(() => null)
        const parsed = TaskTriggerCreateRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid trigger payload' }, 400)
        }
        const input = parsed.data
        const ctx = requirePilotUser(c, input.workspaceUserId)
        if (ctx instanceof Response) return ctx

        if (!isOwnedByWorkspaceUser([input.workdir], ctx.user.paths)) {
            return c.json({ error: 'Working directory must be inside this workspace user\'s paths' }, 400)
        }

        const rawRepoUrl = input.repoUrl?.trim() ?? ''
        let resolvedRepo: { repoUrl: string; displaySlug: string } | null = null
        if (rawRepoUrl) {
            const normalizedRepo = normalizeTriggerRepoUrl(rawRepoUrl)
            if (!normalizedRepo) {
                return c.json({ error: 'Enter a valid GitHub repository (for example owner/repo or https://github.com/owner/repo)' }, 400)
            }
            resolvedRepo = { repoUrl: normalizedRepo.repoUrl, displaySlug: normalizedRepo.displaySlug }
        } else {
            const tasks = store.tasks.list(ctx.namespace, { includeArchived: true })
            const discovered = resolveRepoFromWorkdir({
                workdir: input.workdir,
                userPaths: ctx.user.paths,
                tasks
            })
            if (!discovered) {
                return c.json({ error: '无法从该目录自动识别远程仓库地址，请手动填写仓库地址（例如 owner/repo 或 https://github.com/owner/repo）' }, 400)
            }
            resolvedRepo = { repoUrl: discovered.repoUrl, displaySlug: discovered.displaySlug }
        }

        const label = input.kind === 'github_issue_label'
            ? (input.label?.trim() || TASK_TRIGGER_DEFAULT_LABEL)
            : null
        const branch = input.kind === 'github_ci_failure'
            ? (input.branch?.trim() || TASK_TRIGGER_DEFAULT_BRANCH)
            : null
        const name = input.name?.trim() || defaultTriggerName({
            repoSlug: resolvedRepo.displaySlug,
            kind: input.kind,
            label,
            branch
        })

        const trigger = store.taskTriggers.create({
            namespace: ctx.namespace,
            workspaceUserId: ctx.user.id,
            name,
            kind: input.kind,
            repoUrl: resolvedRepo.repoUrl,
            repoSlug: resolvedRepo.displaySlug,
            label,
            branch,
            workdir: input.workdir,
            machineId: input.machineId ?? null,
            baseRef: input.baseRef?.trim() || null,
            spawn: sanitizeSpawn(input.spawn),
            promptTemplate: input.promptTemplate?.trim() || null,
            autoStart: input.autoStart ?? false,
            enabled: input.enabled ?? true,
            pollIntervalSec: input.pollIntervalSec ?? TASK_TRIGGER_DEFAULT_POLL_SEC
        })

        return c.json({ trigger }, 201)
    }

    app.post('/triggers', handleCreateTrigger)
    app.post('/task-triggers', handleCreateTrigger)

    app.patch('/triggers/:id', async (c) => {
        const namespace = c.get('namespace')
        if (!isGitHostOwner(namespace)) {
            return c.json({ error: 'Triggers are only available in the default namespace' }, 403)
        }
        const trigger = store.taskTriggers.get(c.req.param('id'), namespace)
        if (!trigger) return c.json({ error: 'Trigger not found' }, 404)
        const ownerDenied = assertTriggerOwner(c, trigger.workspaceUserId)
        if (ownerDenied) return ownerDenied
        const user = store.workspaceUsers.get(trigger.workspaceUserId, namespace)
        if (!user || !pilot.includesUser(user)) {
            return c.json({ error: 'Triggers are only enabled for pilot users' }, 403)
        }

        const body = await c.req.json().catch(() => null)
        const parsed = TaskTriggerUpdateRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid trigger update' }, 400)
        }
        const patch = parsed.data

        let repoUrl: string | undefined
        let repoSlug: string | undefined
        if (patch.repoUrl !== undefined) {
            const normalized = normalizeTriggerRepoUrl(patch.repoUrl)
            if (!normalized) {
                return c.json({ error: 'Enter a valid GitHub repository (owner/repo or URL)' }, 400)
            }
            repoUrl = normalized.repoUrl
            repoSlug = normalized.displaySlug
        }
        if (patch.workdir !== undefined && !isOwnedByWorkspaceUser([patch.workdir], user.paths)) {
            return c.json({ error: 'Working directory must be inside this workspace user\'s paths' }, 400)
        }

        const updated = store.taskTriggers.update(trigger.id, namespace, {
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(repoUrl !== undefined ? { repoUrl, repoSlug } : {}),
            ...(patch.label !== undefined ? { label: patch.label } : {}),
            ...(patch.branch !== undefined ? { branch: patch.branch } : {}),
            ...(patch.workdir !== undefined ? { workdir: patch.workdir } : {}),
            ...(patch.machineId !== undefined ? { machineId: patch.machineId } : {}),
            ...(patch.baseRef !== undefined ? { baseRef: patch.baseRef } : {}),
            ...(patch.spawn !== undefined ? { spawn: sanitizeSpawn(patch.spawn) } : {}),
            ...(patch.promptTemplate !== undefined ? { promptTemplate: patch.promptTemplate } : {}),
            ...(patch.autoStart !== undefined ? { autoStart: patch.autoStart } : {}),
            ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
            ...(patch.pollIntervalSec !== undefined ? { pollIntervalSec: patch.pollIntervalSec } : {})
        })
        if (!updated) return c.json({ error: 'Trigger not found' }, 404)
        return c.json({ trigger: updated })
    })

    app.delete('/triggers/:id', async (c) => {
        const namespace = c.get('namespace')
        if (!isGitHostOwner(namespace)) {
            return c.json({ error: 'Triggers are only available in the default namespace' }, 403)
        }
        const trigger = store.taskTriggers.get(c.req.param('id'), namespace)
        if (!trigger) return c.json({ error: 'Trigger not found' }, 404)
        const ownerDenied = assertTriggerOwner(c, trigger.workspaceUserId)
        if (ownerDenied) return ownerDenied
        const user = store.workspaceUsers.get(trigger.workspaceUserId, namespace)
        if (!user || !pilot.includesUser(user)) {
            return c.json({ error: 'Triggers are only enabled for pilot users' }, 403)
        }
        store.taskTriggers.delete(trigger.id, namespace)
        return c.json({ ok: true })
    })

    app.post('/triggers/:id/poll', async (c) => {
        const namespace = c.get('namespace')
        if (!isGitHostOwner(namespace)) {
            return c.json({ error: 'Triggers are only available in the default namespace' }, 403)
        }
        const trigger = store.taskTriggers.get(c.req.param('id'), namespace)
        if (!trigger) return c.json({ error: 'Trigger not found' }, 404)
        const ownerDenied = assertTriggerOwner(c, trigger.workspaceUserId)
        if (ownerDenied) return ownerDenied
        const user = store.workspaceUsers.get(trigger.workspaceUserId, namespace)
        if (!user || !pilot.includesUser(user)) {
            return c.json({ error: 'Triggers are only enabled for pilot users' }, 403)
        }
        const service = getService()
        if (!service) {
            return c.json({ error: 'Trigger poller is unavailable' }, 503)
        }
        const result = await service.pollTrigger(trigger.id, namespace)
        if (!result) return c.json({ error: 'Trigger not found' }, 404)
        return c.json(result)
    })

    return app
}
