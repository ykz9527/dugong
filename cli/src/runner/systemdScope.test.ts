import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
    buildSystemdScopeCommand,
    buildSystemdScopeConfig,
    buildSystemdScopeName,
    detectChildExitOomReason,
    extractSystemdUnitFromCgroupPath,
    isDugongSessionScopeUnit,
    isSystemdScopeLauncherError,
    parseCgroupMemoryEventsOom,
    parseJournalOomEvidence,
    parseLinuxCgroupV2Path,
    parseSystemdMemoryLimit,
    parseSystemdShowOomResult,
    probeSystemdUserScope,
    resetSystemdScopeProbeCacheForTests,
    resolveSessionMemoryLimitsFromEnv,
    stopSystemdScope,
    type SystemdCommandRunner
} from './systemdScope'

describe('systemdScope command & naming', () => {
    beforeEach(() => {
        resetSystemdScopeProbeCacheForTests()
    })

    it('builds sanitized, collision-free transient scope unit names', () => {
        expect(buildSystemdScopeName('Sess/ID:42 Upper!', 'abc123')).toBe('dugong-session-sess-id-42-upper-abc123.scope')
        expect(buildSystemdScopeName('', 'ff00aa')).toBe('dugong-session-anon-ff00aa.scope')
        expect(isDugongSessionScopeUnit('dugong-session-card-1-a1b2c3.scope')).toBe(true)
        expect(isDugongSessionScopeUnit('dugong-runner.service')).toBe(false)
        expect(isDugongSessionScopeUnit('../escape.scope')).toBe(false)
    })

    it('validates optional memory limits and omits defaults when unset', () => {
        expect(parseSystemdMemoryLimit('16G')).toBe('16G')
        expect(parseSystemdMemoryLimit('4096M')).toBe('4096M')
        expect(parseSystemdMemoryLimit('80%')).toBe('80%')
        expect(parseSystemdMemoryLimit('INFINITY')).toBe('infinity')
        expect(parseSystemdMemoryLimit('0')).toBeUndefined()
        expect(parseSystemdMemoryLimit('-4G')).toBeUndefined()
        expect(parseSystemdMemoryLimit('8G; rm -rf /')).toBeUndefined()

        expect(resolveSessionMemoryLimitsFromEnv({})).toEqual({})
        expect(resolveSessionMemoryLimitsFromEnv({
            DUGONG_SESSION_MEMORY_HIGH: '12G',
            DUGONG_SESSION_MEMORY_MAX: '24G'
        })).toEqual({ memoryHigh: '12G', memoryMax: '24G' })
        expect(resolveSessionMemoryLimitsFromEnv({
            DUGONG_SESSION_MEMORY_HIGH: 'invalid',
            DUGONG_SESSION_MEMORY_MAX: '0'
        })).toEqual({})
    })

    it('wraps a CLI invocation with systemd-run --user --scope --collect and optional memory caps', () => {
        const config = buildSystemdScopeConfig({
            sessionHint: 'sess-123',
            nonce: 'deadbe',
            env: {
                DUGONG_SESSION_MEMORY_HIGH: '10G',
                DUGONG_SESSION_MEMORY_MAX: '20G'
            }
        })
        const wrapped = buildSystemdScopeCommand(
            '/home/user/.local/bin/dugong',
            ['claude', '--started-by', 'runner'],
            config
        )

        expect(wrapped.command).toBe('systemd-run')
        expect(wrapped.args).toEqual([
            '--user',
            '--scope',
            '--quiet',
            '--collect',
            '--unit=dugong-session-sess-123-deadbe.scope',
            '-p', 'MemoryAccounting=yes',
            '-p', 'TimeoutStopSec=5s',
            '--description=dugong session sess-123',
            '-p', 'MemoryHigh=10G',
            '-p', 'MemoryMax=20G',
            '--',
            '/home/user/.local/bin/dugong',
            'claude',
            '--started-by',
            'runner'
        ])
    })
})

describe('probeSystemdUserScope & launcher fallback detection', () => {
    it('falls back cleanly on non-Linux, env opt-out, or failed systemd-run probe', async () => {
        const runCommand = vi.fn<SystemdCommandRunner>()

        const macResult = await probeSystemdUserScope({ platform: 'darwin', runCommand })
        expect(macResult.available).toBe(false)
        expect(runCommand).not.toHaveBeenCalled()

        const disabledResult = await probeSystemdUserScope({
            platform: 'linux',
            env: { DUGONG_RUNNER_SYSTEMD_SCOPE: '0' },
            runCommand
        })
        expect(disabledResult.available).toBe(false)
        expect(runCommand).not.toHaveBeenCalled()

        runCommand.mockResolvedValueOnce({
            exitCode: 1,
            stdout: '',
            stderr: 'Failed to connect to bus: No medium found'
        })
        const noBusResult = await probeSystemdUserScope({ platform: 'linux', env: {}, runCommand })
        expect(noBusResult.available).toBe(false)
        expect(noBusResult.reason).toContain('Failed to connect to bus')

        runCommand.mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr: '' })
        const okResult = await probeSystemdUserScope({ platform: 'linux', env: {}, runCommand })
        expect(okResult).toEqual({ available: true })
    })

    it('distinguishes systemd-run launcher errors from normal CLI failures', () => {
        expect(isSystemdScopeLauncherError('Failed to start transient scope unit: Unit already exists', 1, null)).toBe(true)
        expect(isSystemdScopeLauncherError('Failed to connect to bus: No such file or directory', 1, null)).toBe(true)
        expect(isSystemdScopeLauncherError('Unknown assignment: BogusProp=1', 1, null)).toBe(true)
        expect(isSystemdScopeLauncherError('Error: missing API key', 1, null)).toBe(false)
        expect(isSystemdScopeLauncherError('Failed to connect to bus', null, 'SIGKILL')).toBe(false)
        expect(isSystemdScopeLauncherError('', 0, null)).toBe(false)
    })
})

describe('stopSystemdScope & cgroup parsing', () => {
    it('extracts unified cgroup v2 path and unit name', () => {
        const cgroupPath = parseLinuxCgroupV2Path(
            '0::/user.slice/user-1000.slice/user@1000.service/app.slice/dugong-session-abc-123456.scope (deleted)\n'
        )
        expect(cgroupPath).toBe('/user.slice/user-1000.slice/user@1000.service/app.slice/dugong-session-abc-123456.scope')
        expect(extractSystemdUnitFromCgroupPath(cgroupPath!)).toBe('dugong-session-abc-123456.scope')
    })

    it('stops dugong session scopes, treats already-gone units as clean, and refuses unrelated units', async () => {
        const runCommand = vi.fn<SystemdCommandRunner>()

        expect(await stopSystemdScope('dugong-runner.service', { runCommand })).toBe(false)
        expect(runCommand).not.toHaveBeenCalled()

        runCommand.mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr: '' })
        expect(await stopSystemdScope('dugong-session-card-1-abcdef.scope', { runCommand })).toBe(true)
        expect(runCommand).toHaveBeenCalledWith(
            'systemctl',
            ['--user', 'stop', 'dugong-session-card-1-abcdef.scope'],
            expect.any(Number)
        )

        runCommand.mockResolvedValueOnce({
            exitCode: 5,
            stdout: '',
            stderr: 'Failed to stop dugong-session-card-1-abcdef.scope: Unit not loaded.'
        })
        expect(await stopSystemdScope('dugong-session-card-1-abcdef.scope', { runCommand })).toBe(true)
    })
})

describe('detectChildExitOomReason', () => {
    it('detects OOM directly from cgroup v2 memory.events', async () => {
        expect(parseCgroupMemoryEventsOom('low 0\nhigh 12\nmax 4\noom 1\noom_kill 1\noom_group_kill 0\n'))
            .toEqual({ oomKill: 1, oomGroupKill: 0 })

        const runCommand = vi.fn<SystemdCommandRunner>()
        const diagnosis = await detectChildExitOomReason({
            platform: 'linux',
            unitName: 'dugong-session-card-1-a1b2c3.scope',
            cgroupPath: '/user.slice/user-1000.slice/user@1000.service/app.slice/dugong-session-card-1-a1b2c3.scope',
            signal: 'SIGKILL',
            readMemoryEvents: () => 'oom 1\noom_kill 1\noom_group_kill 0\n',
            runCommand
        })

        expect(diagnosis.reason).toBe('oom')
        expect(diagnosis.detail).toContain('cgroup oom_kill')
        expect(diagnosis.detail).toContain('dugong-session-card-1-a1b2c3.scope')
        expect(runCommand).not.toHaveBeenCalled()
    })

    it('detects OOM from systemctl show Result=oom-kill when memory.events is gone', async () => {
        expect(parseSystemdShowOomResult('Result=oom-kill\nMemoryPeak=2147483648\n')).toEqual({
            isOom: true,
            result: 'oom-kill',
            memoryPeakBytes: 2147483648
        })

        const runCommand = vi.fn<SystemdCommandRunner>().mockResolvedValueOnce({
            exitCode: 0,
            stdout: 'Result=oom-kill\nMemoryPeak=2147483648\n',
            stderr: ''
        })
        const diagnosis = await detectChildExitOomReason({
            platform: 'linux',
            unitName: 'dugong-session-card-2-112233.scope',
            cgroupPath: '/user.slice/user-1000.slice/user@1000.service/app.slice/dugong-session-card-2-112233.scope',
            signal: 'SIGKILL',
            readMemoryEvents: () => null,
            runCommand
        })

        expect(diagnosis.reason).toBe('oom')
        expect(diagnosis.detail).toContain('peak=2.0G')
    })

    it('detects systemd-oomd kill from user journal after --collect removes the failed scope (including retry)', async () => {
        const journalOutput = [
            'dugong-session-card-3-aabbcc.scope: systemd-oomd killed 14 process(es) in this unit.',
            "dugong-session-card-3-aabbcc.scope: Failed with result 'oom-kill'.",
            'dugong-session-card-3-aabbcc.scope: Consumed 12.3s CPU time, 28.4G memory peak.'
        ].join('\n')
        expect(parseJournalOomEvidence(journalOutput)).toEqual({
            isOom: true,
            oomdKilledProcesses: 14,
            memoryPeakText: '28.4G'
        })

        const sleep = vi.fn(async () => {})
        const runCommand = vi.fn<SystemdCommandRunner>()
            // systemctl show returns not-found after --collect
            .mockResolvedValueOnce({ exitCode: 0, stdout: 'Result=success\nMemoryPeak=[not set]\n', stderr: '' })
            // first journalctl query races flush
            .mockResolvedValueOnce({ exitCode: 0, stdout: 'Started dugong-session-card-3-aabbcc.scope.', stderr: '' })
            // retry sees oom-kill
            .mockResolvedValueOnce({ exitCode: 0, stdout: journalOutput, stderr: '' })

        const diagnosis = await detectChildExitOomReason({
            platform: 'linux',
            unitName: 'dugong-session-card-3-aabbcc.scope',
            signal: 'SIGKILL',
            readMemoryEvents: () => null,
            runCommand,
            sleep
        })

        expect(sleep).toHaveBeenCalledTimes(1)
        expect(diagnosis.reason).toBe('oom')
        expect(diagnosis.detail).toContain('systemd-oomd killed 14 process(es)')
        expect(diagnosis.detail).toContain('peak=28.4G')
    })

    it('falls back to sigkill when SIGKILL has no OOM record and returns empty for normal exits', async () => {
        const runCommand = vi.fn<SystemdCommandRunner>().mockResolvedValue({
            exitCode: 0,
            stdout: '',
            stderr: ''
        })
        const sleep = vi.fn(async () => {})

        const sigkillDiagnosis = await detectChildExitOomReason({
            platform: 'linux',
            unitName: 'dugong-session-card-4-ddeeff.scope',
            signal: 'SIGKILL',
            readMemoryEvents: () => null,
            runCommand,
            sleep
        })
        expect(sigkillDiagnosis).toEqual({
            reason: 'sigkill',
            detail: 'SIGKILL, scope=dugong-session-card-4-ddeeff.scope'
        })

        const normalDiagnosis = await detectChildExitOomReason({
            platform: 'linux',
            exitCode: 1,
            signal: null,
            runCommand
        })
        expect(normalDiagnosis).toEqual({})
    })
})
