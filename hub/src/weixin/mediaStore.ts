import { randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, open, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { sanitizeWeixinFileName } from './mediaTypes'

/**
 * Temporary per-user isolated staging store for decrypted inbound Weixin media,
 * plus an in-memory per-binding quote cache for ID-only quoted messages.
 *
 * Security & disk-safety invariants:
 * - Stored under OS temp dir (`os.tmpdir()/dugong-weixin-media` by default),
 *   never under `/home`, so large inbound files cannot exhaust home quotas.
 * - Strictly partitioned by `(namespace, workspaceUserId)` with `0o700` dirs
 *   and `0o600` files.
 * - Every read/write enforces canonical path containment and rejects symlinks.
 * - Bounded by entry TTL, per-user byte cap, and global byte cap, with both
 *   write-time pruning and periodic background sweeping.
 */

export const DEFAULT_WEIXIN_MEDIA_TTL_MS = 2 * 60 * 60 * 1000
export const DEFAULT_WEIXIN_MEDIA_USER_MAX_BYTES = 100 * 1024 * 1024
export const DEFAULT_WEIXIN_MEDIA_GLOBAL_MAX_BYTES = 256 * 1024 * 1024
export const DEFAULT_WEIXIN_MEDIA_SWEEP_INTERVAL_MS = 15 * 60 * 1000

const STAGED_ENTRY_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const QUOTE_CACHE_MAX_PER_BINDING = 100
const QUOTE_CACHE_TTL_MS = 2 * 60 * 60 * 1000

function sanitizePathSegment(raw: string): string {
    const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)
    return cleaned || 'default'
}

export function defaultWeixinMediaTempDir(): string {
    const envDir = process.env.DUGONG_WEIXIN_MEDIA_TMP_DIR?.trim()
    return envDir || join(tmpdir(), 'dugong-weixin-media')
}

export type StagedWeixinMedia = {
    id: string
    namespace: string
    workspaceUserId: string
    fileName: string
    mimeType: string
    size: number
    filePath: string
    createdAt: number
}

export type WeixinMediaStagingStoreOptions = {
    rootDir?: string
    ttlMs?: number
    userMaxBytes?: number
    globalMaxBytes?: number
    sweepIntervalMs?: number
    now?: () => number
}

type StoredDiskEntry = {
    userDir: string
    filePath: string
    size: number
    mtimeMs: number
}

export class WeixinMediaStagingStore {
    readonly rootDir: string
    private readonly ttlMs: number
    private readonly userMaxBytes: number
    private readonly globalMaxBytes: number
    private readonly sweepIntervalMs: number
    private readonly now: () => number
    private readonly entries = new Map<string, StagedWeixinMedia>()
    private readonly writeOrder = new Map<string, number>()
    private writeSeq = 0
    private sweepTimer: ReturnType<typeof setInterval> | null = null

    constructor(opts?: WeixinMediaStagingStoreOptions) {
        this.rootDir = resolve(opts?.rootDir ?? defaultWeixinMediaTempDir())
        this.ttlMs = opts?.ttlMs ?? DEFAULT_WEIXIN_MEDIA_TTL_MS
        this.userMaxBytes = opts?.userMaxBytes ?? DEFAULT_WEIXIN_MEDIA_USER_MAX_BYTES
        this.globalMaxBytes = opts?.globalMaxBytes ?? DEFAULT_WEIXIN_MEDIA_GLOBAL_MAX_BYTES
        this.sweepIntervalMs = opts?.sweepIntervalMs ?? DEFAULT_WEIXIN_MEDIA_SWEEP_INTERVAL_MS
        this.now = opts?.now ?? Date.now
    }

    startPeriodicSweep(): void {
        if (this.sweepTimer) return
        void this.sweep().catch(() => {})
        this.sweepTimer = setInterval(() => {
            void this.sweep().catch(() => {})
        }, this.sweepIntervalMs)
        this.sweepTimer.unref?.()
    }

    stop(): void {
        if (this.sweepTimer) {
            clearInterval(this.sweepTimer)
            this.sweepTimer = null
        }
    }

    private userDirFor(namespace: string, workspaceUserId: string): string {
        const nsSeg = sanitizePathSegment(namespace)
        const userSeg = sanitizePathSegment(workspaceUserId)
        const dir = resolve(this.rootDir, nsSeg, userSeg)
        const rootPrefix = this.rootDir.endsWith(sep) ? this.rootDir : `${this.rootDir}${sep}`
        if (!dir.startsWith(rootPrefix)) {
            throw new Error('Invalid Weixin media staging user directory')
        }
        return dir
    }

    private assertContainedPath(filePath: string, expectedDir: string): string {
        const resolvedDir = resolve(expectedDir)
        const resolvedPath = resolve(filePath)
        const prefix = resolvedDir.endsWith(sep) ? resolvedDir : `${resolvedDir}${sep}`
        if (!resolvedPath.startsWith(prefix)) {
            throw new Error('Weixin media path escapes user staging directory')
        }
        return resolvedPath
    }

    async stage(params: {
        namespace: string
        workspaceUserId: string
        fileName: string
        mimeType: string
        bytes: Buffer
    }): Promise<StagedWeixinMedia> {
        const id = randomUUID()
        const safeName = sanitizeWeixinFileName(params.fileName, 'weixin-media')
        const userDir = this.userDirFor(params.namespace, params.workspaceUserId)
        await mkdir(this.rootDir, { recursive: true, mode: 0o700 })
        await mkdir(userDir, { recursive: true, mode: 0o700 })

        const filePath = this.assertContainedPath(join(userDir, `${id}-${safeName}`), userDir)
        const handle = await open(filePath, 'wx', 0o600)
        try {
            await handle.writeFile(params.bytes)
        } finally {
            await handle.close()
        }

        const entry: StagedWeixinMedia = {
            id,
            namespace: params.namespace,
            workspaceUserId: params.workspaceUserId,
            fileName: safeName,
            mimeType: params.mimeType,
            size: params.bytes.byteLength,
            filePath,
            createdAt: this.now()
        }
        this.entries.set(id, entry)
        this.writeSeq += 1
        this.writeOrder.set(filePath, this.writeSeq)
        await this.pruneAfterWrite(userDir, filePath)
        return entry
    }

    /**
     * Read a staged file strictly scoped to `(namespace, workspaceUserId)`.
     * Returns `null` if missing, expired, owned by another user, symlinked, or out of bounds.
     */
    async read(
        namespace: string,
        workspaceUserId: string,
        entryId: string,
        maxBytes?: number
    ): Promise<{ entry: StagedWeixinMedia; bytes: Buffer } | null> {
        if (!STAGED_ENTRY_ID_RE.test(entryId)) return null
        const entry = this.entries.get(entryId)
        if (!entry) return null
        if (entry.namespace !== namespace || entry.workspaceUserId !== workspaceUserId) {
            return null
        }
        if (this.now() - entry.createdAt > this.ttlMs) {
            await this.removeEntry(entryId)
            return null
        }

        const userDir = this.userDirFor(namespace, workspaceUserId)
        let resolvedPath: string
        try {
            resolvedPath = this.assertContainedPath(entry.filePath, userDir)
        } catch {
            return null
        }

        try {
            const linkInfo = await lstat(resolvedPath)
            if (!linkInfo.isFile() || linkInfo.isSymbolicLink()) {
                return null
            }
            if (maxBytes !== undefined && linkInfo.size > maxBytes) {
                return null
            }
            const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)
            const handle = await open(resolvedPath, flags)
            try {
                const fdInfo = await handle.stat()
                if (!fdInfo.isFile()) return null
                if (maxBytes !== undefined && fdInfo.size > maxBytes) return null
                const bytes = Buffer.alloc(fdInfo.size)
                for (let offset = 0; offset < bytes.length;) {
                    const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
                    if (bytesRead === 0) break
                    offset += bytesRead
                }
                return { entry, bytes }
            } finally {
                await handle.close()
            }
        } catch {
            this.entries.delete(entryId)
            return null
        }
    }

    async removeEntry(entryId: string): Promise<void> {
        const entry = this.entries.get(entryId)
        this.entries.delete(entryId)
        if (!entry) return
        try {
            const userDir = this.userDirFor(entry.namespace, entry.workspaceUserId)
            const safePath = this.assertContainedPath(entry.filePath, userDir)
            await rm(safePath, { force: true })
        } catch {
            // Best-effort cleanup.
        }
    }

    async deleteUserData(namespace: string, workspaceUserId: string): Promise<void> {
        for (const [id, entry] of [...this.entries.entries()]) {
            if (entry.namespace === namespace && entry.workspaceUserId === workspaceUserId) {
                this.entries.delete(id)
            }
        }
        try {
            const userDir = this.userDirFor(namespace, workspaceUserId)
            await rm(userDir, { recursive: true, force: true })
        } catch {
            // Best-effort cleanup.
        }
    }

    async sweep(): Promise<{ removedFiles: number }> {
        const now = this.now()
        let removedFiles = 0

        for (const [id, entry] of [...this.entries.entries()]) {
            if (now - entry.createdAt > this.ttlMs) {
                this.entries.delete(id)
            }
        }

        const diskEntries = await this.scanAllDiskEntries()
        const surviving: StoredDiskEntry[] = []

        for (const item of diskEntries) {
            if (now - item.mtimeMs > this.ttlMs) {
                await this.unlinkDiskFile(item.filePath)
                removedFiles += 1
            } else {
                surviving.push(item)
            }
        }

        removedFiles += await this.enforceCaps(surviving)
        return { removedFiles }
    }

    private async pruneAfterWrite(activeUserDir: string, newestFilePath?: string): Promise<void> {
        const now = this.now()
        const all = await this.scanAllDiskEntries()
        const surviving: StoredDiskEntry[] = []
        for (const item of all) {
            if (item.filePath !== newestFilePath && now - item.mtimeMs > this.ttlMs) {
                await this.unlinkDiskFile(item.filePath)
            } else {
                surviving.push(item)
            }
        }
        await this.enforceCaps(surviving, activeUserDir, newestFilePath)
    }

    private compareEvictionOrder(a: StoredDiskEntry, b: StoredDiskEntry, newestFilePath?: string): number {
        if (newestFilePath) {
            if (a.filePath === newestFilePath && b.filePath !== newestFilePath) return 1
            if (b.filePath === newestFilePath && a.filePath !== newestFilePath) return -1
        }
        if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs
        return (this.writeOrder.get(a.filePath) ?? 0) - (this.writeOrder.get(b.filePath) ?? 0)
    }

    private async enforceCaps(
        entries: StoredDiskEntry[],
        priorityUserDir?: string,
        newestFilePath?: string
    ): Promise<number> {
        let removed = 0
        const byUser = new Map<string, StoredDiskEntry[]>()
        for (const item of entries) {
            const list = byUser.get(item.userDir) ?? []
            list.push(item)
            byUser.set(item.userDir, list)
        }

        const removedPaths = new Set<string>()

        // 1. Per-user byte cap.
        const userDirs = priorityUserDir
            ? [priorityUserDir, ...[...byUser.keys()].filter((d) => d !== priorityUserDir)]
            : [...byUser.keys()]

        for (const userDir of userDirs) {
            const list = byUser.get(userDir)
            if (!list) continue
            let total = list.reduce((sum, item) => sum + item.size, 0)
            if (total <= this.userMaxBytes) continue
            list.sort((a, b) => this.compareEvictionOrder(a, b, newestFilePath))
            for (const item of list) {
                if (total <= this.userMaxBytes) break
                await this.unlinkDiskFile(item.filePath)
                removedPaths.add(item.filePath)
                total -= item.size
                removed += 1
            }
        }

        // 2. Global byte cap across all users.
        const remaining = entries.filter((item) => !removedPaths.has(item.filePath))
        let globalTotal = remaining.reduce((sum, item) => sum + item.size, 0)
        if (globalTotal > this.globalMaxBytes) {
            remaining.sort((a, b) => this.compareEvictionOrder(a, b, newestFilePath))
            for (const item of remaining) {
                if (globalTotal <= this.globalMaxBytes) break
                await this.unlinkDiskFile(item.filePath)
                removedPaths.add(item.filePath)
                globalTotal -= item.size
                removed += 1
            }
        }

        if (removedPaths.size > 0) {
            for (const path of removedPaths) {
                this.writeOrder.delete(path)
            }
            for (const [id, entry] of [...this.entries.entries()]) {
                if (removedPaths.has(entry.filePath)) {
                    this.entries.delete(id)
                }
            }
        }

        return removed
    }

    private async unlinkDiskFile(filePath: string): Promise<void> {
        try {
            await rm(filePath, { force: true })
        } catch {
            // Ignore concurrent removals.
        }
    }

    private async scanAllDiskEntries(): Promise<StoredDiskEntry[]> {
        const result: StoredDiskEntry[] = []
        let namespaces: string[]
        try {
            namespaces = await readdir(this.rootDir)
        } catch {
            return result
        }

        for (const nsSeg of namespaces) {
            const nsDir = join(this.rootDir, nsSeg)
            let users: string[]
            try {
                const nsStat = await lstat(nsDir)
                if (!nsStat.isDirectory() || nsStat.isSymbolicLink()) continue
                users = await readdir(nsDir)
            } catch {
                continue
            }
            for (const userSeg of users) {
                const userDir = join(nsDir, userSeg)
                let files: string[]
                try {
                    const userStat = await lstat(userDir)
                    if (!userStat.isDirectory() || userStat.isSymbolicLink()) continue
                    files = await readdir(userDir)
                } catch {
                    continue
                }
                for (const name of files) {
                    const filePath = join(userDir, name)
                    try {
                        const info = await lstat(filePath)
                        if (info.isSymbolicLink() || !info.isFile()) {
                            continue
                        }
                        result.push({
                            userDir,
                            filePath,
                            size: info.size,
                            mtimeMs: info.mtimeMs
                        })
                    } catch {
                        // Ignore concurrent removals.
                    }
                }
            }
        }
        return result
    }
}

export type CachedWeixinQuoteMedia = {
    stagedId: string
    fileName: string
    mimeType: string
    size: number
}

export type CachedWeixinQuoteEntry = {
    messageId: string
    summary: string
    media?: CachedWeixinQuoteMedia[]
    createdAt: number
}

/**
 * Per-binding bounded in-memory quote index so newer Weixin clients sending
 * ID-only `ref_msg.svr_id` quotes can still resolve prior text & staged media
 * without ever crossing user or namespace boundaries.
 */
export class WeixinQuoteCache {
    private readonly byBinding = new Map<string, Map<string, CachedWeixinQuoteEntry>>()
    private readonly maxPerBinding: number
    private readonly ttlMs: number
    private readonly now: () => number

    constructor(opts?: { maxPerBinding?: number; ttlMs?: number; now?: () => number }) {
        this.maxPerBinding = opts?.maxPerBinding ?? QUOTE_CACHE_MAX_PER_BINDING
        this.ttlMs = opts?.ttlMs ?? QUOTE_CACHE_TTL_MS
        this.now = opts?.now ?? Date.now
    }

    put(bindingId: string, entry: Omit<CachedWeixinQuoteEntry, 'createdAt'>): void {
        const id = entry.messageId.trim()
        if (!id) return
        let map = this.byBinding.get(bindingId)
        if (!map) {
            map = new Map()
            this.byBinding.set(bindingId, map)
        }
        map.delete(id)
        map.set(id, { ...entry, messageId: id, createdAt: this.now() })
        while (map.size > this.maxPerBinding) {
            const oldestKey = map.keys().next().value
            if (!oldestKey) break
            map.delete(oldestKey)
        }
    }

    get(bindingId: string, messageId: string): CachedWeixinQuoteEntry | null {
        const id = messageId.trim()
        if (!id) return null
        const map = this.byBinding.get(bindingId)
        if (!map) return null
        const entry = map.get(id)
        if (!entry) return null
        if (this.now() - entry.createdAt > this.ttlMs) {
            map.delete(id)
            return null
        }
        return entry
    }

    clearBinding(bindingId: string): void {
        this.byBinding.delete(bindingId)
    }

    clearAll(): void {
        this.byBinding.clear()
    }
}
