import { describe, expect, it } from 'vitest'
import type { AgentQuotaAccount, TaskSchedule, TaskSummary } from '@hapi/protocol'
import type { Machine } from '@/types/api'
import { signInKey } from '@/lib/mutedSignIns'
import { buildDispatchAlerts, isDiskLow, quotaRetryInterval, OFFLINE_AFTER_MS, type AlertInput } from './alerts'

const GIB = 1024 ** 3
const NOW = 1_800_000_000_000

function machine(id: string, freeGb: number): Machine {
    return { id, active: true, metadata: { host: id }, health: { diskFreeBytes: freeGb * GIB, diskTotalBytes: 600 * GIB, diskMinFreeBytes: 10 * GIB } } as unknown as Machine
}

function account(patch: Partial<AgentQuotaAccount>): AgentQuotaAccount {
    return { agent: 'claude', available: true, status: 'ok', buckets: [], updatedAt: NOW, ...patch }
}

function bucket(remainingPercent: number) {
    return { id: 'week', label: 'Weekly', usedPercent: 100 - remainingPercent, remainingPercent, resetsAt: NOW }
}

function build(patch: Partial<AlertInput>) {
    return buildDispatchAlerts({
        now: NOW, machines: [], offline: [], worktrees: [], quotas: [], mutedSignIns: new Set(), schedules: [], tasks: [], reports: null,
        formatAgo: () => 'ago', formatReset: () => 'reset', bucketName: (entry) => entry.label, formatLastKnown: (agent, left) => `${agent} ${left}%`, ...patch
    })
}

describe('buildDispatchAlerts', () => {
    it('lists every problem at once, work-stopping ones first and diagnostics last, without routine reclaim noise', () => {
        const alerts = build({
            machines: [machine('a', 17), machine('b', 300)],
            offline: [{ id: 'c', name: 'c', lastSeenAt: NOW - OFFLINE_AFTER_MS }],
            worktrees: [
                { machineId: 'a', totalWorktrees: 20, reclaimableCount: 19, autoReclaimableCount: 0 },
                { machineId: 'b', totalWorktrees: 3, reclaimableCount: 2, autoReclaimableCount: 0 }
            ],
            quotas: [{ machineId: 'a', machineName: 'a', supported: true, fetchedAt: NOW, accounts: [
                account({ agent: 'codex', status: 'unauthenticated' }),
                account({ buckets: [bucket(0)] }),
                account({ agent: 'agy', buckets: [bucket(4)] }),
                account({ agent: 'gemini', status: 'error' })
            ] }],
            reports: { key: 'reports' }
        })
        expect(alerts.map((alert) => alert.kind)).toEqual(['offline', 'signedOut', 'quotaOut', 'disk', 'reports', 'quotaLow', 'quotaUnknown'])
        expect(alerts.filter((alert) => alert.minor).map((alert) => alert.kind)).toEqual(['quotaUnknown'])
        // Low-disk machines still carry their reclaimable worktree count; healthy machines stay quiet.
        expect(alerts.find((alert) => alert.kind === 'disk')?.message).toEqual({
            key: 'console.dispatch.alert.diskReclaimable',
            params: expect.objectContaining({ machine: 'a', count: 19 })
        })
    })

    it('omits routine reclaimable worktree alerts when disk space is healthy, while preserving low-disk alerts', () => {
        // Healthy disk + reclaimable worktrees -> no top alert.
        expect(build({
            machines: [machine('healthy', 300)],
            worktrees: [{ machineId: 'healthy', totalWorktrees: 8, reclaimableCount: 5, autoReclaimableCount: 3 }]
        })).toEqual([])

        // Low disk + reclaimable worktrees -> diskReclaimable alert pointing to /console/machines.
        const lowWithReclaim = build({
            machines: [machine('tight', 17)],
            worktrees: [{ machineId: 'tight', totalWorktrees: 8, reclaimableCount: 5, autoReclaimableCount: 3 }]
        })
        expect(lowWithReclaim).toHaveLength(1)
        expect(lowWithReclaim[0]).toMatchObject({
            kind: 'disk',
            minor: false,
            message: { key: 'console.dispatch.alert.diskReclaimable', params: expect.objectContaining({ machine: 'tight', count: 5 }) },
            action: { to: '/console/machines' }
        })

        // Low disk + 0 reclaimable worktrees -> plain disk alert.
        const lowPlain = build({
            machines: [machine('tight', 17)],
            worktrees: [{ machineId: 'tight', totalWorktrees: 2, reclaimableCount: 0, autoReclaimableCount: 0 }]
        })
        expect(lowPlain).toHaveLength(1)
        expect(lowPlain[0]).toMatchObject({
            kind: 'disk',
            minor: false,
            message: { key: 'console.dispatch.alert.disk', params: expect.objectContaining({ machine: 'tight', count: 0 }) },
            action: { to: '/console/machines' }
        })
    })

    it('leaves a big disk alone while plenty is free', () => {
        const health = (freeGb: number, totalGb: number) => ({ diskFreeBytes: freeGb * GIB, diskTotalBytes: totalGb * GIB, diskMinFreeBytes: 10 * GIB })
        expect(isDiskLow(health(157, 3666) as Machine['health'])).toBe(false)
        expect(isDiskLow(health(19, 631) as Machine['health'])).toBe(true)
        expect(isDiskLow(health(9, 20) as Machine['health'])).toBe(true)
    })

    it('ignores a machine that dropped off a moment ago', () => {
        expect(build({ offline: [{ id: 'c', name: 'c', lastSeenAt: NOW - OFFLINE_AFTER_MS + 1 }] })).toEqual([])
    })

    it('reports an account shared by two machines once', () => {
        const quotas = ['a', 'b'].map((id) => ({
            machineId: id, machineName: id, supported: true, fetchedAt: NOW, accounts: [account({ accountLabel: 'one@example.com', buckets: [bucket(0)] })]
        }))
        expect(build({ quotas })).toHaveLength(1)
    })

    it('names what was left before a reading failed', () => {
        const quotas = [{ machineId: 'a', machineName: 'a', supported: true, fetchedAt: NOW, accounts: [
            account({ agent: 'agy', status: 'error', lastKnown: { buckets: [bucket(90), bucket(18.3)], updatedAt: NOW } }), account({ agent: 'codex', status: 'error' })
        ] }]
        expect(build({ quotas }).map((alert) => alert.message.params?.agents)).toEqual(['Antigravity 18%, Codex'])
    })

    it('stays quiet about a muted sign-in, also when the CLI only times out, and stops re-reading for it', () => {
        const quotas = (status: AgentQuotaAccount['status']) => [{ machineId: 'a', machineName: 'a', supported: true, fetchedAt: NOW, accounts: [account({ status })] }]
        const [alert] = build({ quotas: quotas('unauthenticated') })
        expect(alert.mutes).toEqual([signInKey('a', 'claude')])
        const mutedSignIns = new Set(alert.mutes)
        expect(build({ quotas: quotas('unauthenticated'), mutedSignIns })).toEqual([])
        expect(build({ quotas: quotas('error'), mutedSignIns })).toEqual([])

        expect(quotaRetryInterval(quotas('error'), new Set())).toBeGreaterThan(0)
        expect(quotaRetryInterval(quotas('error'), mutedSignIns)).toBe(false)
        expect(quotaRetryInterval(quotas('ok'), new Set())).toBe(false)
    })

    it('warns about schedules the hub paused, not ones paused by hand', () => {
        const tasks = ['failed', 'by-hand'].map((id) => ({ id, title: id, currentSessionId: null, archivedAt: null, column: 'ready' }) as unknown as TaskSummary)
        const schedule = (taskId: string, pausedReason: string) => ({ taskId, pausedReason, enabled: false }) as TaskSchedule
        const alerts = build({ tasks, schedules: [schedule('failed', 'failures'), schedule('by-hand', 'user')] })
        expect(alerts.map((alert) => alert.id)).toEqual(['schedule:failed'])
    })
})
