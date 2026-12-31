import { z } from 'zod'
import { TaskSchema, TaskSpawnConfigSchema } from './task'

/**
 * dugong 2.0 F11 Weekly Gardener contract (`docs/dugong-2.0/factory-gap-analysis.md` §2 F11).
 *
 * Periodic and on-demand repository hygiene scans covering deterministic
 * `ast-grep` rules, markdown link / feature-map drift, reclaimable finished
 * worktrees, repo-scoped feedback memories ready for promotion, and stale
 * review/blocked cards — with week-over-week delta tracking and 1-click
 * backlog cleanup card creation.
 */

export const GARDENER_CADENCE_OPTIONS = [1, 7, 14] as const
export const GARDENER_DEFAULT_CADENCE_DAYS = 7

export const GARDENER_CHECK_KINDS = ['ast_grep', 'docs', 'worktrees', 'lessons', 'stale_tasks', 'gui_regression', 'test_hygiene'] as const
export type GardenerCheckKind = typeof GARDENER_CHECK_KINDS[number]
export const GardenerCheckKindSchema = z.enum(GARDENER_CHECK_KINDS)

export const GARDENER_CHECK_STATUSES = ['clean', 'issues', 'skipped', 'error'] as const
export type GardenerCheckStatus = typeof GARDENER_CHECK_STATUSES[number]
export const GardenerCheckStatusSchema = z.enum(GARDENER_CHECK_STATUSES)

export const GARDENER_SEVERITIES = ['error', 'warning', 'info'] as const
export type GardenerSeverity = typeof GARDENER_SEVERITIES[number]
export const GardenerSeveritySchema = z.enum(GARDENER_SEVERITIES)

export const GARDENER_TRENDS = ['new', 'persisting'] as const
export type GardenerTrend = typeof GARDENER_TRENDS[number]
export const GardenerTrendSchema = z.enum(GARDENER_TRENDS)

export const GardenerFindingScreenshotSchema = z.object({
    label: z.string(),
    path: z.string()
})
export type GardenerFindingScreenshot = z.infer<typeof GardenerFindingScreenshotSchema>

export const GardenerFindingSchema = z.object({
    key: z.string().min(1),
    check: GardenerCheckKindSchema,
    severity: GardenerSeveritySchema,
    trend: GardenerTrendSchema,
    title: z.string(),
    detail: z.string(),
    count: z.number().int().nonnegative(),
    samples: z.array(z.string()).default([]),
    screenshots: z.array(GardenerFindingScreenshotSchema).default([]),
    spawnedTaskId: z.string().nullable().default(null),
    spawnedSessionId: z.string().nullable().default(null)
})
export type GardenerFinding = z.infer<typeof GardenerFindingSchema>

export const GardenerCheckSummarySchema = z.object({
    check: GardenerCheckKindSchema,
    status: GardenerCheckStatusSchema,
    count: z.number().int().nonnegative(),
    detail: z.string().nullable().default(null)
})
export type GardenerCheckSummary = z.infer<typeof GardenerCheckSummarySchema>

export const GardenerReportSchema = z.object({
    id: z.string(),
    configId: z.string(),
    workdir: z.string(),
    status: z.enum(['ok', 'error']),
    summary: z.string(),
    totalFindings: z.number().int().nonnegative(),
    newFindings: z.number().int().nonnegative(),
    resolvedFindings: z.number().int().nonnegative(),
    checks: z.array(GardenerCheckSummarySchema),
    findings: z.array(GardenerFindingSchema),
    createdAt: z.number().int().nonnegative()
})
export type GardenerReport = z.infer<typeof GardenerReportSchema>

export const GardenerConfigSchema = z.object({
    id: z.string(),
    namespace: z.string(),
    workspaceUserId: z.string(),
    name: z.string(),
    workdir: z.string(),
    machineId: z.string().nullable(),
    spawn: TaskSpawnConfigSchema,
    enabled: z.boolean(),
    cadenceDays: z.number().int().min(1).max(30),
    autoCreateCards: z.boolean(),
    lastRunAt: z.number().int().nonnegative().nullable(),
    lastError: z.string().nullable(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative()
})
export type GardenerConfig = z.infer<typeof GardenerConfigSchema>

export const GardenerCreateConfigRequestSchema = z.object({
    workspaceUserId: z.string().min(1),
    name: z.string().trim().max(120).optional(),
    workdir: z.string().trim().min(1).max(1000),
    machineId: z.string().trim().min(1).nullable().optional(),
    spawn: TaskSpawnConfigSchema.optional(),
    enabled: z.boolean().optional(),
    cadenceDays: z.number().int().min(1).max(30).optional(),
    autoCreateCards: z.boolean().optional()
})
export type GardenerCreateConfigRequest = z.infer<typeof GardenerCreateConfigRequestSchema>

export const GardenerUpdateConfigRequestSchema = z.object({
    name: z.string().trim().min(1).max(120).optional(),
    machineId: z.string().trim().min(1).nullable().optional(),
    spawn: TaskSpawnConfigSchema.optional(),
    enabled: z.boolean().optional(),
    cadenceDays: z.number().int().min(1).max(30).optional(),
    autoCreateCards: z.boolean().optional()
})
export type GardenerUpdateConfigRequest = z.infer<typeof GardenerUpdateConfigRequestSchema>

export const GardenerSpawnCardRequestSchema = z.object({
    /** When set, opens a focused cleanup card for this single finding; when omitted, bundles all unspawned findings. */
    findingKey: z.string().trim().min(1).nullable().optional()
})
export type GardenerSpawnCardRequest = z.infer<typeof GardenerSpawnCardRequestSchema>

export const GardenerListResponseSchema = z.object({
    configs: z.array(GardenerConfigSchema),
    reports: z.array(GardenerReportSchema)
})
export type GardenerListResponse = z.infer<typeof GardenerListResponseSchema>

export const GardenerRunResponseSchema = z.object({
    config: GardenerConfigSchema,
    report: GardenerReportSchema,
    autoSpawnedTaskId: z.string().nullable()
})
export type GardenerRunResponse = z.infer<typeof GardenerRunResponseSchema>

export const GardenerSpawnCardResponseSchema = z.object({
    task: TaskSchema,
    report: GardenerReportSchema
})
export type GardenerSpawnCardResponse = z.infer<typeof GardenerSpawnCardResponseSchema>

export function defaultGardenerName(workdir: string): string {
    const parts = workdir.trim().replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean)
    return parts[parts.length - 1] || workdir.trim() || 'repo'
}
