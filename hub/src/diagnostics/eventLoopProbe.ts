import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import {
    createEventLoopStallSummary,
    type EventLoopIdleConfig,
    type EventLoopStallSummary,
    type EventLoopStallSummaryOptions,
    type EventLoopStallWindow
} from './eventLoopStallSummary'
import {
    getDefaultSyncCallTracker,
    readProcessCpuMs,
    type SyncCallTracker,
    type SyncOperationRecord
} from './syncCallTracker'

const PROBE_ENABLED_ENV = 'DUGONG_EVENT_LOOP_PROBE'
const PROBE_FILE_ENV = 'DUGONG_EVENT_LOOP_PROBE_FILE'
const DEFAULT_DIAGNOSTICS_DIR = 'diagnostics'
const DEFAULT_NDJSON_FILENAME = 'event-loop-delay.ndjson'

const DEFAULT_RESOLUTION_MS = 10
const DEFAULT_TICK_MS = 500
const DEFAULT_IDLE_AFTER_MS = 30_000
const DEFAULT_IDLE_TICK_MS = 2_000
const DEFAULT_WINDOW_MS = 60_000
const DEFAULT_REPORTABLE_MAX_GAP_MS = 100
const DEFAULT_LONG_GAP_MS = 1_000
const DEFAULT_MAX_COUNTED_GAP_MS = 60_000
const DEFAULT_SLEEP_WALL_DRIFT_MS = 5_000
const DEFAULT_MAX_RECENT_STALLS = 60
const MAX_PENDING_NDJSON_LINES = 64

interface EventLoopHistogram {
    enable(): boolean
    disable(): boolean
    reset(): void
    percentile(percentile: number): number
    readonly max: number
    readonly count: number
}

interface EventLoopTimerHandle {
    unref?: () => unknown
}

interface EventLoopProbeClock {
    readonly now: () => number
    readonly wallNow: () => number
    readonly cpuMs: () => number
}

interface EventLoopProbeTimers {
    readonly setTimeout: (callback: () => void, delayMs: number) => EventLoopTimerHandle
    readonly clearTimeout: (handle: EventLoopTimerHandle) => void
}

interface EventLoopHistogramSnapshot {
    readonly p50Ms: number
    readonly p99Ms: number
    readonly maxMs: number
    readonly samples: number
}

interface EventLoopStallWindowRecord extends EventLoopStallWindow {
    readonly endedAtMs: number
    readonly histogram: EventLoopHistogramSnapshot
}

interface EventLoopThresholds {
    readonly tickMs: number
    readonly idleAfterMs: number
    readonly idleTickMs: number
    readonly windowMs: number
    readonly reportableMaxGapMs: number
    readonly longGapMs: number
    readonly maxCountedGapMs: number
}

export interface EventLoopSnapshot {
    readonly enabled: boolean
    readonly running: boolean
    readonly uptimeMs: number
    readonly currentTickMs: number
    readonly thresholds: EventLoopThresholds
    readonly histogram: EventLoopHistogramSnapshot
    readonly totalStalls: number
    readonly totalStalledMs: number
    readonly uncountedMaxGapMs: number
    readonly windowsCompleted: number
    readonly recentStalls: readonly EventLoopStallWindowRecord[]
    readonly fileOutput: {
        readonly enabled: boolean
        readonly writeErrors: number
        readonly droppedLines: number
    }
}

export interface EventLoopProbe {
    start(): void
    stop(): Promise<void>
    getSnapshot(): EventLoopSnapshot
    getHealthLagP99Ms(): number | null
}

interface EventLoopProbeOptions {
    readonly dataDir?: string
    readonly env?: NodeJS.ProcessEnv
    readonly enabled?: boolean
    readonly persistToFile?: boolean
    readonly ndjsonFilePath?: string
    readonly resolutionMs?: number
    readonly subtractResolution?: boolean
    readonly tickMs?: number
    readonly idleAfterMs?: number
    readonly idleTickMs?: number
    readonly windowMs?: number
    readonly reportableMaxGapMs?: number
    readonly longGapMs?: number
    readonly maxCountedGapMs?: number
    readonly sleepWallDriftMs?: number
    readonly maxRecentStalls?: number
    readonly clock?: Partial<EventLoopProbeClock>
    readonly timers?: EventLoopProbeTimers
    readonly createHistogram?: (resolutionMs: number) => EventLoopHistogram
    readonly syncCallTracker?: SyncCallTracker
    readonly onWindow?: (record: EventLoopStallWindowRecord) => void
}

interface BoundedNdjsonWriter {
    enqueue(line: string): void
    flush(): Promise<void>
    stats(): { enabled: boolean; writeErrors: number; droppedLines: number }
}

const EMPTY_HISTOGRAM: EventLoopHistogramSnapshot = {
    p50Ms: 0,
    p99Ms: 0,
    maxMs: 0,
    samples: 0
}

function isDisabledEnvFlag(value: string | undefined): boolean {
    if (value === undefined) return false
    const normalized = value.trim().toLowerCase()
    return normalized === '0' || normalized === 'false' || normalized === 'off'
}

function isEnabledEnvFlag(value: string | undefined): boolean {
    if (value === undefined) return false
    const normalized = value.trim().toLowerCase()
    return normalized === '1' || normalized === 'true' || normalized === 'on'
}

function roundTwoDecimals(value: number): number {
    return Math.round(value * 100) / 100
}

function readHistogramSnapshot(
    histogram: EventLoopHistogram | null,
    offsetMs: number
): EventLoopHistogramSnapshot {
    if (!histogram || histogram.count <= 0) {
        return { ...EMPTY_HISTOGRAM }
    }
    const toDelayMs = (ns: number): number => {
        if (!Number.isFinite(ns)) return 0
        return roundTwoDecimals(Math.max(0, ns / 1e6 - offsetMs))
    }
    return {
        p50Ms: toDelayMs(histogram.percentile(50)),
        p99Ms: toDelayMs(histogram.percentile(99)),
        maxMs: toDelayMs(histogram.max),
        samples: histogram.count
    }
}

function createBoundedNdjsonWriter(filePath: string): BoundedNdjsonWriter {
    const queue: string[] = []
    let draining = false
    let dirEnsured = false
    let writeErrors = 0
    let droppedLines = 0
    let drainPromise: Promise<void> | null = null

    const startDrain = (): void => {
        if (draining) return
        draining = true
        drainPromise = (async () => {
            try {
                while (queue.length > 0) {
                    const batch = queue.splice(0, queue.length).join('')
                    try {
                        if (!dirEnsured) {
                            await mkdir(dirname(filePath), { recursive: true })
                            dirEnsured = true
                        }
                        await appendFile(filePath, batch, 'utf8')
                    } catch (error) {
                        dirEnsured = false
                        writeErrors += 1
                        if (writeErrors === 1) {
                            console.warn('[Diagnostics] Failed to append event-loop NDJSON:', error)
                        }
                    }
                }
            } finally {
                draining = false
                drainPromise = null
            }
        })()
    }

    return {
        enqueue(line: string): void {
            if (queue.length >= MAX_PENDING_NDJSON_LINES) {
                queue.shift()
                droppedLines += 1
            }
            queue.push(line)
            startDrain()
        },
        flush(): Promise<void> {
            return drainPromise ?? Promise.resolve()
        },
        stats(): { enabled: boolean; writeErrors: number; droppedLines: number } {
            return { enabled: true, writeErrors, droppedLines }
        }
    }
}

function resolveDefaultThresholds(options: EventLoopProbeOptions): EventLoopThresholds {
    return {
        tickMs: options.tickMs ?? DEFAULT_TICK_MS,
        idleAfterMs: options.idleAfterMs ?? DEFAULT_IDLE_AFTER_MS,
        idleTickMs: options.idleTickMs ?? DEFAULT_IDLE_TICK_MS,
        windowMs: options.windowMs ?? DEFAULT_WINDOW_MS,
        reportableMaxGapMs: options.reportableMaxGapMs ?? DEFAULT_REPORTABLE_MAX_GAP_MS,
        longGapMs: options.longGapMs ?? DEFAULT_LONG_GAP_MS,
        maxCountedGapMs: options.maxCountedGapMs ?? DEFAULT_MAX_COUNTED_GAP_MS
    }
}

function resolveNdjsonFilePath(options: EventLoopProbeOptions, env: NodeJS.ProcessEnv): string | null {
    if (options.ndjsonFilePath) {
        return options.ndjsonFilePath
    }
    const persistEnabled = options.persistToFile ?? isEnabledEnvFlag(env[PROBE_FILE_ENV])
    if (!persistEnabled || !options.dataDir) {
        return null
    }
    return join(options.dataDir, DEFAULT_DIAGNOSTICS_DIR, DEFAULT_NDJSON_FILENAME)
}

function toNdjsonLine(record: EventLoopStallWindowRecord): string {
    const payload: Record<string, unknown> = {
        t: record.endedAtMs,
        pid: process.pid,
        windowMs: record.windowMs,
        p50Ms: record.histogram.p50Ms,
        p99Ms: record.histogram.p99Ms,
        maxMs: record.histogram.maxMs,
        samples: record.histogram.samples,
        maxGapMs: record.maxGapMs,
        maxGapCpuMs: record.maxGapCpuMs,
        stallsSeen: record.stallsSeen,
        stalledMsSeen: record.stalledMsSeen,
        cpuMs: record.cpuMs,
        uncountedMaxGapMs: record.uncountedMaxGapMs,
        idleTickMaxCpuMs: record.idleTickMaxCpuMs
    }
    if (record.maxGapWallDriftMs !== undefined) {
        payload.maxGapWallDriftMs = record.maxGapWallDriftMs
    }
    if (record.longGapStartedAtMs !== undefined) {
        payload.longGapStartedAtMs = record.longGapStartedAtMs
    }
    if (record.longGapSyncCall) {
        const call: SyncOperationRecord = record.longGapSyncCall
        payload.longGapSyncCall = call
    }
    return `${JSON.stringify(payload)}\n`
}

export function createDisabledEventLoopSnapshot(): EventLoopSnapshot {
    return {
        enabled: false,
        running: false,
        uptimeMs: 0,
        currentTickMs: 0,
        thresholds: resolveDefaultThresholds({}),
        histogram: { ...EMPTY_HISTOGRAM },
        totalStalls: 0,
        totalStalledMs: 0,
        uncountedMaxGapMs: 0,
        windowsCompleted: 0,
        recentStalls: [],
        fileOutput: {
            enabled: false,
            writeErrors: 0,
            droppedLines: 0
        }
    }
}

export function createEventLoopProbe(options: EventLoopProbeOptions = {}): EventLoopProbe {
    const env = options.env ?? process.env
    const enabled = options.enabled ?? !isDisabledEnvFlag(env[PROBE_ENABLED_ENV])
    const thresholds = resolveDefaultThresholds(options)
    const resolutionMs = options.resolutionMs ?? DEFAULT_RESOLUTION_MS
    // Bun's monitorEventLoopDelay reports pure lag without resolution added; Node includes resolution.
    const subtractResolution = options.subtractResolution ?? (typeof process.versions.bun !== 'string')
    const histogramOffsetMs = subtractResolution ? resolutionMs : 0
    const sleepWallDriftMs = options.sleepWallDriftMs ?? DEFAULT_SLEEP_WALL_DRIFT_MS
    const maxRecentStalls = Math.max(1, options.maxRecentStalls ?? DEFAULT_MAX_RECENT_STALLS)

    const clock: EventLoopProbeClock = {
        now: options.clock?.now ?? (() => performance.now()),
        wallNow: options.clock?.wallNow ?? (() => Date.now()),
        cpuMs: options.clock?.cpuMs ?? (() => Math.max(0, readProcessCpuMs()))
    }
    const timers: EventLoopProbeTimers = options.timers ?? {
        setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
        clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
    }
    const buildHistogram = options.createHistogram
        ?? ((resolution: number) => monitorEventLoopDelay({ resolution }))
    const syncCalls = options.syncCallTracker ?? getDefaultSyncCallTracker()
    const ndjsonPath = enabled ? resolveNdjsonFilePath(options, env) : null
    const fileWriter = ndjsonPath ? createBoundedNdjsonWriter(ndjsonPath) : null

    const recentStalls: EventLoopStallWindowRecord[] = []
    let histogram: EventLoopHistogram | null = null
    let lastWindowHistogram: EventLoopHistogramSnapshot | null = null
    let stallSummary: EventLoopStallSummary | null = null
    let timerHandle: EventLoopTimerHandle | null = null
    let startedAtMs: number | null = null
    let stoppedAtMs: number | null = null
    let running = false
    let stopped = false
    let closedTotalStalls = 0
    let closedTotalStalledMs = 0
    let closedUncountedMaxGapMs = 0
    let windowsCompleted = 0

    const handleWindowClosed = (window: EventLoopStallWindow, _now: number, wallNow?: number): void => {
        const histogramSnapshot = readHistogramSnapshot(histogram, histogramOffsetMs)
        histogram?.reset()
        lastWindowHistogram = histogramSnapshot
        windowsCompleted += 1
        closedTotalStalls += window.stallsSeen
        closedTotalStalledMs += window.stalledMsSeen
        closedUncountedMaxGapMs = Math.max(closedUncountedMaxGapMs, window.uncountedMaxGapMs)

        const record: EventLoopStallWindowRecord = {
            ...window,
            endedAtMs: Math.round(wallNow ?? clock.wallNow()),
            histogram: histogramSnapshot
        }

        if (window.maxGapMs >= thresholds.reportableMaxGapMs || window.stallsSeen > 0) {
            if (recentStalls.length >= maxRecentStalls) {
                recentStalls.shift()
            }
            recentStalls.push(record)
        }

        options.onWindow?.(record)
        if (fileWriter) {
            fileWriter.enqueue(toNdjsonLine(record))
        }
    }

    const scheduleNext = (delayMs: number): void => {
        if (!running || stopped) return
        timerHandle = timers.setTimeout(() => {
            timerHandle = null
            if (!running || stopped || !stallSummary) return
            const nextDelayMs = stallSummary.tick(clock.now(), clock.cpuMs(), clock.wallNow())
            scheduleNext(nextDelayMs)
        }, delayMs)
        timerHandle.unref?.()
    }

    return {
        start(): void {
            if (!enabled || running || stopped) return
            const startNow = clock.now()
            const startWall = clock.wallNow()
            const startCpu = clock.cpuMs()
            startedAtMs = startNow
            running = true

            histogram = buildHistogram(resolutionMs)
            histogram.enable()
            syncCalls.setEnabled(true)

            const idleConfig: EventLoopIdleConfig = {
                afterMs: thresholds.idleAfterMs,
                tickMs: thresholds.idleTickMs
            }
            const summaryOptions: EventLoopStallSummaryOptions = {
                tickMs: thresholds.tickMs,
                idle: idleConfig,
                windowMs: thresholds.windowMs,
                reportableMaxGapMs: thresholds.reportableMaxGapMs,
                longGapMs: thresholds.longGapMs,
                maxCountedGapMs: thresholds.maxCountedGapMs,
                sleepWallDriftMs,
                syncCalls
            }
            stallSummary = createEventLoopStallSummary(
                startNow,
                summaryOptions,
                handleWindowClosed,
                startWall,
                startCpu
            )
            scheduleNext(thresholds.tickMs)
        },

        async stop(): Promise<void> {
            stopped = true
            const wasRunning = running
            running = false
            if (wasRunning && stoppedAtMs === null) {
                stoppedAtMs = clock.now()
            }
            if (timerHandle !== null) {
                timers.clearTimeout(timerHandle)
                timerHandle = null
            }
            if (histogram) {
                histogram.disable()
                histogram = null
            }
            if (wasRunning) {
                syncCalls.setEnabled(false)
            }
            await fileWriter?.flush()
        },

        getSnapshot(): EventLoopSnapshot {
            const openWindow = stallSummary?.currentOpenWindow()
            const liveHistogram = readHistogramSnapshot(histogram, histogramOffsetMs)
            const referenceNow = stoppedAtMs ?? clock.now()
            const uptimeMs = startedAtMs === null
                ? 0
                : Math.round(Math.max(0, referenceNow - startedAtMs))
            return {
                enabled,
                running,
                uptimeMs,
                currentTickMs: running && stallSummary ? stallSummary.currentTickMs() : 0,
                thresholds,
                histogram: liveHistogram,
                totalStalls: closedTotalStalls + (openWindow?.stallsSeen ?? 0),
                totalStalledMs: closedTotalStalledMs + (openWindow?.stalledMsSeen ?? 0),
                uncountedMaxGapMs: Math.max(closedUncountedMaxGapMs, openWindow?.uncountedMaxGapMs ?? 0),
                windowsCompleted,
                recentStalls: recentStalls.slice(),
                fileOutput: fileWriter
                    ? fileWriter.stats()
                    : { enabled: false, writeErrors: 0, droppedLines: 0 }
            }
        },

        getHealthLagP99Ms(): number | null {
            if (!enabled || !running) {
                return null
            }
            const live = readHistogramSnapshot(histogram, histogramOffsetMs)
            if (live.samples > 0) {
                return live.p99Ms
            }
            return lastWindowHistogram?.p99Ms ?? 0
        }
    }
}
