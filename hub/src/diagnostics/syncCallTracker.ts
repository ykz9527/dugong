const MAX_NESTED_CALLS = 8
const MAX_SYNC_LABEL_CHARS = 160
const UNTRACKED_CALL = -2

export interface SyncOperationRecord {
    readonly source: string
    readonly label: string
    readonly startedAtMs: number
    readonly durationMs: number
    readonly cpuMs?: number
}

export interface SyncCallTracker {
    setEnabled(enabled: boolean): void
    isEnabled(): boolean
    enter(source: string, label: string): number
    exit(startedAt: number, source: string, label: string): void
    track<T>(source: string, label: string, fn: () => T): T
    longest(): SyncOperationRecord | null
    reset(nextTickDueAtMs?: number): void
}

interface SyncCallTrackerClock {
    readonly now?: () => number
    readonly wallNow?: () => number
    readonly readCpuMs?: () => number
}

/** Reads main-thread CPU time in ms when available, falling back to process CPU time on Bun. */
export function readProcessCpuMs(): number {
    const proc = process as NodeJS.Process & {
        threadCpuUsage?: () => NodeJS.CpuUsage
    }
    if (typeof proc.threadCpuUsage === 'function') {
        const { user, system } = proc.threadCpuUsage()
        return (user + system) / 1_000
    }
    if (typeof process.cpuUsage === 'function') {
        const { user, system } = process.cpuUsage()
        return (user + system) / 1_000
    }
    return -1
}

function sanitizeSyncLabel(source: string, label: string): string {
    let cleaned = label.replace(/\s+/g, ' ').trim()
    if (source.startsWith('http.')) {
        const queryIdx = cleaned.indexOf('?')
        if (queryIdx !== -1) {
            cleaned = cleaned.slice(0, queryIdx)
        }
    } else if (source.startsWith('sqlite.') || source.startsWith('sql.')) {
        cleaned = cleaned.replace(/'(?:[^']|'')*(?:'|$)/g, "'?'")
    }
    return cleaned.length > MAX_SYNC_LABEL_CHARS
        ? cleaned.slice(0, MAX_SYNC_LABEL_CHARS)
        : cleaned
}

function roundMs(value: number): number {
    return Math.round(value * 100) / 100
}

function createSyncCallTracker(clock: SyncCallTrackerClock = {}): SyncCallTracker {
    const readNow = clock.now ?? (() => performance.now())
    const readWallNow = clock.wallNow ?? (() => Date.now())
    const readCpu = clock.readCpuMs ?? readProcessCpuMs

    let recording = false
    const nestedSources: string[] = Array.from({ length: MAX_NESTED_CALLS }, () => '')
    const nestedLabels: string[] = Array.from({ length: MAX_NESTED_CALLS }, () => '')
    const nestedStarts: number[] = Array.from({ length: MAX_NESTED_CALLS }, () => 0)
    const nestedCpuStarts: number[] = Array.from({ length: MAX_NESTED_CALLS }, () => -1)
    let depth = 0

    let longestSource = ''
    let longestLabel = ''
    let longestStartedAtMs = 0
    let longestDurationMs = -1
    let longestOverlapMs = 0
    let longestCpuMs: number | undefined
    let countFrom = 0

    const resetLongest = (nextTickDueAtMs = 0): void => {
        longestSource = ''
        longestLabel = ''
        longestStartedAtMs = 0
        longestDurationMs = -1
        longestOverlapMs = 0
        longestCpuMs = undefined
        countFrom = nextTickDueAtMs
    }

    const clearStack = (): void => {
        for (let i = 0; i < MAX_NESTED_CALLS; i += 1) {
            nestedSources[i] = ''
            nestedLabels[i] = ''
            nestedStarts[i] = 0
            nestedCpuStarts[i] = -1
        }
        depth = 0
    }

    const enter = (source: string, label: string): number => {
        if (!recording) {
            return UNTRACKED_CALL
        }
        const startedAt = readNow()
        if (depth < MAX_NESTED_CALLS) {
            nestedSources[depth] = source
            nestedLabels[depth] = label
            nestedStarts[depth] = startedAt
            nestedCpuStarts[depth] = readCpu()
        }
        depth += 1
        return startedAt
    }

    const exit = (startedAt: number, source: string, label: string): void => {
        if (startedAt === UNTRACKED_CALL) {
            return
        }
        if (depth > 0) {
            depth -= 1
        }
        let startCpuMs = -1
        if (depth < MAX_NESTED_CALLS) {
            startCpuMs = nestedCpuStarts[depth]
            nestedSources[depth] = ''
            nestedLabels[depth] = ''
            nestedStarts[depth] = 0
            nestedCpuStarts[depth] = -1
        }
        if (!recording) {
            return
        }
        const endedAt = readNow()
        const overlapMs = endedAt - Math.max(startedAt, countFrom)
        const durationMs = Math.max(0, endedAt - startedAt)
        const beatsLongest = overlapMs > longestOverlapMs
            || (overlapMs === longestOverlapMs && durationMs > longestDurationMs)
        if (overlapMs > 0 && beatsLongest) {
            const endCpuMs = startCpuMs >= 0 ? readCpu() : -1
            const cpuMs = startCpuMs >= 0 && endCpuMs >= 0
                ? Math.max(0, endCpuMs - startCpuMs)
                : undefined
            longestSource = source
            longestLabel = sanitizeSyncLabel(source, label)
            longestStartedAtMs = Math.round(readWallNow() - durationMs)
            longestDurationMs = durationMs
            longestOverlapMs = overlapMs
            longestCpuMs = cpuMs
        }
    }

    const track = <T>(source: string, label: string, fn: () => T): T => {
        if (!recording) {
            return fn()
        }
        const startedAt = enter(source, label)
        try {
            return fn()
        } finally {
            exit(startedAt, source, label)
        }
    }

    const longest = (): SyncOperationRecord | null => {
        if (longestOverlapMs <= 0) {
            return null
        }
        return {
            source: longestSource,
            label: longestLabel,
            startedAtMs: longestStartedAtMs,
            durationMs: roundMs(longestDurationMs),
            ...(longestCpuMs === undefined ? {} : { cpuMs: roundMs(longestCpuMs) })
        }
    }

    return {
        setEnabled(enabled: boolean): void {
            recording = enabled
            if (!enabled) {
                clearStack()
                resetLongest(0)
            }
        },
        isEnabled(): boolean {
            return recording
        },
        enter,
        exit,
        track,
        longest,
        reset: resetLongest
    }
}

const defaultSyncCallTracker = createSyncCallTracker()

export function getDefaultSyncCallTracker(): SyncCallTracker {
    return defaultSyncCallTracker
}

export function isSyncOperationTrackingEnabled(): boolean {
    return defaultSyncCallTracker.isEnabled()
}

export function enterSyncOperation(source: string, label: string): number {
    return defaultSyncCallTracker.enter(source, label)
}

export function exitSyncOperation(startedAt: number, source: string, label: string): void {
    defaultSyncCallTracker.exit(startedAt, source, label)
}

export function trackSyncOperation<T>(source: string, label: string, fn: () => T): T {
    return defaultSyncCallTracker.track(source, label, fn)
}

export function createSyncCallTrackerForTests(clock?: SyncCallTrackerClock): SyncCallTracker {
    return createSyncCallTracker(clock)
}
