import type {
    BatchMergeItemResult,
    BatchMergeTasksResponse,
    TaskPullRequest
} from '@hapi/protocol'
import { isGitHostOwner, type MergePullMethod } from '../gitHost'
import type { Store, StoredTask } from '../store'
import { RpcTargetMissingError } from './rpcGateway'
import type { TaskFeedbackMeta } from './taskFeedback'
import type { ContinueTaskResult } from './taskOrchestrator'
import {
    parsePullRequestUrl,
    readStoredPull,
    type TaskReviewFailure,
    type TaskReviewService
} from './taskReview'

/**
 * Low-risk PR serial safe batch merge service.
 *
 * Strictly processes PRs one-by-one (never concurrent `Promise.all`) so that
 * merging PR #1 into `main` triggers a fresh conflict/mergeability check on
 * PR #2 in the same repository before deciding whether to merge or auto-requeue
 * conflict resolution back to PR #2's original agent.
 */

const DEFAULT_SAME_REPO_RECOMPUTE_RETRIES = 2
const DEFAULT_SAME_REPO_REFRESH_DELAY_MS = 1_500

type BatchMergeResult =
    | { ok: true; value: BatchMergeTasksResponse }
    | { ok: false; outcome: 'owner-only' }

type BatchMergeDeps = {
    store: Store
    review: Pick<TaskReviewService, 'refreshPullRequest' | 'mergePullRequest'>
    /** Check whether a session currently has a live agent connection. */
    isSessionActive: (sessionId: string) => boolean
    /** Deliver a conflict-fix prompt into an active session. */
    sendMessage: (sessionId: string, text: string, meta?: TaskFeedbackMeta) => Promise<void>
    /** Reopen an ended task session and deliver the conflict-fix prompt. */
    continueTask: (
        taskId: string,
        namespace: string,
        options: { origin: 'followup'; prompt: string }
    ) => Promise<ContinueTaskResult>
    onTaskChanged?: (task: StoredTask) => void
    /** Optional delay between same-repo mergeability re-probes (override to 0 in tests). */
    sameRepoRefreshDelayMs?: number
    sameRepoRecomputeRetries?: number
    sleep?: (ms: number) => Promise<void>
    log?: (message: string) => void
}

const CONFLICT_ERROR_PATTERN = /conflict|not mergeable|mergeable_state.*dirty|cannot be cleanly|merge conflict/i

function isPullConflicting(pull: Pick<TaskPullRequest, 'mergeState' | 'mergeable'>): boolean {
    const mergeState = pull.mergeState?.trim().toLowerCase()
    return mergeState === 'dirty' || mergeState === 'conflicting' || pull.mergeable === false
}

function isMergeConflictMessage(message: string | null | undefined): boolean {
    if (!message) return false
    return CONFLICT_ERROR_PATTERN.test(message)
}

function buildConflictRequeuePrompt(
    pull: Pick<TaskPullRequest, 'number' | 'headBranch' | 'baseBranch' | 'headSha'>
): string {
    const shaNote = pull.headSha ? `（提交 ${pull.headSha.slice(0, 7)}）` : ''
    return [
        `批量合并检测到 PR #${pull.number}${shaNote}（分支 \`${pull.headBranch}\`）与目标分支 \`${pull.baseBranch}\` 存在合并冲突，已自动跳过强合并回灌修复。`,
        '请执行以下步骤完成冲突修复：',
        `1. 拉取远端最新 \`origin/${pull.baseBranch}\`，将当前分支 \`${pull.headBranch}\` rebase 到 \`origin/${pull.baseBranch}\`（或合入最新基线）；`,
        '2. 仔细解决全部冲突文件，确保不丢失双方有效变更；',
        '3. 运行相关类型检查与单元测试验证全绿；',
        '4. 推送更新后的分支到远端（rebase 后请使用 `git push --force-with-lease`），等待检查通过。'
    ].join('\n')
}

function repoKeyForPull(pull: Pick<TaskPullRequest, 'url'>, fallbackWorkdir: string): string {
    const parsed = parsePullRequestUrl(pull.url)
    if (parsed) {
        return `${parsed.host}/${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}`
    }
    return fallbackWorkdir.trim()
}

function describeReviewFailure(failure: TaskReviewFailure): string {
    if ('message' in failure && typeof failure.message === 'string' && failure.message.trim().length > 0) {
        return failure.message
    }
    switch (failure.outcome) {
        case 'owner-only':
            return 'Pull request actions are only available to the hub owner'
        case 'task-not-found':
            return 'Task not found'
        case 'no-token':
            return `No access token configured for ${failure.host}`
        case 'unsupported-host':
            return `Unsupported git host: ${failure.host}`
        default:
            return failure.outcome
    }
}

function evaluateLowRiskMergeEligibility(pull: TaskPullRequest): { eligible: true } | { eligible: false; reason: string } {
    if (pull.state === 'merged') {
        return { eligible: false, reason: `PR #${pull.number} is already merged` }
    }
    if (pull.state !== 'open') {
        return { eligible: false, reason: `PR #${pull.number} is ${pull.state}` }
    }
    if (pull.isDraft) {
        return { eligible: false, reason: `PR #${pull.number} is still a draft` }
    }
    if (pull.reviewDecision === 'changes_requested') {
        return { eligible: false, reason: `PR #${pull.number} has requested changes` }
    }
    if (pull.checks === 'failing') {
        return { eligible: false, reason: `PR #${pull.number} has failing checks` }
    }
    if (pull.checks === 'pending') {
        return { eligible: false, reason: `PR #${pull.number} checks are still pending` }
    }

    const mergeState = pull.mergeState?.trim().toLowerCase()
    if (mergeState === 'blocked' || mergeState === 'behind' || mergeState === 'unstable' || mergeState === 'draft') {
        return { eligible: false, reason: `PR #${pull.number} merge state is ${mergeState}` }
    }

    if (pull.checks === 'passing') {
        return { eligible: true }
    }

    // No failing/pending checks: allow only when the forge explicitly marks the PR mergeable
    // and not in an unknown/blocked merge state.
    const cleanMergeState = !mergeState || mergeState === 'clean' || mergeState === 'has_hooks'
    if ((pull.checks === 'none' || pull.checks === null) && pull.mergeable === true && cleanMergeState) {
        return { eligible: true }
    }

    return {
        eligible: false,
        reason: `PR #${pull.number} does not meet low-risk merge checks (checks=${pull.checks ?? 'unknown'}, mergeable=${String(pull.mergeable)}, mergeState=${pull.mergeState ?? 'unknown'})`
    }
}

export class BatchMergeService {
    private readonly deps: BatchMergeDeps
    /** In-memory dedup set keyed by `${taskId}\0${headSha || prNumber}` to prevent duplicate conflict nudges. */
    private readonly requeuedConflictKeys = new Set<string>()
    /** Per-namespace serial promise chain so overlapping batch-merge calls never merge concurrently. */
    private readonly serialChains = new Map<string, Promise<unknown>>()

    constructor(deps: BatchMergeDeps) {
        this.deps = deps
    }

    private log(message: string): void {
        (this.deps.log ?? console.warn)(`[BatchMerge] ${message}`)
    }

    private async sleep(ms: number): Promise<void> {
        if (ms <= 0) return
        if (this.deps.sleep) {
            await this.deps.sleep(ms)
            return
        }
        await new Promise((resolve) => setTimeout(resolve, ms))
    }

    async batchMerge(options: {
        namespace: string
        taskIds: readonly string[]
        method?: MergePullMethod
        /** Defense-in-depth workspace scope predicate (route also validates upfront). */
        isTaskAllowed?: (task: StoredTask) => boolean
    }): Promise<BatchMergeResult> {
        if (!isGitHostOwner(options.namespace)) {
            return { ok: false, outcome: 'owner-only' }
        }

        const previous = this.serialChains.get(options.namespace) ?? Promise.resolve()
        const run = previous
            .catch(() => undefined)
            .then(async () => await this.executeSerialBatch(options))
        this.serialChains.set(options.namespace, run.then(() => undefined, () => undefined))
        const response = await run
        return { ok: true, value: response }
    }

    private async executeSerialBatch(options: {
        namespace: string
        taskIds: readonly string[]
        method?: MergePullMethod
        isTaskAllowed?: (task: StoredTask) => boolean
    }): Promise<BatchMergeTasksResponse> {
        const method = options.method ?? 'squash'
        const uniqueTaskIds = Array.from(new Set(options.taskIds))
        const results: BatchMergeItemResult[] = []
        const mergedRepos = new Set<string>()

        for (const taskId of uniqueTaskIds) {
            const item = await this.processSingleTask({
                namespace: options.namespace,
                taskId,
                method,
                mergedRepos,
                isTaskAllowed: options.isTaskAllowed
            })
            results.push(item)
        }

        let merged = 0
        let conflictRequeued = 0
        let skipped = 0
        let failed = 0
        for (const item of results) {
            switch (item.status) {
                case 'merged':
                    merged += 1
                    break
                case 'conflict_requeued':
                    conflictRequeued += 1
                    break
                case 'skipped':
                    skipped += 1
                    break
                case 'failed':
                    failed += 1
                    break
            }
        }

        return {
            results,
            summary: {
                total: results.length,
                merged,
                conflictRequeued,
                skipped,
                failed
            }
        }
    }

    private async processSingleTask(options: {
        namespace: string
        taskId: string
        method: MergePullMethod
        mergedRepos: Set<string>
        isTaskAllowed?: (task: StoredTask) => boolean
    }): Promise<BatchMergeItemResult> {
        const { store, review } = this.deps
        const task = store.tasks.getByNamespace(options.taskId, options.namespace)
        if (!task) {
            return { taskId: options.taskId, prNumber: null, status: 'skipped', message: 'Task not found' }
        }
        if (options.isTaskAllowed && !options.isTaskAllowed(task)) {
            return { taskId: task.id, prNumber: null, status: 'skipped', message: 'Task access denied' }
        }
        if (store.taskGoals.getByLeadTask(task.id) !== null) {
            return { taskId: task.id, prNumber: null, status: 'skipped', message: 'Goal lead task cannot be batch-merged' }
        }
        if (task.archivedAt !== null) {
            return {
                taskId: task.id,
                prNumber: readStoredPull(task)?.number ?? null,
                status: 'skipped',
                message: 'Task is archived'
            }
        }

        const storedPull = readStoredPull(task)
        if (!storedPull) {
            return { taskId: task.id, prNumber: null, status: 'skipped', message: 'Task has no pull request' }
        }
        if (storedPull.state === 'merged') {
            return {
                taskId: task.id,
                prNumber: storedPull.number,
                status: 'skipped',
                message: `PR #${storedPull.number} is already merged`
            }
        }
        if (storedPull.state !== 'open') {
            return {
                taskId: task.id,
                prNumber: storedPull.number,
                status: 'skipped',
                message: `PR #${storedPull.number} is ${storedPull.state}`
            }
        }

        // Always refresh live PR status before attempting to merge.
        // If an earlier PR in this same repo was just merged, allow brief forge recomputation retries
        // when `mergeable` is still null or `mergeState` is `unknown`.
        const repoKey = repoKeyForPull(storedPull, task.workdir)
        const sameRepoAfterMerge = options.mergedRepos.has(repoKey)
        const maxRetries = sameRepoAfterMerge
            ? Math.max(0, this.deps.sameRepoRecomputeRetries ?? DEFAULT_SAME_REPO_RECOMPUTE_RETRIES)
            : 0
        const retryDelayMs = this.deps.sameRepoRefreshDelayMs ?? DEFAULT_SAME_REPO_REFRESH_DELAY_MS

        let refreshed = await review.refreshPullRequest(task.id, options.namespace)
        for (let attempt = 0; attempt < maxRetries; attempt += 1) {
            if (refreshed.outcome !== 'ok') break
            const mergeState = refreshed.value.mergeState?.trim().toLowerCase()
            const recomputing = refreshed.value.state === 'open'
                && (refreshed.value.mergeable === null || mergeState === 'unknown')
            if (!recomputing) break
            await this.sleep(retryDelayMs)
            refreshed = await review.refreshPullRequest(task.id, options.namespace)
        }

        if (refreshed.outcome !== 'ok') {
            return {
                taskId: task.id,
                prNumber: storedPull.number,
                status: refreshed.outcome === 'no-pull-request' ? 'skipped' : 'failed',
                message: `Failed to refresh PR #${storedPull.number}: ${describeReviewFailure(refreshed)}`
            }
        }

        const pull = refreshed.value
        if (pull.state === 'merged') {
            return {
                taskId: task.id,
                prNumber: pull.number,
                status: 'skipped',
                message: `PR #${pull.number} is already merged`
            }
        }
        if (pull.state !== 'open') {
            return {
                taskId: task.id,
                prNumber: pull.number,
                status: 'skipped',
                message: `PR #${pull.number} is ${pull.state}`
            }
        }
        if (pull.isDraft) {
            return {
                taskId: task.id,
                prNumber: pull.number,
                status: 'skipped',
                message: `PR #${pull.number} is still a draft`
            }
        }

        if (isPullConflicting(pull)) {
            return await this.requeueConflictToAgent(task, options.namespace, pull)
        }

        const gate = evaluateLowRiskMergeEligibility(pull)
        if (!gate.eligible) {
            return {
                taskId: task.id,
                prNumber: pull.number,
                status: 'skipped',
                message: gate.reason
            }
        }

        const merged = await review.mergePullRequest(task.id, options.namespace, { method: options.method })
        if (merged.outcome === 'ok') {
            options.mergedRepos.add(repoKeyForPull(merged.value, task.workdir))
            return {
                taskId: task.id,
                prNumber: merged.value.number,
                status: 'merged',
                message: `PR #${merged.value.number} merged`
            }
        }

        // Check whether the merge failed due to a conflict (either explicit conflict error message
        // or confirmed dirty state on immediate re-refresh).
        if (merged.outcome === 'rejected') {
            const directConflict = isMergeConflictMessage(merged.message)
            let conflictPull: TaskPullRequest = pull
            let confirmedConflict = directConflict
            if (!confirmedConflict) {
                const postRefresh = await review.refreshPullRequest(task.id, options.namespace)
                if (postRefresh.outcome === 'ok' && isPullConflicting(postRefresh.value)) {
                    confirmedConflict = true
                    conflictPull = postRefresh.value
                }
            }
            if (confirmedConflict) {
                return await this.requeueConflictToAgent(task, options.namespace, conflictPull)
            }
        }

        return {
            taskId: task.id,
            prNumber: pull.number,
            status: 'failed',
            message: describeReviewFailure(merged)
        }
    }

    private async requeueConflictToAgent(
        task: StoredTask,
        namespace: string,
        pull: TaskPullRequest
    ): Promise<BatchMergeItemResult> {
        const latest = this.deps.store.tasks.getByNamespace(task.id, namespace) ?? task
        if (latest.archivedAt !== null) {
            return {
                taskId: latest.id,
                prNumber: pull.number,
                status: 'failed',
                message: `PR #${pull.number} has merge conflicts, but task is archived and cannot be woken`
            }
        }

        const shaToken = pull.headSha?.trim() || `pr-${pull.number}`
        const memoryKey = `${latest.id}\0${shaToken}`
        const feedbackKey = pull.headSha?.trim() ? `conflict:${pull.headSha.trim()}` : null
        const alreadySent = this.requeuedConflictKeys.has(memoryKey)
            || (feedbackKey !== null && this.deps.store.taskFeedback.has(latest.id, feedbackKey))

        if (alreadySent) {
            return {
                taskId: latest.id,
                prNumber: pull.number,
                status: 'conflict_requeued',
                message: `PR #${pull.number} has merge conflicts; conflict fix already requested for commit ${shaToken.slice(0, 7)}`
            }
        }

        const prompt = buildConflictRequeuePrompt(pull)
        const meta: TaskFeedbackMeta = {
            prNumber: pull.number,
            ...(pull.headSha ? { headSha: pull.headSha } : {})
        }

        let delivered = false
        let wakeError: string | null = null

        if (latest.currentSessionId && this.deps.isSessionActive(latest.currentSessionId)) {
            try {
                await this.deps.sendMessage(latest.currentSessionId, prompt, meta)
                delivered = true
            } catch (error) {
                if (error instanceof RpcTargetMissingError) {
                    this.log(`sendMessage to ${latest.currentSessionId} skipped (offline); trying continueTask`)
                } else {
                    wakeError = error instanceof Error ? error.message : String(error)
                }
            }
        }

        if (!delivered) {
            try {
                const continued = await this.deps.continueTask(latest.id, namespace, {
                    origin: 'followup',
                    prompt
                })
                if (continued.outcome === 'started') {
                    delivered = true
                } else if (continued.outcome === 'already-running' && latest.currentSessionId) {
                    await this.deps.sendMessage(latest.currentSessionId, prompt, meta)
                    delivered = true
                } else {
                    wakeError = 'message' in continued && typeof continued.message === 'string'
                        ? continued.message
                        : continued.outcome
                }
            } catch (error) {
                wakeError = error instanceof Error ? error.message : String(error)
            }
        }

        if (!delivered) {
            return {
                taskId: latest.id,
                prNumber: pull.number,
                status: 'failed',
                message: `PR #${pull.number} has merge conflicts, and agent could not be woken${wakeError ? `: ${wakeError}` : ''}`
            }
        }

        this.requeuedConflictKeys.add(memoryKey)
        if (feedbackKey) {
            this.deps.store.taskFeedback.record(latest.id, feedbackKey)
        }

        let current = this.deps.store.tasks.getByNamespace(latest.id, namespace) ?? latest
        if (current.column !== 'running') {
            current = this.deps.store.tasks.move(latest.id, namespace, 'running') ?? current
        }
        this.deps.onTaskChanged?.(current)

        return {
            taskId: latest.id,
            prNumber: pull.number,
            status: 'conflict_requeued',
            message: `PR #${pull.number} has merge conflicts; requeued to agent for rebase and conflict resolution`
        }
    }
}
