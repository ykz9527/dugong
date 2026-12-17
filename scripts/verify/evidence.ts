import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { isActionableNetworkFailure } from './isolation'
import { evidencePaths, readJsonl } from './state'
import {
    AssertionRecordSchema,
    ConsoleLogEntrySchema,
    DoctorReportSchema,
    EvidenceManifestSchema,
    NetworkLogEntrySchema,
    ScreenshotRecordSchema,
    StepRecordSchema,
    type DoctorReport,
    type EvidenceManifest,
    type VerifyState
} from './types'

function readLatestDoctorReport(doctorPath: string): DoctorReport | null {
    if (!existsSync(doctorPath)) return null
    try {
        const parsed = DoctorReportSchema.safeParse(JSON.parse(readFileSync(doctorPath, 'utf8')))
        return parsed.success ? parsed.data : null
    } catch {
        return null
    }
}

export function buildEvidenceManifest(state: VerifyState, options?: {
    doctorReport?: DoctorReport | null
}): EvidenceManifest {
    const paths = evidencePaths(state.evidenceDir)
    const steps = readJsonl(paths.steps, StepRecordSchema)
    const screenshots = readJsonl(paths.screenshotsIndex, ScreenshotRecordSchema)
    const assertions = readJsonl(paths.assertions, AssertionRecordSchema)
    const networkEntries = readJsonl(paths.network, NetworkLogEntrySchema)
    const consoleEntries = readJsonl(paths.console, ConsoleLogEntrySchema)
    const doctor = options?.doctorReport !== undefined
        ? options.doctorReport
        : readLatestDoctorReport(paths.doctor)

    const networkFailures = networkEntries.filter(
        (entry) => isActionableNetworkFailure(entry) || (entry.status !== null && entry.status >= 400)
    )
    const actionableTransportFailures = networkEntries.filter(isActionableNetworkFailure)
    const errorStatusEntries = networkEntries.filter((entry) => entry.status !== null && entry.status >= 400)

    const consoleErrors = consoleEntries.filter((entry) => entry.kind === 'console' && entry.level === 'error')
    const consoleWarns = consoleEntries.filter((entry) => entry.kind === 'console' && entry.level === 'warning')
    const pageErrors = consoleEntries.filter((entry) => entry.kind === 'pageerror')
    const combinedConsoleErrors = consoleEntries.filter(
        (entry) => entry.kind === 'pageerror' || entry.level === 'error'
    )

    let assertionPassed = 0
    let assertionFailed = 0
    for (const assertion of assertions) {
        for (const check of assertion.checks) {
            if (check.passed) assertionPassed += 1
            else assertionFailed += 1
        }
    }

    const ok = assertionFailed === 0 && pageErrors.length === 0 && (doctor ? doctor.ok : true)

    return EvidenceManifestSchema.parse({
        version: 1,
        generatedAt: new Date().toISOString(),
        instance: state.instance,
        gitCommit: state.gitCommit,
        mode: state.mode,
        hubUrl: state.hub.url,
        webUrl: state.web.url,
        seeds: state.seeds,
        doctor,
        steps,
        screenshots,
        assertions,
        network: {
            total: networkEntries.length,
            failedCount: actionableTransportFailures.length,
            errorStatusCount: errorStatusEntries.length,
            logPath: paths.network,
            failures: networkFailures.slice(-100)
        },
        console: {
            total: consoleEntries.length,
            errorCount: consoleErrors.length,
            warnCount: consoleWarns.length,
            pageErrorCount: pageErrors.length,
            logPath: paths.console,
            errors: combinedConsoleErrors.slice(-100)
        },
        summary: {
            ok,
            screenshotCount: screenshots.length,
            assertionPassed,
            assertionFailed,
            networkFailed: actionableTransportFailures.length,
            networkErrorStatus: errorStatusEntries.length,
            consoleErrors: consoleErrors.length,
            pageErrors: pageErrors.length
        }
    })
}

export function writeEvidenceManifest(
    state: VerifyState,
    options?: { outPath?: string; doctorReport?: DoctorReport | null }
): { path: string; manifest: EvidenceManifest } {
    const manifest = buildEvidenceManifest(state, { doctorReport: options?.doctorReport })
    const outPath = options?.outPath
        ? resolve(options.outPath)
        : evidencePaths(state.evidenceDir).manifest
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    return { path: outPath, manifest }
}
