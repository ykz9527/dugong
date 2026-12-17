import { z } from 'zod'

/**
 * dugong 2.0 F12 trust metrics contract (`docs/dugong-2.0/factory-gap-analysis.md` §2 F12).
 *
 * Computed on demand from existing tables (`tasks`, `task_runs`, `task_handoffs`,
 * `task_auto_reviews`, `task_feedback`, `messages`) with zero schema changes.
 * Pilot-only: the hub serves these metrics only for workspace users inside
 * `DUGONG_PILOT_USERS`.
 */

export const TRUST_WINDOWS = ['7d', '30d', 'all'] as const
export type TrustWindow = typeof TRUST_WINDOWS[number]
export const TrustWindowSchema = z.enum(TRUST_WINDOWS)

export const TrustOverviewSchema = z.object({
    tasksTotal: z.number().int().nonnegative(),
    tasksDone: z.number().int().nonnegative(),
    tasksWithPr: z.number().int().nonnegative(),
    prsMerged: z.number().int().nonnegative()
})
export type TrustOverview = z.infer<typeof TrustOverviewSchema>

export const TrustHandoffsSummarySchema = z.object({
    total: z.number().int().nonnegative(),
    withEvidence: z.number().int().nonnegative(),
    accepted: z.number().int().nonnegative(),
    merged: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    /** `(accepted + merged) / (accepted + merged + rejected)`, null when no decided handoffs. */
    acceptanceRate: z.number().min(0).max(1).nullable(),
    /** `withEvidence / total`, null when no handoffs in window. */
    evidenceRate: z.number().min(0).max(1).nullable()
})
export type TrustHandoffsSummary = z.infer<typeof TrustHandoffsSummarySchema>

export const TrustAutoReviewsSummarySchema = z.object({
    total: z.number().int().nonnegative(),
    ok: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    /** Completed reviews with zero major findings. */
    clean: z.number().int().nonnegative(),
    /** Completed reviews with at least one major finding. */
    withMajor: z.number().int().nonnegative(),
    /** `clean / ok`, null when no completed reviews in window. */
    cleanRate: z.number().min(0).max(1).nullable(),
    majorFindings: z.number().int().nonnegative(),
    minorFindings: z.number().int().nonnegative(),
    /** Findings emitted by deterministic `ast-grep` rules. */
    ruleFindings: z.number().int().nonnegative()
})
export type TrustAutoReviewsSummary = z.infer<typeof TrustAutoReviewsSummarySchema>

export const TrustAutomationSummarySchema = z.object({
    /** Total automated rework rounds sent to agents (`ci + conflict + review + autoreview`). */
    reworkTotal: z.number().int().nonnegative(),
    ci: z.number().int().nonnegative(),
    conflict: z.number().int().nonnegative(),
    review: z.number().int().nonnegative(),
    autoreview: z.number().int().nonnegative(),
    /** Distinct tasks that hit an automatic rework limit (`ci-limit` or `autoreview-limit`). */
    escalatedTasks: z.number().int().nonnegative()
})
export type TrustAutomationSummary = z.infer<typeof TrustAutomationSummarySchema>

export const TrustInterventionsSummarySchema = z.object({
    /** Non-scheduled tasks in window that have at least one human turn recorded. */
    tasksMeasured: z.number().int().nonnegative(),
    /** Human follow-up messages after the opening prompt on each non-scheduled session. */
    totalHumanFollowups: z.number().int().nonnegative(),
    avgPerTask: z.number().nonnegative().nullable(),
    medianPerTask: z.number().nonnegative().nullable()
})
export type TrustInterventionsSummary = z.infer<typeof TrustInterventionsSummarySchema>

export const TrustRepoSummarySchema = z.object({
    /** Normalized repository directory path (`assistantRepoKey(task.workdir)`). */
    workdir: z.string(),
    /** Short human-readable repository name (disambiguated when basenames collide). */
    name: z.string(),
    tasksTotal: z.number().int().nonnegative(),
    prsMerged: z.number().int().nonnegative(),
    handoffsTotal: z.number().int().nonnegative(),
    acceptanceRate: z.number().min(0).max(1).nullable(),
    evidenceRate: z.number().min(0).max(1).nullable(),
    autoReviewCleanRate: z.number().min(0).max(1).nullable(),
    reworkTotal: z.number().int().nonnegative(),
    medianInterventions: z.number().nonnegative().nullable()
})
export type TrustRepoSummary = z.infer<typeof TrustRepoSummarySchema>

export const TrustSummaryResponseSchema = z.object({
    window: TrustWindowSchema,
    since: z.number().int().nonnegative().nullable(),
    generatedAt: z.number().int().nonnegative(),
    overview: TrustOverviewSchema,
    handoffs: TrustHandoffsSummarySchema,
    autoReviews: TrustAutoReviewsSummarySchema,
    automation: TrustAutomationSummarySchema,
    interventions: TrustInterventionsSummarySchema,
    byRepo: z.array(TrustRepoSummarySchema)
})
export type TrustSummaryResponse = z.infer<typeof TrustSummaryResponseSchema>
