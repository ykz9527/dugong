import { z } from 'zod'
import type { DeployRun } from './deploy'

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
    /** Triage asked the reporter one question; their reply re-runs triage. */
    'needs_info',
    /** Waiting on an admin: triage failed, a feature request, or a fix gave up. */
    'needs_human',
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
export type BugReportScreenshotType = typeof BUG_REPORT_SCREENSHOT_TYPES[number]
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

/**
 * Triage (design §2): what a tool-less model made of a report. `dugong_bug`
 * goes on to be fixed; the others get a reply and stop.
 */
export const BUG_REPORT_CLASSIFICATIONS = [
    'dugong_bug',
    'model_refusal',
    'upstream_outage',
    'quota',
    'config_or_usage',
    'feature_request',
    'unclear'
] as const
export const BugReportClassificationSchema = z.enum(BUG_REPORT_CLASSIFICATIONS)
export type BugReportClassification = z.infer<typeof BugReportClassificationSchema>

export const BUG_REPORT_SEVERITIES = ['S1', 'S2', 'S3'] as const
export const BugReportSeveritySchema = z.enum(BUG_REPORT_SEVERITIES)
export type BugReportSeverity = z.infer<typeof BugReportSeveritySchema>

export type BugReportTriage = {
    classification: BugReportClassification | null
    severity: BugReportSeverity | null
    /** One line for admins and the fix card. */
    summary: string | null
    /** Known-issue entry it matched, if any. */
    knownIssue: string | null
    /** Report this one duplicates. */
    duplicateOf: string | null
    /** How it was decided: same error signature, the model, or an admin. */
    by: 'signature' | 'model' | 'admin' | null
    at: number
    /** Set when triage could not run or gave nothing usable. */
    error: string | null
}

/** An admin correcting triage, or asking for it to run again. */
export const UpdateBugReportTriageRequestSchema = z.object({
    workspaceUserId: z.string().min(1).nullable().optional(),
    classification: BugReportClassificationSchema.optional(),
    severity: BugReportSeveritySchema.optional(),
    retriage: z.boolean().optional()
}).refine((body) => body.classification !== undefined || body.severity !== undefined || body.retriage === true, {
    message: 'classification, severity or retriage is required'
})
export type UpdateBugReportTriageRequest = z.infer<typeof UpdateBugReportTriageRequestSchema>

/** The reporter answering triage's question (or adding something). */
export const ReplyBugReportRequestSchema = z.object({
    workspaceUserId: z.string().min(1).nullable().optional(),
    text: z.string().trim().min(1).max(BUG_REPORT_MAX_TEXT)
})
export type ReplyBugReportRequest = z.infer<typeof ReplyBugReportRequestSchema>

/** An admin moving a report along, or leaving a note on it. */
export const AddBugReportEventRequestSchema = z.object({
    workspaceUserId: z.string().min(1).nullable().optional(),
    status: BugReportStatusSchema.optional(),
    note: z.string().trim().min(1).max(BUG_REPORT_MAX_TEXT).optional()
}).refine((body) => body.status !== undefined || body.note !== undefined, { message: 'status or note is required' })
export type AddBugReportEventRequest = z.infer<typeof AddBugReportEventRequestSchema>

/** An admin accepting a report and immediately launching a task card for it. */
export const StartBugReportTaskRequestSchema = z.object({
    workspaceUserId: z.string().min(1).nullable().optional()
})
export type StartBugReportTaskRequest = z.infer<typeof StartBugReportTaskRequestSchema>

/** An admin triggering one-click merge + check + auto-deploy for a report's PR. */
export const DeployBugReportRequestSchema = z.object({
    workspaceUserId: z.string().min(1).nullable().optional(),
    /** Admin override: proceed through policy/size/reproduce warnings and deploy automatically. */
    force: z.boolean().optional()
})
export type DeployBugReportRequest = z.infer<typeof DeployBugReportRequestSchema>

export type BugReportPullState = 'open' | 'merged' | 'closed'

export type BugReportEvent = {
    id: string
    at: number
    /** `reply`: the reporter wrote back. */
    kind: 'created' | 'status' | 'note' | 'reply'
    status: BugReportStatus | null
    note: string | null
    actorName: string | null
}

/**
 * A hub with `DUGONG_BUG_CENTER_URL` set keeps each report and hands a copy to
 * the center hub, where triage and fixes happen. `pending`: not delivered yet
 * (retried every minute); `sent`: the center has it and owns its status.
 * `null`: this hub handles the report itself.
 */
export type BugReportForwarding = 'pending' | 'sent'

export type BugReportSummary = {
    id: string
    namespace: string
    sourceHub: string
    forwarding: BugReportForwarding | null
    reporterId: string | null
    reporterName: string | null
    text: string
    status: BugReportStatus
    sessionId: string | null
    taskId: string | null
    screenshotCount: number
    createdAt: number
    updatedAt: number
    /** Admin-only triage classification; omitted for non-admins. */
    triageClassification?: BugReportClassification | null
    /** Admin-only triage severity; omitted for non-admins. */
    triageSeverity?: BugReportSeverity | null
    /** Admin-only one-line triage summary; omitted for non-admins. */
    triageSummary?: string | null
    /** Admin-only triage failure message; omitted for non-admins. */
    triageError?: string | null
    /** Admin-only fix card PR URL; omitted for non-admins. */
    fixPullRequestUrl?: string | null
    /** Admin-only fix card PR state; omitted for non-admins. */
    fixPullRequestState?: BugReportPullState | null
}

export type BugReport = BugReportSummary & {
    events: BugReportEvent[]
    /** Client and hub context; only sent to admins. */
    context: unknown | null
    /** Only sent to admins. */
    triage: BugReportTriage | null
    /** The fix card and its pull request. Only sent to admins. */
    fix: {
        taskId: string
        sessionId: string | null
        pullRequestUrl: string | null
        pullRequestState?: BugReportPullState | null
    } | null
}

export type BugReportListResponse = {
    reports: BugReportSummary[]
    isAdmin: boolean
}

export type BugReportResponse = {
    report: BugReport
}

export type DeployBugReportResponse = {
    report: BugReport
    run?: DeployRun | null
    alreadyLive?: boolean
}

/**
 * Hub to hub: a forwarding hub delivers a report to the center. Authenticated
 * by `DUGONG_BUG_INTAKE_TOKEN`, not by a user. `originId` is the report's id on
 * the forwarding hub; delivering the same one twice is a no-op.
 */
export const BugReportIntakeRequestSchema = z.object({
    originId: z.string().min(1).max(100),
    sourceHub: z.string().min(1).max(200),
    reporterName: z.string().max(200).nullable(),
    text: z.string().trim().min(1).max(BUG_REPORT_MAX_TEXT),
    sessionId: z.string().max(100).nullable(),
    createdAt: z.number(),
    context: z.unknown(),
    screenshots: z.array(CreateBugReportScreenshotSchema).max(BUG_REPORT_MAX_SCREENSHOTS)
})
export type BugReportIntakeRequest = z.infer<typeof BugReportIntakeRequestSchema>

export type BugReportIntakeResponse = { id: string }

/** Hub to hub: the reporter's reply, passed on to the center (center id). */
export const BugReportIntakeReplyRequestSchema = z.object({
    id: z.string().min(1).max(100),
    /** The event id the forwarding hub gave the reply, so the mirror does not repeat it. */
    eventId: z.string().min(1).max(100),
    text: z.string().trim().min(1).max(BUG_REPORT_MAX_TEXT),
    actorName: z.string().max(200).nullable()
})
export type BugReportIntakeReplyRequest = z.infer<typeof BugReportIntakeReplyRequestSchema>

/** The forwarding hub asking where its reports stand (center ids). */
export const BugReportIntakeStatusRequestSchema = z.object({
    ids: z.array(z.string().min(1).max(100)).max(200)
})
export type BugReportIntakeStatusRequest = z.infer<typeof BugReportIntakeStatusRequestSchema>

export type BugReportIntakeStatusResponse = {
    reports: Array<{ id: string; status: BugReportStatus; events: BugReportEvent[] }>
}

/**
 * A fix card reporting on its report (design §3.2), through the
 * `bug_report_progress` tool. The hub finds the report from the session.
 */
export const BUGFIX_PROGRESS_STAGES = ['reproduced', 'cannot_reproduce', 'fixed', 'needs_human'] as const
export const BugfixProgressStageSchema = z.enum(BUGFIX_PROGRESS_STAGES)
export type BugfixProgressStage = z.infer<typeof BugfixProgressStageSchema>

export const BugfixProgressRequestSchema = z.object({
    sessionId: z.string().min(1),
    stage: BugfixProgressStageSchema,
    evidence: z.string().min(1).max(4000),
    question: z.string().max(200).optional(),
    prTitle: z.string().max(120).optional()
})
export type BugfixProgressRequest = z.infer<typeof BugfixProgressRequestSchema>
