import fsp from 'node:fs/promises'
import { extname, join, sep } from 'node:path'
import { Hono, type Context } from 'hono'
import {
    CREATABLE_AGENT_FLAVORS,
    GARDENER_DEFAULT_CADENCE_DAYS,
    GardenerCreateConfigRequestSchema,
    GardenerSpawnCardRequestSchema,
    GardenerUpdateConfigRequestSchema,
    defaultGardenerName,
    isOwnedByWorkspaceUser,
    normalizeWorkspacePath,
    type GardenerDiscoverReposResponse,
    type GardenerListResponse,
    type TaskSpawnConfig
} from '@hapi/protocol'
import { ALLOWED_SCREENSHOT_EXTENSIONS, GARDENER_GUI_REPORTS_DIRNAME } from '../../gardener/guiRegression'
import { hydrateGardenerReport, type GardenerService } from '../../gardener/service'
import type { Pilot } from '../../pilot'
import { GardenerConfigExistsError, type Store, type StoredWorkspaceUser } from '../../store'
import type { SyncEngine } from '../../sync/syncEngine'
import { discoverWorkspaceRepos } from '../../sync/workspaceRepoDiscovery'
import type { WebAppEnv } from '../middleware/auth'
import { getAuthUser, resolveCallerWorkspaceUserId } from '../middleware/authz'

/**
 * dugong 2.0 F11 Weekly Gardener routes.
 * Available to all active workspace users; every watched repository directory
 * is validated against the workspace user's configured paths.
 */

function sanitizeSpawn(spawn: TaskSpawnConfig | undefined): TaskSpawnConfig {
    if (!spawn) return { flavor: 'agy' }
    const { adoptedSessionId: _a, adoptedNativeSessionId: _b, sandbox: _c, ...clean } = spawn
    if (!(CREATABLE_AGENT_FLAVORS as readonly string[]).includes(clean.flavor)) {
        return { ...clean, flavor: 'agy' }
    }
    return clean
}

function screenshotMimeType(filePath: string): string | null {
    const ext = extname(filePath).toLowerCase()
    if (!ALLOWED_SCREENSHOT_EXTENSIONS.has(ext)) return null
    if (ext === '.png') return 'image/png'
    if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
    if (ext === '.webp') return 'image/webp'
    return null
}

type ScreenshotReadResult =
    | { ok: true; bytes: Buffer; contentType: string }
    | { ok: false; status: 403 | 404; error: string }

async function readAllowedScreenshot(dataDir: string, shotPath: string): Promise<ScreenshotReadResult> {
    const reportsBaseDir = join(dataDir, GARDENER_GUI_REPORTS_DIRNAME)

    let realPath: string
    try {
        realPath = await fsp.realpath(shotPath)
    } catch {
        return { ok: false, status: 404, error: 'Screenshot not found' }
    }

    let realRoot: string
    try {
        realRoot = await fsp.realpath(reportsBaseDir)
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR') {
            return { ok: false, status: 403, error: 'Screenshot path is outside allowed report directory' }
        }
        return { ok: false, status: 404, error: 'Screenshot not found' }
    }

    const allowedPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`
    if (!realPath.startsWith(allowedPrefix)) {
        return { ok: false, status: 403, error: 'Screenshot path is outside allowed report directory' }
    }

    const contentType = screenshotMimeType(realPath)
    if (!contentType) {
        return { ok: false, status: 403, error: 'Unsupported screenshot file type' }
    }

    try {
        const st = await fsp.stat(realPath)
        if (!st.isFile()) {
            return { ok: false, status: 404, error: 'Screenshot not found' }
        }
        const bytes = await fsp.readFile(realPath)
        return { ok: true, bytes, contentType }
    } catch {
        return { ok: false, status: 404, error: 'Screenshot not found' }
    }
}

export function createGardenerRoutes(options: {
    store: Store
    pilot: Pilot
    dataDir?: string
    getService: () => GardenerService | null
    getSyncEngine?: () => SyncEngine | null
}): Hono<WebAppEnv> {
    const { store, pilot, dataDir, getService, getSyncEngine } = options
    const app = new Hono<WebAppEnv>()

    const requireWorkspaceUser = (
        c: Context<WebAppEnv>,
        workspaceUserId: string | undefined
    ): { namespace: string; user: StoredWorkspaceUser } | Response => {
        const namespace = c.get('namespace')
        const resolvedId = resolveCallerWorkspaceUserId(c, workspaceUserId, { strict: true })
        if (resolvedId instanceof Response) return resolvedId
        if (!resolvedId) {
            return c.json({ error: 'workspaceUser query parameter is required' }, 400)
        }
        const user = store.workspaceUsers.get(resolvedId, namespace)
        if (!user) return c.json({ error: 'Workspace user not found' }, 404)
        if (!pilot.includesUser(user)) {
            return c.json({ error: 'Workspace user is disabled' }, 403)
        }
        return { namespace, user }
    }

    const assertGardenerOwner = (c: Context<WebAppEnv>, workspaceUserId: string): Response | null => {
        const authUser = getAuthUser(c)
        if (authUser && authUser.role !== 'admin' && authUser.workspaceUserId !== workspaceUserId) {
            return c.json({ error: 'Access denied' }, 403)
        }
        return null
    }

    app.get('/gardener', (c) => {
        const ctx = requireWorkspaceUser(c, c.req.query('workspaceUser')?.trim())
        if (ctx instanceof Response) return ctx

        const configs = store.gardener.listForUser(ctx.namespace, ctx.user.id)
        const reports = store.gardener
            .listLatestReportsForConfigs(configs.map((cfg) => cfg.id))
            .map((report) => hydrateGardenerReport(store, ctx.namespace, report))
        const response: GardenerListResponse = { configs, reports }
        return c.json(response)
    })

    app.get('/gardener/discover-repos', async (c) => {
        const ctx = requireWorkspaceUser(c, c.req.query('workspaceUser')?.trim())
        if (ctx instanceof Response) return ctx

        const tasks = store.tasks.list(ctx.namespace, { includeArchived: true })
        const existingConfigs = store.gardener.listForUser(ctx.namespace, ctx.user.id)
        const configuredWorkdirs = new Set(
            existingConfigs.map((cfg) => normalizeWorkspacePath(cfg.workdir))
        )

        const discovered = await discoverWorkspaceRepos({
            userPaths: ctx.user.paths,
            tasks,
            namespace: ctx.namespace,
            syncEngine: getSyncEngine?.() ?? null
        })

        const response: GardenerDiscoverReposResponse = {
            repos: discovered.map((repo) => ({
                ...repo,
                configured: configuredWorkdirs.has(normalizeWorkspacePath(repo.workdir))
            }))
        }
        return c.json(response)
    })

    app.post('/gardener/configs', async (c) => {
        const body = await c.req.json().catch(() => null)
        const parsed = GardenerCreateConfigRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid gardener config' }, 400)
        }
        const input = parsed.data
        const ctx = requireWorkspaceUser(c, input.workspaceUserId)
        if (ctx instanceof Response) return ctx

        if (!isOwnedByWorkspaceUser([input.workdir], ctx.user.paths)) {
            return c.json({ error: 'Repository directory must be inside this workspace user\'s paths' }, 400)
        }

        try {
            const config = store.gardener.create({
                namespace: ctx.namespace,
                workspaceUserId: ctx.user.id,
                name: input.name?.trim() || defaultGardenerName(input.workdir),
                workdir: input.workdir,
                machineId: input.machineId ?? null,
                spawn: sanitizeSpawn(input.spawn),
                enabled: input.enabled ?? true,
                cadenceDays: input.cadenceDays ?? GARDENER_DEFAULT_CADENCE_DAYS,
                autoCreateCards: input.autoCreateCards ?? false
            })
            return c.json({ config }, 201)
        } catch (error) {
            if (error instanceof GardenerConfigExistsError) {
                return c.json({ error: error.message }, 409)
            }
            throw error
        }
    })

    app.patch('/gardener/configs/:id', async (c) => {
        const namespace = c.get('namespace')
        const config = store.gardener.get(c.req.param('id'), namespace)
        if (!config) return c.json({ error: 'Gardener config not found' }, 404)
        const ownerDenied = assertGardenerOwner(c, config.workspaceUserId)
        if (ownerDenied) return ownerDenied
        const user = store.workspaceUsers.get(config.workspaceUserId, namespace)
        if (!user || !pilot.includesUser(user)) {
            return c.json({ error: 'Workspace user is disabled' }, 403)
        }

        const body = await c.req.json().catch(() => null)
        const parsed = GardenerUpdateConfigRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid update' }, 400)
        }
        const patch = parsed.data
        const updated = store.gardener.update(config.id, namespace, {
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(patch.machineId !== undefined ? { machineId: patch.machineId } : {}),
            ...(patch.spawn !== undefined ? { spawn: sanitizeSpawn(patch.spawn) } : {}),
            ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
            ...(patch.cadenceDays !== undefined ? { cadenceDays: patch.cadenceDays } : {}),
            ...(patch.autoCreateCards !== undefined ? { autoCreateCards: patch.autoCreateCards } : {})
        })
        if (!updated) return c.json({ error: 'Gardener config not found' }, 404)
        return c.json({ config: updated })
    })

    app.delete('/gardener/configs/:id', (c) => {
        const namespace = c.get('namespace')
        const config = store.gardener.get(c.req.param('id'), namespace)
        if (!config) return c.json({ error: 'Gardener config not found' }, 404)
        const ownerDenied = assertGardenerOwner(c, config.workspaceUserId)
        if (ownerDenied) return ownerDenied
        const user = store.workspaceUsers.get(config.workspaceUserId, namespace)
        if (!user || !pilot.includesUser(user)) {
            return c.json({ error: 'Workspace user is disabled' }, 403)
        }
        store.gardener.delete(config.id, namespace)
        return c.json({ ok: true })
    })

    app.post('/gardener/configs/:id/run', async (c) => {
        const namespace = c.get('namespace')
        const config = store.gardener.get(c.req.param('id'), namespace)
        if (!config) return c.json({ error: 'Gardener config not found' }, 404)
        const ownerDenied = assertGardenerOwner(c, config.workspaceUserId)
        if (ownerDenied) return ownerDenied
        const user = store.workspaceUsers.get(config.workspaceUserId, namespace)
        if (!user || !pilot.includesUser(user)) {
            return c.json({ error: 'Workspace user is disabled' }, 403)
        }
        const service = getService()
        if (!service) return c.json({ error: 'Gardener service is unavailable' }, 503)
        const result = await service.runScan(config.id, namespace)
        if (!result) return c.json({ error: 'Gardener config not found' }, 404)
        return c.json(result)
    })

    app.post('/gardener/reports/:reportId/spawn-card', async (c) => {
        const namespace = c.get('namespace')
        const report = store.gardener.getReport(c.req.param('reportId'), namespace)
        if (!report) return c.json({ error: 'Gardener report not found' }, 404)
        const config = store.gardener.get(report.configId, namespace)
        if (!config) return c.json({ error: 'Gardener config not found' }, 404)
        const ownerDenied = assertGardenerOwner(c, config.workspaceUserId)
        if (ownerDenied) return ownerDenied
        const user = store.workspaceUsers.get(config.workspaceUserId, namespace)
        if (!user || !pilot.includesUser(user)) {
            return c.json({ error: 'Workspace user is disabled' }, 403)
        }

        const rawBody = await c.req.json().catch(() => ({}))
        const parsed = GardenerSpawnCardRequestSchema.safeParse(rawBody ?? {})
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const service = getService()
        if (!service) return c.json({ error: 'Gardener service is unavailable' }, 503)
        const result = service.spawnCleanupCard(report.id, namespace, parsed.data.findingKey)
        if (result.outcome === 'not-found') return c.json({ error: 'Gardener report not found' }, 404)
        if (result.outcome === 'empty') return c.json({ error: result.message }, 400)
        return c.json(result.value, 201)
    })

    app.get('/gardener/reports/:reportId/screenshots/:findingIndex/:shotIndex', async (c) => {
        const namespace = c.get('namespace')
        const report = store.gardener.getReport(c.req.param('reportId'), namespace)
        if (!report) return c.json({ error: 'Gardener report not found' }, 404)
        const config = store.gardener.get(report.configId, namespace)
        if (!config) return c.json({ error: 'Gardener config not found' }, 404)
        const ownerDenied = assertGardenerOwner(c, config.workspaceUserId)
        if (ownerDenied) return ownerDenied
        const userCtx = requireWorkspaceUser(c, config.workspaceUserId)
        if (userCtx instanceof Response) return userCtx

        const rawFindingIdx = c.req.param('findingIndex')
        const rawShotIdx = c.req.param('shotIndex')
        if (!/^\d+$/.test(rawFindingIdx) || !/^\d+$/.test(rawShotIdx)) {
            return c.json({ error: 'Invalid screenshot index' }, 400)
        }
        const finding = report.findings[Number.parseInt(rawFindingIdx, 10)]
        const shot = finding?.screenshots?.[Number.parseInt(rawShotIdx, 10)]
        if (!shot) return c.json({ error: 'Screenshot not found' }, 404)

        if (!dataDir) {
            return c.json({ error: 'Gardener screenshots unavailable' }, 503)
        }

        const result = await readAllowedScreenshot(dataDir, shot.path)
        if (!result.ok) {
            return c.json({ error: result.error }, result.status)
        }

        return new Response(new Uint8Array(result.bytes), {
            status: 200,
            headers: {
                'Content-Type': result.contentType,
                'Cache-Control': 'private, max-age=3600',
                'X-Content-Type-Options': 'nosniff'
            }
        })
    })

    return app
}
