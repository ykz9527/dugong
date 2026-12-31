import {
    getTaskKind,
    TaskPullRequestSchema,
    TaskSpawnConfigSchema,
    type TaskPullRequest,
    type WorktreeCommitsResponse
} from '@hapi/protocol'
import { buildFixPullBody } from '../bugReports/fixPrompt'
import type { Store, StoredTask } from '../store'
import { RpcTargetMissingError } from './rpcGateway'
import type { WorktreeProbeResult } from './taskWorktree'
import {
    createPull,
    findPullByHead,
    getDefaultBranch,
    getPull,
    getPullDiff,
    isGitHostOwner,
    mergePull,
    parseGitRemote,
    resolveGitHostTarget,
    type GetPullOptions,
    type GitHostFailure,
    type GitHostTarget,
    type MergePullMethod
} from '../gitHost'

/**
 * The review loop: turn a finished task's branch into a pull request, and keep
 * the task's view of that PR current.
 *
 * Two halves with deliberately different requirements:
 *
 *  - **Opening** a PR needs the machine. The branch only exists in the
 *    worktree on disk, so it has to be pushed from there, which means a live
 *    session to run the push through.
 *  - **Refreshing** one does not. Everything needed to query the forge is
 *    recoverable from the stored PR URL, so a task whose agent finished days
 *    ago still updates. This is the common case — tasks in review outlive
 *    their sessions — and making it depend on a session would have made the
 *    column mostly stale.
 *
 * Both use the hub's git host tokens, which belong to the owner and reach
 * every repo the owner can. So the whole loop is owner-only, like managing the
 * tokens: another namespace could otherwise point `origin` at the owner's
 * private repo and act on it with the owner's token.
 */

const PUSH_TIMEOUT_MS = 120_000
const REMOTE_TIMEOUT_MS = 15_000
const WORKTREE_COMMITS_TIMEOUT_MS = 10_000
const DEFAULT_BASE_REF_CANDIDATES = ['origin/main', 'origin/master', 'main', 'master'] as const

export type TaskReviewFailure =
    | GitHostFailure
    | { outcome: 'task-not-found' }
    | { outcome: 'no-branch'; message: string }
    | { outcome: 'no-session'; message: string }
    | { outcome: 'push-failed'; message: string }
    | { outcome: 'no-pull-request'; message: string }
    /** Called from a namespace other than the token owner's. */
    | { outcome: 'owner-only' }

export type TaskReviewResult<T> = { outcome: 'ok'; value: T } | TaskReviewFailure

export type RunCommand = (
    sessionId: string,
    options: { command: string; cwd?: string; timeout?: number }
) => Promise<{ success?: boolean; stdout?: string; stderr?: string; exitCode?: number; error?: string }>

export type TaskReviewDeps = {
    store: Store
    runCommand: RunCommand
    /** Optional liveness check for a session before sending read-only git RPCs. */
    isSessionActive?: (sessionId: string) => boolean
    /** Optional machine-level read-only worktree probe fallback when no live session is attached. */
    probeWorktree?: (task: StoredTask) => Promise<WorktreeProbeResult>
    /** Host-keyed forge tokens, read fresh per call so a newly added token
     *  takes effect without a hub restart. */
    readTokens: () => Promise<Record<string, string> | undefined>
    onTaskChanged?: (task: StoredTask) => void
    /** Fired once when a task's PR transitions into `merged` (in-app merge or external forge merge). */
    onPullMerged?: (namespace: string, pull: TaskPullRequest) => void
}

/**
 * Recover owner/repo/host from a stored PR URL.
 *
 * `https://github.com/owner/repo/pull/12` — the same shape GitHub Enterprise
 * uses. This is what lets refresh work without touching the machine.
 */
export function parsePullRequestUrl(url: string): { host: string; owner: string; repo: string; number: number | null } | null {
    try {
        const parsed = new URL(url)
        const segments = parsed.pathname.split('/').filter(Boolean)
        const pullIndex = segments.indexOf('pull')
        if (pullIndex < 2) return null
        const number = Number(segments[pullIndex + 1])
        return {
            host: parsed.hostname.toLowerCase(),
            owner: segments.slice(0, pullIndex - 1).join('/'),
            repo: segments[pullIndex - 1],
            number: Number.isInteger(number) && number > 0 ? number : null
        }
    } catch {
        return null
    }
}

/** Body text for a generated PR. The prompt is the most useful thing a
 *  reviewer can be handed; it is what the change was asked to do. */
export function buildPullBody(task: Pick<StoredTask, 'prompt' | 'id'>): string {
    const prompt = task.prompt.trim()
    const quoted = prompt
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n')
    return `${quoted}\n\n---\nOpened from dugong task \`${task.id}\`.`
}

export class TaskReviewService {
    private readonly deps: TaskReviewDeps

    constructor(deps: TaskReviewDeps) {
        this.deps = deps
    }

    async openPullRequest(
        taskId: string,
        namespace: string,
        options?: {
            baseBranch?: string
            title?: string
            draft?: boolean
            /** Replaces the default body, which quotes the task prompt. */
            body?: string
            /**
             * The worktree was written by an agent that may have been steered
             * (bug fix cards): push without running any hook.
             */
            untrustedWorktree?: boolean
        }
    ): Promise<TaskReviewResult<TaskPullRequest>> {
        if (!isGitHostOwner(namespace)) return { outcome: 'owner-only' }
        const store = this.deps.store
        const task = store.tasks.getByNamespace(taskId, namespace)
        if (!task) return { outcome: 'task-not-found' }

        if (!task.branch) {
            return {
                outcome: 'no-branch',
                message: 'This task has no branch to open a pull request from. Only worktree-isolated tasks produce one.'
            }
        }
        if (!task.currentSessionId) {
            return {
                outcome: 'no-session',
                message: 'Opening a pull request pushes the branch from the machine, which needs a live session. Resume the task first.'
            }
        }

        const cwd = task.worktreePath ?? task.workdir
        const sessionId = task.currentSessionId
        // A bug fix card, opened by hand: its prompt holds the report, which
        // must not reach a public PR, and its agent may have been steered.
        const fixOf = store.bugReports.getByFixTask(task.id)
        const untrusted = options?.untrustedWorktree === true || fixOf !== null

        const remote = await this.deps.runCommand(sessionId, {
            command: 'git remote get-url origin',
            cwd,
            timeout: REMOTE_TIMEOUT_MS
        })
        const remoteUrl = (remote.stdout ?? '').trim()
        if (remote.success === false || !remoteUrl) {
            return {
                outcome: 'rejected',
                message: remote.error ?? remote.stderr?.trim() ?? 'Repository has no `origin` remote'
            }
        }

        const target = resolveGitHostTarget(remoteUrl, await this.deps.readTokens())
        if (target.outcome !== 'ok') return target

        // Push before asking the forge for anything: a PR against a branch the
        // remote has never seen fails with a confusing 422.
        const push = await this.deps.runCommand(sessionId, {
            command: untrusted
                ? `git -c core.hooksPath=/dev/null push --no-verify --set-upstream origin ${shellQuote(task.branch)}`
                : `git push --set-upstream origin ${shellQuote(task.branch)}`,
            cwd,
            timeout: PUSH_TIMEOUT_MS
        })
        if (push.success === false) {
            return {
                outcome: 'push-failed',
                message: push.stderr?.trim() || push.error || 'git push failed'
            }
        }

        const baseBranch = options?.baseBranch ?? await this.resolveBaseBranch(target.value, task)
        if (typeof baseBranch !== 'string') return baseBranch

        const created = await createPull(target.value, {
            title: options?.title ?? task.title,
            body: options?.body ?? (fixOf ? buildFixPullBody(fixOf) : buildPullBody(task)),
            headBranch: task.branch,
            baseBranch,
            draft: options?.draft === true
        })

        if (created.outcome === 'already-exists') {
            // Adopt the PR that is already there instead of reporting a
            // conflict the operator would just have to resolve by hand.
            const existing = await findPullByHead(target.value, task.branch)
            if (existing.outcome !== 'ok') return existing
            return { outcome: 'ok', value: this.persist(task, namespace, existing.value) }
        }
        if (created.outcome !== 'ok') return created

        return { outcome: 'ok', value: this.persist(task, namespace, created.value) }
    }

    /** Re-read the stored PR from the forge. Needs no machine, no session. */
    async refreshPullRequest(
        taskId: string,
        namespace: string
    ): Promise<TaskReviewResult<TaskPullRequest>> {
        if (!isGitHostOwner(namespace)) return { outcome: 'owner-only' }
        const store = this.deps.store
        const task = store.tasks.getByNamespace(taskId, namespace)
        if (!task) return { outcome: 'task-not-found' }

        const stored = readStoredPull(task)
        if (!stored) {
            return { outcome: 'no-pull-request', message: 'This task has no pull request yet' }
        }

        const fresh = await this.readPull(stored.url, stored.number, { cached: stored })
        if (fresh.outcome !== 'ok') return fresh

        return { outcome: 'ok', value: this.persist(task, namespace, fresh.value) }
    }

    /**
     * Attach a PR the agent opened itself (`gh pr create`), seen in its output.
     *
     * The agent may have opened it from a branch of its own rather than the
     * card's, so the branch cannot vouch for it; these guards do instead.
     * A link alone could be any PR the agent happened to print, so it is
     * only taken when the PR was opened after the card, no other card has
     * it, and the card is not already tracking an open one.
     */
    async adoptPullRequest(
        taskId: string,
        namespace: string,
        url: string
    ): Promise<TaskReviewResult<TaskPullRequest>> {
        if (!isGitHostOwner(namespace)) return { outcome: 'owner-only' }
        const store = this.deps.store
        const task = store.tasks.getByNamespace(taskId, namespace)
        if (!task) return { outcome: 'task-not-found' }

        const stored = readStoredPull(task)
        if (stored?.url === url) return { outcome: 'ok', value: stored }
        if (stored?.state === 'open') {
            return { outcome: 'rejected', message: `Already tracking open pull request ${stored.url}` }
        }
        const claimedBy = store.tasks.list(namespace, { includeArchived: true }).find((other) =>
            other.id !== task.id && readStoredPull(other)?.url === url
        )
        if (claimedBy) {
            return { outcome: 'rejected', message: `${url} belongs to task ${claimedBy.id}` }
        }

        const number = parsePullRequestUrl(url)?.number ?? null
        if (number === null) return { outcome: 'rejected', message: `Not a pull request URL: ${url}` }
        const fresh = await this.readPull(url, number)
        if (fresh.outcome !== 'ok') return fresh
        if (fresh.value.openedAt !== undefined && fresh.value.openedAt < task.createdAt) {
            return { outcome: 'rejected', message: `${url} was opened before this task` }
        }

        return { outcome: 'ok', value: this.persist(task, namespace, fresh.value) }
    }

    private async readPull(
        url: string,
        number: number,
        options?: GetPullOptions
    ): Promise<TaskReviewResult<TaskPullRequest>> {
        const target = await this.targetForPull(url)
        if (target.outcome !== 'ok') return target
        return await getPull(target.value, number, options)
    }

    /** The unified diff of a PR the hub can read (dugong 2.0 automatic review). */
    async readPullDiff(pull: Pick<TaskPullRequest, 'url' | 'number'>): Promise<TaskReviewResult<string>> {
        const target = await this.targetForPull(pull.url)
        if (target.outcome !== 'ok') return target
        return await getPullDiff(target.value, pull.number)
    }

    /**
     * Merge the task's stored pull request on the forge (dugong 2.0 handoff action).
     * Passes the stored `headSha` so a push that landed after review cannot slip in.
     */
    async mergePullRequest(
        taskId: string,
        namespace: string,
        options?: { method?: MergePullMethod }
    ): Promise<TaskReviewResult<TaskPullRequest>> {
        if (!isGitHostOwner(namespace)) return { outcome: 'owner-only' }
        const store = this.deps.store
        const task = store.tasks.getByNamespace(taskId, namespace)
        if (!task) return { outcome: 'task-not-found' }

        const stored = readStoredPull(task)
        if (!stored) {
            return { outcome: 'no-pull-request', message: 'This task has no pull request yet' }
        }
        if (stored.state === 'merged') {
            return { outcome: 'ok', value: stored }
        }
        if (stored.state !== 'open') {
            return { outcome: 'rejected', message: `Pull request #${stored.number} is ${stored.state}` }
        }
        if (stored.isDraft) {
            return { outcome: 'rejected', message: `Pull request #${stored.number} is still a draft` }
        }

        const target = await this.targetForPull(stored.url)
        if (target.outcome !== 'ok') return target

        const merged = await mergePull(target.value, stored.number, {
            method: options?.method ?? 'squash',
            sha: stored.headSha
        })
        if (merged.outcome !== 'ok') return merged

        const refreshed = await getPull(target.value, stored.number, { cached: stored })
        const nextPull: TaskPullRequest = refreshed.outcome === 'ok'
            ? {
                ...refreshed.value,
                state: 'merged',
                mergeCommitSha: refreshed.value.mergeCommitSha ?? merged.value.sha
            }
            : {
                ...stored,
                state: 'merged',
                mergeCommitSha: merged.value.sha,
                checkedAt: Date.now()
            }
        return { outcome: 'ok', value: this.persist(task, namespace, nextPull) }
    }

    private async targetForPull(url: string): Promise<TaskReviewResult<GitHostTarget>> {
        const parsed = parsePullRequestUrl(url)
        if (!parsed) {
            return { outcome: 'rejected', message: `Could not parse pull request URL: ${url}` }
        }
        // Rebuild a target from the URL: `resolveGitHostTarget` takes a git
        // remote, and an https PR URL parses identically for these purposes.
        return resolveGitHostTarget(`https://${parsed.host}/${parsed.owner}/${parsed.repo}`, await this.deps.readTokens())
    }

    /** Drop the cached PR — used when it was opened against the wrong repo, or
     *  the operator wants the task to forget it. */
    forgetPullRequest(taskId: string, namespace: string): TaskReviewResult<StoredTask> {
        if (!isGitHostOwner(namespace)) return { outcome: 'owner-only' }
        const updated = this.deps.store.tasks.setPullRequest(taskId, namespace, null)
        if (!updated) return { outcome: 'task-not-found' }
        this.deps.onTaskChanged?.(updated)
        return { outcome: 'ok', value: updated }
    }

    /**
     * Safely inspect whether a worktree-isolated task without a PR has commits
     * ahead of `baseRef` (plus uncommitted dirty state), using strictly read-only
     * git commands (`--no-optional-locks`) with offline/timeout fault tolerance.
     */
    async checkWorktreeCommits(
        taskId: string,
        namespace: string
    ): Promise<TaskReviewResult<WorktreeCommitsResponse>> {
        const task = this.deps.store.tasks.getByNamespace(taskId, namespace)
        if (!task) return { outcome: 'task-not-found' }

        if (task.isolation !== 'worktree') {
            return {
                outcome: 'ok',
                value: {
                    hasCommitsAhead: false,
                    aheadCount: 0,
                    branch: task.branch,
                    baseRef: task.baseRef,
                    dirty: false,
                    reason: 'not_worktree'
                }
            }
        }

        if (!task.branch || !task.worktreePath) {
            return {
                outcome: 'ok',
                value: {
                    hasCommitsAhead: false,
                    aheadCount: 0,
                    branch: task.branch,
                    baseRef: task.baseRef,
                    dirty: false,
                    reason: 'no_worktree_or_branch'
                }
            }
        }

        if (readStoredPull(task) !== null) {
            return {
                outcome: 'ok',
                value: {
                    hasCommitsAhead: false,
                    aheadCount: 0,
                    branch: task.branch,
                    baseRef: task.baseRef,
                    dirty: false,
                    reason: 'has_pull_request'
                }
            }
        }

        const sessionId = task.currentSessionId
        const canUseSession = Boolean(
            sessionId && (this.deps.isSessionActive ? this.deps.isSessionActive(sessionId) : true)
        )

        if (canUseSession && sessionId) {
            const inspected = await this.inspectWorktreeCommitsViaSession(sessionId, task)
            if (inspected) {
                return { outcome: 'ok', value: inspected }
            }
        }

        if (this.deps.probeWorktree) {
            try {
                const probe = await this.deps.probeWorktree(task)
                return { outcome: 'ok', value: worktreeCommitsFromProbe(task, probe) }
            } catch {
                return {
                    outcome: 'ok',
                    value: {
                        hasCommitsAhead: false,
                        aheadCount: 0,
                        branch: task.branch,
                        baseRef: task.baseRef,
                        dirty: false,
                        reason: 'probe_failed'
                    }
                }
            }
        }

        return {
            outcome: 'ok',
            value: {
                hasCommitsAhead: false,
                aheadCount: 0,
                branch: task.branch,
                baseRef: task.baseRef,
                dirty: false,
                reason: 'session_offline'
            }
        }
    }

    private async inspectWorktreeCommitsViaSession(
        sessionId: string,
        task: StoredTask
    ): Promise<WorktreeCommitsResponse | null> {
        const cwd = task.worktreePath ?? task.workdir
        const runReadOnly = async (command: string) => {
            try {
                return await this.deps.runCommand(sessionId, {
                    command,
                    cwd,
                    timeout: WORKTREE_COMMITS_TIMEOUT_MS
                })
            } catch (error) {
                if (error instanceof RpcTargetMissingError) {
                    return { success: false, error: 'session_offline' }
                }
                const message = error instanceof Error ? error.message : String(error)
                return { success: false, error: message }
            }
        }

        const statusRes = await runReadOnly('git --no-optional-locks status --porcelain --untracked-files=normal')
        if (statusRes.success === false) {
            const errText = `${statusRes.error ?? ''} ${statusRes.stderr ?? ''}`.toLowerCase()
            if (errText.includes('session_offline') || errText.includes('offline') || errText.includes('not connected')) {
                return this.deps.probeWorktree ? null : {
                    hasCommitsAhead: false,
                    aheadCount: 0,
                    branch: task.branch,
                    baseRef: task.baseRef,
                    dirty: false,
                    reason: 'session_offline'
                }
            }
            if (errText.includes('timed out') || errText.includes('timeout')) {
                return {
                    hasCommitsAhead: false,
                    aheadCount: 0,
                    branch: task.branch,
                    baseRef: task.baseRef,
                    dirty: false,
                    reason: 'timeout'
                }
            }
            return this.deps.probeWorktree ? null : {
                hasCommitsAhead: false,
                aheadCount: 0,
                branch: task.branch,
                baseRef: task.baseRef,
                dirty: false,
                reason: 'git_error'
            }
        }

        const dirty = (statusRes.stdout ?? '').trim().length > 0
        const baseCandidates = await this.resolveWorktreeBaseCandidates(task.baseRef, runReadOnly)

        for (const candidate of baseCandidates) {
            const revList = await runReadOnly(
                `git --no-optional-locks rev-list --count ${shellQuote(`${candidate}..HEAD`)}`
            )
            if (revList.success === false) continue
            const rawCount = (revList.stdout ?? '').trim()
            if (!/^\d+$/.test(rawCount)) continue
            const aheadCount = Number.parseInt(rawCount, 10)
            return {
                hasCommitsAhead: aheadCount > 0,
                aheadCount,
                branch: task.branch,
                baseRef: candidate,
                dirty
            }
        }

        return {
            hasCommitsAhead: false,
            aheadCount: 0,
            branch: task.branch,
            baseRef: task.baseRef,
            dirty,
            reason: 'base_ref_unresolved'
        }
    }

    private async resolveWorktreeBaseCandidates(
        pinnedBaseRef: string | null,
        runReadOnly: (command: string) => Promise<{ success?: boolean; stdout?: string; stderr?: string; error?: string }>
    ): Promise<string[]> {
        const candidates: string[] = []
        const trimmedPinned = pinnedBaseRef?.trim() ?? ''
        if (trimmedPinned && isSafeGitRef(trimmedPinned)) {
            candidates.push(trimmedPinned)
            if (!trimmedPinned.startsWith('origin/') && !trimmedPinned.startsWith('refs/') && !/^[0-9a-f]{7,40}$/i.test(trimmedPinned)) {
                candidates.push(`origin/${trimmedPinned}`)
            }
            return candidates
        }

        const originHead = await runReadOnly('git --no-optional-locks symbolic-ref --quiet --short refs/remotes/origin/HEAD')
        const resolvedOriginHead = (originHead.stdout ?? '').trim()
        if (originHead.success !== false && resolvedOriginHead && isSafeGitRef(resolvedOriginHead)) {
            candidates.push(resolvedOriginHead)
        }
        for (const fallback of DEFAULT_BASE_REF_CANDIDATES) {
            if (!candidates.includes(fallback)) {
                candidates.push(fallback)
            }
        }
        return candidates
    }

    private async resolveBaseBranch(
        target: GitHostTarget,
        task: StoredTask
    ): Promise<string | TaskReviewFailure> {
        // The pinned base ref is the honest default: it is what the worktree
        // branched from. It may be a tag or a sha though, and a PR base has to
        // be a branch — so fall back to the repo default when it is not one.
        // A remote-tracking ref (`origin/main`) names the branch on the forge.
        const base = task.baseRef?.replace(/^(refs\/remotes\/origin\/|origin\/|refs\/heads\/)/, '')
        if (base && /^[\w./-]+$/.test(base) && !/^[0-9a-f]{7,40}$/i.test(base)) {
            return base
        }
        const fallback = await getDefaultBranch(target)
        return fallback.outcome === 'ok' ? fallback.value : fallback
    }

    private persist(task: StoredTask, namespace: string, pull: TaskPullRequest): TaskPullRequest {
        const before = this.deps.store.tasks.getByNamespace(task.id, namespace)
        if (!before) return pull
        const previous = readStoredPull(before)
        let updated = this.deps.store.tasks.setPullRequest(task.id, namespace, pull)
        if (!updated) return pull

        const justMerged = pull.state === 'merged' && previous?.state !== 'merged'
        let settledOnMerge = false
        if (justMerged) {
            const latestHandoff = this.deps.store.taskHandoffs.latest(updated.id)
            if (latestHandoff && (latestHandoff.decision === null || latestHandoff.decision === 'accepted')) {
                if (this.deps.store.taskHandoffs.decide(latestHandoff.id, 'merged')) {
                    settledOnMerge = true
                }
            }
            // Conversation cards stay in review for the next round; ordinary cards finish into done.
            if (!isConversationTask(updated) && updated.column !== 'running' && updated.archivedAt === null) {
                if (updated.column !== 'done' || this.deps.store.tasks.getActiveRun(updated.id) !== null) {
                    const moved = this.deps.store.tasks.move(updated.id, namespace, 'done')
                    if (moved) {
                        updated = moved
                        settledOnMerge = true
                    }
                }
            }
        }

        // Polling refreshes every open PR every 30 s; telling every browser
        // each time when only `checkedAt` moved would be pure noise.
        if (settledOnMerge || !samePullExceptCheckedAt(previous, pull)) {
            this.deps.onTaskChanged?.(updated)
        }
        if (justMerged) {
            this.deps.onPullMerged?.(namespace, pull)
        }
        return pull
    }
}

function isConversationTask(task: Pick<StoredTask, 'spawn'>): boolean {
    const parsed = TaskSpawnConfigSchema.safeParse(task.spawn)
    if (parsed.success) return getTaskKind({ spawn: parsed.data }) === 'conversation'
    if (task.spawn && typeof task.spawn === 'object' && 'kind' in task.spawn) {
        const kind = (task.spawn as { kind?: unknown }).kind
        return getTaskKind({ spawn: { kind: kind === 'conversation' ? 'conversation' : 'task' } }) === 'conversation'
    }
    return false
}

/** The task's stored PR. An unreadable snapshot counts as none: the task can open a new one. */
export function readStoredPull(task: Pick<StoredTask, 'pullRequest'>): TaskPullRequest | null {
    if (task.pullRequest === null) return null
    const parsed = TaskPullRequestSchema.safeParse(task.pullRequest)
    return parsed.success ? parsed.data : null
}

function samePullExceptCheckedAt(a: TaskPullRequest | null, b: TaskPullRequest): boolean {
    if (!a) return false
    // Both through the schema so key order cannot make equal snapshots differ.
    const normal = (pull: TaskPullRequest) => JSON.stringify(TaskPullRequestSchema.parse({ ...pull, checkedAt: 0 }))
    return normal(a) === normal(b)
}

/** Reject leading dashes or control chars so a ref cannot be interpreted as a git option. */
function isSafeGitRef(value: string): boolean {
    if (!value || value.startsWith('-')) return false
    if (value.includes('..') || value.includes('@{')) return false
    return /^[\w./~^@+-]+$/.test(value)
}

function worktreeCommitsFromProbe(task: StoredTask, probe: WorktreeProbeResult): WorktreeCommitsResponse {
    switch (probe.outcome) {
        case 'clean':
            return {
                hasCommitsAhead: false,
                aheadCount: 0,
                branch: probe.branch ?? task.branch,
                baseRef: task.baseRef,
                dirty: false
            }
        case 'unmerged':
            return {
                hasCommitsAhead: true,
                aheadCount: 1,
                branch: probe.branch ?? task.branch,
                baseRef: task.baseRef,
                dirty: false
            }
        case 'dirty':
            return {
                hasCommitsAhead: false,
                aheadCount: 0,
                branch: probe.branch ?? task.branch,
                baseRef: task.baseRef,
                dirty: probe.changedFiles > 0
            }
        case 'skipped':
            return {
                hasCommitsAhead: false,
                aheadCount: 0,
                branch: task.branch,
                baseRef: task.baseRef,
                dirty: false,
                reason: probe.reason
            }
        case 'not-a-worktree':
        case 'error':
            return {
                hasCommitsAhead: false,
                aheadCount: 0,
                branch: task.branch,
                baseRef: task.baseRef,
                dirty: false,
                reason: probe.outcome
            }
    }
}

/** Single-quote a branch name for `sh -c`. Branch names allow very little, but
 *  they are still attacker-influenced through a repo's refs. */
export function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`
}

export { parseGitRemote }
