import {
    TaskPullRequestSchema,
    assistantRepoKey,
    isOwnedByWorkspaceUser,
    type TaskAutoReviewFinding,
    type TrustAutoReviewsSummary,
    type TrustAutomationSummary,
    type TrustCorrectionLedgerEntry,
    type TrustCorrectionStatus,
    type TrustCorrectionsSummary,
    type TrustHandoffsSummary,
    type TrustInterventionsSummary,
    type TrustOverview,
    type TrustRepoSummary,
    type TrustSummaryResponse,
    type TrustWindow
} from '@hapi/protocol'
import type {
    SessionInvokedWatermark,
    SessionUserTurnEvent,
    Store,
    StoredTask,
    StoredWorkspaceUser
} from '../store'

/**
 * dugong 2.0 F12 trust metrics aggregation (`docs/dugong-2.0/factory-gap-analysis.md` §2 F12).
 *
 * Pure read-only computation over existing tables (`tasks`, `task_runs`,
 * `task_handoffs`, `task_auto_reviews`, `task_feedback`, `messages`) with an
 * optional incremental per-session turn cache so repeated dashboard loads do
 * not re-decompress historical chat logs.
 */

const DAY_MS = 86_400_000
const MAX_CACHED_SESSIONS = 2_000
const MAX_REPOS = 20

type CachedSessionTurns = {
    watermark: SessionInvokedWatermark
    events: SessionUserTurnEvent[]
}

export class TrustSessionTurnCache {
    private readonly entries = new Map<string, CachedSessionTurns>()

    /** Number of sessions currently cached (for tests/diagnostics). */
    get size(): number {
        return this.entries.size
    }

    clear(): void {
        this.entries.clear()
    }

    async load(
        store: Store,
        sessionIds: readonly string[],
        options?: { yieldToEventLoop?: boolean }
    ): Promise<Map<string, SessionUserTurnEvent[]>> {
        const result = new Map<string, SessionUserTurnEvent[]>()
        if (sessionIds.length === 0) return result

        const uniqueIds = Array.from(new Set(sessionIds))
        const watermarks = store.messages.getInvokedMessageWatermarks(uniqueIds)
        const shouldYield = options?.yieldToEventLoop ?? true

        for (const sid of uniqueIds) {
            const wm = watermarks.get(sid) ?? { invokedCount: 0, maxInvokedSeq: 0, epoch: 0 }
            if (wm.invokedCount === 0) {
                this.set(sid, { watermark: wm, events: [] })
                result.set(sid, [])
                continue
            }

            const cached = this.entries.get(sid)
            if (
                cached
                && cached.watermark.epoch === wm.epoch
                && cached.watermark.invokedCount === wm.invokedCount
                && cached.watermark.maxInvokedSeq === wm.maxInvokedSeq
            ) {
                result.set(sid, cached.events)
                continue
            }

            let events: SessionUserTurnEvent[]
            if (
                cached
                && cached.watermark.epoch === wm.epoch
                && wm.maxInvokedSeq > cached.watermark.maxInvokedSeq
            ) {
                const delta = store.messages.scanSessionUserTurns(sid, cached.watermark.maxInvokedSeq)
                if (cached.watermark.invokedCount + delta.scannedRows === wm.invokedCount) {
                    events = delta.events.length > 0 ? [...cached.events, ...delta.events] : cached.events
                } else {
                    // An older queued message at seq <= oldMaxInvokedSeq was invoked: rescan cleanly.
                    events = store.messages.scanSessionUserTurns(sid, 0).events
                }
            } else {
                events = store.messages.scanSessionUserTurns(sid, 0).events
            }

            this.set(sid, { watermark: wm, events })
            result.set(sid, events)

            if (shouldYield) {
                await new Promise<void>((resolve) => setImmediate(resolve))
            }
        }

        return result
    }

    private set(sessionId: string, entry: CachedSessionTurns): void {
        if (this.entries.has(sessionId)) {
            this.entries.delete(sessionId)
        } else if (this.entries.size >= MAX_CACHED_SESSIONS) {
            const oldestKey = this.entries.keys().next().value
            if (oldestKey !== undefined) this.entries.delete(oldestKey)
        }
        this.entries.set(sessionId, entry)
    }
}

export function windowSince(window: TrustWindow, now: number): number | null {
    switch (window) {
        case '7d':
            return Math.max(0, now - 7 * DAY_MS)
        case '30d':
            return Math.max(0, now - 30 * DAY_MS)
        case 'all':
            return null
    }
}

function roundRate(numerator: number, denominator: number): number | null {
    if (denominator <= 0) return null
    return Math.round((numerator / denominator) * 10_000) / 10_000
}

function roundTwo(value: number): number {
    return Math.round(value * 100) / 100
}

function computeMedian(values: readonly number[]): number | null {
    if (values.length === 0) return null
    const sorted = [...values].sort((a, b) => a - b)
    const mid = Math.floor(sorted.length / 2)
    const raw = sorted.length % 2 === 1
        ? sorted[mid]
        : (sorted[mid - 1] + sorted[mid]) / 2
    return roundTwo(raw)
}

function isAstGrepFinding(finding: TaskAutoReviewFinding): boolean {
    return /\[ast-grep:\s*[^\]]+\]/.test(finding.detail)
        || finding.detail.startsWith('Matched ast-grep rule')
}

type ReworkCounts = {
    ci: number
    conflict: number
    review: number
    autoreview: number
}

function emptyReworkCounts(): ReworkCounts {
    return { ci: 0, conflict: 0, review: 0, autoreview: 0 }
}

function classifyFeedbackKey(key: string): keyof ReworkCounts | 'limit' | null {
    if (key === 'ci-limit' || key === 'autoreview-limit' || key.endsWith('-limit')) return 'limit'
    if (key.startsWith('ci:')) return 'ci'
    if (key.startsWith('conflict:')) return 'conflict'
    if (key.startsWith('review:')) return 'review'
    if (key.startsWith('autoreview:')) return 'autoreview'
    return null
}

function parsePullState(task: StoredTask): 'open' | 'merged' | 'closed' | null {
    if (task.pullRequest === null) return null
    const parsed = TaskPullRequestSchema.safeParse(task.pullRequest)
    return parsed.success ? parsed.data.state : null
}

function repoSegments(workdir: string): string[] {
    return workdir.split(/[\\/]+/).filter((part) => part.length > 0)
}

function shortRepoName(workdir: string, depth: number): string {
    const parts = repoSegments(workdir)
    if (parts.length === 0) return workdir || '/'
    return parts.slice(-Math.min(depth, parts.length)).join('/')
}

function assignRepoNames(workdirs: readonly string[]): Map<string, string> {
    const baseCount = new Map<string, number>()
    for (const workdir of workdirs) {
        const base = shortRepoName(workdir, 1)
        baseCount.set(base, (baseCount.get(base) ?? 0) + 1)
    }
    const names = new Map<string, string>()
    for (const workdir of workdirs) {
        const base = shortRepoName(workdir, 1)
        names.set(workdir, (baseCount.get(base) ?? 0) > 1 ? shortRepoName(workdir, 2) : base)
    }
    return names
}

type RepoAccumulator = {
    workdir: string
    tasksTotal: number
    prsMerged: number
    handoffsTotal: number
    handoffsWithEvidence: number
    handoffsAcceptedOrMerged: number
    handoffsDecided: number
    autoReviewsOk: number
    autoReviewsClean: number
    reworkTotal: number
    followups: number[]
}

function getOrCreateRepo(map: Map<string, RepoAccumulator>, workdir: string): RepoAccumulator {
    let acc = map.get(workdir)
    if (!acc) {
        acc = {
            workdir,
            tasksTotal: 0,
            prsMerged: 0,
            handoffsTotal: 0,
            handoffsWithEvidence: 0,
            handoffsAcceptedOrMerged: 0,
            handoffsDecided: 0,
            autoReviewsOk: 0,
            autoReviewsClean: 0,
            reworkTotal: 0,
            followups: []
        }
        map.set(workdir, acc)
    }
    return acc
}

export async function computeTrustSummary(
    store: Store,
    user: Pick<StoredWorkspaceUser, 'id' | 'namespace' | 'paths'>,
    window: TrustWindow,
    options?: {
        now?: number
        cache?: TrustSessionTurnCache
        yieldToEventLoop?: boolean
    }
): Promise<TrustSummaryResponse> {
    const now = options?.now ?? Date.now()
    const since = windowSince(window, now)
    const cache = options?.cache ?? new TrustSessionTurnCache()

    const ownedTasks = store.tasks
        .list(user.namespace, { includeArchived: true })
        .filter((task) => isOwnedByWorkspaceUser([task.workdir, task.worktreePath], user.paths))

    const allOwnedIds = ownedTasks.map((task) => task.id)
    const repoKeyByTaskId = new Map<string, string>(
        ownedTasks.map((task) => [task.id, assistantRepoKey(task.workdir) || task.workdir])
    )

    const handoffs = store.taskHandoffs.listByTaskIds(allOwnedIds, { since })
    const autoReviews = store.taskAutoReviews.listByTaskIds(allOwnedIds, { since })
    const feedbackRows = store.taskFeedback.listByTaskIds(allOwnedIds, { since })

    const activeTaskIds = new Set<string>()
    for (const h of handoffs) activeTaskIds.add(h.taskId)
    for (const r of autoReviews) activeTaskIds.add(r.taskId)
    for (const f of feedbackRows) activeTaskIds.add(f.taskId)

    const windowTasks = ownedTasks.filter((task) =>
        since === null
        || task.updatedAt >= since
        || task.createdAt >= since
        || activeTaskIds.has(task.id)
    )
    const windowTaskIds = windowTasks.map((task) => task.id)
    const runs = store.tasks.listRunsByTaskIds(windowTaskIds)

    // Any session touched by a scheduled run mixes cron prompts into user-turns,
    // so exclude those sessions from human intervention stats (`factory-gap-analysis.md` §附).
    const scheduledSessionIds = new Set<string>()
    const sessionsByTask = new Map<string, Set<string>>()
    for (const run of runs) {
        if (!run.sessionId) continue
        if (run.origin === 'scheduled') {
            scheduledSessionIds.add(run.sessionId)
            continue
        }
        let set = sessionsByTask.get(run.taskId)
        if (!set) {
            set = new Set<string>()
            sessionsByTask.set(run.taskId, set)
        }
        set.add(run.sessionId)
    }
    for (const task of windowTasks) {
        if (task.currentSessionId && !scheduledSessionIds.has(task.currentSessionId)) {
            let set = sessionsByTask.get(task.id)
            if (!set) {
                set = new Set<string>()
                sessionsByTask.set(task.id, set)
            }
            set.add(task.currentSessionId)
        }
    }

    const sessionIdsToScan: string[] = []
    for (const set of sessionsByTask.values()) {
        for (const sid of set) {
            if (!scheduledSessionIds.has(sid)) {
                sessionIdsToScan.push(sid)
            }
        }
    }
    const turnsBySession = await cache.load(store, sessionIdsToScan, {
        yieldToEventLoop: options?.yieldToEventLoop
    })

    // 1. Overview + repo scaffolding
    const repoMap = new Map<string, RepoAccumulator>()
    const overview: TrustOverview = {
        tasksTotal: windowTasks.length,
        tasksDone: 0,
        tasksWithPr: 0,
        prsMerged: 0
    }
    for (const task of windowTasks) {
        const repo = getOrCreateRepo(repoMap, repoKeyByTaskId.get(task.id) ?? task.workdir)
        repo.tasksTotal += 1
        if (task.column === 'done' || task.archivedAt !== null) {
            overview.tasksDone += 1
        }
        const prState = parsePullState(task)
        if (prState !== null) {
            overview.tasksWithPr += 1
            if (prState === 'merged') {
                overview.prsMerged += 1
                repo.prsMerged += 1
            }
        }
    }

    // 2. Handoffs
    let handoffsWithEvidence = 0
    let handoffsAccepted = 0
    let handoffsMerged = 0
    let handoffsRejected = 0
    let handoffsPending = 0
    for (const h of handoffs) {
        const repoKey = repoKeyByTaskId.get(h.taskId)
        const repo = repoKey ? getOrCreateRepo(repoMap, repoKey) : null
        if (repo) repo.handoffsTotal += 1
        if (h.evidence.length > 0) {
            handoffsWithEvidence += 1
            if (repo) repo.handoffsWithEvidence += 1
        }
        if (h.decision === 'accepted') {
            handoffsAccepted += 1
            if (repo) {
                repo.handoffsAcceptedOrMerged += 1
                repo.handoffsDecided += 1
            }
        } else if (h.decision === 'merged') {
            handoffsMerged += 1
            if (repo) {
                repo.handoffsAcceptedOrMerged += 1
                repo.handoffsDecided += 1
            }
        } else if (h.decision === 'rejected') {
            handoffsRejected += 1
            if (repo) repo.handoffsDecided += 1
        } else if (h.decision === null) {
            handoffsPending += 1
        }
    }
    const handoffsDecided = handoffsAccepted + handoffsMerged + handoffsRejected
    const handoffsSummary: TrustHandoffsSummary = {
        total: handoffs.length,
        withEvidence: handoffsWithEvidence,
        accepted: handoffsAccepted,
        merged: handoffsMerged,
        rejected: handoffsRejected,
        pending: handoffsPending,
        acceptanceRate: roundRate(handoffsAccepted + handoffsMerged, handoffsDecided),
        evidenceRate: roundRate(handoffsWithEvidence, handoffs.length)
    }

    // 3. Auto-reviews
    let reviewsOk = 0
    let reviewsFailed = 0
    let reviewsClean = 0
    let reviewsWithMajor = 0
    let majorFindings = 0
    let minorFindings = 0
    let ruleFindings = 0
    for (const review of autoReviews) {
        const repoKey = repoKeyByTaskId.get(review.taskId)
        const repo = repoKey ? getOrCreateRepo(repoMap, repoKey) : null
        let majorsInReview = 0
        for (const finding of review.findings) {
            if (finding.severity === 'major') {
                majorFindings += 1
                majorsInReview += 1
            } else {
                minorFindings += 1
            }
            if (isAstGrepFinding(finding)) {
                ruleFindings += 1
            }
        }
        if (review.outcome === 'ok') {
            reviewsOk += 1
            if (repo) repo.autoReviewsOk += 1
            if (majorsInReview === 0) {
                reviewsClean += 1
                if (repo) repo.autoReviewsClean += 1
            } else {
                reviewsWithMajor += 1
            }
        } else {
            reviewsFailed += 1
        }
    }
    const autoReviewsSummary: TrustAutoReviewsSummary = {
        total: autoReviews.length,
        ok: reviewsOk,
        failed: reviewsFailed,
        clean: reviewsClean,
        withMajor: reviewsWithMajor,
        cleanRate: roundRate(reviewsClean, reviewsOk),
        majorFindings,
        minorFindings,
        ruleFindings
    }

    // 4. Automation rework & human interventions
    const feedbackCountsByTask = new Map<string, ReworkCounts>()
    const escalatedTaskIds = new Set<string>()
    for (const row of feedbackRows) {
        const kind = classifyFeedbackKey(row.key)
        if (kind === 'limit') {
            escalatedTaskIds.add(row.taskId)
        } else if (kind !== null) {
            let counts = feedbackCountsByTask.get(row.taskId)
            if (!counts) {
                counts = emptyReworkCounts()
                feedbackCountsByTask.set(row.taskId, counts)
            }
            counts[kind] += 1
        }
    }

    const totalRework = emptyReworkCounts()
    const perTaskFollowups: number[] = []
    let totalHumanFollowups = 0

    for (const task of windowTasks) {
        const sessionIds = sessionsByTask.get(task.id)
        const msgRework = emptyReworkCounts()
        let taskMeasured = false
        let taskFollowups = 0

        if (sessionIds) {
            for (const sid of sessionIds) {
                if (scheduledSessionIds.has(sid)) continue
                const events = turnsBySession.get(sid) ?? []
                let humanCount = 0
                for (const event of events) {
                    if (event.kind === 'human') {
                        humanCount += 1
                    } else if (
                        event.automation !== 'other'
                        && (since === null || event.invokedAt >= since)
                    ) {
                        msgRework[event.automation] += 1
                    }
                }
                if (humanCount > 0) {
                    taskMeasured = true
                    taskFollowups += Math.max(0, humanCount - 1)
                }
            }
        }

        const fb = feedbackCountsByTask.get(task.id)
        const ci = Math.max(msgRework.ci, fb?.ci ?? 0)
        const conflict = Math.max(msgRework.conflict, fb?.conflict ?? 0)
        const review = Math.max(msgRework.review, fb?.review ?? 0)
        const autoreview = Math.max(msgRework.autoreview, fb?.autoreview ?? 0)
        totalRework.ci += ci
        totalRework.conflict += conflict
        totalRework.review += review
        totalRework.autoreview += autoreview

        const repo = getOrCreateRepo(repoMap, repoKeyByTaskId.get(task.id) ?? task.workdir)
        repo.reworkTotal += ci + conflict + review + autoreview
        if (taskMeasured) {
            perTaskFollowups.push(taskFollowups)
            totalHumanFollowups += taskFollowups
            repo.followups.push(taskFollowups)
        }
    }

    const automationSummary: TrustAutomationSummary = {
        reworkTotal: totalRework.ci + totalRework.conflict + totalRework.review + totalRework.autoreview,
        ci: totalRework.ci,
        conflict: totalRework.conflict,
        review: totalRework.review,
        autoreview: totalRework.autoreview,
        escalatedTasks: escalatedTaskIds.size
    }

    const interventionsSummary: TrustInterventionsSummary = {
        tasksMeasured: perTaskFollowups.length,
        totalHumanFollowups,
        avgPerTask: perTaskFollowups.length > 0 ? roundTwo(totalHumanFollowups / perTaskFollowups.length) : null,
        medianPerTask: computeMedian(perTaskFollowups)
    }

    // 5. Per-repo breakdown (top 20 by tasksTotal desc, handoffsTotal desc, workdir asc)
    const sortedRepos = Array.from(repoMap.values())
        .sort((a, b) => {
            if (b.tasksTotal !== a.tasksTotal) return b.tasksTotal - a.tasksTotal
            if (b.handoffsTotal !== a.handoffsTotal) return b.handoffsTotal - a.handoffsTotal
            return a.workdir.localeCompare(b.workdir)
        })
        .slice(0, MAX_REPOS)

    const repoNames = assignRepoNames(sortedRepos.map((repo) => repo.workdir))
    const byRepo: TrustRepoSummary[] = sortedRepos.map((repo) => ({
        workdir: repo.workdir,
        name: repoNames.get(repo.workdir) ?? repo.workdir,
        tasksTotal: repo.tasksTotal,
        prsMerged: repo.prsMerged,
        handoffsTotal: repo.handoffsTotal,
        acceptanceRate: roundRate(repo.handoffsAcceptedOrMerged, repo.handoffsDecided),
        evidenceRate: roundRate(repo.handoffsWithEvidence, repo.handoffsTotal),
        autoReviewCleanRate: roundRate(repo.autoReviewsClean, repo.autoReviewsOk),
        reworkTotal: repo.reworkTotal,
        medianInterventions: computeMedian(repo.followups)
    }))

    // 6. Correction / lesson ledger (F7 + F12)
    const correctionRows = store.taskCorrections.listForUser(user.namespace, user.id, { since })
    const byTarget = { lint: 0, rule: 0, skill: 0, memory: 0 }
    let landedTasks = 0
    const correctionWorkdirs = Array.from(
        new Set(correctionRows.map((row) => (row.workdir ? assistantRepoKey(row.workdir) : null)).filter((v): v is string => Boolean(v)))
    )
    const correctionRepoNames = assignRepoNames(correctionWorkdirs)

    const resolveCorrectionStatus = (row: typeof correctionRows[number]): {
        status: TrustCorrectionStatus
        sessionId: string | null
        pullRequestUrl: string | null
        pullRequestNumber: number | null
        lastError: string | null
    } => {
        if (row.target === 'memory') {
            return { status: 'saved', sessionId: null, pullRequestUrl: null, pullRequestNumber: null, lastError: null }
        }
        if (!row.createdTaskId) {
            return { status: 'open', sessionId: null, pullRequestUrl: null, pullRequestNumber: null, lastError: null }
        }
        const linked = store.tasks.getByNamespace(row.createdTaskId, user.namespace)
        if (!linked) {
            return { status: 'open', sessionId: null, pullRequestUrl: null, pullRequestNumber: null, lastError: null }
        }
        const parsedPull = linked.pullRequest ? TaskPullRequestSchema.safeParse(linked.pullRequest) : null
        const pull = parsedPull?.success ? parsedPull.data : null
        const pullRequestUrl = pull?.url ?? null
        const pullRequestNumber = pull?.number ?? null
        const lastError = linked.column === 'blocked' ? linked.lastError : null
        if (pull?.state === 'merged') {
            return { status: 'merged', sessionId: linked.currentSessionId, pullRequestUrl, pullRequestNumber, lastError: null }
        }
        if (pull?.state === 'open') {
            return { status: 'pr_open', sessionId: linked.currentSessionId, pullRequestUrl, pullRequestNumber, lastError: null }
        }
        if (linked.column === 'done') {
            return { status: 'done', sessionId: linked.currentSessionId, pullRequestUrl, pullRequestNumber, lastError: null }
        }
        if (linked.column === 'running' || linked.column === 'review') {
            return { status: 'in_progress', sessionId: linked.currentSessionId, pullRequestUrl, pullRequestNumber, lastError: null }
        }
        if (linked.column === 'blocked') {
            return { status: 'failed', sessionId: linked.currentSessionId, pullRequestUrl, pullRequestNumber, lastError }
        }
        return { status: 'open', sessionId: linked.currentSessionId, pullRequestUrl, pullRequestNumber, lastError: null }
    }

    const recent: TrustCorrectionLedgerEntry[] = []
    for (const row of correctionRows) {
        byTarget[row.target] += 1
        const resolved = resolveCorrectionStatus(row)
        if (row.target !== 'memory' && (resolved.status === 'merged' || resolved.status === 'done')) {
            landedTasks += 1
        }
        if (recent.length < 20) {
            const normalizedWorkdir = row.workdir ? assistantRepoKey(row.workdir) : null
            recent.push({
                id: row.id,
                target: row.target,
                title: row.title,
                description: row.description,
                targetLabel: row.targetLabel,
                workdir: normalizedWorkdir,
                repoName: normalizedWorkdir ? (correctionRepoNames.get(normalizedWorkdir) ?? normalizedWorkdir) : null,
                createdTaskId: row.createdTaskId,
                createdTaskSessionId: resolved.sessionId,
                pullRequestUrl: resolved.pullRequestUrl,
                pullRequestNumber: resolved.pullRequestNumber,
                lastError: resolved.lastError,
                status: resolved.status,
                createdAt: row.createdAt
            })
        }
    }

    const totalCorrections = correctionRows.length
    const repoLevelCorrections = totalCorrections - byTarget.memory
    const corrections: TrustCorrectionsSummary = {
        total: totalCorrections,
        byTarget,
        repoLevelRate: roundRate(repoLevelCorrections, totalCorrections),
        landedTasks,
        recent
    }

    return {
        window,
        since,
        generatedAt: now,
        overview,
        handoffs: handoffsSummary,
        autoReviews: autoReviewsSummary,
        automation: automationSummary,
        interventions: interventionsSummary,
        byRepo,
        corrections
    }
}
