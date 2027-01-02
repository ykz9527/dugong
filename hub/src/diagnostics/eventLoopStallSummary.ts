import type { SyncOperationRecord } from './syncCallTracker'

/** Below this share of CPU time since the previous tick, the loop is considered quiet. */
const BUSY_CPU_SHARE = 0.01
const DEFAULT_LONG_GAP_MS = 1_000
/** Positive wall-clock jump over monotonic time indicating host sleep/resume. */
const DEFAULT_SLEEP_WALL_DRIFT_MS = 5_000

export interface EventLoopIdleConfig {
    readonly afterMs: number
    readonly tickMs: number
}

export interface EventLoopStallSummaryOptions {
    readonly tickMs: number
    readonly idle?: EventLoopIdleConfig
    readonly windowMs: number
    readonly reportableMaxGapMs: number
    readonly stallThresholdMs?: number
    readonly longGapMs?: number
    readonly maxCountedGapMs?: number
    readonly sleepWallDriftMs?: number
    readonly syncCalls?: {
        longest(): SyncOperationRecord | null
        reset(nextTickDueAtMs: number): void
    }
}

export interface EventLoopStallWindow {
    readonly windowMs: number
    readonly maxGapMs: number
    readonly maxGapCpuMs: number
    readonly stallsSeen: number
    readonly stalledMsSeen: number
    readonly cpuMs: number
    readonly uncountedMaxGapMs: number
    readonly idleTickMaxCpuMs: number
    readonly maxGapWallDriftMs?: number
    readonly longGapStartedAtMs?: number
    readonly longGapSyncCall?: SyncOperationRecord
}

interface EventLoopOpenWindowState {
    readonly stallsSeen: number
    readonly stalledMsSeen: number
    readonly uncountedMaxGapMs: number
}

export interface EventLoopStallSummary {
    tick(now: number, cpuMs?: number, wallNow?: number): number
    currentTickMs(): number
    currentOpenWindow(): EventLoopOpenWindowState
}

interface OpenWindow {
    startedAtMs: number
    maxGapMs: number
    maxGapCpuMs: number
    stallsSeen: number
    stalledMsSeen: number
    cpuMs: number
    uncountedMaxGapMs: number
    idleTickMaxCpuMs: number
    maxGapWallDriftMs?: number
    longGapStartedAtMs?: number
    longGapSyncCall?: SyncOperationRecord
}

function createOpenWindow(startedAtMs: number): OpenWindow {
    return {
        startedAtMs,
        maxGapMs: 0,
        maxGapCpuMs: 0,
        stallsSeen: 0,
        stalledMsSeen: 0,
        cpuMs: 0,
        uncountedMaxGapMs: 0,
        idleTickMaxCpuMs: 0
    }
}

function closeWindow(window: OpenWindow, endMs: number): EventLoopStallWindow {
    return {
        windowMs: Math.round(Math.max(0, endMs - window.startedAtMs)),
        maxGapMs: Math.round(window.maxGapMs),
        maxGapCpuMs: Math.round(window.maxGapCpuMs),
        stallsSeen: window.stallsSeen,
        stalledMsSeen: Math.round(window.stalledMsSeen),
        cpuMs: Math.round(window.cpuMs),
        uncountedMaxGapMs: Math.round(window.uncountedMaxGapMs),
        idleTickMaxCpuMs: Math.round(window.idleTickMaxCpuMs),
        ...(window.maxGapWallDriftMs === undefined
            ? {}
            : { maxGapWallDriftMs: Math.round(window.maxGapWallDriftMs) }),
        ...(window.longGapStartedAtMs === undefined
            ? {}
            : { longGapStartedAtMs: window.longGapStartedAtMs }),
        ...(window.longGapSyncCall ? { longGapSyncCall: window.longGapSyncCall } : {})
    }
}

export function createEventLoopStallSummary(
    startedAt: number,
    options: EventLoopStallSummaryOptions,
    onWindowClosed: (window: EventLoopStallWindow, now: number, wallNow?: number) => void,
    startedWallAt?: number,
    startedCpuMs?: number
): EventLoopStallSummary {
    const { tickMs, idle, windowMs, reportableMaxGapMs, syncCalls } = options
    const stallThresholdMs = options.stallThresholdMs ?? reportableMaxGapMs
    const longGapMs = options.longGapMs ?? DEFAULT_LONG_GAP_MS
    const maxCountedGapMs = options.maxCountedGapMs ?? Infinity
    const sleepWallDriftMs = options.sleepWallDriftMs ?? DEFAULT_SLEEP_WALL_DRIFT_MS

    let lastTick = startedAt
    let lastWallMs = startedWallAt
    let lastCpuMs = startedCpuMs
    let intervalMs = tickMs
    let quietSince = startedAt
    let window = createOpenWindow(startedAt)

    const measureGap = (
        elapsedMs: number,
        tickCpuMs: number,
        now: number,
        wallNow: number | undefined,
        wallDriftMs: number | undefined
    ): void => {
        const gapMs = Math.max(0, elapsedMs - intervalMs)
        const exceedsCountedCap = elapsedMs >= maxCountedGapMs
        const exceedsSleepDrift = wallDriftMs !== undefined && wallDriftMs >= sleepWallDriftMs && gapMs > 0
        if (exceedsCountedCap || exceedsSleepDrift) {
            if (gapMs > window.uncountedMaxGapMs) {
                window.uncountedMaxGapMs = gapMs
                if (window.maxGapMs === 0 && wallDriftMs !== undefined) {
                    window.maxGapWallDriftMs = wallDriftMs
                }
            }
            return
        }

        if (gapMs > window.maxGapMs) {
            window.maxGapMs = gapMs
            window.maxGapCpuMs = tickCpuMs
            window.maxGapWallDriftMs = wallDriftMs
            if (gapMs >= longGapMs) {
                window.longGapStartedAtMs = wallNow !== undefined
                    ? Math.round(wallNow - gapMs)
                    : Math.round(now - gapMs)
                window.longGapSyncCall = syncCalls?.longest() ?? undefined
            }
        }

        if (gapMs >= stallThresholdMs) {
            window.stallsSeen += 1
            window.stalledMsSeen += gapMs
        }
    }

    syncCalls?.reset(startedAt + intervalMs)

    return {
        tick(now: number, cpuMs = 0, wallNow?: number): number {
            const elapsedMs = Math.max(0, now - lastTick)
            const tickCpuMs = lastCpuMs === undefined ? 0 : Math.max(0, cpuMs - lastCpuMs)
            window.cpuMs += tickCpuMs
            if (intervalMs !== tickMs) {
                window.idleTickMaxCpuMs = Math.max(window.idleTickMaxCpuMs, tickCpuMs)
            }

            const wallDriftMs = wallNow === undefined || lastWallMs === undefined
                ? undefined
                : wallNow - lastWallMs - elapsedMs

            measureGap(elapsedMs, tickCpuMs, now, wallNow, wallDriftMs)

            const gapMs = Math.max(0, elapsedMs - intervalMs)
            const isBusy = elapsedMs > 0 && tickCpuMs >= elapsedMs * BUSY_CPU_SHARE
            if (isBusy || gapMs >= reportableMaxGapMs) {
                quietSince = now
            }
            intervalMs = idle && now - quietSince >= idle.afterMs ? idle.tickMs : tickMs

            lastTick = now
            lastWallMs = wallNow ?? lastWallMs
            lastCpuMs = cpuMs
            syncCalls?.reset(now + intervalMs)

            if (now - window.startedAtMs >= windowMs) {
                const closed = closeWindow(window, now)
                window = createOpenWindow(now)
                onWindowClosed(closed, now, wallNow)
            }

            return intervalMs
        },
        currentTickMs(): number {
            return intervalMs
        },
        currentOpenWindow(): EventLoopOpenWindowState {
            return {
                stallsSeen: window.stallsSeen,
                stalledMsSeen: Math.round(window.stalledMsSeen),
                uncountedMaxGapMs: Math.round(window.uncountedMaxGapMs)
            }
        }
    }
}
