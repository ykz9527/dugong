import {
    getFlavorLabel,
    isMachineDiskLow,
    type AgentQuotaBucket,
    type MachineWorktreesResponse,
    type OfflineMachine,
    type TaskSchedule,
    type TaskSummary,
    type UsageQuotasResponse
} from '@hapi/protocol'
import { signInKey } from '@/lib/mutedSignIns'
import type { Machine } from '@/types/api'

/**
 * What the dispatch page warns about, one row per problem.
 *
 * Order is what stops work first: a machine gone, an agent signed out, a quota
 * spent, a disk full. Housekeeping comes last and is not red.
 */

export type AlertKind = 'offline' | 'signedOut' | 'quotaOut' | 'disk' | 'reports' | 'schedule' | 'quotaLow' | 'quotaUnknown'

export type AlertMessage = { key: string; params?: Record<string, string | number> }

export type DispatchAlert = {
    id: string
    kind: AlertKind
    minor: boolean
    message: AlertMessage
    /** `signInKey`s to silence; only sign-in problems can be. */
    mutes?: string[]
    action: { labelKey: string } & ({ to: '/console/machines' | '/console/usage' | '/console/reports' } | { taskId: string; sessionId: string | null })
}

/** A runner restart drops the connection for a moment. */
export const OFFLINE_AFTER_MS = 3 * 60 * 1000
/** Minimum consecutive quota read failures before surfacing a `quotaUnknown` notice. */
export const QUOTA_UNKNOWN_MIN_FAILURES = 3
/** Elapsed time (ms) since first read failure after which `quotaUnknown` surfaces. */
export const QUOTA_UNKNOWN_AFTER_MS = 15 * 60 * 1000
/** Faster silent retry interval while failing quota readings are still below alert threshold. */
export const QUOTA_TRANSIENT_RETRY_MS = 60 * 1000
/** Steady retry interval once failures have surfaced or an account is unauthenticated. */
export const QUOTA_RETRY_MS = 3 * 60 * 1000

const QUOTA_LOW_REMAINING_PCT = 5
const BYTES_PER_GIB = 1024 * 1024 * 1024

export type QuotaFailureEntry = {
    firstFailedAt: number
    consecutiveFailures: number
}

export type QuotaFailureMap = ReadonlyMap<string, QuotaFailureEntry>

export type AlertInput = {
    now: number
    machines: readonly Machine[]
    offline: readonly OfflineMachine[]
    worktrees: MachineWorktreesResponse['summaries']
    quotas: UsageQuotasResponse['machines']
    /** Consecutive read failures tracked per `signInKey(machineId, agent)` or `machineId`. */
    quotaFailures?: QuotaFailureMap
    mutedSignIns: ReadonlySet<string>
    schedules: readonly TaskSchedule[]
    tasks: readonly TaskSummary[]
    reports: AlertMessage | null
    formatAgo: (at: number) => string
    formatReset: (at: number) => string
    bucketName: (bucket: AgentQuotaBucket) => string
    /** An agent whose quota could not be read, with what was left at `at`. */
    formatLastKnown: (agent: string, left: number, at: number) => string
}

/**
 * Advance per-account / per-machine quota read failure tracking from a fresh
 * `/api/usage/quotas` snapshot. Any reading that recovers (non-`error`) is
 * cleared immediately.
 */
export function updateQuotaFailures(
    previous: QuotaFailureMap,
    machines: UsageQuotasResponse['machines'],
    now: number
): Map<string, QuotaFailureEntry> {
    const next = new Map<string, QuotaFailureEntry>()
    for (const machine of machines) {
        for (const account of machine.accounts) {
            if (account.status !== 'error') continue
            const key = signInKey(machine.machineId, account.agent)
            const prior = previous.get(key)
            next.set(
                key,
                prior
                    ? { firstFailedAt: prior.firstFailedAt, consecutiveFailures: prior.consecutiveFailures + 1 }
                    : { firstFailedAt: now, consecutiveFailures: 1 }
            )
        }
        if (machine.error && machine.accounts.length === 0) {
            const prior = previous.get(machine.machineId)
            next.set(
                machine.machineId,
                prior
                    ? { firstFailedAt: prior.firstFailedAt, consecutiveFailures: prior.consecutiveFailures + 1 }
                    : { firstFailedAt: now, consecutiveFailures: 1 }
            )
        }
    }
    return next
}

/**
 * Whether a quota read failure has persisted long enough (or repeated enough
 * times) to warrant surfacing a `quotaUnknown` notice.
 */
export function isQuotaFailureSurfaced(entry: QuotaFailureEntry | undefined, now: number): boolean {
    if (!entry) return false
    return entry.consecutiveFailures >= QUOTA_UNKNOWN_MIN_FAILURES
        || (now - entry.firstFailedAt) >= QUOTA_UNKNOWN_AFTER_MS
}

/**
 * When to read the quotas again. Transient read failures retry silently on a
 * shorter backoff (`QUOTA_TRANSIENT_RETRY_MS`); surfaced failures and
 * unauthenticated sign-ins keep a steadier `QUOTA_RETRY_MS` cadence.
 */
export function quotaRetryInterval(
    machines: UsageQuotasResponse['machines'],
    muted: ReadonlySet<string>,
    quotaFailures?: QuotaFailureMap,
    now: number = Date.now()
): number | false {
    let hasTransientError = false
    let hasSteadyRetry = false

    for (const machine of machines) {
        for (const account of machine.accounts) {
            const key = signInKey(machine.machineId, account.agent)
            if (muted.has(key)) continue
            if (account.status === 'error') {
                if (isQuotaFailureSurfaced(quotaFailures?.get(key), now)) {
                    hasSteadyRetry = true
                } else {
                    hasTransientError = true
                }
            } else if (account.status === 'unauthenticated') {
                hasSteadyRetry = true
            }
        }
        if (machine.error && machine.accounts.length === 0) {
            if (isQuotaFailureSurfaced(quotaFailures?.get(machine.machineId), now)) {
                hasSteadyRetry = true
            } else {
                hasTransientError = true
            }
        }
    }

    if (hasTransientError) return QUOTA_TRANSIENT_RETRY_MS
    if (hasSteadyRetry) return QUOTA_RETRY_MS
    return false
}

function formatGiB(bytes: number): string {
    const gib = bytes / BYTES_PER_GIB
    return gib >= 100 ? `${Math.round(gib)} GB` : `${gib.toFixed(1)} GB`
}

export function machineName(machine: Machine): string {
    return machine.metadata?.displayName || machine.metadata?.host || machine.id
}

export function isDiskLow(health: Machine['health']): boolean {
    if (!health?.diskTotalBytes) return false
    return isMachineDiskLow(health)
}

function usedPercent(freeBytes: number, totalBytes: number): number {
    return Math.round((totalBytes - freeBytes) / totalBytes * 100)
}

export function buildDispatchAlerts(input: AlertInput): DispatchAlert[] {
    const alerts: DispatchAlert[] = []
    const usage = { labelKey: 'console.dispatch.alert.action.quota', to: '/console/usage' as const }

    for (const machine of input.offline) {
        if (input.now - machine.lastSeenAt < OFFLINE_AFTER_MS) continue
        const running = input.tasks.filter((task) => task.archivedAt === null && task.column === 'running' && task.machineId === machine.id).length
        alerts.push({
            id: `offline:${machine.id}`, kind: 'offline', minor: false,
            message: {
                key: running > 0 ? 'console.dispatch.alert.offlineRunning' : 'console.dispatch.alert.offline',
                params: { machine: machine.name, ago: input.formatAgo(machine.lastSeenAt), count: running }
            },
            action: { labelKey: 'console.dispatch.alert.action.machine', to: '/console/machines' }
        })
    }

    const low: DispatchAlert[] = []
    const unknown: DispatchAlert[] = []
    const quotaFailures = input.quotaFailures ?? new Map<string, QuotaFailureEntry>()
    // Machines signed in to one account share its quota: say it once.
    const reported = new Set<string>()
    for (const machine of input.quotas) {
        const signedOut: string[] = []
        const signedOutKeys: string[] = []
        const unread: string[] = []
        for (const account of machine.accounts) {
            const agent = getFlavorLabel(account.agent)
            const muteKey = signInKey(machine.machineId, account.agent)
            // A signed-out CLI may also just time out, so muting covers both.
            const muted = input.mutedSignIns.has(muteKey)
            if (account.status === 'unauthenticated' && !muted) {
                signedOut.push(agent)
                signedOutKeys.push(muteKey)
            }
            if (account.status === 'error' && !muted && isQuotaFailureSurfaced(quotaFailures.get(muteKey), input.now)) {
                const { buckets, updatedAt } = account.lastKnown ?? { buckets: [], updatedAt: 0 }
                unread.push(buckets.length > 0
                    ? input.formatLastKnown(agent, Math.round(Math.min(...buckets.map((bucket) => bucket.remainingPercent))), updatedAt)
                    : agent)
            }
            for (const bucket of account.buckets) {
                if (bucket.remainingPercent > QUOTA_LOW_REMAINING_PCT) continue
                const isOut = bucket.remainingPercent <= 0
                const owner = account.accountLabel ?? machine.machineId
                const key = `${account.agent}:${owner}:${bucket.id}`
                if (reported.has(key)) continue
                reported.add(key)
                ;(isOut ? alerts : low).push({
                    id: `quota:${key}`, kind: isOut ? 'quotaOut' : 'quotaLow', minor: false,
                    message: {
                        key: `console.dispatch.alert.${isOut ? 'quotaOut' : 'quotaLow'}${bucket.resetsAt ? 'Resets' : ''}`,
                        params: {
                            machine: machine.machineName, agent, bucket: input.bucketName(bucket),
                            left: Math.round(bucket.remainingPercent),
                            reset: bucket.resetsAt ? input.formatReset(bucket.resetsAt) : ''
                        }
                    },
                    action: usage
                })
            }
        }
        if (signedOut.length > 0) {
            alerts.push({
                id: `signedOut:${machine.machineId}`, kind: 'signedOut', minor: false,
                message: { key: 'console.dispatch.alert.signedOut', params: { machine: machine.machineName, agents: signedOut.join(', ') } },
                action: usage, mutes: signedOutKeys
            })
        }
        const machineErrorSurfaced = Boolean(
            machine.error
            && machine.accounts.length === 0
            && isQuotaFailureSurfaced(quotaFailures.get(machine.machineId), input.now)
        )
        if (unread.length > 0 || machineErrorSurfaced) {
            unknown.push({
                id: `quotaUnknown:${machine.machineId}`, kind: 'quotaUnknown', minor: true,
                message: unread.length > 0
                    ? { key: 'console.dispatch.alert.quotaUnknown', params: { machine: machine.machineName, agents: unread.join(', ') } }
                    : { key: 'console.dispatch.alert.quotaUnknownAll', params: { machine: machine.machineName } },
                action: usage
            })
        }
    }

    const reclaimable = new Map(input.worktrees.map((entry) => [entry.machineId, entry.reclaimableCount]))
    for (const machine of input.machines) {
        if (!machine.active || !isDiskLow(machine.health)) continue
        const { diskFreeBytes = 0, diskTotalBytes = 1 } = machine.health ?? {}
        const count = reclaimable.get(machine.id) ?? 0
        alerts.push({
            id: `disk:${machine.id}`, kind: 'disk', minor: false,
            message: {
                key: count > 0 ? 'console.dispatch.alert.diskReclaimable' : 'console.dispatch.alert.disk',
                params: { machine: machineName(machine), free: formatGiB(diskFreeBytes), pct: usedPercent(diskFreeBytes, diskTotalBytes), count }
            },
            action: { labelKey: 'console.dispatch.alert.action.clean', to: '/console/machines' }
        })
    }

    if (input.reports) {
        alerts.push({
            id: 'reports', kind: 'reports', minor: false, message: input.reports,
            action: { labelKey: 'console.dispatch.alert.reportsCta', to: '/console/reports' }
        })
    }

    const taskById = new Map(input.tasks.map((task) => [task.id, task]))
    for (const schedule of input.schedules) {
        const task = taskById.get(schedule.taskId)
        // Paused by hand or with its card is a choice; anything else is the hub giving up.
        if (!task || schedule.enabled || !schedule.pausedReason || schedule.pausedReason === 'user' || schedule.pausedReason === 'archived') continue
        alerts.push({
            id: `schedule:${task.id}`, kind: 'schedule', minor: false,
            message: {
                key: schedule.pausedReason === 'failures' ? 'console.dispatch.alert.scheduleFailed' : 'console.dispatch.alert.schedulePaused',
                params: { title: task.title }
            },
            action: { labelKey: 'console.dispatch.alert.action.task', taskId: task.id, sessionId: task.currentSessionId }
        })
    }

    const order: AlertKind[] = ['offline', 'signedOut', 'quotaOut', 'disk', 'reports', 'schedule']
    return [...alerts.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind)), ...low, ...unknown]
}
