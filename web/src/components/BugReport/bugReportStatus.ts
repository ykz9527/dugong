import type { BugReportStatus, BugReportSummary, DeployRun, DeployRunStatus } from '@hapi/protocol'

export type BugReportPerspective = 'admin' | 'reporter'

export type BugReportTone = {
    dot: string
    text: string
    isHot: boolean
    isLive: boolean
    isSettled: boolean
}

const HOT: BugReportTone = {
    dot: 'bg-[var(--app-accent)]',
    text: 'text-[var(--app-accent)]',
    isHot: true,
    isLive: false,
    isSettled: false
}

const LIVE: BugReportTone = {
    dot: 'bg-[var(--app-fg)] animate-pulse',
    text: 'text-[var(--app-hint)]',
    isHot: false,
    isLive: true,
    isSettled: false
}

const READY: BugReportTone = {
    dot: 'bg-[var(--app-fg)]',
    text: 'text-[var(--app-hint)]',
    isHot: false,
    isLive: false,
    isSettled: false
}

const QUIET: BugReportTone = {
    dot: 'bg-[var(--p-grey-3)]',
    text: 'text-[var(--app-hint)]',
    isHot: false,
    isLive: false,
    isSettled: true
}

export const BUG_REPORT_SETTLED_STATUSES: ReadonlySet<BugReportStatus> = new Set([
    'deployed',
    'closed',
    'not_ours',
    'duplicate'
])

export const BUG_REPORT_ADMIN_ATTENTION_STATUSES: ReadonlySet<BugReportStatus> = new Set([
    'needs_human',
    'awaiting_deploy'
])

export const BUG_REPORT_REPORTER_ATTENTION_STATUSES: ReadonlySet<BugReportStatus> = new Set([
    'needs_info',
    'cannot_reproduce'
])

export const BUG_REPORT_IN_PROGRESS_STATUSES: ReadonlySet<BugReportStatus> = new Set([
    'received',
    'triaging',
    'queued',
    'reproducing',
    'fixing'
])

export const BUG_REPORT_LIVE_STATUSES: ReadonlySet<BugReportStatus> = new Set([
    'triaging',
    'reproducing',
    'fixing'
])

export const DEPLOY_ATTENTION_STATUSES: ReadonlySet<DeployRunStatus> = new Set([
    'ready',
    'failed',
    'rolled_back'
])

export const DEPLOY_IN_PROGRESS_STATUSES: ReadonlySet<DeployRunStatus> = new Set([
    'checking',
    'deploying',
    'watching'
])

export function isBugReportSettled(status: BugReportStatus): boolean {
    return BUG_REPORT_SETTLED_STATUSES.has(status)
}

export function isBugReportAdminAttention(status: BugReportStatus): boolean {
    return BUG_REPORT_ADMIN_ATTENTION_STATUSES.has(status)
}

export function isBugReportReporterAttention(status: BugReportStatus): boolean {
    return BUG_REPORT_REPORTER_ATTENTION_STATUSES.has(status)
}

export function isBugReportInProgress(status: BugReportStatus): boolean {
    return BUG_REPORT_IN_PROGRESS_STATUSES.has(status)
}

/**
 * Three tones of DESIGN.md §2.3, tailored to who needs to act:
 * - For a reporter, red means their reply is needed (`needs_info`, `cannot_reproduce`).
 * - For an admin, red means admin judgment or deploy confirmation is needed (`needs_human`, `awaiting_deploy`).
 * - Pulsing black means active automated work (`triaging`, `reproducing`, `fixing`).
 * - Solid black means active/waiting; grey means settled.
 */
export function getBugReportStatusTone(
    status: BugReportStatus,
    perspective: BugReportPerspective
): BugReportTone {
    if (isBugReportSettled(status)) return QUIET
    if (perspective === 'admin' && isBugReportAdminAttention(status)) return HOT
    if (perspective === 'reporter' && isBugReportReporterAttention(status)) return HOT
    if (BUG_REPORT_LIVE_STATUSES.has(status)) return LIVE
    return READY
}

export type AdminBugReportSummaryCounts = {
    total: number
    needsHuman: number
    awaitingDeploy: number
    inProgress: number
    waitingReporter: number
    settled: number
    attention: number
    active: number
}

export function summarizeAdminBugReports(reports: readonly BugReportSummary[]): AdminBugReportSummaryCounts {
    let needsHuman = 0
    let awaitingDeploy = 0
    let inProgress = 0
    let waitingReporter = 0
    let settled = 0
    for (const report of reports) {
        if (report.status === 'needs_human') needsHuman += 1
        else if (report.status === 'awaiting_deploy') awaitingDeploy += 1
        else if (isBugReportInProgress(report.status)) inProgress += 1
        else if (isBugReportReporterAttention(report.status)) waitingReporter += 1
        else settled += 1
    }
    const total = reports.length
    return {
        total,
        needsHuman,
        awaitingDeploy,
        inProgress,
        waitingReporter,
        settled,
        attention: needsHuman + awaitingDeploy,
        active: total - settled
    }
}

function adminPriority(status: BugReportStatus): number {
    if (isBugReportAdminAttention(status)) return 0
    if (!isBugReportSettled(status)) return 1
    return 2
}

/** Order admin reports so attention items stay first, then active work, then settled history. */
export function sortAdminBugReports(reports: readonly BugReportSummary[]): BugReportSummary[] {
    return [...reports].sort((a, b) =>
        adminPriority(a.status) - adminPriority(b.status)
        || b.updatedAt - a.updatedAt
        || b.createdAt - a.createdAt
    )
}

export type ReporterBugReportPartition = {
    active: BugReportSummary[]
    settled: BugReportSummary[]
    needsReplyCount: number
}

/** Partition a reporter's reports into active vs settled, prioritizing items awaiting their reply. */
export function partitionReporterBugReports(reports: readonly BugReportSummary[]): ReporterBugReportPartition {
    const active: BugReportSummary[] = []
    const settled: BugReportSummary[] = []
    let needsReplyCount = 0
    for (const report of reports) {
        if (isBugReportSettled(report.status)) {
            settled.push(report)
        } else {
            active.push(report)
            if (isBugReportReporterAttention(report.status)) needsReplyCount += 1
        }
    }
    active.sort((a, b) =>
        Number(isBugReportReporterAttention(b.status)) - Number(isBugReportReporterAttention(a.status))
        || b.updatedAt - a.updatedAt
        || b.createdAt - a.createdAt
    )
    settled.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
    return { active, settled, needsReplyCount }
}

/**
 * Count deploy runs that demand an admin tap right now.
 * Historical `failed` runs stay on their report cards instead of inflating
 * the red badge forever; if `coveredReportIds` is passed, `ready` runs that
 * belong to an already-counted `awaiting_deploy` report are not double-counted.
 */
export function countAttentionDeployRuns(
    runs: readonly DeployRun[],
    coveredReportIds?: ReadonlySet<string>
): number {
    let count = 0
    for (let index = 0; index < runs.length; index += 1) {
        const run = runs[index]
        if (run.status === 'ready') {
            if (coveredReportIds && run.reportIds.length > 0 && run.reportIds.every((id) => coveredReportIds.has(id))) {
                continue
            }
            count += 1
        } else if (index === 0 && run.status === 'rolled_back') {
            count += 1
        }
    }
    return count
}

/** Find the most relevant deploy run for a given bug report (by reportId or PR URL). */
export function findDeployRunForReport(
    runs: readonly DeployRun[],
    report: Pick<BugReportSummary, 'id' | 'fixPullRequestUrl'> & { fix?: { pullRequestUrl: string | null } | null }
): DeployRun | null {
    const prUrl = report.fix?.pullRequestUrl ?? report.fixPullRequestUrl ?? null
    return runs.find((run) =>
        run.reportIds.includes(report.id)
        || Boolean(prUrl && run.pulls.some((pull) => pull.url === prUrl))
    ) ?? null
}

export function countInProgressDeployRuns(runs: readonly DeployRun[]): number {
    return runs.filter((run) => DEPLOY_IN_PROGRESS_STATUSES.has(run.status)).length
}

export function extractPullNumber(url: string | null | undefined): string | null {
    if (!url) return null
    const match = /\/pull\/(\d+)(?:[/?#]|$)/.exec(url)
    return match ? `#${match[1]}` : null
}

export const BUG_REPORT_LIFECYCLE_STEPS = ['received', 'triaging', 'fixing', 'deployed'] as const
export type BugReportLifecycleStep = typeof BUG_REPORT_LIFECYCLE_STEPS[number]

/**
 * Map a report's status onto the 4-step reporter progress bar
 * (`received` -> `triaging` -> `fixing` -> `deployed`).
 */
export function getBugReportLifecycleProgress(status: BugReportStatus): {
    stepIndex: number
    terminalNonDeploy: boolean
    waiting: boolean
} {
    switch (status) {
        case 'received':
            return { stepIndex: 0, terminalNonDeploy: false, waiting: false }
        case 'triaging':
            return { stepIndex: 1, terminalNonDeploy: false, waiting: false }
        case 'needs_info':
        case 'needs_human':
            return { stepIndex: 1, terminalNonDeploy: false, waiting: true }
        case 'queued':
        case 'reproducing':
        case 'fixing':
            return { stepIndex: 2, terminalNonDeploy: false, waiting: false }
        case 'cannot_reproduce':
        case 'awaiting_deploy':
            return { stepIndex: 2, terminalNonDeploy: false, waiting: true }
        case 'deployed':
            return { stepIndex: 3, terminalNonDeploy: false, waiting: false }
        case 'not_ours':
        case 'duplicate':
        case 'closed':
            return { stepIndex: 3, terminalNonDeploy: true, waiting: false }
    }
}
