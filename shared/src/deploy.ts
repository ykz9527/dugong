/**
 * One-tap deploys of merged bug fixes (design §4, level 3).
 *
 * The hub notices that a fix card's pull request was merged and starts a
 * deploy run. The run first checks every gate (build, tests, the reproduce
 * test, a dry run on a copy of the database). If they all pass, an admin
 * taps 「部署」. The run then swaps the programs, watches them, and rolls the
 * programs back by itself when something breaks.
 */

export const DEPLOY_RUN_STATUSES = [
    /** Running the gates. */
    'checking',
    /** Every gate passed; waiting for an admin to tap deploy. */
    'ready',
    'deploying',
    /** Swapped; watching for trouble. */
    'watching',
    'done',
    /** A gate or a step before the swap failed. Nothing changed. */
    'failed',
    /** Broke after the swap; the old programs are back. */
    'rolled_back',
    /** An admin said no. */
    'cancelled'
] as const
export type DeployRunStatus = typeof DEPLOY_RUN_STATUSES[number]

export const DEPLOY_RUN_ACTIVE: readonly DeployRunStatus[] = ['checking', 'deploying', 'watching']

/**
 * Which programs a change reaches. `web`: only the hub binary (it carries the
 * web assets). `hub`: the same, watched longer. `cli`: the hub and every
 * runner; running sessions keep the old code until they restart.
 */
export type DeployScope = 'web' | 'hub' | 'cli'

export type DeployStepStatus = 'running' | 'ok' | 'failed' | 'skipped'

export type DeployStep = {
    key: string
    label: string
    status: DeployStepStatus
    startedAt: number
    endedAt: number | null
    detail: string | null
}

export type DeployPull = {
    url: string
    number: number
    /** The commit the merge left on main. */
    mergeCommit: string
    /** Human-readable PR title (when available). */
    title?: string | null
    /** Originating task card title (when available). */
    taskTitle?: string | null
    /** Originating session id so admins can jump straight back to the conversation. */
    sessionId?: string | null
}

export type DeployRun = {
    id: string
    status: DeployRunStatus
    reportIds: string[]
    pulls: DeployPull[]
    /** The main commit being deployed; set once the run fetched it. */
    commit: string | null
    /** The commit that was live when the run started. */
    baseCommit: string | null
    scope: DeployScope | null
    steps: DeployStep[]
    error: string | null
    createdAt: number
    updatedAt: number
}

export type DeployRunListResponse = {
    /** False when this hub has no deploy config: the section stays hidden. */
    configured: boolean
    /** A rollback paused automatic checks until an admin starts one. */
    paused: boolean
    runs: DeployRun[]
    /** Merged PRs queued while another deploy run was active or awaiting confirmation. */
    pendingPulls?: DeployPull[]
}

export type DeployRunResponse = { run: DeployRun }

export type DeployInvestigateResponse = {
    run: DeployRun
    taskId: string
    sessionId: string | null
}
