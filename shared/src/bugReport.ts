import { z } from 'zod'

/**
 * Bug reports filed from the web app.
 *
 * Step 1 of `docs/dugong-2.0/bug-report-autofix-design.md`: a person writes one
 * line (plus screenshots), the app and the hub attach everything a fixer would
 * otherwise have to ask for, and admins can see and track every report. Triage,
 * fix cards and deploys come in later steps and move the same status field.
 */

export const BUG_REPORT_STATUSES = [
    'received',
    'triaging',
    'not_ours',
    'duplicate',
    'queued',
    'reproducing',
    'cannot_reproduce',
    'fixing',
    'awaiting_deploy',
    'deployed',
    'closed'
] as const
export const BugReportStatusSchema = z.enum(BUG_REPORT_STATUSES)
export type BugReportStatus = z.infer<typeof BugReportStatusSchema>

export const BUG_REPORT_MAX_TEXT = 4000
export const BUG_REPORT_MAX_SCREENSHOTS = 3
export const BUG_REPORT_MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024
export const BUG_REPORT_SCREENSHOT_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
export const BUG_REPORT_MAX_CLIENT_ERRORS = 50

/** One entry of the web app's error ring buffer. */
export const BugReportClientEventSchema = z.object({
    at: z.number(),
    kind: z.enum(['error', 'rejection', 'fetch', 'sse']),
    message: z.string().max(2000),
    detail: z.string().max(4000).optional()
})
export type BugReportClientEvent = z.infer<typeof BugReportClientEventSchema>

/** What the browser knows when the report is filed. */
export const BugReportClientContextSchema = z.object({
    route: z.string().max(2000),
    webVersion: z.string().max(100),
    userAgent: z.string().max(1000),
    language: z.string().max(50),
    viewport: z.object({ width: z.number(), height: z.number() }),
    standalone: z.boolean(),
    online: z.boolean(),
    events: z.array(BugReportClientEventSchema).max(BUG_REPORT_MAX_CLIENT_ERRORS)
})
export type BugReportClientContext = z.infer<typeof BugReportClientContextSchema>

export const CreateBugReportScreenshotSchema = z.object({
    mimeType: z.enum(BUG_REPORT_SCREENSHOT_TYPES),
    /** Base64, like scratchlist uploads. */
    content: z.string().min(1)
})

export const CreateBugReportRequestSchema = z.object({
    text: z.string().trim().min(1).max(BUG_REPORT_MAX_TEXT),
    workspaceUserId: z.string().min(1).nullable().optional(),
    sessionId: z.string().min(1).optional(),
    /** Off by default: only the shape of recent messages is attached. */
    includeMessageBodies: z.boolean().optional(),
    client: BugReportClientContextSchema,
    screenshots: z.array(CreateBugReportScreenshotSchema).max(BUG_REPORT_MAX_SCREENSHOTS).optional()
})
export type CreateBugReportRequest = z.infer<typeof CreateBugReportRequestSchema>

/** An admin moving a report along, or leaving a note on it. */
export const AddBugReportEventRequestSchema = z.object({
    workspaceUserId: z.string().min(1).nullable().optional(),
    status: BugReportStatusSchema.optional(),
    note: z.string().trim().min(1).max(BUG_REPORT_MAX_TEXT).optional()
}).refine((body) => body.status !== undefined || body.note !== undefined, { message: 'status or note is required' })
export type AddBugReportEventRequest = z.infer<typeof AddBugReportEventRequestSchema>

export type BugReportEvent = {
    id: string
    at: number
    kind: 'created' | 'status' | 'note'
    status: BugReportStatus | null
    note: string | null
    actorName: string | null
}

export type BugReportSummary = {
    id: string
    namespace: string
    sourceHub: string
    reporterId: string | null
    reporterName: string | null
    text: string
    status: BugReportStatus
    sessionId: string | null
    taskId: string | null
    screenshotCount: number
    createdAt: number
    updatedAt: number
}

export type BugReport = BugReportSummary & {
    events: BugReportEvent[]
    /** Client and hub context; only sent to admins. */
    context: unknown | null
}

export type BugReportListResponse = {
    reports: BugReportSummary[]
    isAdmin: boolean
}

export type BugReportResponse = {
    report: BugReport
}
