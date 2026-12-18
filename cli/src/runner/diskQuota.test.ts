import { describe, expect, it } from 'vitest'
import {
    checkWorktreeDiskQuota,
    DEFAULT_MIN_FREE_DISK_GB,
    measureDiskSpace,
    readMinFreeDiskBytes
} from './diskQuota'

const GIB = 1024 * 1024 * 1024

describe('diskQuota (F15)', () => {
    it('parses DUGONG_MIN_FREE_DISK_GB with a 10 GiB default and allows 0 to disable', () => {
        expect(readMinFreeDiskBytes({})).toBe(DEFAULT_MIN_FREE_DISK_GB * GIB)
        expect(readMinFreeDiskBytes({ DUGONG_MIN_FREE_DISK_GB: '25' })).toBe(25 * GIB)
        expect(readMinFreeDiskBytes({ DUGONG_MIN_FREE_DISK_GB: '0' })).toBe(0)
        expect(readMinFreeDiskBytes({ DUGONG_MIN_FREE_DISK_GB: '-5' })).toBe(DEFAULT_MIN_FREE_DISK_GB * GIB)
        expect(readMinFreeDiskBytes({ DUGONG_MIN_FREE_DISK_GB: 'abc' })).toBe(DEFAULT_MIN_FREE_DISK_GB * GIB)
    })

    it('blocks worktree creation when free bytes drop below the floor and allows when above or disabled', () => {
        const low = checkWorktreeDiskQuota('/repo', {
            minFreeBytes: 10 * GIB,
            measure: () => ({ path: '/home', freeBytes: 4.5 * GIB, totalBytes: 500 * GIB })
        })
        expect(low.ok).toBe(false)
        if (!low.ok) {
            expect(low.error).toContain('4.5 GB available')
            expect(low.error).toContain('10.0 GB required')
        }

        const enough = checkWorktreeDiskQuota('/repo', {
            minFreeBytes: 10 * GIB,
            measure: () => ({ path: '/home', freeBytes: 24 * GIB, totalBytes: 500 * GIB })
        })
        expect(enough.ok).toBe(true)

        const disabled = checkWorktreeDiskQuota('/repo', {
            minFreeBytes: 0,
            measure: () => ({ path: '/home', freeBytes: 1 * GIB, totalBytes: 500 * GIB })
        })
        expect(disabled.ok).toBe(true)
    })

    it('measures real filesystem space for an existing directory', () => {
        const snapshot = measureDiskSpace(process.cwd())
        expect(snapshot).not.toBeNull()
        expect(snapshot!.totalBytes).toBeGreaterThan(0)
        expect(snapshot!.freeBytes).toBeGreaterThanOrEqual(0)
    })
})
