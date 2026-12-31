import {
    TaskSpawnConfigSchema,
    detectQuotaOrAuthUnavailable,
    formatTaskErrorText,
    type AgentQuotaAccount
} from '@hapi/protocol'
import type { StoredTask } from '../store'

/** Default cooldown window after a machine+flavor hits quota exhaustion or auth failure. */
const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60_000

type QuotaDegradedEntry = {
    machineId: string
    flavor: string
    reason: string | null
    degradedAt: number
    expiresAt: number
}

type QuotaHealthTrackerOptions = {
    cooldownMs?: number
    now?: () => number
}

function normalizeFlavor(flavor: string | null | undefined): string | null {
    const trimmed = flavor?.trim().toLowerCase() ?? ''
    return trimmed.length > 0 ? trimmed : null
}

function makeKey(machineId: string, flavor: string): string {
    return `${machineId}\0${flavor}`
}

function extractTaskFlavor(task: Pick<StoredTask, 'spawn'>): string | null {
    const parsed = TaskSpawnConfigSchema.safeParse(task.spawn)
    if (parsed.success) return normalizeFlavor(parsed.data.flavor)
    if (task.spawn && typeof task.spawn === 'object' && 'flavor' in task.spawn) {
        const raw = (task.spawn as { flavor?: unknown }).flavor
        return typeof raw === 'string' ? normalizeFlavor(raw) : null
    }
    return null
}

/**
 * Lightweight in-memory cooldown tracker for machine+flavor quota/auth health.
 *
 * When a task blocks on quota exhaustion or authentication errors, or when the
 * usage probe reports an unauthenticated / exhausted account, the affected
 * `(machineId, flavor)` pair enters a cooldown window so machine selection
 * steers new work away from it. Successful runs, healthy quota readings, or
 * cooldown expiration automatically restore the machine.
 */
export class QuotaHealthTracker {
    private readonly entries = new Map<string, QuotaDegradedEntry>()
    private readonly cooldownMs: number
    private readonly nowFn: () => number

    constructor(options?: QuotaHealthTrackerOptions) {
        const rawCooldown = options?.cooldownMs ?? DEFAULT_QUOTA_COOLDOWN_MS
        this.cooldownMs = Number.isFinite(rawCooldown) && rawCooldown > 0
            ? Math.floor(rawCooldown)
            : DEFAULT_QUOTA_COOLDOWN_MS
        this.nowFn = options?.now ?? Date.now
    }

    private now(overrideNow?: number): number {
        return overrideNow ?? this.nowFn()
    }

    private pruneExpired(now: number): void {
        for (const [key, entry] of this.entries) {
            if (entry.expiresAt <= now) {
                this.entries.delete(key)
            }
        }
    }

    markDegraded(
        machineId: string,
        flavor: string,
        options?: { reason?: string | null; ttlMs?: number; now?: number }
    ): void {
        const trimmedMachine = machineId.trim()
        const normalizedFlavor = normalizeFlavor(flavor)
        if (!trimmedMachine || !normalizedFlavor) return

        const currentTime = this.now(options?.now)
        const ttl = options?.ttlMs !== undefined && Number.isFinite(options.ttlMs) && options.ttlMs > 0
            ? Math.floor(options.ttlMs)
            : this.cooldownMs
        this.entries.set(makeKey(trimmedMachine, normalizedFlavor), {
            machineId: trimmedMachine,
            flavor: normalizedFlavor,
            reason: options?.reason?.trim() || null,
            degradedAt: currentTime,
            expiresAt: currentTime + ttl
        })
    }

    markHealthy(machineId: string, flavor: string): boolean {
        const trimmedMachine = machineId.trim()
        const normalizedFlavor = normalizeFlavor(flavor)
        if (!trimmedMachine || !normalizedFlavor) return false
        return this.entries.delete(makeKey(trimmedMachine, normalizedFlavor))
    }

    clearMachine(machineId: string): void {
        const prefix = `${machineId.trim()}\0`
        for (const key of this.entries.keys()) {
            if (key.startsWith(prefix)) {
                this.entries.delete(key)
            }
        }
    }

    isDegraded(machineId: string, flavor: string, now?: number): boolean {
        const trimmedMachine = machineId.trim()
        const normalizedFlavor = normalizeFlavor(flavor)
        if (!trimmedMachine || !normalizedFlavor) return false

        const currentTime = this.now(now)
        const key = makeKey(trimmedMachine, normalizedFlavor)
        const entry = this.entries.get(key)
        if (!entry) return false
        if (entry.expiresAt <= currentTime) {
            this.entries.delete(key)
            return false
        }
        return true
    }

    getDegradedMachineIds(flavor: string | null | undefined, now?: number): Set<string> {
        const normalizedFlavor = normalizeFlavor(flavor)
        const result = new Set<string>()
        if (!normalizedFlavor) return result

        const currentTime = this.now(now)
        this.pruneExpired(currentTime)
        for (const entry of this.entries.values()) {
            if (entry.flavor === normalizedFlavor) {
                result.add(entry.machineId)
            }
        }
        return result
    }

    getDegradedFlavorsForMachine(machineId: string, now?: number): string[] {
        const trimmedMachine = machineId.trim()
        if (!trimmedMachine) return []

        const currentTime = this.now(now)
        this.pruneExpired(currentTime)
        const flavors: string[] = []
        for (const entry of this.entries.values()) {
            if (entry.machineId === trimmedMachine) {
                flavors.push(entry.flavor)
            }
        }
        return flavors.sort()
    }

    listEntries(now?: number): QuotaDegradedEntry[] {
        const currentTime = this.now(now)
        this.pruneExpired(currentTime)
        return [...this.entries.values()]
    }

    /**
     * Inspect a task update:
     * - If blocked with a quota/auth failure, enter cooldown for `(machineId, flavor)`.
     * - If settled successfully into `review` or `done` with no error, clear cooldown.
     */
    recordTaskState(
        task: Pick<StoredTask, 'machineId' | 'column' | 'lastRunStatus' | 'lastError' | 'spawn' | 'archivedAt'>,
        now?: number
    ): void {
        if (!task.machineId) return
        const flavor = extractTaskFlavor(task)
        if (!flavor) return

        if (task.column === 'blocked') {
            const formatted = formatTaskErrorText(task.lastError, 'zh-CN')
            const detected = detectQuotaOrAuthUnavailable(formatted ?? task.lastError)
            if (detected.matched) {
                this.markDegraded(task.machineId, flavor, {
                    reason: detected.reason ?? formatted ?? task.lastError ?? 'quota or auth unavailable',
                    now
                })
            }
            return
        }

        if (
            task.archivedAt === null
            && (task.column === 'review' || task.column === 'done')
            && task.lastRunStatus === 'succeeded'
            && !task.lastError
        ) {
            this.markHealthy(task.machineId, flavor)
        }
    }

    /**
     * Update quota degradation state from live machine quota probe accounts.
     */
    recordUsageQuotas(
        machineId: string,
        accounts: readonly AgentQuotaAccount[],
        now?: number
    ): void {
        for (const account of accounts) {
            const flavor = normalizeFlavor(account.agent)
            if (!flavor) continue

            if (account.status === 'unauthenticated') {
                this.markDegraded(machineId, flavor, {
                    reason: account.note?.trim() || 'unauthenticated',
                    now
                })
                continue
            }

            if (account.spendControlReached) {
                this.markDegraded(machineId, flavor, {
                    reason: account.note?.trim() || 'spend control reached',
                    now
                })
                continue
            }

            if (account.status === 'ok') {
                const exhaustedBucket = account.buckets.find((bucket) => bucket.remainingPercent <= 0)
                if (exhaustedBucket) {
                    this.markDegraded(machineId, flavor, {
                        reason: `${exhaustedBucket.label} exhausted`,
                        now
                    })
                    continue
                }
                const lowBucket = account.buckets.find((bucket) => bucket.remainingPercent <= 5)
                if (!lowBucket) {
                    this.markHealthy(machineId, flavor)
                }
            }
        }
    }
}
