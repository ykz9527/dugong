import { Hono } from 'hono'
import { CliResolveSkillRequestSchema, type CliResolveSkillResponse } from '@hapi/protocol'
import { resolveSessionOwningWorkspaceUserIds, type SkillRepoService } from '../../skills/skillRepoService'
import type { Store } from '../../store'
import type { SyncEngine } from '../../sync/syncEngine'
import { cliAuth, type CliEnv } from './cli'

/**
 * CLI-authenticated skill body lookup (`POST /cli/skills/resolve`, F9).
 *
 * Used as a fallback by the agent MCP `skill_lookup` tool when a skill is not
 * present locally in the project or machine directories. Enforces strict
 * per-user isolation: resolves the session's owning workspace user(s) first
 * (`personal > team`), and falls back to `team` only when unowned.
 */
export function createCliSkillRoutes(options: {
    store: Store
    getSyncEngine: () => SyncEngine | null
    skillRepoService: SkillRepoService
}): Hono<CliEnv> {
    const { store, getSyncEngine, skillRepoService } = options
    const app = new Hono<CliEnv>()
    app.use('*', cliAuth)

    app.post('/skills/resolve', async (c) => {
        const body = await c.req.json().catch(() => null)
        const parsed = CliResolveSkillRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }

        const namespace = c.get('namespace')
        const { sessionId, name } = parsed.data
        const session = getSyncEngine()?.getSessionByNamespace(sessionId, namespace)
            ?? store.sessions.getSessionByNamespace(sessionId, namespace)

        const ownerIds = resolveSessionOwningWorkspaceUserIds(
            store,
            namespace,
            sessionId,
            session?.metadata
        )

        try {
            const skill = await skillRepoService.resolveSkillForScope(namespace, ownerIds, name)
            const response: CliResolveSkillResponse = { skill }
            return c.json(response)
        } catch (error) {
            return c.json({
                error: error instanceof Error ? error.message : 'Failed to resolve skill'
            }, 400)
        }
    })

    return app
}
