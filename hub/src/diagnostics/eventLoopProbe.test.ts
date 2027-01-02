import { afterEach, describe, expect, it } from 'bun:test'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEventLoopProbe } from './eventLoopProbe'
import { createSyncCallTrackerForTests } from './syncCallTracker'

interface FakeHistogram {
    enabled: boolean
    resetCount: number
    p50Ns: number
    p99Ns: number
    maxNs: number
    count: number
    enable(): boolean
    disable(): boolean
    reset(): void
    percentile(p: number): number
    readonly max: number
}

function createFakeHistogram(initial = { p50Ms: 0.4, p99Ms: 1.8, maxMs: 2.5, count: 10 }): FakeHistogram {
    const state = {
        enabled: false,
        resetCount: 0,
        p50Ns: initial.p50Ms * 1e6,
        p99Ns: initial.p99Ms * 1e6,
        maxNs: initial.maxMs * 1e6,
        count: initial.count
    }
    return {
        get enabled() {
            return state.enabled
        },
        set enabled(value: boolean) {
            state.enabled = value
        },
        get resetCount() {
            return state.resetCount
        },
        set resetCount(value: number) {
            state.resetCount = value
        },
        get p50Ns() {
            return state.p50Ns
        },
        set p50Ns(value: number) {
            state.p50Ns = value
        },
        get p99Ns() {
            return state.p99Ns
        },
        set p99Ns(value: number) {
            state.p99Ns = value
        },
        get maxNs() {
            return state.maxNs
        },
        set maxNs(value: number) {
            state.maxNs = value
        },
        get count() {
            return state.count
        },
        set count(value: number) {
            state.count = value
        },
        enable(): boolean {
            state.enabled = true
            return true
        },
        disable(): boolean {
            state.enabled = false
            return true
        },
        reset(): void {
            state.resetCount += 1
            state.count = 0
            state.p50Ns = 0
            state.p99Ns = 0
            state.maxNs = 0
        },
        percentile(p: number): number {
            if (p <= 50) return state.p50Ns
            return state.p99Ns
        },
        get max(): number {
            return state.maxNs
        }
    }
}

function createProbeHarness(options: {
    dataDir?: string
    env?: NodeJS.ProcessEnv
    enabled?: boolean
    persistToFile?: boolean
    ndjsonFilePath?: string
    windowMs?: number
    maxRecentStalls?: number
    maxCountedGapMs?: number
    sleepWallDriftMs?: number
    subtractResolution?: boolean
} = {}) {
    let monoMs = 1_000
    let wallMs = 1_750_000_000_000
    let cpuMs = 100
    let pending: { callback: () => void; delayMs: number; unrefCount: number; cleared: boolean } | null = null
    const scheduledDelays: number[] = []
    let unrefTotal = 0
    const histogram = createFakeHistogram()
    const syncTracker = createSyncCallTrackerForTests({
        now: () => monoMs,
        wallNow: () => wallMs,
        readCpuMs: () => cpuMs
    })
    const emittedWindows: ReturnType<ReturnType<typeof createEventLoopProbe>['getSnapshot']>['recentStalls'][number][] = []

    const probe = createEventLoopProbe({
        dataDir: options.dataDir,
        env: options.env ?? {},
        enabled: options.enabled,
        persistToFile: options.persistToFile,
        ndjsonFilePath: options.ndjsonFilePath,
        windowMs: options.windowMs ?? 60_000,
        maxRecentStalls: options.maxRecentStalls ?? 60,
        maxCountedGapMs: options.maxCountedGapMs ?? 60_000,
        sleepWallDriftMs: options.sleepWallDriftMs ?? 5_000,
        subtractResolution: options.subtractResolution ?? false,
        clock: {
            now: () => monoMs,
            wallNow: () => wallMs,
            cpuMs: () => cpuMs
        },
        timers: {
            setTimeout: (callback, delayMs) => {
                scheduledDelays.push(delayMs)
                const handle = {
                    callback,
                    delayMs,
                    unrefCount: 0,
                    cleared: false,
                    unref() {
                        handle.unrefCount += 1
                        unrefTotal += 1
                        return handle
                    }
                }
                pending = handle
                return handle
            },
            clearTimeout: (handle) => {
                const typed = handle as { cleared?: boolean }
                typed.cleared = true
                if (pending === handle) {
                    pending = null
                }
            }
        },
        createHistogram: () => histogram,
        syncCallTracker: syncTracker,
        onWindow: (record) => {
            emittedWindows.push(record)
        }
    })

    const advance = (elapsedMs: number, deltaCpuMs = 0, wallDriftMs = 0): void => {
        monoMs += elapsedMs
        wallMs += elapsedMs + wallDriftMs
        cpuMs += deltaCpuMs
    }

    const fireTick = (elapsedMs?: number, deltaCpuMs = 0, wallDriftMs = 0): void => {
        if (!pending) {
            throw new Error('No pending timer scheduled')
        }
        const current = pending
        pending = null
        advance(elapsedMs ?? current.delayMs, deltaCpuMs, wallDriftMs)
        current.callback()
    }

    return {
        probe,
        histogram,
        syncTracker,
        emittedWindows,
        scheduledDelays,
        get monoMs() {
            return monoMs
        },
        get wallMs() {
            return wallMs
        },
        get unrefTotal() {
            return unrefTotal
        },
        get hasPendingTimer() {
            return pending !== null
        },
        advance,
        fireTick
    }
}

const tempDirs: string[] = []

afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('EventLoopProbe', () => {
    it('keeps quiet windows out of recentStalls and resets histogram on window close', async () => {
        const h = createProbeHarness({ windowMs: 2_000 })
        h.probe.start()
        expect(h.histogram.enabled).toBe(true)
        expect(h.unrefTotal).toBe(1)

        // Four quiet 500ms ticks with tiny 20ms jitter (< 100ms reportable threshold)
        h.fireTick(520, 1)
        h.fireTick(510, 1)
        h.fireTick(500, 1)
        h.fireTick(500, 1)

        const snapshot = h.probe.getSnapshot()
        expect(snapshot.enabled).toBe(true)
        expect(snapshot.running).toBe(true)
        expect(snapshot.windowsCompleted).toBe(1)
        expect(snapshot.totalStalls).toBe(0)
        expect(snapshot.totalStalledMs).toBe(0)
        expect(snapshot.recentStalls).toEqual([])
        expect(h.histogram.resetCount).toBe(1)
        expect(h.emittedWindows).toHaveLength(1)
        expect(h.emittedWindows[0].maxGapMs).toBe(20)
        expect(h.emittedWindows[0].histogram).toEqual({
            p50Ms: 0.4,
            p99Ms: 1.8,
            maxMs: 2.5,
            samples: 10
        })

        // Health p99 falls back to the last closed window right after reset
        expect(h.probe.getHealthLagP99Ms()).toBe(1.8)

        await h.probe.stop()
        expect(h.histogram.enabled).toBe(false)
        expect(h.hasPendingTimer).toBe(false)
        expect(h.syncTracker.isEnabled()).toBe(false)
    })

    it('counts stalls exceeding reportableMaxGapMs (>100ms) accurately', async () => {
        const h = createProbeHarness({ windowMs: 3_000 })
        h.probe.start()

        // First stall: 160ms gap
        h.fireTick(660, 140)
        expect(h.probe.getSnapshot().totalStalls).toBe(1)
        expect(h.probe.getSnapshot().totalStalledMs).toBe(160)

        // Normal tick: 30ms gap (below 100ms)
        h.fireTick(530, 5)
        // Second stall: 340ms gap
        h.fireTick(840, 310)
        // Close window
        h.fireTick(1_000, 10) // gap 500ms -> third stall and crosses windowMs (3030 >= 3000)

        const snapshot = h.probe.getSnapshot()
        expect(snapshot.windowsCompleted).toBe(1)
        expect(snapshot.totalStalls).toBe(3)
        expect(snapshot.totalStalledMs).toBe(160 + 340 + 500)
        expect(snapshot.recentStalls).toHaveLength(1)
        const record = snapshot.recentStalls[0]
        expect(record.stallsSeen).toBe(3)
        expect(record.stalledMsSeen).toBe(1_000)
        expect(record.maxGapMs).toBe(500)
        expect(record.maxGapCpuMs).toBe(10)
        expect(record.longGapStartedAtMs).toBeUndefined()
        expect(record.longGapSyncCall).toBeUndefined()

        await h.probe.stop()
    })

    it('attributes long gaps (>=1000ms) to the longest overlapping sync operation and sanitizes labels', async () => {
        const h = createProbeHarness({ windowMs: 3_000 })
        h.probe.start()
        // Initial tick due time is monoMs(1_000) + 500 = 1_500.

        // 1. Call finishing BEFORE tick due time (1_500) must be ignored.
        h.advance(100, 0) // mono=1_100
        const earlyToken = h.syncTracker.enter('sqlite.messages', 'addMessage')
        h.advance(250, 200) // mono=1_350
        h.syncTracker.exit(earlyToken, 'sqlite.messages', 'addMessage')

        // 2. Call overlapping due time by 150ms (1_400 -> 1_650).
        h.advance(50, 0) // mono=1_400
        const mediumToken = h.syncTracker.enter('sqlite.messages', 'getMessages')
        h.advance(250, 180) // mono=1_650
        h.syncTracker.exit(mediumToken, 'sqlite.messages', 'getMessages')

        // 3. Nested long call overlapping due time by 1_200ms (1_650 -> 2_850) with sensitive query & long label.
        const longLabel = `GET /api/sessions/${'a'.repeat(220)}?token=super-secret-value`
        h.syncTracker.track('http.api', longLabel, () => {
            h.advance(100, 80) // mono=1_750
            h.syncTracker.track('sqlite.store', "SELECT * FROM sessions WHERE token = 'secret-literal'", () => {
                h.advance(200, 150) // mono=1_950 (overlap 200ms < outer 1_200ms)
            })
            h.advance(900, 750) // mono=2_850
        })

        // Fire overdue tick at mono=2_860 (elapsed from 1_000 is 1_860, gap = 1_360 >= 1_000).
        const expectedLongGapStartedAtMs = Math.round((h.wallMs + 10) - 1_360)
        h.fireTick(10, 5)

        // Close window with quiet ticks.
        h.fireTick(500, 0)
        h.fireTick(700, 0)

        const snapshot = h.probe.getSnapshot()
        expect(snapshot.recentStalls).toHaveLength(1)
        const record = snapshot.recentStalls[0]
        expect(record.maxGapMs).toBe(1_360)
        expect(record.longGapStartedAtMs).toBe(expectedLongGapStartedAtMs)
        expect(record.longGapSyncCall).toBeDefined()
        expect(record.longGapSyncCall?.source).toBe('http.api')
        expect(record.longGapSyncCall?.label.length).toBeLessThanOrEqual(160)
        expect(record.longGapSyncCall?.label).not.toContain('super-secret-value')
        expect(record.longGapSyncCall?.durationMs).toBe(1_200)
        expect(record.longGapSyncCall?.cpuMs).toBe(980)

        await h.probe.stop()
    })

    it('redacts SQL string literals, survives deep nesting (>8) and thrown errors in syncCallTracker', () => {
        let now = 1_000
        let wall = 1_750_000_000_000
        let cpu = 50
        const tracker = createSyncCallTrackerForTests({
            now: () => now,
            wallNow: () => wall,
            readCpuMs: () => cpu
        })

        // Disabled mode: short-circuits without recording
        expect(tracker.track('sqlite.query', 'noop', () => 42)).toBe(42)
        expect(tracker.longest()).toBeNull()

        tracker.setEnabled(true)
        tracker.reset(1_100)

        // Nested 10 levels deep (> MAX_NESTED_CALLS = 8), innermost throws after overlapping countFrom
        const runNested = (level: number): void => {
            tracker.track('sqlite.query', `SELECT * FROM t WHERE key = 'secret-${level}'`, () => {
                now += 30
                wall += 30
                cpu += 10
                if (level < 10) {
                    runNested(level + 1)
                } else {
                    now += 500
                    wall += 500
                    cpu += 400
                    throw new Error('boom')
                }
            })
        }

        expect(() => runNested(1)).toThrow('boom')
        const longest = tracker.longest()
        expect(longest).not.toBeNull()
        expect(longest?.source).toBe('sqlite.query')
        expect(longest?.label).toBe("SELECT * FROM t WHERE key = '?'")
        expect(longest?.label).not.toContain('secret-')
        expect(longest?.durationMs).toBe(800)
    })

    it('records host sleep and gaps exceeding maxCountedGapMs as uncountedMaxGapMs without false stalls', async () => {
        const h = createProbeHarness({
            windowMs: 10_000,
            maxCountedGapMs: 60_000,
            sleepWallDriftMs: 5_000
        })
        h.probe.start()

        // Case 1: Monotonic elapsed exceeds maxCountedGapMs (75_000 >= 60_000)
        h.fireTick(75_000, 10)
        const afterCap = h.probe.getSnapshot()
        expect(afterCap.windowsCompleted).toBe(1)
        expect(afterCap.totalStalls).toBe(0)
        expect(afterCap.totalStalledMs).toBe(0)
        expect(afterCap.recentStalls).toEqual([])
        expect(afterCap.uncountedMaxGapMs).toBe(74_500)

        // Case 2: Wall clock jumped +25_000ms ahead of monotonic clock (host suspend/resume)
        // with 1_200ms wakeup jitter on a 500ms tick.
        h.fireTick(1_700, 5, 25_000)
        // Finish window cleanly
        for (let i = 0; i < 18; i += 1) {
            h.fireTick(500, 0)
        }
        const afterSleepDrift = h.probe.getSnapshot()
        expect(afterSleepDrift.windowsCompleted).toBe(2)
        expect(afterSleepDrift.totalStalls).toBe(0)
        expect(afterSleepDrift.totalStalledMs).toBe(0)
        expect(afterSleepDrift.recentStalls).toEqual([])
        expect(h.emittedWindows[1].uncountedMaxGapMs).toBe(1_200)
        expect(h.emittedWindows[1].maxGapWallDriftMs).toBe(25_000)

        await h.probe.stop()
    })

    it('steps down tick interval after 30s quiet and immediately recovers on busy or late ticks', async () => {
        const h = createProbeHarness({ windowMs: 120_000 })
        h.probe.start()
        expect(h.scheduledDelays.at(-1)).toBe(500)

        // 59 quiet 500ms ticks -> 29_500ms elapsed (< 30_000ms), stays at 500ms
        for (let i = 0; i < 59; i += 1) {
            h.fireTick(500, 0)
        }
        expect(h.probe.getSnapshot().currentTickMs).toBe(500)
        expect(h.scheduledDelays.at(-1)).toBe(500)

        // 60th quiet tick -> 30_000ms quiet, steps down to 2_000ms
        h.fireTick(500, 0)
        expect(h.probe.getSnapshot().currentTickMs).toBe(2_000)
        expect(h.scheduledDelays.at(-1)).toBe(2_000)

        // Quiet idle tick -> stays at 2_000ms
        h.fireTick(2_000, 5)
        expect(h.probe.getSnapshot().currentTickMs).toBe(2_000)

        // Busy tick (>= 1% CPU of 2_000ms = 20ms) -> immediately restores 500ms
        h.fireTick(2_000, 30)
        expect(h.probe.getSnapshot().currentTickMs).toBe(500)
        expect(h.scheduledDelays.at(-1)).toBe(500)

        // Step down again after another 30s quiet
        for (let i = 0; i < 60; i += 1) {
            h.fireTick(500, 0)
        }
        expect(h.probe.getSnapshot().currentTickMs).toBe(2_000)

        // Late tick during idle (2_180ms => 180ms gap >= 100ms) -> immediately restores 500ms
        h.fireTick(2_180, 0)
        expect(h.probe.getSnapshot().currentTickMs).toBe(500)

        await h.probe.stop()
    })

    it('caps recentStalls ring buffer and writes opt-in async NDJSON to temp dataDir', async () => {
        const dataDir = await mkdtemp(join(tmpdir(), 'dugong-el-probe-'))
        tempDirs.push(dataDir)

        const h = createProbeHarness({
            dataDir,
            env: { DUGONG_EVENT_LOOP_PROBE_FILE: '1' },
            windowMs: 500,
            maxRecentStalls: 3
        })
        h.probe.start()

        const gaps = [150, 250, 350, 450, 550]
        for (const gap of gaps) {
            h.fireTick(500 + gap, 20)
        }

        const snapshot = h.probe.getSnapshot()
        expect(snapshot.windowsCompleted).toBe(5)
        expect(snapshot.totalStalls).toBe(5)
        expect(snapshot.totalStalledMs).toBe(150 + 250 + 350 + 450 + 550)
        expect(snapshot.recentStalls).toHaveLength(3)
        expect(snapshot.recentStalls.map((w) => w.maxGapMs)).toEqual([350, 450, 550])
        expect(snapshot.fileOutput.enabled).toBe(true)

        await h.probe.stop()

        const ndjsonPath = join(dataDir, 'diagnostics', 'event-loop-delay.ndjson')
        const raw = await readFile(ndjsonPath, 'utf8')
        const lines = raw.trim().split('\n').map((line) => JSON.parse(line) as { maxGapMs: number; stallsSeen: number })
        expect(lines).toHaveLength(5)
        expect(lines.map((line) => line.maxGapMs)).toEqual([150, 250, 350, 450, 550])
        expect(lines.every((line) => line.stallsSeen === 1)).toBe(true)
    })

    it('does not write NDJSON by default and tolerates file write errors gracefully', async () => {
        const dataDir = await mkdtemp(join(tmpdir(), 'dugong-el-probe-err-'))
        tempDirs.push(dataDir)

        // Default (no DUGONG_EVENT_LOOP_PROBE_FILE): never writes to disk
        const defaultHarness = createProbeHarness({ dataDir, windowMs: 500 })
        defaultHarness.probe.start()
        defaultHarness.fireTick(700, 10)
        await defaultHarness.probe.stop()

        const defaultPath = join(dataDir, 'diagnostics', 'event-loop-delay.ndjson')
        await expect(access(defaultPath)).rejects.toThrow()

        // Write error resilience: point NDJSON path under a regular file (ENOTDIR)
        const blockingFile = join(dataDir, 'not-a-directory')
        await writeFile(blockingFile, 'occupied', 'utf8')
        const failingHarness = createProbeHarness({
            ndjsonFilePath: join(blockingFile, 'event-loop-delay.ndjson'),
            windowMs: 500
        })
        failingHarness.probe.start()
        failingHarness.fireTick(700, 10)
        await failingHarness.probe.stop()

        const snapshot = failingHarness.probe.getSnapshot()
        expect(snapshot.fileOutput.enabled).toBe(true)
        expect(snapshot.fileOutput.writeErrors).toBeGreaterThanOrEqual(1)
        expect(snapshot.recentStalls).toHaveLength(1)
    })

    it('stays completely inert when disabled via DUGONG_EVENT_LOOP_PROBE=0', async () => {
        const h = createProbeHarness({
            env: { DUGONG_EVENT_LOOP_PROBE: '0' }
        })
        h.probe.start()

        expect(h.histogram.enabled).toBe(false)
        expect(h.hasPendingTimer).toBe(false)
        expect(h.syncTracker.isEnabled()).toBe(false)
        expect(h.probe.getHealthLagP99Ms()).toBeNull()

        const snapshot = h.probe.getSnapshot()
        expect(snapshot.enabled).toBe(false)
        expect(snapshot.running).toBe(false)
        expect(snapshot.currentTickMs).toBe(0)
        expect(snapshot.recentStalls).toEqual([])

        await h.probe.stop()
    })

    it('runs cleanly against real monitorEventLoopDelay and releases resources on stop', async () => {
        const probe = createEventLoopProbe({
            env: {},
            tickMs: 25,
            windowMs: 60_000
        })
        probe.start()
        try {
            await new Promise((resolve) => setTimeout(resolve, 40))
            const lagP99 = probe.getHealthLagP99Ms()
            expect(typeof lagP99).toBe('number')
            expect(lagP99).toBeGreaterThanOrEqual(0)
            const snapshot = probe.getSnapshot()
            expect(snapshot.enabled).toBe(true)
            expect(snapshot.running).toBe(true)
            expect(snapshot.uptimeMs).toBeGreaterThan(0)
            expect(snapshot.histogram.samples).toBeGreaterThan(0)
        } finally {
            await probe.stop()
        }
        expect(probe.getSnapshot().running).toBe(false)
        expect(probe.getHealthLagP99Ms()).toBeNull()
    })
})
