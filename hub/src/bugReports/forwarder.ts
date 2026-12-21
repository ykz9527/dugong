import type {
    BugReportIntakeReplyRequest,
    BugReportIntakeRequest,
    BugReportIntakeResponse,
    BugReportIntakeStatusResponse,
    BugReportScreenshotType
} from '@hapi/protocol'
import type { Store, StoredBugReport } from '../store'
import {
    isSystemBugReportActor,
    REPORTER_NOTIFY_STATUSES,
    type BugReportUpdate
} from './notify'
import { readScreenshot } from './screenshots'

/**
 * Hands this hub's reports to the center hub and copies the center's progress
 * back (design §1.4). Only the forwarding hub talks: the center never needs
 * credentials for it.
 *
 * Every minute: deliver what is still `pending` (a report filed while the
 * center was down waits here), then ask the center about every forwarded
 * report that is not closed and mirror new timeline entries. The reporter is
 * told by this hub, which knows their devices.
 */

export type BugCenterConfig = { url: string; token: string }

/** `DUGONG_BUG_CENTER_URL` + `DUGONG_BUG_CENTER_TOKEN`; both or neither. */
export function readBugCenterConfig(env: NodeJS.ProcessEnv = process.env): BugCenterConfig | null {
    const url = env.DUGONG_BUG_CENTER_URL?.trim().replace(/\/+$/, '')
    const token = env.DUGONG_BUG_CENTER_TOKEN?.trim()
    if (!url && !token) return null
    if (!url || !token) {
        console.warn('[bugReports] DUGONG_BUG_CENTER_URL and DUGONG_BUG_CENTER_TOKEN must both be set; not forwarding')
        return null
    }
    return { url, token }
}

class CenterError extends Error {
    constructor(message: string, readonly status: number) {
        super(message)
    }
}

/** The center refused this report for good (not "busy", not "down"). */
function isRejection(error: unknown): boolean {
    return error instanceof CenterError && error.status >= 400 && error.status < 500 && error.status !== 429
}

const INTERVAL_MS = 60_000
const REQUEST_TIMEOUT_MS = 30_000

export type BugReportForwarderOptions = {
    store: Store
    dataDir: string
    center: BugCenterConfig
    /** A forwarded report moved on the center. */
    onCenterUpdate: (report: StoredBugReport, update: BugReportUpdate) => void
    fetchImpl?: typeof fetch
    intervalMs?: number
}

export class BugReportForwarder {
    private timer: ReturnType<typeof setInterval> | null = null
    private running: Promise<void> | null = null
    private again = false
    private lastError: string | null = null
    private readonly rejected = new Set<string>()

    constructor(private readonly options: BugReportForwarderOptions) {}

    start(): void {
        if (this.timer) return
        this.timer = setInterval(() => this.kick(), this.options.intervalMs ?? INTERVAL_MS)
        this.kick()
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer)
        this.timer = null
    }

    /** Run a round now (a report was just filed); one at a time. */
    kick(): Promise<void> {
        if (this.running) {
            this.again = true
            return this.running
        }
        // Cleared inside the body, in the same tick the loop ends: a kick
        // between the last check and a `.finally` would be lost.
        this.running = (async () => {
            try {
                do {
                    this.again = false
                    await this.round()
                } while (this.again)
            } finally {
                this.running = null
            }
        })()
        return this.running
    }

    private async round(): Promise<void> {
        try {
            await this.deliverPending()
            await this.syncFromCenter()
            if (this.lastError) console.log('[bugReports] Center reachable again')
            this.lastError = null
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            // Once per outage, not once a minute.
            if (message !== this.lastError) console.warn(`[bugReports] Center ${this.options.center.url}: ${message}`)
            this.lastError = message
        }
    }

    private async call<T>(path: string, body: unknown): Promise<T> {
        const fetchImpl = this.options.fetchImpl ?? fetch
        const response = await fetchImpl(`${this.options.center.url}${path}`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${this.options.center.token}`,
                'content-type': 'application/json'
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        })
        if (!response.ok) {
            const detail = await response.text().catch(() => '')
            throw new CenterError(`${path} answered ${response.status} ${detail.slice(0, 200)}`, response.status)
        }
        return await response.json() as T
    }

    /** The reporter's reply, straight to the center (the caller says if it failed). */
    async reply(report: StoredBugReport, text: string, actorName: string | null, eventId: string): Promise<void> {
        if (!report.centerId) throw new Error('report not forwarded yet')
        const request: BugReportIntakeReplyRequest = { id: report.centerId, eventId, text, actorName }
        await this.call<{ ok: boolean }>('/api/bug-reports/intake/reply', request)
    }

    private async deliverPending(): Promise<void> {
        const { store, dataDir } = this.options
        for (const report of store.bugReports.listPendingForward()) {
            if (this.rejected.has(report.id)) continue
            const screenshots: BugReportIntakeRequest['screenshots'] = []
            for (const [index, shot] of report.screenshots.entries()) {
                // A screenshot deleted from disk should not hold the report back.
                const bytes = await readScreenshot(dataDir, report.id, index).catch(() => null)
                if (bytes) screenshots.push({ mimeType: shot.mimeType as BugReportScreenshotType, content: bytes.toString('base64') })
            }
            const request: BugReportIntakeRequest = {
                originId: report.id,
                sourceHub: report.sourceHub,
                reporterName: report.reporterName,
                text: report.text,
                sessionId: report.sessionId,
                createdAt: report.createdAt,
                context: report.context,
                screenshots
            }
            let id: string
            try {
                ({ id } = await this.call<BugReportIntakeResponse>('/api/bug-reports/intake', request))
            } catch (error) {
                if (!isRejection(error)) throw error
                // Retrying will not help; keep it here, visible as pending, and move on.
                this.rejected.add(report.id)
                console.error(`[bugReports] Center refused report ${report.id}:`, error instanceof Error ? error.message : error)
                continue
            }
            store.bugReports.markForwarded(report.id, id)
            console.log(`[bugReports] Report ${report.id} forwarded as ${id}`)
        }
    }

    private async syncFromCenter(): Promise<void> {
        const { store } = this.options
        const open = store.bugReports.listForwardedOpen()
        if (open.length === 0) return
        const byCenterId = new Map(open.map((report) => [report.centerId as string, report]))
        const { reports } = await this.call<BugReportIntakeStatusResponse>('/api/bug-reports/intake/status', {
            ids: [...byCenterId.keys()]
        })
        for (const remote of reports) {
            const local = byCenterId.get(remote.id)
            if (!local) continue
            const added = store.bugReports.mirrorCenter(local.id, remote.status, remote.events)
            const statusChanged = remote.status !== local.status
            if (!statusChanged && added.length === 0) continue
            let lastStatusIndex = -1
            for (let i = added.length - 1; i >= 0; i -= 1) {
                if (added[i]?.kind === 'status') {
                    lastStatusIndex = i
                    break
                }
            }
            const lastStatusEvent = lastStatusIndex >= 0 ? added[lastStatusIndex] : undefined
            // Pair a reporter-notifiable status only with notes added at or after that status change.
            const notesAfterStatus = lastStatusIndex >= 0 ? added.slice(lastStatusIndex) : added
            const lastNoteAfterStatus = [...notesAfterStatus].reverse().find((event) => event.kind === 'note' && event.note)
            // The reporter's own reply comes back too (`kind: 'reply'`); ignore it and system notes when checking admin replies.
            const lastAdminNote = [...added].reverse().find((event) =>
                event.kind === 'note' && event.note && !isSystemBugReportActor(event.actorName)
            )
            const enteredStatus = statusChanged || lastStatusEvent?.status === remote.status
            let update: BugReportUpdate
            if (enteredStatus && REPORTER_NOTIFY_STATUSES.has(remote.status)) {
                const source = lastStatusEvent && !isSystemBugReportActor(lastStatusEvent.actorName) ? 'admin' : 'system'
                update = {
                    status: remote.status,
                    note: lastNoteAfterStatus?.note ?? null,
                    source
                }
            } else if (lastAdminNote) {
                const adminChangedStatus = statusChanged && Boolean(lastStatusEvent && !isSystemBugReportActor(lastStatusEvent.actorName))
                update = {
                    status: adminChangedStatus ? remote.status : undefined,
                    note: lastAdminNote.note,
                    source: 'admin'
                }
            } else {
                const lastNote = [...added].reverse().find((event) => event.kind === 'note' && event.note)?.note ?? null
                update = {
                    status: statusChanged ? remote.status : undefined,
                    note: lastNote,
                    source: 'system'
                }
            }
            const updated = store.bugReports.get(local.id)
            if (updated) {
                this.options.onCenterUpdate(updated, update)
            }
        }
    }
}
