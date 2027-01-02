import { randomUUID, timingSafeEqual } from 'node:crypto'
import {
    AddBugReportEventRequestSchema,
    BUG_REPORT_MAX_SCREENSHOT_BYTES,
    BugReportIntakeReplyRequestSchema,
    BugReportIntakeRequestSchema,
    BugReportIntakeStatusRequestSchema,
    CreateBugReportRequestSchema,
    DeployBugReportRequestSchema,
    ReplyBugReportRequestSchema,
    StartBugReportTaskRequestSchema,
    UpdateBugReportTriageRequestSchema,
    type BugReport,
    type BugReportIntakeResponse,
    type BugReportIntakeStatusResponse,
    type BugReportListResponse,
    type BugReportPullState,
    type BugReportResponse,
    type BugReportSummary,
    type DeployBugReportResponse,
    type DeployInvestigateResponse,
    type DeployRunListResponse,
    type DeployRunResponse
} from '@hapi/protocol'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { buildBugReportContext } from '../../bugReports/context'
import type { BugFixService } from '../../bugReports/fixer'
import { hubLogRing, type LogRing } from '../../bugReports/logRing'
import { matchesBugAdmin, readBugAdmins, type BugReportUpdate } from '../../bugReports/notify'
import { readScreenshot, writeScreenshots } from '../../bugReports/screenshots'
import { readStoredPull } from '../../sync/taskReview'
import { GIT_HOST_OWNER_NAMESPACE } from '../../gitHost'
import type { Store, StoredBugReport, StoredTask } from '../../store'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { getAuthUser } from '../middleware/authz'
import { settleDeployedFixTask, type DeployActionResult, type DeployService } from '../../deploy/service'
import { toDeployRun } from '../../store/deployRunStore'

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
 *
 * A hub that forwards to a center (step 2) still files and lists reports
 * here, but the center owns their status: admins here can read them, not
 * move them.
 */

const HOURLY_LIMIT = 30

export { readBugAdmins }

export type BugReportRoutesOptions = {
    store: Store
    getSyncEngine: () => SyncEngine | null
    dataDir: string
    hubLabel: string
    admins?: string[] | null
    ring?: LogRing
    /** A center is configured: new reports start out waiting to be forwarded. */
    forwarding?: boolean
    onFiled?: (report: StoredBugReport) => void
    onUpdated?: (report: StoredBugReport, update: BugReportUpdate) => void
    /** Optional hook fired on any bug report mutation (filed, reply, triage edit, event) for live SSE refresh. */
    onChanged?: (report: StoredBugReport) => void
    /** Optional hook fired on manual deploy action success for live SSE refresh. */
    onDeployChanged?: () => void
    /** Run triage on this report (this hub owns its reports). */
    retriage?: (reportId: string) => void
    /** Forwarding hub: pass the reporter's reply on to the center. */
    forwardReply?: (report: StoredBugReport, text: string, actorName: string | null, eventId: string) => Promise<void>
    /** The fix card asked the reporter something: pass their answer on. */
    relayToFix?: (report: StoredBugReport, text: string) => void
    /** Automated fix/feature card runner, when `DUGONG_BUGFIX_REPO` is set. */
    getFixer?: () => BugFixService | null
    /** One-tap deploys, when `DUGONG_DEPLOY_CONFIG` is set. */
    getDeployer?: () => DeployService | null
    /** Stop any lingering session when a deployed fix card is auto-archived. */
    retireTaskSession?: (task: StoredTask) => Promise<void> | void
    /** Broadcast SSE refresh when a deployed fix card is settled. */
    onTaskChanged?: (task: StoredTask) => void
}

const DeployActionRequestSchema = z.object({
    workspaceUserId: z.string().min(1).nullable().optional(),
    force: z.boolean().optional()
})

/**
 * The reporter wrote back. While triage is waiting for an answer, the reply
 * re-runs triage with it; while the fix card is, it goes to the card;
 * otherwise it is a note on the timeline.
 */
export function applyReply(
    store: Store,
    report: StoredBugReport,
    text: string,
    actorName: string | null,
    eventId: string,
    retriage: ((reportId: string) => void) | undefined,
    relayToFix?: (report: StoredBugReport, text: string) => void
): StoredBugReport | null {
    const updated = store.bugReports.addReply(report.id, text, actorName, Date.now(), eventId)
    if (!updated || report.forwarding !== null) return updated
    if (report.status === 'cannot_reproduce') {
        relayToFix?.(updated, text)
        return store.bugReports.get(report.id)
    }
    if (report.status !== 'needs_info') return updated
    store.bugReports.clearTriage(report.id)
    const reopened = store.bugReports.addEvent(report.id, { status: 'received', actorName })
    retriage?.(report.id)
    return reopened
}

function resolveFixPullState(store: Store, row: StoredBugReport): BugReportPullState | null {
    if (!row.fix?.taskId) return null
    const task = store.tasks.get(row.fix.taskId)
    return task ? readStoredPull(task)?.state ?? null : null
}

function toSummary(store: Store, row: StoredBugReport, includeAdminMeta = false): BugReportSummary {
    return {
        id: row.id,
        namespace: row.namespace,
        sourceHub: row.sourceHub,
        forwarding: row.forwarding,
        reporterId: row.reporterId,
        reporterName: row.reporterName,
        text: row.text,
        status: row.status,
        sessionId: row.sessionId,
        taskId: row.taskId,
        screenshotCount: row.screenshots.length,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        ...(includeAdminMeta ? {
            triageClassification: row.triage?.classification ?? null,
            triageSeverity: row.triage?.severity ?? null,
            triageSummary: row.triage?.summary ?? null,
            triageError: row.triage?.error ?? null,
            fixPullRequestUrl: row.fix?.pullRequestUrl ?? null,
            fixPullRequestState: resolveFixPullState(store, row)
        } : {})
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
        const authUser = getAuthUser(c)
        const effectiveUserId = authUser && authUser.role !== 'admin'
            ? authUser.workspaceUserId
            : (workspaceUserId ?? authUser?.workspaceUserId ?? null)
        const user = effectiveUserId ? store.workspaceUsers.get(effectiveUserId, namespace) : null
        const isAdmin = authUser
            ? authUser.role === 'admin'
            : namespace === GIT_HOST_OWNER_NAMESPACE && (
                admins === null
                || (user !== null && matchesBugAdmin(user, admins))
            )
        return { namespace, user, isAdmin }
    }

    const canSee = (viewer: ReturnType<typeof resolveViewer>, row: StoredBugReport) =>
        viewer.isAdmin || (row.namespace === viewer.namespace && row.originId === null && row.reporterId === (viewer.user?.id ?? null))

    const toReport = (row: StoredBugReport, withContext: boolean): BugReport => ({
        ...toSummary(store, row, withContext),
        events: store.bugReports.listEvents(row.id),
        context: withContext ? row.context : null,
        triage: withContext ? row.triage : null,
        fix: withContext && row.fix ? {
            taskId: row.fix.taskId,
            sessionId: store.tasks.get(row.fix.taskId)?.currentSessionId ?? null,
            pullRequestUrl: row.fix.pullRequestUrl,
            pullRequestState: resolveFixPullState(store, row)
        } : null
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

        const { context, taskId } = await buildBugReportContext({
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
            context,
            forwarding: options.forwarding ? 'pending' : null
        }, now)

        try {
            await writeScreenshots(options.dataDir, row.id, screenshots.map((shot) => shot.bytes))
        } catch (error) {
            store.bugReports.delete(row.id)
            console.error('[bugReports] Failed to store screenshots:', error)
            return c.json({ error: 'Could not store screenshots' }, 500)
        }

        console.log(`[bugReports] Report ${row.id} filed in ${row.namespace}`)
        options.onFiled?.(row)
        options.onChanged?.(row)
        const response: BugReportResponse = { report: toReport(row, viewer.isAdmin) }
        return c.json(response, 201)
    })

    app.get('/bug-reports', (c) => {
        const viewer = resolveViewer(c, c.req.query('workspaceUser'))
        const rows = c.req.query('scope') === 'all' && viewer.isAdmin
            ? store.bugReports.listAll()
            : store.bugReports.listByReporter(viewer.namespace, viewer.user?.id ?? null)
        const response: BugReportListResponse = {
            reports: rows.map((row) => toSummary(store, row, viewer.isAdmin)),
            isAdmin: viewer.isAdmin
        }
        return c.json(response)
    })

    // Deploys (design §4): admins only. Before `/bug-reports/:id`.
    app.get('/bug-reports/deploys', (c) => {
        const viewer = resolveViewer(c, c.req.query('workspaceUser'))
        if (!viewer.isAdmin) return c.json({ error: 'Only admins can see deploys' }, 403)
        const deployer = options.getDeployer?.() ?? null
        const response: DeployRunListResponse = deployer ? deployer.list() : { configured: false, paused: false, runs: [] }
        return c.json(response)
    })

    const deployAction = (
        action: (deployer: DeployService, runId: string, input: z.infer<typeof DeployActionRequestSchema>) => Promise<DeployActionResult>
    ) => async (c: Context<WebAppEnv>) => {
        const parsed = DeployActionRequestSchema.safeParse(await c.req.json().catch(() => ({})))
        if (!parsed.success) return c.json({ error: 'Invalid request' }, 400)
        const viewer = resolveViewer(c, parsed.data.workspaceUserId)
        if (!viewer.isAdmin) return c.json({ error: 'Only admins can deploy' }, 403)
        const deployer = options.getDeployer?.() ?? null
        if (!deployer) return c.json({ error: 'Deploys are not configured on this hub' }, 503)
        const result = await action(deployer, c.req.param('id') ?? '', parsed.data)
        if (!result.ok) return c.json({ error: result.error }, result.status)
        console.log(`[deploy] ${viewer.user?.name ?? 'admin'}: ${c.req.path.split('/').pop()} ${result.run.id}`)
        options.onDeployChanged?.()
        const response: DeployRunResponse = { run: toDeployRun(result.run) }
        return c.json(response)
    }
    app.post('/bug-reports/deploys/check', deployAction((deployer) => deployer.discover(true)))
    app.post('/bug-reports/deploys/:id/confirm', deployAction((deployer, id, input) => deployer.confirm(id, { force: input.force === true })))
    app.post('/bug-reports/deploys/:id/cancel', deployAction((deployer, id) => deployer.cancel(id)))
    app.post('/bug-reports/deploys/:id/dismiss', deployAction((deployer, id) => deployer.dismiss(id)))
    app.post('/bug-reports/deploys/:id/retry', deployAction((deployer, id) => deployer.retry(id)))
    app.post('/bug-reports/deploys/:id/investigate', async (c) => {
        const parsed = DeployActionRequestSchema.safeParse(await c.req.json().catch(() => ({})))
        if (!parsed.success) return c.json({ error: 'Invalid request' }, 400)
        const viewer = resolveViewer(c, parsed.data.workspaceUserId)
        if (!viewer.isAdmin) return c.json({ error: 'Only admins can deploy' }, 403)
        const deployer = options.getDeployer?.() ?? null
        if (!deployer) return c.json({ error: 'Deploys are not configured on this hub' }, 503)
        const result = await deployer.investigate(c.req.param('id') ?? '')
        if (!result.ok) return c.json({ error: result.error }, result.status)
        console.log(`[deploy] ${viewer.user?.name ?? 'admin'}: investigate ${result.run.id} -> task ${result.taskId}`)
        options.onDeployChanged?.()
        const response: DeployInvestigateResponse = {
            run: toDeployRun(result.run),
            taskId: result.taskId,
            sessionId: result.sessionId
        }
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
            const bytes = await readScreenshot(options.dataDir, row.id, index)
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
        const before = store.bugReports.get(c.req.param('id'))
        if (!before) {
            return c.json({ error: 'Bug report not found' }, 404)
        }
        if (before.forwarding !== null) {
            return c.json({ error: 'This report is handled on the center hub' }, 409)
        }
        const row = store.bugReports.addEvent(before.id, {
            status: parsed.data.status,
            note: parsed.data.note,
            actorName: viewer.user?.name ?? null
        })
        if (!row) {
            return c.json({ error: 'Bug report not found' }, 404)
        }
        if (row.status === 'deployed') {
            settleDeployedFixTask(store, row.fix?.taskId, {
                retireSession: options.retireTaskSession,
                onTaskChanged: options.onTaskChanged
            })
        }
        options.onUpdated?.(row, {
            status: row.status !== before.status ? row.status : undefined,
            note: parsed.data.note ?? null,
            source: 'admin',
            actorUserId: viewer.user?.id ?? null
        })
        const response: BugReportResponse = { report: toReport(row, true) }
        return c.json(response)
    })

    app.post('/bug-reports/:id/reply', async (c) => {
        const body = await c.req.json().catch(() => null)
        const parsed = ReplyBugReportRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const viewer = resolveViewer(c, parsed.data.workspaceUserId)
        const row = store.bugReports.get(c.req.param('id'))
        // The reporter's own report only: an admin answers with a note.
        if (!row || row.originId !== null || row.namespace !== viewer.namespace || row.reporterId !== (viewer.user?.id ?? null)) {
            return c.json({ error: 'Bug report not found' }, 404)
        }
        const actorName = viewer.user?.name ?? null
        const eventId = randomUUID()
        if (row.forwarding !== null) {
            if (row.forwarding === 'pending' || !options.forwardReply) {
                return c.json({ error: 'The report has not reached the center hub yet' }, 409)
            }
            try {
                await options.forwardReply(row, parsed.data.text, actorName, eventId)
            } catch (error) {
                console.warn('[bugReports] Forwarding a reply failed:', error instanceof Error ? error.message : error)
                return c.json({ error: 'The center hub cannot be reached' }, 502)
            }
        }
        const updated = applyReply(store, row, parsed.data.text, actorName, eventId, options.retriage, options.relayToFix)
        if (!updated) {
            return c.json({ error: 'Bug report not found' }, 404)
        }
        options.onChanged?.(updated)
        const response: BugReportResponse = { report: toReport(updated, viewer.isAdmin) }
        return c.json(response)
    })

    app.post('/bug-reports/:id/triage', async (c) => {
        const body = await c.req.json().catch(() => null)
        const parsed = UpdateBugReportTriageRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const viewer = resolveViewer(c, parsed.data.workspaceUserId)
        if (!viewer.isAdmin) {
            return c.json({ error: 'Only admins can change triage' }, 403)
        }
        const row = store.bugReports.get(c.req.param('id'))
        if (!row) {
            return c.json({ error: 'Bug report not found' }, 404)
        }
        if (row.forwarding !== null) {
            return c.json({ error: 'This report is handled on the center hub' }, 409)
        }
        const actorName = viewer.user?.name ?? null
        const detachExistingFix = async () => {
            if (!row.fix || row.fix.pullRequestUrl) return
            const fixer = options.getFixer?.() ?? null
            if (fixer) {
                await fixer.detachFixForReset(row.id)
            } else {
                store.bugReports.clearFix(row.id)
            }
        }
        if (parsed.data.retriage) {
            await detachExistingFix()
            store.bugReports.clearTriage(row.id)
            const reset = store.bugReports.addEvent(row.id, { status: 'received', actorName })
            options.retriage?.(row.id)
            options.onChanged?.(reset ?? row)
            return c.json({ report: toReport(reset ?? row, true) } satisfies BugReportResponse)
        }
        const classification = parsed.data.classification ?? row.triage?.classification ?? null
        store.bugReports.setTriage(row.id, {
            classification,
            severity: classification === 'dugong_bug' ? parsed.data.severity ?? row.triage?.severity ?? 'S2' : null,
            summary: row.triage?.summary ?? null,
            knownIssue: row.triage?.knownIssue ?? null,
            duplicateOf: classification === row.triage?.classification ? row.triage?.duplicateOf ?? null : null,
            by: 'admin',
            at: Date.now(),
            error: null
        })
        // Overruled into a bug from a dead end: it goes to the fix queue.
        const deadEnd = row.status === 'not_ours' || row.status === 'needs_human' || row.status === 'needs_info' || row.status === 'duplicate'
        let updated = store.bugReports.get(row.id) ?? row
        if (classification === 'dugong_bug' && deadEnd) {
            await detachExistingFix()
            updated = store.bugReports.addEvent(row.id, { status: 'queued', actorName }) ?? updated
            options.onUpdated?.(updated, {
                status: 'queued',
                note: null,
                source: 'admin',
                actorUserId: viewer.user?.id ?? null
            })
        } else {
            options.onChanged?.(updated)
        }
        return c.json({ report: toReport(updated, true) } satisfies BugReportResponse)
    })

    app.post('/bug-reports/:id/start-task', async (c) => {
        const body = await c.req.json().catch(() => ({}))
        const parsed = StartBugReportTaskRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const viewer = resolveViewer(c, parsed.data.workspaceUserId)
        if (!viewer.isAdmin) {
            return c.json({ error: 'Only admins can start tasks from bug reports' }, 403)
        }
        const fixer = options.getFixer?.() ?? null
        if (!fixer) {
            return c.json({ error: '自动开发仓库未配置（需要 DUGONG_BUGFIX_REPO）' }, 503)
        }
        const result = await fixer.startApproved(
            c.req.param('id'),
            viewer.user?.name ?? null,
            viewer.user?.id ?? null
        )
        if (!result.ok) {
            return c.json({ error: result.error }, result.status)
        }
        options.onChanged?.(result.report)
        return c.json({ report: toReport(result.report, true) } satisfies BugReportResponse)
    })

    app.post('/bug-reports/:id/deploy', async (c) => {
        const body = await c.req.json().catch(() => ({}))
        const parsed = DeployBugReportRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const viewer = resolveViewer(c, parsed.data.workspaceUserId)
        if (!viewer.isAdmin) {
            return c.json({ error: 'Only admins can deploy bug reports' }, 403)
        }
        const deployer = options.getDeployer?.() ?? null
        if (!deployer) {
            return c.json({ error: '自动部署未配置（需要 DUGONG_DEPLOY_CONFIG）' }, 503)
        }
        const result = await deployer.deployReport(c.req.param('id'), { force: parsed.data.force })
        if (!result.ok) {
            return c.json({ error: result.error }, result.status)
        }
        options.onChanged?.(result.report)
        options.onDeployChanged?.()
        const response: DeployBugReportResponse = {
            report: toReport(result.report, true),
            run: result.run ? toDeployRun(result.run) : null,
            ...(result.alreadyLive ? { alreadyLive: true } : {})
        }
        return c.json(response)
    })

    return app
}

export type BugReportIntakeRoutesOptions = {
    store: Store
    dataDir: string
    /** `DUGONG_BUG_INTAKE_TOKEN`; null: this hub is not a center. */
    token: string | null
    onFiled?: (report: StoredBugReport) => void
    onChanged?: (report: StoredBugReport) => void
    retriage?: (reportId: string) => void
    relayToFix?: (report: StoredBugReport, text: string) => void
}

function tokenMatches(header: string | undefined, token: string): boolean {
    const presented = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''
    const a = Buffer.from(presented)
    const b = Buffer.from(token)
    return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * The center's side of forwarding (design §1.4). Mounted before the user auth
 * middleware: a forwarding hub presents the intake token, which opens these
 * two routes and nothing else. Forwarded reports land in the owner namespace
 * with the reporter's name but no reporter id (that user lives on the other
 * hub, which tells them about progress itself).
 */
export function createBugReportIntakeRoutes(options: BugReportIntakeRoutesOptions): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    const { store, token } = options

    /** A response when the caller may not use intake, null when it may. */
    const refuse = (c: Context<WebAppEnv>) => {
        if (!token) return c.json({ error: 'Not found' }, 404)
        if (!tokenMatches(c.req.header('authorization'), token)) return c.json({ error: 'Invalid intake token' }, 401)
        return null
    }

    app.post('/bug-reports/intake', async (c) => {
        const refused = refuse(c)
        if (refused) return refused
        const body = await c.req.json().catch(() => null)
        const parsed = BugReportIntakeRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const input = parsed.data
        const existing = store.bugReports.getByOrigin(input.sourceHub, input.originId)
        if (existing) {
            const response: BugReportIntakeResponse = { id: existing.id }
            return c.json(response)
        }
        const now = Date.now()
        if (store.bugReports.countSince(GIT_HOST_OWNER_NAMESPACE, now - 60 * 60_000) >= HOURLY_LIMIT) {
            return c.json({ error: 'Too many reports in the last hour' }, 429)
        }
        const shots: Array<{ mimeType: string; bytes: Buffer }> = []
        for (const shot of input.screenshots) {
            const bytes = Buffer.from(shot.content, 'base64')
            if (bytes.length === 0 || bytes.length > BUG_REPORT_MAX_SCREENSHOT_BYTES) {
                return c.json({ error: 'Screenshot is empty or too large' }, 413)
            }
            shots.push({ mimeType: shot.mimeType, bytes })
        }
        const row = store.bugReports.create({
            namespace: GIT_HOST_OWNER_NAMESPACE,
            sourceHub: input.sourceHub,
            reporterId: null,
            reporterName: input.reporterName,
            text: input.text,
            sessionId: input.sessionId,
            taskId: null,
            screenshots: shots.map((shot) => ({ mimeType: shot.mimeType, size: shot.bytes.length })),
            context: input.context ?? null,
            originId: input.originId
        }, input.createdAt)
        try {
            await writeScreenshots(options.dataDir, row.id, shots.map((shot) => shot.bytes))
        } catch (error) {
            store.bugReports.delete(row.id)
            console.error('[bugReports] Failed to store forwarded screenshots:', error)
            return c.json({ error: 'Could not store screenshots' }, 500)
        }
        console.log(`[bugReports] Report ${row.id} forwarded from ${row.sourceHub}`)
        options.onFiled?.(row)
        options.onChanged?.(row)
        const response: BugReportIntakeResponse = { id: row.id }
        return c.json(response, 201)
    })

    app.post('/bug-reports/intake/reply', async (c) => {
        const refused = refuse(c)
        if (refused) return refused
        const body = await c.req.json().catch(() => null)
        const parsed = BugReportIntakeReplyRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const row = store.bugReports.get(parsed.data.id)
        if (!row || row.originId === null) {
            return c.json({ error: 'Bug report not found' }, 404)
        }
        const updated = applyReply(store, row, parsed.data.text, parsed.data.actorName, parsed.data.eventId, options.retriage, options.relayToFix)
        if (updated) options.onChanged?.(updated)
        return c.json({ ok: true })
    })

    app.post('/bug-reports/intake/status', async (c) => {
        const refused = refuse(c)
        if (refused) return refused
        const body = await c.req.json().catch(() => null)
        const parsed = BugReportIntakeStatusRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const response: BugReportIntakeStatusResponse = {
            reports: store.bugReports.getForwardedByIds(parsed.data.ids).map((row) => ({
                id: row.id,
                status: row.status,
                events: row.events
            }))
        }
        return c.json(response)
    })

    return app
}
