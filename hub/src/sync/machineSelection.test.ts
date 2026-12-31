import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
    DEFAULT_MACHINE_CONCURRENCY_LIMIT,
    computeMachineSlotSnapshots,
    computeTotalAvailableCapacity,
    parseMachineConcurrencyLimit,
    type Machine,
    type MachineHealth
} from '@hapi/protocol'
import { Store } from '../store'
import {
    QuotaHealthTracker,
    isMachineDiskLow,
    resolveMachineConcurrencyConfig,
    selectBestMachine,
    selectMachineForHub
} from './machineSelection'

const GIB = 1024 ** 3

function makeMachine(
    id: string,
    options: {
        active?: boolean
        health?: MachineHealth | null
        displayName?: string
        namespace?: string
    } = {}
): Machine {
    return {
        id,
        namespace: options.namespace ?? 'default',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: options.active ?? true,
        activeAt: 1,
        metadata: {
            host: id,
            platform: 'linux',
            happyCliVersion: '1.0.0',
            displayName: options.displayName ?? id
        },
        metadataVersion: 1,
        runnerState: { status: 'running' },
        runnerStateVersion: 1,
        health: options.health ?? {
            collectedAt: 1,
            diskFreeBytes: 300 * GIB,
            diskTotalBytes: 600 * GIB,
            diskMinFreeBytes: 10 * GIB
        }
    }
}

describe('isMachineDiskLow', () => {
    it('flags machines below diskMinFreeBytes or >=95% used with <100GB free, while allowing roomy large disks', () => {
        expect(isMachineDiskLow(null)).toBe(false)
        expect(isMachineDiskLow({ collectedAt: 1, diskFreeBytes: 5 * GIB, diskTotalBytes: 200 * GIB, diskMinFreeBytes: 10 * GIB })).toBe(true)
        expect(isMachineDiskLow({ collectedAt: 1, diskFreeBytes: 5 * GIB, diskMinFreeBytes: 10 * GIB })).toBe(true)
        expect(isMachineDiskLow({ collectedAt: 1, diskFreeBytes: 20 * GIB, diskTotalBytes: 600 * GIB, diskMinFreeBytes: 10 * GIB })).toBe(true)
        expect(isMachineDiskLow({ collectedAt: 1, diskFreeBytes: 150 * GIB, diskTotalBytes: 3600 * GIB, diskMinFreeBytes: 10 * GIB })).toBe(false)
        expect(isMachineDiskLow({ collectedAt: 1, diskFreeBytes: 200 * GIB, diskTotalBytes: 600 * GIB, diskMinFreeBytes: 10 * GIB })).toBe(false)
    })
})

describe('selectBestMachine', () => {
    it('returns null when no online machines exist', () => {
        expect(selectBestMachine({ machines: [] })).toBeNull()
        expect(selectBestMachine({ machines: [makeMachine('m1', { active: false })] })).toBeNull()
    })

    it('prioritizes machines where workdir exists over lower load or preferred machine', () => {
        const m1 = makeMachine('m1')
        const m2 = makeMachine('m2')
        const picked = selectBestMachine({
            machines: [m1, m2],
            workdir: '/srv/project',
            workdirExistsByMachine: { m1: false, m2: true },
            runningTaskCounts: { m1: 0, m2: 4 },
            preferredMachineId: 'm1'
        })
        expect(picked?.id).toBe('m2')
    })

    it('falls through to disk health when workdir exists everywhere or probe has no positive hit', () => {
        const lowDisk = makeMachine('m1', {
            health: { collectedAt: 1, diskFreeBytes: 8 * GIB, diskTotalBytes: 500 * GIB, diskMinFreeBytes: 10 * GIB }
        })
        const nearlyFullSmall = makeMachine('m2', {
            health: { collectedAt: 1, diskFreeBytes: 20 * GIB, diskTotalBytes: 600 * GIB, diskMinFreeBytes: 10 * GIB }
        })
        const healthy = makeMachine('m3', {
            health: { collectedAt: 1, diskFreeBytes: 250 * GIB, diskTotalBytes: 600 * GIB, diskMinFreeBytes: 10 * GIB }
        })

        // All have workdir -> picks disk-healthy m3 despite m1 having 0 running tasks and being preferred.
        expect(selectBestMachine({
            machines: [lowDisk, nearlyFullSmall, healthy],
            workdir: '/srv/project',
            workdirExistsByMachine: { m1: true, m2: true, m3: true },
            runningTaskCounts: { m1: 0, m2: 0, m3: 2 },
            preferredMachineId: 'm1'
        })?.id).toBe('m3')

        // Probe unavailable/empty -> also picks disk-healthy m3.
        expect(selectBestMachine({
            machines: [lowDisk, nearlyFullSmall, healthy],
            workdir: '/srv/project',
            workdirExistsByMachine: {},
            runningTaskCounts: { m1: 0, m2: 0, m3: 2 }
        })?.id).toBe('m3')
    })

    it('prioritizes fewest running tasks among disk-healthy machines', () => {
        const busy = makeMachine('m1')
        const idle = makeMachine('m2')
        const picked = selectBestMachine({
            machines: [busy, idle],
            runningTaskCounts: { m1: 3, m2: 1 },
            preferredMachineId: 'm1'
        })
        expect(picked?.id).toBe('m2')
    })

    it('breaks equal-load ties using the user\'s last used machine', () => {
        const m1 = makeMachine('m1')
        const m2 = makeMachine('m2')
        const picked = selectBestMachine({
            machines: [m1, m2],
            runningTaskCounts: { m1: 1, m2: 1 },
            preferredMachineId: 'm2'
        })
        expect(picked?.id).toBe('m2')
    })
})

describe('selectMachineForHub', () => {
    let store: Store

    beforeEach(() => {
        store = new Store(':memory:')
    })

    afterEach(() => {
        store.close()
    })

    it('probes checkPathsExist, counts running tasks from store, and applies preference tie-break', async () => {
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'alice', paths: ['/srv'] })
        store.workspaceUsers.patchPreferences(user.id, 'default', { lastMachineId: 'm2' })

        // Running tasks on m1, non-running/archived tasks on m2 (must not count against m2)
        store.tasks.create({
            namespace: 'default', title: 'r1', prompt: 'p', workdir: '/srv/a',
            machineId: 'm1', column: 'running', spawn: { flavor: 'claude' }
        })
        store.tasks.create({
            namespace: 'default', title: 'done', prompt: 'p', workdir: '/srv/a',
            machineId: 'm2', column: 'done', spawn: { flavor: 'claude' }
        })

        const m1 = makeMachine('m1')
        const m2 = makeMachine('m2')
        const m3 = makeMachine('m3')
        const probed: string[] = []

        const engine = {
            getOnlineMachinesByNamespace: () => [m1, m2, m3],
            checkPathsExist: async (machineId: string, paths: string[]) => {
                probed.push(machineId)
                if (machineId === 'm3') throw new Error('rpc timeout')
                return Object.fromEntries(paths.map((p) => [p, machineId === 'm1' || machineId === 'm2']))
            }
        }

        // m1 and m2 have /srv/a; m3 failed probe -> narrowed to [m1, m2]; m2 has 0 running vs m1's 1 -> picks m2.
        const selected = await selectMachineForHub({
            engine,
            store,
            namespace: 'default',
            workdir: '/srv/a',
            workspaceUserId: user.id
        })
        expect(selected?.id).toBe('m2')
        expect(probed.sort()).toEqual(['m1', 'm2', 'm3'])
    })

    it('uses user lastMachineId tie-break when workdir, disk, and running load are all equal', async () => {
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'alice', paths: ['/srv'] })
        store.workspaceUsers.patchPreferences(user.id, 'default', { lastMachineId: 'm2' })

        const engine = {
            getOnlineMachinesByNamespace: () => [makeMachine('m1'), makeMachine('m2')],
            checkPathsExist: async (_machineId: string, paths: string[]) =>
                Object.fromEntries(paths.map((p) => [p, true]))
        }

        const selected = await selectMachineForHub({
            engine,
            store,
            namespace: 'default',
            workdir: '/srv/app',
            workspaceUserId: user.id
        })
        expect(selected?.id).toBe('m2')
    })

    it('returns null when requireAvailableSlot is true and all eligible machines (including a single machine) are full', async () => {
        store.tasks.create({
            namespace: 'default', title: 'r1', prompt: 'p', workdir: '/workspace/repo',
            machineId: 'm1', column: 'running', spawn: { flavor: 'claude' }
        })
        store.tasks.create({
            namespace: 'default', title: 'r2', prompt: 'p', workdir: '/workspace/repo',
            machineId: 'm1', column: 'running', spawn: { flavor: 'claude' }
        })

        const engine = {
            getOnlineMachinesByNamespace: () => [makeMachine('m1')],
            checkPathsExist: async (_machineId: string, paths: string[]) =>
                Object.fromEntries(paths.map((p) => [p, true]))
        }

        expect(await selectMachineForHub({
            engine,
            store,
            namespace: 'default',
            workdir: '/workspace/repo',
            maxConcurrentPerMachine: 2,
            requireAvailableSlot: true
        })).toBeNull()

        // Backward compatible default (requireAvailableSlot omitted) still picks m1.
        expect((await selectMachineForHub({
            engine,
            store,
            namespace: 'default',
            workdir: '/workspace/repo',
            maxConcurrentPerMachine: 2
        }))?.id).toBe('m1')
    })

    it('avoids quota-degraded machines for the degraded flavor and recovers on success or TTL expiry', async () => {
        let now = 1_000_000
        const tracker = new QuotaHealthTracker({ cooldownMs: 15 * 60_000, now: () => now })
        tracker.markDegraded('m1', 'claude', { reason: 'rate limit reached' })

        const engine = {
            getOnlineMachinesByNamespace: () => [makeMachine('m1'), makeMachine('m2')],
            checkPathsExist: async (_machineId: string, paths: string[]) =>
                Object.fromEntries(paths.map((p) => [p, true]))
        }

        // m1 is degraded for claude -> prefers m2 even though m1 is preferredMachineId.
        const pickedClaude = await selectMachineForHub({
            engine,
            store,
            namespace: 'default',
            workdir: '/workspace/repo',
            flavor: 'claude',
            preferredMachineId: 'm1',
            quotaHealth: tracker
        })
        expect(pickedClaude?.id).toBe('m2')

        // m1 is NOT degraded for codex -> preferred m1 still wins.
        const pickedCodex = await selectMachineForHub({
            engine,
            store,
            namespace: 'default',
            workdir: '/workspace/repo',
            flavor: 'codex',
            preferredMachineId: 'm1',
            quotaHealth: tracker
        })
        expect(pickedCodex?.id).toBe('m1')

        // After cooldown TTL expires, m1 automatically recovers.
        now += 15 * 60_000 + 1
        expect(tracker.isDegraded('m1', 'claude')).toBe(false)
        const pickedAfterCooldown = await selectMachineForHub({
            engine,
            store,
            namespace: 'default',
            workdir: '/workspace/repo',
            flavor: 'claude',
            preferredMachineId: 'm1',
            quotaHealth: tracker
        })
        expect(pickedAfterCooldown?.id).toBe('m1')
    })

    it('enforces requireWorkdirMatch even with a single candidate machine', async () => {
        const engine = {
            getOnlineMachinesByNamespace: () => [makeMachine('m2')],
            checkPathsExist: async (_machineId: string, paths: string[]) =>
                Object.fromEntries(paths.map((p) => [p, false]))
        }

        expect(await selectMachineForHub({
            engine,
            store,
            namespace: 'default',
            workdir: '/workspace/missing-repo',
            requireWorkdirMatch: true
        })).toBeNull()
    })
})

describe('concurrency slot limits & quota health helpers', () => {
    it('parses DUGONG_MACHINE_MAX_CONCURRENT with settings fallback and default 4', () => {
        expect(DEFAULT_MACHINE_CONCURRENCY_LIMIT).toBe(4)
        expect(parseMachineConcurrencyLimit('6')).toBe(6)
        expect(parseMachineConcurrencyLimit('0')).toBe(4)
        expect(parseMachineConcurrencyLimit('-2')).toBe(4)
        expect(parseMachineConcurrencyLimit('abc')).toBe(4)

        expect(resolveMachineConcurrencyConfig({ env: {}, settings: null }).defaultLimit).toBe(4)
        expect(resolveMachineConcurrencyConfig({ env: {}, settings: { machineMaxConcurrent: 6 } }).defaultLimit).toBe(6)
        expect(resolveMachineConcurrencyConfig({ env: { DUGONG_MACHINE_MAX_CONCURRENT: '8' }, settings: { machineMaxConcurrent: 6 } }).defaultLimit).toBe(8)
        expect(resolveMachineConcurrencyConfig({ env: { DUGONG_MACHINE_MAX_CONCURRENT: 'invalid' }, settings: { machineMaxConcurrent: 6 } }).defaultLimit).toBe(6)
    })

    it('computes per-machine slot snapshots, total capacity, and load-ratio selection across heterogeneous limits', () => {
        const m1 = makeMachine('m1')
        const m2 = makeMachine('m2')
        const offline = makeMachine('m3', { active: false })

        const snapshots = computeMachineSlotSnapshots({
            machines: [m1, m2, offline],
            runningTaskCounts: { m1: 2, m2: 1, m3: 1 },
            maxConcurrentPerMachine: 4,
            maxConcurrentByMachine: { m1: 8, m2: 2 },
            quotaDegradedMachineIds: ['m2']
        })
        expect(snapshots).toEqual([
            {
                machineId: 'm1', online: true, diskLow: false,
                running: 2, maxConcurrent: 8, availableSlots: 6, loadRatio: 0.25, quotaDegraded: false
            },
            {
                machineId: 'm2', online: true, diskLow: false,
                running: 1, maxConcurrent: 2, availableSlots: 1, loadRatio: 0.5, quotaDegraded: true
            },
            {
                machineId: 'm3', online: false, diskLow: false,
                running: 1, maxConcurrent: 4, availableSlots: 0, loadRatio: 0.25, quotaDegraded: false
            }
        ])

        expect(computeTotalAvailableCapacity(snapshots)).toEqual({
            totalRunning: 4,
            totalCapacity: 10,
            totalAvailableSlots: 7,
            onlineMachineCount: 2,
            healthyMachineCount: 1
        })

        // m1 has lower load ratio (2/8 = 0.25) than m2 (1/2 = 0.5), even with more raw running tasks.
        const picked = selectBestMachine({
            machines: [m1, m2],
            runningTaskCounts: { m1: 2, m2: 1 },
            maxConcurrentPerMachine: 4,
            maxConcurrentByMachine: { m1: 8, m2: 2 }
        })
        expect(picked?.id).toBe('m1')
    })

    it('tracks task blocked quota errors and live usage probes with auto-recovery', () => {
        const tracker = new QuotaHealthTracker({ cooldownMs: 60_000 })

        tracker.recordTaskState({
            machineId: 'm1',
            column: 'blocked',
            lastRunStatus: 'failed',
            lastError: 'You hit your usage limit; please log in again',
            spawn: { flavor: 'claude' },
            archivedAt: null
        })
        expect(tracker.isDegraded('m1', 'claude')).toBe(true)
        expect(tracker.getDegradedFlavorsForMachine('m1')).toEqual(['claude'])

        // A subsequent successful run on (m1, claude) clears degradation immediately.
        tracker.recordTaskState({
            machineId: 'm1',
            column: 'review',
            lastRunStatus: 'succeeded',
            lastError: null,
            spawn: { flavor: 'claude' },
            archivedAt: null
        })
        expect(tracker.isDegraded('m1', 'claude')).toBe(false)

        // Usage probe detecting unauthenticated or exhausted bucket degrades; healthy probe recovers.
        tracker.recordUsageQuotas('m2', [
            { agent: 'codex', available: true, status: 'unauthenticated', buckets: [], updatedAt: 1 },
            {
                agent: 'claude',
                available: true,
                status: 'ok',
                buckets: [{ id: 'w1', label: '5h', usedPercent: 100, remainingPercent: 0 }],
                updatedAt: 1
            }
        ])
        expect(tracker.getDegradedFlavorsForMachine('m2')).toEqual(['claude', 'codex'])

        tracker.recordUsageQuotas('m2', [
            {
                agent: 'claude',
                available: true,
                status: 'ok',
                buckets: [{ id: 'w1', label: '5h', usedPercent: 20, remainingPercent: 80 }],
                updatedAt: 2
            }
        ])
        expect(tracker.getDegradedFlavorsForMachine('m2')).toEqual(['codex'])
    })
})
