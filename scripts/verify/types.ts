import { z } from 'zod'

export const VerifyModeSchema = z.enum(['dev', 'built'])
export type VerifyMode = z.infer<typeof VerifyModeSchema>

export const ViewportSchema = z.object({
    width: z.number().int().positive(),
    height: z.number().int().positive()
})
export type Viewport = z.infer<typeof ViewportSchema>

export const SeedRecordSchema = z.object({
    preset: z.string(),
    at: z.string(),
    summary: z.record(z.string(), z.unknown())
})
export type SeedRecord = z.infer<typeof SeedRecordSchema>

export const VerifyStateSchema = z.object({
    version: z.literal(1),
    id: z.string(),
    instance: z.string(),
    repoRoot: z.string(),
    stateDir: z.string(),
    evidenceDir: z.string(),
    mode: VerifyModeSchema,
    startedAt: z.number(),
    gitCommit: z.string().nullable(),
    hub: z.object({
        pid: z.number().int().positive(),
        host: z.literal('127.0.0.1'),
        port: z.number().int().positive(),
        url: z.string(),
        homeDir: z.string(),
        dbPath: z.string(),
        logPath: z.string(),
        token: z.string(),
        pilotUsers: z.array(z.string()),
        startedAt: z.number()
    }),
    web: z.object({
        pid: z.number().int().positive().nullable(),
        host: z.literal('127.0.0.1'),
        port: z.number().int().positive(),
        url: z.string(),
        logPath: z.string().nullable()
    }),
    driver: z.object({
        pid: z.number().int().positive(),
        port: z.number().int().positive(),
        url: z.string(),
        secret: z.string(),
        browserPath: z.string().nullable(),
        browserSource: z.string().nullable(),
        logPath: z.string(),
        viewport: ViewportSchema
    }).nullable(),
    seeds: z.array(SeedRecordSchema)
})
export type VerifyState = z.infer<typeof VerifyStateSchema>

export const DoctorCheckStatusSchema = z.enum(['pass', 'warn', 'fail'])
export type DoctorCheckStatus = z.infer<typeof DoctorCheckStatusSchema>

export const DoctorCheckSchema = z.object({
    id: z.string(),
    status: DoctorCheckStatusSchema,
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional()
})
export type DoctorCheck = z.infer<typeof DoctorCheckSchema>

export const DoctorReportSchema = z.object({
    ok: z.boolean(),
    checkedAt: z.string(),
    instance: z.string(),
    mode: VerifyModeSchema.nullable(),
    checks: z.array(DoctorCheckSchema)
})
export type DoctorReport = z.infer<typeof DoctorReportSchema>

export const StepRecordSchema = z.object({
    at: z.string(),
    action: z.string(),
    ok: z.boolean(),
    durationMs: z.number(),
    url: z.string().nullable(),
    details: z.record(z.string(), z.unknown()).optional(),
    error: z.string().optional()
})
export type StepRecord = z.infer<typeof StepRecordSchema>

export const ScreenshotRecordSchema = z.object({
    name: z.string(),
    path: z.string(),
    url: z.string(),
    fullPage: z.boolean(),
    selector: z.string().nullable(),
    at: z.string(),
    bytes: z.number().int().nonnegative(),
    sha256: z.string()
})
export type ScreenshotRecord = z.infer<typeof ScreenshotRecordSchema>

export const AssertionCheckSchema = z.object({
    kind: z.string(),
    expected: z.unknown(),
    actual: z.unknown(),
    passed: z.boolean(),
    message: z.string().optional()
})
export type AssertionCheck = z.infer<typeof AssertionCheckSchema>

export const AssertionRecordSchema = z.object({
    id: z.string(),
    at: z.string(),
    url: z.string(),
    passed: z.boolean(),
    checks: z.array(AssertionCheckSchema)
})
export type AssertionRecord = z.infer<typeof AssertionRecordSchema>

export const NetworkLogEntrySchema = z.object({
    at: z.string(),
    method: z.string(),
    url: z.string(),
    resourceType: z.string(),
    status: z.number().int().nullable(),
    ok: z.boolean(),
    durationMs: z.number().nullable(),
    failure: z.string().nullable()
})
export type NetworkLogEntry = z.infer<typeof NetworkLogEntrySchema>

export const ConsoleLogEntrySchema = z.object({
    at: z.string(),
    kind: z.enum(['console', 'pageerror']),
    level: z.string(),
    text: z.string(),
    location: z.string().nullable()
})
export type ConsoleLogEntry = z.infer<typeof ConsoleLogEntrySchema>

export const EvidenceManifestSchema = z.object({
    version: z.literal(1),
    generatedAt: z.string(),
    instance: z.string(),
    gitCommit: z.string().nullable(),
    mode: VerifyModeSchema,
    hubUrl: z.string(),
    webUrl: z.string(),
    seeds: z.array(SeedRecordSchema),
    doctor: DoctorReportSchema.nullable(),
    steps: z.array(StepRecordSchema),
    screenshots: z.array(ScreenshotRecordSchema),
    assertions: z.array(AssertionRecordSchema),
    network: z.object({
        total: z.number().int().nonnegative(),
        failedCount: z.number().int().nonnegative(),
        errorStatusCount: z.number().int().nonnegative(),
        logPath: z.string(),
        failures: z.array(NetworkLogEntrySchema)
    }),
    console: z.object({
        total: z.number().int().nonnegative(),
        errorCount: z.number().int().nonnegative(),
        warnCount: z.number().int().nonnegative(),
        pageErrorCount: z.number().int().nonnegative(),
        logPath: z.string(),
        errors: z.array(ConsoleLogEntrySchema)
    }),
    summary: z.object({
        ok: z.boolean(),
        screenshotCount: z.number().int().nonnegative(),
        assertionPassed: z.number().int().nonnegative(),
        assertionFailed: z.number().int().nonnegative(),
        networkFailed: z.number().int().nonnegative(),
        networkErrorStatus: z.number().int().nonnegative(),
        consoleErrors: z.number().int().nonnegative(),
        pageErrors: z.number().int().nonnegative()
    })
})
export type EvidenceManifest = z.infer<typeof EvidenceManifestSchema>
