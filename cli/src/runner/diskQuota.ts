import { existsSync, statfsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

/**
 * dugong 2.0 F15: disk quota guard for new worktrees.
 *
 * Refuses to create a new git worktree when free disk space on the target
 * filesystem drops below `DUGONG_MIN_FREE_DISK_GB` (default 10 GiB; set to 0
 * to disable).
 */
export const DEFAULT_MIN_FREE_DISK_GB = 10
const BYTES_PER_GIB = 1024 * 1024 * 1024

export type DiskSpaceSnapshot = {
    path: string
    freeBytes: number
    totalBytes: number
}

export type DiskQuotaCheckResult =
    | {
        ok: true
        minFreeBytes: number
        snapshot: DiskSpaceSnapshot | null
    }
    | {
        ok: false
        minFreeBytes: number
        snapshot: DiskSpaceSnapshot
        error: string
    }

export function readMinFreeDiskBytes(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.DUGONG_MIN_FREE_DISK_GB?.trim()
    if (!raw) {
        return DEFAULT_MIN_FREE_DISK_GB * BYTES_PER_GIB
    }
    const parsed = Number(raw)
    if (!Number.isFinite(parsed) || parsed < 0) {
        return DEFAULT_MIN_FREE_DISK_GB * BYTES_PER_GIB
    }
    return Math.round(parsed * BYTES_PER_GIB)
}

function findExistingAncestor(targetPath: string): string | null {
    let current = resolve(targetPath)
    for (let depth = 0; depth < 32; depth += 1) {
        if (existsSync(current)) return current
        const parent = dirname(current)
        if (parent === current) break
        current = parent
    }
    return null
}

/** Measure free and total bytes for the filesystem backing `targetPath`. */
export function measureDiskSpace(targetPath: string): DiskSpaceSnapshot | null {
    const existing = findExistingAncestor(targetPath)
    if (!existing) return null
    try {
        const stats = statfsSync(existing)
        const blockSize = Number(stats.bsize)
        const availBlocks = Number(stats.bavail)
        const totalBlocks = Number(stats.blocks)
        if (!Number.isFinite(blockSize) || blockSize <= 0) return null
        if (!Number.isFinite(availBlocks) || availBlocks < 0) return null
        if (!Number.isFinite(totalBlocks) || totalBlocks < 0) return null
        return {
            path: existing,
            freeBytes: Math.floor(availBlocks * blockSize),
            totalBytes: Math.floor(totalBlocks * blockSize)
        }
    } catch {
        return null
    }
}

export function formatGiB(bytes: number): string {
    const gib = bytes / BYTES_PER_GIB
    return gib >= 100 ? `${Math.round(gib)} GB` : `${gib.toFixed(1)} GB`
}

export function checkWorktreeDiskQuota(
    targetPath: string,
    options?: {
        env?: NodeJS.ProcessEnv
        minFreeBytes?: number
        measure?: (path: string) => DiskSpaceSnapshot | null
    }
): DiskQuotaCheckResult {
    const minFreeBytes = options?.minFreeBytes ?? readMinFreeDiskBytes(options?.env)
    const measure = options?.measure ?? measureDiskSpace
    const snapshot = measure(targetPath)

    if (minFreeBytes <= 0 || !snapshot) {
        return { ok: true, minFreeBytes, snapshot }
    }
    if (snapshot.freeBytes < minFreeBytes) {
        return {
            ok: false,
            minFreeBytes,
            snapshot,
            error: `Insufficient free disk space on ${snapshot.path}: ${formatGiB(snapshot.freeBytes)} available, minimum ${formatGiB(minFreeBytes)} required to create a new worktree (DUGONG_MIN_FREE_DISK_GB).`
        }
    }
    return { ok: true, minFreeBytes, snapshot }
}
