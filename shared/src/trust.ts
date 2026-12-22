import { z } from 'zod'
import { CorrectionTargetSchema } from './correction'

/**
 * dugong 2.0 F12 trust metrics & F7 lesson ledger contract (`docs/dugong-2.0/factory-gap-analysis.md` §2 F7/F12).
 *
 * Computed on demand from `tasks`, `task_runs`, `task_handoffs`,
 * `task_auto_reviews`, `task_feedback`, `messages`, and `task_corrections` (v46).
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

export const TRUST_CORRECTION_STATUSES = ['saved', 'merged', 'pr_open', 'done', 'in_progress', 'failed', 'open'] as const
export type TrustCorrectionStatus = typeof TRUST_CORRECTION_STATUSES[number]
export const TrustCorrectionStatusSchema = z.enum(TRUST_CORRECTION_STATUSES)

export const TrustCorrectionLedgerEntrySchema = z.object({
    id: z.string(),
    target: CorrectionTargetSchema,
    title: z.string(),
    description: z.string(),
    targetLabel: z.string().nullable(),
    workdir: z.string().nullable(),
    repoName: z.string().nullable(),
    createdTaskId: z.string().nullable(),
    createdTaskSessionId: z.string().nullable(),
    pullRequestUrl: z.string().nullable().optional(),
    pullRequestNumber: z.number().int().positive().nullable().optional(),
    lastError: z.string().nullable().optional(),
    status: TrustCorrectionStatusSchema,
    createdAt: z.number().int().nonnegative()
})
export type TrustCorrectionLedgerEntry = z.infer<typeof TrustCorrectionLedgerEntrySchema>

export const TrustCorrectionsSummarySchema = z.object({
    total: z.number().int().nonnegative(),
    byTarget: z.object({
        lint: z.number().int().nonnegative(),
        rule: z.number().int().nonnegative(),
        skill: z.number().int().nonnegative(),
        memory: z.number().int().nonnegative()
    }),
    /** Share of corrections landed in repo rules/skills/lint (`(total - memory) / total`), null when total === 0. */
    repoLevelRate: z.number().min(0).max(1).nullable(),
    /** Repo-level learning cards whose PR merged or reached done. */
    landedTasks: z.number().int().nonnegative(),
    recent: z.array(TrustCorrectionLedgerEntrySchema)
})
export type TrustCorrectionsSummary = z.infer<typeof TrustCorrectionsSummarySchema>

export const TrustSummaryResponseSchema = z.object({
    window: TrustWindowSchema,
    since: z.number().int().nonnegative().nullable(),
    generatedAt: z.number().int().nonnegative(),
    overview: TrustOverviewSchema,
    handoffs: TrustHandoffsSummarySchema,
    autoReviews: TrustAutoReviewsSummarySchema,
    automation: TrustAutomationSummarySchema,
    interventions: TrustInterventionsSummarySchema,
    byRepo: z.array(TrustRepoSummarySchema),
    corrections: TrustCorrectionsSummarySchema
})
export type TrustSummaryResponse = z.infer<typeof TrustSummaryResponseSchema>
