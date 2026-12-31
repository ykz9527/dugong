import { describe, expect, it, vi } from 'vitest'
import {
    checkRunnerLinuxOomHealth,
    evaluateLinuxSwapHealth,
    evaluateRunnerServiceOomProtection,
    parseProcMeminfoBytes
} from './doctor'
import type { SystemdCommandRunner } from './systemdScope'

const GIB = 1024 ** 3

describe('runner Linux OOM & cgroup isolation doctor checks', () => {
    it('returns empty checks on non-Linux platforms', async () => {
        const runCommand = vi.fn<SystemdCommandRunner>()
        expect(await checkRunnerLinuxOomHealth({ platform: 'darwin', runCommand })).toEqual([])
        expect(runCommand).not.toHaveBeenCalled()
    })

    it('warns when swap is undersized or nearly exhausted on a high-RAM host with systemd-oomd', () => {
        const parsed = parseProcMeminfoBytes([
            'MemTotal:       131572108 kB',
            'SwapTotal:       1000444 kB',
            'SwapFree:            664 kB'
        ].join('\n'))
        expect(parsed.memTotalBytes).toBe(131572108 * 1024)
        expect(parsed.swapTotalBytes).toBe(1000444 * 1024)

        const warnItem = evaluateLinuxSwapHealth({ ...parsed, oomdActive: true })
        expect(warnItem.severity).toBe('warn')
        expect(warnItem.detail).toContain('Swap')
        expect(warnItem.remediation).toContain('mkswap')

        const okItem = evaluateLinuxSwapHealth({
            memTotalBytes: 64 * GIB,
            swapTotalBytes: 16 * GIB,
            swapFreeBytes: 15 * GIB,
            oomdActive: true
        })
        expect(okItem.severity).toBe('ok')
    })

    it('checks runner service ManagedOOMPreference=omit and KillMode=process', () => {
        const missing = evaluateRunnerServiceOomProtection({
            serviceUnit: 'dugong-runner.service',
            managedOomPreference: 'none',
            killMode: 'control-group',
            oomdActive: true
        })
        expect(missing.severity).toBe('warn')
        expect(missing.detail).toContain('ManagedOOMPreference=none')
        expect(missing.detail).toContain('KillMode=control-group')
        expect(missing.remediation).toContain('ManagedOOMPreference=omit')
        expect(missing.remediation).toContain('KillMode=process')

        const protectedUnit = evaluateRunnerServiceOomProtection({
            serviceUnit: 'dugong-runner.service',
            managedOomPreference: 'omit',
            killMode: 'process',
            oomdActive: true
        })
        expect(protectedUnit.severity).toBe('ok')
    })

    it('aggregates scope isolation, systemd-oomd, swap, and runner service checks on Linux', async () => {
        const runCommand = vi.fn<SystemdCommandRunner>(async (command, args) => {
            if (command === 'systemd-run') {
                return { exitCode: 0, stdout: '', stderr: '' }
            }
            if (command === 'systemctl' && args[0] === 'is-active') {
                return { exitCode: 0, stdout: 'active\n', stderr: '' }
            }
            if (command === 'systemctl' && args[0] === '--user' && args[1] === 'show') {
                return {
                    exitCode: 0,
                    stdout: 'ManagedOOMPreference=none\nKillMode=process\nMemoryAccounting=yes\n',
                    stderr: ''
                }
            }
            return { exitCode: 1, stdout: '', stderr: 'unexpected' }
        })

        const items = await checkRunnerLinuxOomHealth({
            platform: 'linux',
            runnerPid: 4242,
            env: { DUGONG_SESSION_MEMORY_MAX: '24G' },
            readFile: (path) => {
                if (path === '/proc/meminfo') {
                    return 'MemTotal: 67108864 kB\nSwapTotal: 16777216 kB\nSwapFree: 16000000 kB\n'
                }
                if (path === '/proc/4242/cgroup') {
                    return '0::/user.slice/user-1000.slice/user@1000.service/app.slice/dugong-runner.service\n'
                }
                return null
            },
            runCommand
        })

        const byId = new Map(items.map((item) => [item.id, item]))
        expect(byId.get('systemd-session-scope')?.severity).toBe('ok')
        expect(byId.get('systemd-session-scope')?.detail).toContain('MemoryMax=24G')
        expect(byId.get('systemd-oomd')?.severity).toBe('info')
        expect(byId.get('swap-headroom')?.severity).toBe('ok')
        expect(byId.get('runner-oom-protection')?.severity).toBe('warn')
        expect(byId.get('runner-oom-protection')?.remediation).toContain('ManagedOOMPreference=omit')
    })
})
