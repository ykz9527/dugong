import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import {
    HANDOFF_MAX_ASSET_BYTES,
    SubmitTaskHandoffRequestSchema,
    type TaskHandoffEvidence
} from '@hapi/protocol'
import { detectAllowedImageMime, writeHandoffAssets } from '../../handoff/evidenceAssets'
import { buildHydratedTaskUpdatedEvent } from '../../handoff/taskSummaries'
import type { Pilot } from '../../pilot'
import type { Store } from '../../store'
import type { SyncEvent } from '../../sync/syncEngine'
import { cliAuth, type CliEnv } from './cli'

/**
 * `submit_handoff` / `dugong handoff submit` endpoint (CLI token auth).
 *
 * The session id identifies the card: an agent can only submit a handoff for
 * the task its own session belongs to, and only for cards inside the pilot.
 */
export function createCliHandoffRoutes(options: {
    store: Store
    dataDir: string
    pilot: Pilot
    isReviewing?: (taskId: string) => boolean
    publish?: (event: SyncEvent) => void
}): Hono<CliEnv> {
    const app = new Hono<CliEnv>()
    app.use('*', cliAuth)

    app.post('/tasks/handoff', async (c) => {
        const body = await c.req.json().catch(() => null)
        const parsed = SubmitTaskHandoffRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid handoff payload' }, 400)
        }
        const input = parsed.data
        const namespace = c.get('namespace')
        const task = options.store.tasks.getBySession(input.sessionId)
        if (!task || task.namespace !== namespace) {
            return c.json({ error: 'This session is not attached to a task' }, 404)
        }
        if (!options.pilot.includesTask(task)) {
            return c.json({ error: 'Handoffs are only enabled for pilot tasks' }, 403)
        }

        const handoffId = randomUUID()
        const assetsToWrite: Array<{ assetId: string; bytes: Buffer }> = []
        const screenshotEvidence: TaskHandoffEvidence[] = []
        for (const shot of input.screenshots ?? []) {
            const bytes = Buffer.from(shot.content, 'base64')
            if (bytes.length === 0 || bytes.length > HANDOFF_MAX_ASSET_BYTES) {
                return c.json({ error: `Screenshot "${shot.label}" is empty or exceeds ${HANDOFF_MAX_ASSET_BYTES} bytes` }, 413)
            }
            const detected = detectAllowedImageMime(bytes)
            if (!detected || detected !== shot.mimeType) {
                return c.json({ error: `Screenshot "${shot.label}" bytes do not match ${shot.mimeType}` }, 400)
            }
            const assetId = randomUUID()
            assetsToWrite.push({ assetId, bytes })
            screenshotEvidence.push({
                kind: 'screenshot',
                label: shot.label,
                summary: shot.summary ?? null,
                assetId,
                mimeType: detected,
                url: null,
                passed: true
            })
        }

        // Strip any client-supplied assetId from plain evidence items so asset references are strictly server-minted.
        const plainEvidence: TaskHandoffEvidence[] = input.evidence.map((item) => ({
            ...item,
            assetId: null,
            mimeType: null
        }))

        if (assetsToWrite.length > 0) {
            await writeHandoffAssets(options.dataDir, handoffId, assetsToWrite)
        }

        const handoff = options.store.taskHandoffs.create({
            id: handoffId,
            taskId: task.id,
            headSha: input.headSha ?? null,
            changes: input.changes,
            checks: input.checks,
            evidence: [...screenshotEvidence, ...plainEvidence]
        })

        // Clear any in-flight self-reported progress once the handoff is delivered.
        const cleared = options.store.tasks.setProgress(task.id, task.namespace, null)
        let refreshed = cleared ?? options.store.tasks.get(task.id) ?? task
        // A conversation card resting in `ready` enters `review` once a handoff is submitted.
        const spawnKind = (refreshed.spawn as { kind?: unknown } | null)?.kind
        if (spawnKind === 'conversation' && refreshed.column === 'ready') {
            refreshed = options.store.tasks.move(refreshed.id, refreshed.namespace, 'review') ?? refreshed
        }
        options.publish?.(buildHydratedTaskUpdatedEvent(options.store, refreshed, options.isReviewing))

        return c.json({ handoff }, 201)
    })

    return app
}
