import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
    AddBugReportEventRequestSchema,
    BUG_REPORT_MAX_SCREENSHOT_BYTES,
    CreateBugReportRequestSchema,
    type BugReport,
    type BugReportListResponse,
    type BugReportResponse,
    type BugReportSummary
} from '@hapi/protocol'
import { Hono, type Context } from 'hono'
import { buildBugReportContext } from '../../bugReports/context'
import { hubLogRing, type LogRing } from '../../bugReports/logRing'
import { GIT_HOST_OWNER_NAMESPACE } from '../../gitHost'
import type { Store, StoredBugReport } from '../../store'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'

/**
 * Bug reports filed from the web app (step 1 of
 * `docs/dugong-2.0/bug-report-autofix-design.md`).
 *
 * A reporter sees their own reports; an admin sees every report on this hub,
 * with the attached context, and moves them along. "Their own" goes by the
 * workspace user the device has selected, which is a lens, not a login: like
 * the rest of the workspace-user scoping, it keeps people's views apart, it
 * does not keep them out.
 *
 * Admins are workspace users of the owner namespace. `DUGONG_BUG_ADMINS`
 * (comma-separated ids or names) narrows that down; unset, everyone in the
 * owner namespace is one.
 */

const HOURLY_LIMIT = 30

export function readBugAdmins(env: NodeJS.ProcessEnv = process.env): string[] | null {
    const raw = env.DUGONG_BUG_ADMINS?.trim()
    if (!raw) return null
    const entries = raw.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0)
    return entries.length > 0 ? entries : null
}

export type BugReportRoutesOptions = {
    store: Store
    getSyncEngine: () => SyncEngine | null
    dataDir: string
    hubLabel: string
    admins?: string[] | null
    ring?: LogRing
}

function screenshotDir(dataDir: string, reportId: string): string {
    // `reportId` is a UUID the store generated; never a client value.
    return join(dataDir, 'bug-reports', reportId)
}

function toSummary(row: StoredBugReport): BugReportSummary {
    return {
        id: row.id,
        namespace: row.namespace,
        sourceHub: row.sourceHub,
        reporterId: row.reporterId,
        reporterName: row.reporterName,
        text: row.text,
        status: row.status,
        sessionId: row.sessionId,
        taskId: row.taskId,
        screenshotCount: row.screenshots.length,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt
    }
}

export function createBugReportRoutes(options: BugReportRoutesOptions): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    const { store } = options
    const admins = options.admins === undefined ? readBugAdmins() : options.admins
    const ring = options.ring ?? hubLogRing

    /** The selected workspace user, if it exists in this namespace. */
    const resolveViewer = (c: Context<WebAppEnv>, workspaceUserId: string | null | undefined) => {
        const namespace = c.get('namespace')
        const user = workspaceUserId ? store.workspaceUsers.get(workspaceUserId, namespace) : null
        const isAdmin = namespace === GIT_HOST_OWNER_NAMESPACE && (
            admins === null
            || (user !== null && (admins.includes(user.id) || admins.includes(user.name)))
        )
        return { namespace, user, isAdmin }
    }

    const canSee = (viewer: ReturnType<typeof resolveViewer>, row: StoredBugReport) =>
        viewer.isAdmin || (row.namespace === viewer.namespace && row.reporterId === (viewer.user?.id ?? null))

    const toReport = (row: StoredBugReport, withContext: boolean): BugReport => ({
        ...toSummary(row),
        events: store.bugReports.listEvents(row.id),
        context: withContext ? row.context : null
    })

    app.post('/bug-reports', async (c) => {
        const body = await c.req.json().catch(() => null)
        const parsed = CreateBugReportRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const input = parsed.data
        const viewer = resolveViewer(c, input.workspaceUserId)
        if (input.workspaceUserId && !viewer.user) {
            return c.json({ error: 'Unknown workspace user' }, 404)
        }

        const now = Date.now()
        if (store.bugReports.countSince(viewer.namespace, now - 60 * 60_000) >= HOURLY_LIMIT) {
            return c.json({ error: 'Too many reports in the last hour' }, 429)
        }

        const screenshots: Array<{ mimeType: string; bytes: Buffer }> = []
        for (const shot of input.screenshots ?? []) {
            const bytes = Buffer.from(shot.content, 'base64')
            if (bytes.length === 0 || bytes.length > BUG_REPORT_MAX_SCREENSHOT_BYTES) {
                return c.json({ error: 'Screenshot is empty or too large' }, 413)
            }
            screenshots.push({ mimeType: shot.mimeType, bytes })
        }

        const { context, taskId } = buildBugReportContext({
            store,
            engine: options.getSyncEngine(),
            ring,
            hubLabel: options.hubLabel,
            namespace: viewer.namespace,
            sessionId: input.sessionId ?? null,
            includeMessageBodies: input.includeMessageBodies === true,
            client: input.client,
            now
        })

        const row = store.bugReports.create({
            namespace: viewer.namespace,
            sourceHub: options.hubLabel,
            reporterId: viewer.user?.id ?? null,
            reporterName: viewer.user?.name ?? null,
            text: input.text,
            sessionId: context.session ? input.sessionId ?? null : null,
            taskId,
            screenshots: screenshots.map((shot) => ({ mimeType: shot.mimeType, size: shot.bytes.length })),
            context
        }, now)

        if (screenshots.length > 0) {
            const dir = screenshotDir(options.dataDir, row.id)
            try {
                await mkdir(dir, { recursive: true, mode: 0o700 })
                await Promise.all(screenshots.map((shot, index) => writeFile(join(dir, String(index)), shot.bytes, { mode: 0o600 })))
            } catch (error) {
                store.bugReports.delete(row.id)
                await rm(dir, { recursive: true, force: true }).catch(() => {})
                console.error('[bugReports] Failed to store screenshots:', error)
                return c.json({ error: 'Could not store screenshots' }, 500)
            }
        }

        console.log(`[bugReports] Report ${row.id} filed in ${row.namespace}`)
        const response: BugReportResponse = { report: toReport(row, viewer.isAdmin) }
        return c.json(response, 201)
    })

    app.get('/bug-reports', (c) => {
        const viewer = resolveViewer(c, c.req.query('workspaceUser'))
        const rows = c.req.query('scope') === 'all' && viewer.isAdmin
            ? store.bugReports.listAll()
            : store.bugReports.listByReporter(viewer.namespace, viewer.user?.id ?? null)
        const response: BugReportListResponse = { reports: rows.map(toSummary), isAdmin: viewer.isAdmin }
        return c.json(response)
    })

    app.get('/bug-reports/:id', (c) => {
        const viewer = resolveViewer(c, c.req.query('workspaceUser'))
        const row = store.bugReports.get(c.req.param('id'))
        if (!row || !canSee(viewer, row)) {
            return c.json({ error: 'Bug report not found' }, 404)
        }
        const response: BugReportResponse = { report: toReport(row, viewer.isAdmin) }
        return c.json(response)
    })

    app.get('/bug-reports/:id/screenshots/:index', async (c) => {
        const viewer = resolveViewer(c, c.req.query('workspaceUser'))
        const row = store.bugReports.get(c.req.param('id'))
        const index = Number(c.req.param('index'))
        const shot = row && Number.isInteger(index) ? row.screenshots[index] : undefined
        if (!row || !shot || !canSee(viewer, row)) {
            return c.json({ error: 'Screenshot not found' }, 404)
        }
        try {
            const bytes = await readFile(join(screenshotDir(options.dataDir, row.id), String(index)))
            return new Response(bytes, {
                headers: {
                    'content-type': shot.mimeType,
                    'cache-control': 'private, max-age=86400',
                    'x-content-type-options': 'nosniff'
                }
            })
        } catch {
            return c.json({ error: 'Screenshot not found' }, 404)
        }
    })

    app.post('/bug-reports/:id/events', async (c) => {
        const body = await c.req.json().catch(() => null)
        const parsed = AddBugReportEventRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const viewer = resolveViewer(c, parsed.data.workspaceUserId)
        if (!viewer.isAdmin) {
            return c.json({ error: 'Only admins can update bug reports' }, 403)
        }
        const row = store.bugReports.addEvent(c.req.param('id'), {
            status: parsed.data.status,
            note: parsed.data.note,
            actorName: viewer.user?.name ?? null
        })
        if (!row) {
            return c.json({ error: 'Bug report not found' }, 404)
        }
        const response: BugReportResponse = { report: toReport(row, true) }
        return c.json(response)
    })

    return app
}
