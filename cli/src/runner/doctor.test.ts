import { describe, expect, it, vi } from 'vitest'
import { checkRunnerLinuxOomHealth } from './doctor'
import type { SystemdCommandRunner } from './systemdScope'

describe('runner Linux OOM & cgroup isolation doctor checks', () => {
    it('returns empty checks on non-Linux platforms', async () => {
        const runCommand = vi.fn<SystemdCommandRunner>()
        expect(await checkRunnerLinuxOomHealth({ platform: 'darwin', runCommand })).toEqual([])
        expect(runCommand).not.toHaveBeenCalled()
    })

    it('warns on undersized/exhausted swap, missing runner protection, and unavailable scopes', async () => {
        const runCommand = vi.fn<SystemdCommandRunner>(async (command, args) => {
            if (command === 'systemd-run') {
                return { exitCode: 1, stdout: '', stderr: 'Failed to connect to bus' }
            }
            if (command === 'systemctl' && args[0] === 'is-active') {
                return { exitCode: 0, stdout: 'active\n', stderr: '' }
            }
            if (command === 'systemctl' && args[0] === '--user' && args[1] === 'show') {
                return {
                    exitCode: 0,
                    stdout: 'ManagedOOMPreference=none\nKillMode=control-group\nMemoryAccounting=yes\n',
                    stderr: ''
                }
            }
            return { exitCode: 1, stdout: '', stderr: 'unexpected' }
        })

        const items = await checkRunnerLinuxOomHealth({
            platform: 'linux',
            runnerPid: 4242,
            env: {},
            readFile: (path) => {
                if (path === '/proc/meminfo') {
                    return [
                        'MemTotal:       131572108 kB',
                        'SwapTotal:       1000444 kB',
                        'SwapFree:            664 kB'
                    ].join('\n')
                }
                if (path === '/proc/4242/cgroup') {
                    return '0::/user.slice/user-1000.slice/user@1000.service/app.slice/dugong-runner.service\n'
                }
                return null
            },
            runCommand
        })

        const byId = new Map(items.map((item) => [item.id, item]))
        expect(byId.get('systemd-session-scope')?.severity).toBe('warn')
        expect(byId.get('systemd-oomd')?.severity).toBe('warn')
        expect(byId.get('swap-headroom')?.severity).toBe('warn')
        expect(byId.get('swap-headroom')?.remediation).toContain('mkswap')
        expect(byId.get('runner-oom-protection')?.severity).toBe('warn')
        expect(byId.get('runner-oom-protection')?.detail).toContain('ManagedOOMPreference=none')
        expect(byId.get('runner-oom-protection')?.detail).toContain('KillMode=control-group')
        expect(byId.get('runner-oom-protection')?.remediation).toContain('ManagedOOMPreference=omit')
    })

    it('reports ok across scope isolation, swap headroom, and protected runner service', async () => {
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
                    stdout: 'ManagedOOMPreference=omit\nKillMode=process\nMemoryAccounting=yes\n',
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
        expect(byId.get('runner-oom-protection')?.severity).toBe('ok')
    })
})
