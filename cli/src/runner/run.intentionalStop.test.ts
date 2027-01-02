import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { startRunnerControlServer } from './controlServer'

// Exercise the real runner closure end to end so the test can observe what
// reportSessionChildExited receives after a stop and a later child exit.

const mocks = vi.hoisted(() => ({
    controlServer: vi.fn(),
    kill: vi.fn(),
    isProcessAlive: vi.fn<(pid: number) => boolean>(() => true),
    spawnHappyCLI: vi.fn(),
    reportChildExit: vi.fn(),
    probeSystemdUserScope: vi.fn(async () => ({ available: false, reason: 'disabled-in-test' } as { available: boolean; reason?: string })),
    stopSystemdScope: vi.fn(async () => true),
    detectChildExitOomReason: vi.fn(async () => ({} as { reason?: 'oom' | 'sigkill' | 'error'; detail?: string })),
    invalidateSystemdScopeProbeCache: vi.fn(),
}))

vi.mock('./controlServer', () => ({ startRunnerControlServer: mocks.controlServer }))
vi.mock('./controlClient', () => ({
    isRunnerRunningCurrentlyInstalledHappyVersion: async () => false,
    stopRunner: async () => {},
    getInstalledCliMtimeMs: () => undefined,
    waitForRunnerHandoff: async () => false,
    cleanupRunnerState: async () => {},
}))
vi.mock('@/persistence', async importOriginal => ({
    ...await importOriginal<typeof import('@/persistence')>(),
    acquireRunnerLock: async () => ({}),
    releaseRunnerLock: async () => {},
}))
vi.mock('@/ui/auth', () => ({ authAndSetupMachineIfNeeded: async () => ({ machineId: 'machine' }) }))
vi.mock('@/ui/logger', () => ({
    logger: {
        debug: (...args: unknown[]) => { if (process.env.DUGONG_TEST_VERBOSE) console.log('[runner]', ...args) },
        debugLargeJson: (...args: unknown[]) => { if (process.env.DUGONG_TEST_VERBOSE) console.log('[runner:json]', ...args) },
        warn: (...args: unknown[]) => { if (process.env.DUGONG_TEST_VERBOSE) console.log('[runner:warn]', ...args) },
    },
    LOG_RETENTION_MS: 86_400_000,
    pruneLogFiles: async () => 0,
}))
vi.mock('@/ui/doctor', () => ({ getEnvironmentInfo: () => ({}) }))
vi.mock('@/agent/agentAvailability', () => ({ getAgentAvailability: () => ({ available: true }), agentUnavailableMessage: () => '' }))
vi.mock('@/modules/common/cursorModelsPrewarm', () => ({ scheduleCursorModelsPrewarm: () => {} }))
vi.mock('@/utils/process', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/process')>(),
    isWindows: () => false,
    isProcessAlive: mocks.isProcessAlive,
    getProcessStartMarker: () => 'generation',
    killProcess: mocks.kill,
    killProcessTreeByPid: mocks.kill,
    killProcessByChildProcess: mocks.kill,
}))
vi.mock('@/utils/spawnHappyCLI', () => ({ spawnHappyCLI: mocks.spawnHappyCLI }))
vi.mock('./systemdScope', async importOriginal => ({
    ...await importOriginal<typeof import('./systemdScope')>(),
    probeSystemdUserScope: mocks.probeSystemdUserScope,
    stopSystemdScope: mocks.stopSystemdScope,
    detectChildExitOomReason: mocks.detectChildExitOomReason,
    invalidateSystemdScopeProbeCache: mocks.invalidateSystemdScopeProbeCache,
    readProcessSystemdScope: () => null,
    readProcessCgroupPath: () => null,
}))
vi.mock('@/api/api', () => ({
    ApiClient: {
        create: async () => ({
            getOrCreateMachine: async () => ({ id: 'machine-1' }),
            machineSyncClient: () => ({
                setRPCHandlers: vi.fn(),
                connect: vi.fn(),
                shutdown: vi.fn(),
                updateRunnerState: async () => {},
                reportSessionChildExited: mocks.reportChildExit,
            }),
        }),
    },
}))

import { configuration } from '@/configuration'
import { startRunner } from './run'

type RunnerHandlers = Parameters<typeof startRunnerControlServer>[0]

const PID_GONE = 5000

function makeFakeChild(pid: number): EventEmitter & { pid: number; stderr: EventEmitter } {
    const child = new EventEmitter() as EventEmitter & { pid: number; stderr: EventEmitter }
    child.pid = pid
    child.stderr = new EventEmitter()
    return child
}

describe('runner intentional-stop marker cleanup', () => {
    let handlers: RunnerHandlers
    let runnerPromise: Promise<void>
    let home: string
    let captured: Error

    beforeAll(async () => {
        home = mkdtempSync(join(tmpdir(), 'dugong-intentional-stop-'))
        captured = new Error('runner stopped after control handlers captured')
        handlers = {} as RunnerHandlers
        mocks.controlServer.mockImplementation(async (capturedHandlers: RunnerHandlers) => {
            handlers = capturedHandlers
            return { port: 0, stop: async () => {} }
        })
        vi.spyOn(process, 'on').mockReturnValue(process)
        vi.spyOn(process, 'exit').mockImplementation(() => { throw captured })
        vi.stubEnv('DUGONG_RUNNER_HANDOFF_FROM_PID', '')
        vi.stubEnv('DUGONG_RUNNER_HEARTBEAT_INTERVAL', '3600000')
        vi.stubEnv('DUGONG_DISABLE_VERSION_HANDOFF', '1')
        Object.defineProperty(configuration, 'runnerStateFile', { value: join(home, 'runner.json'), configurable: true })
        // A runner restart recovers this durable record: PID_GONE once hosted
        // 'sess-gone' and the generation probe verifies it as alive.
        writeFileSync(`${configuration.runnerStateFile}.resume-processes.json`, JSON.stringify([
            { requestedSessionId: 'sess-gone', pid: PID_GONE, processStartMarker: 'generation' },
        ]))
        runnerPromise = startRunner()
        await vi.waitFor(() => expect(handlers.stopSession).toBeTypeOf('function'))
    })

    afterAll(async () => {
        handlers.requestShutdown()
        await expect(runnerPromise).rejects.toBe(captured)
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        rmSync(home, { recursive: true, force: true })
    })

    beforeEach(() => {
        vi.clearAllMocks()
        mocks.kill.mockResolvedValue(true)
        mocks.isProcessAlive.mockImplementation(() => true)
        mocks.spawnHappyCLI.mockImplementation(() => { throw new Error('no child queued for spawn') })
        mocks.probeSystemdUserScope.mockResolvedValue({ available: false, reason: 'disabled-in-test' })
        mocks.stopSystemdScope.mockResolvedValue(true)
        mocks.detectChildExitOomReason.mockResolvedValue({})
    })

    // The spawn registers its child asynchronously (workspace validation runs
    // first), so the confirming webhook is retried until the awaiter resolves.
    async function confirmSpawn(spawnPromise: Promise<unknown>, sessionId: string, pid: number): Promise<void> {
        const metadata = {
            path: home,
            host: 'localhost',
            machineId: 'machine',
            hostPid: pid,
            startedBy: 'runner',
            lifecycleState: 'running',
        }
        let settled = false
        void spawnPromise.then(() => { settled = true }, () => { settled = true })
        const deadline = Date.now() + 4_000
        while (!settled && Date.now() < deadline) {
            handlers.onHappySessionWebhook(sessionId, metadata as never)
            await new Promise(resolve => setTimeout(resolve, 10))
        }
        if (!settled) throw new Error(`Spawn ${sessionId} was not confirmed by webhook`)
    }

    it('reports a reused pid unexpected exit after a stop that returned already_gone', async () => {
        // The process is already dead when the stop runs: the runner reports
        // already_gone without any exit event for it.
        mocks.isProcessAlive.mockImplementation((pid: number) => pid !== PID_GONE)
        await expect(handlers.stopSession('sess-gone')).resolves.toBe('already_gone')

        // A later spawn reuses the OS pid for a new session and dies on its own.
        const reusedChild = makeFakeChild(PID_GONE)
        mocks.spawnHappyCLI.mockImplementation(() => reusedChild)
        const spawnPromise = handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-new' })
        await confirmSpawn(spawnPromise, 'sess-new', PID_GONE)
        await expect(spawnPromise).resolves.toEqual({ type: 'success', sessionId: 'sess-new' })

        reusedChild.emit('exit', 1, null)
        await vi.waitFor(() => expect(mocks.reportChildExit).toHaveBeenCalledTimes(1))
        expect(mocks.reportChildExit).toHaveBeenCalledWith(
            expect.objectContaining({ sid: 'sess-new', pid: PID_GONE })
        )
    })

    it('still suppresses the exit of a child the stop killed intentionally', async () => {
        const child = makeFakeChild(6100)
        mocks.spawnHappyCLI.mockImplementation(() => child)
        const spawnPromise = handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-live' })
        await confirmSpawn(spawnPromise, 'sess-live', 6100)
        await expect(spawnPromise).resolves.toEqual({ type: 'success', sessionId: 'sess-live' })

        // dugong's stop waits until the killed process is gone.
        mocks.kill.mockImplementation(async () => {
            mocks.isProcessAlive.mockImplementation((pid: number) => pid !== 6100)
            return true
        })
        await expect(handlers.stopSession('sess-live')).resolves.toBe('stopped')
        expect(mocks.kill).toHaveBeenCalled()

        // The killed child's own exit event must not reach the hub as an
        // unexpected death: the stop flow already ends the session.
        child.emit('exit', 0, null)
        await Promise.resolve()
        expect(mocks.reportChildExit).not.toHaveBeenCalled()
    })

    it('stops the session systemd scope when stopping a scoped session', async () => {
        mocks.probeSystemdUserScope.mockResolvedValue({ available: true })
        const child = makeFakeChild(6200)
        mocks.spawnHappyCLI.mockImplementation(() => child)

        const spawnPromise = handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-scoped-stop' })
        await confirmSpawn(spawnPromise, 'sess-scoped-stop', 6200)
        await expect(spawnPromise).resolves.toEqual({ type: 'success', sessionId: 'sess-scoped-stop' })

        const spawnOpts = mocks.spawnHappyCLI.mock.calls[0]?.[1] as { systemdScope?: { unitName: string } } | undefined
        const scopeUnit = spawnOpts?.systemdScope?.unitName
        expect(scopeUnit).toMatch(/^dugong-session-sess-scoped-stop-[a-z0-9]+\.scope$/)

        mocks.kill.mockImplementation(async () => {
            mocks.isProcessAlive.mockImplementation((pid: number) => pid !== 6200)
            return true
        })
        await expect(handlers.stopSession('sess-scoped-stop')).resolves.toBe('stopped')
        expect(mocks.kill).toHaveBeenCalled()
        expect(mocks.stopSystemdScope).toHaveBeenCalledWith(scopeUnit)
    })

    it('falls back to direct spawn when systemd-run fails before webhook without reporting child exit', async () => {
        mocks.probeSystemdUserScope.mockResolvedValue({ available: true })
        const failedScopeChild = makeFakeChild(6301)
        const directChild = makeFakeChild(6302)
        let callCount = 0
        mocks.spawnHappyCLI.mockImplementation(() => {
            callCount += 1
            if (callCount === 1) {
                queueMicrotask(() => {
                    failedScopeChild.stderr.emit('data', Buffer.from('Failed to start transient scope unit: Connection reset\n'))
                    failedScopeChild.emit('exit', 1, null)
                })
                return failedScopeChild
            }
            return directChild
        })

        const spawnPromise = handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-fallback' })
        await confirmSpawn(spawnPromise, 'sess-fallback', 6302)
        await expect(spawnPromise).resolves.toEqual({ type: 'success', sessionId: 'sess-fallback' })

        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(2)
        expect((mocks.spawnHappyCLI.mock.calls[0]?.[1] as { systemdScope?: unknown })?.systemdScope).toBeDefined()
        expect((mocks.spawnHappyCLI.mock.calls[1]?.[1] as { systemdScope?: unknown })?.systemdScope).toBeUndefined()
        expect(mocks.invalidateSystemdScopeProbeCache).toHaveBeenCalledTimes(1)
        expect(mocks.reportChildExit).not.toHaveBeenCalled()

        // Clean up the live direct child so it doesn't linger in runner state.
        mocks.kill.mockImplementation(async () => {
            mocks.isProcessAlive.mockImplementation((pid: number) => pid !== 6302)
            return true
        })
        await expect(handlers.stopSession('sess-fallback')).resolves.toBe('stopped')
    })

    it('inspects OOM reason on unexpected SIGKILL for a scoped child and forwards it to the hub', async () => {
        mocks.probeSystemdUserScope.mockResolvedValue({ available: true })
        const child = makeFakeChild(6400)
        mocks.spawnHappyCLI.mockImplementation(() => child)
        mocks.detectChildExitOomReason.mockResolvedValue({
            reason: 'oom',
            detail: 'systemd-oomd killed 9 process(es), scope=dugong-session-sess-oom-test.scope'
        })

        const spawnPromise = handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-oom' })
        await confirmSpawn(spawnPromise, 'sess-oom', 6400)
        await expect(spawnPromise).resolves.toEqual({ type: 'success', sessionId: 'sess-oom' })

        child.emit('exit', null, 'SIGKILL')
        await vi.waitFor(() => expect(mocks.reportChildExit).toHaveBeenCalledTimes(1))
        expect(mocks.reportChildExit).toHaveBeenCalledWith(expect.objectContaining({
            sid: 'sess-oom',
            pid: 6400,
            exitCode: null,
            signal: 'SIGKILL',
            reason: 'oom',
            detail: 'systemd-oomd killed 9 process(es), scope=dugong-session-sess-oom-test.scope'
        }))
    })
})
