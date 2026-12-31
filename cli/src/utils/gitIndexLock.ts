import type { Stats } from 'node:fs';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export const DEFAULT_INDEX_LOCK_POLL_INTERVAL_MS = 100;
export const DEFAULT_INDEX_LOCK_MAX_WAIT_MS = 1_500;
export const DEFAULT_INDEX_LOCK_STALE_MS = 10 * 60 * 1_000;

const MAX_GITFILE_BYTES = 1 << 20;
const MAX_PARENT_WALK_DEPTH = 64;
const ASCII_PADDING = ' \t\v\f\r';

export type GitIndexLockLocation = {
    gitDir: string;
    lockPath: string;
};

export type WaitForGitIndexLockOptions = {
    pollIntervalMs?: number;
    maxWaitMs?: number;
    staleMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
};

export type GitIndexLockResult =
    | {
        ok: true;
        status: 'clear' | 'released';
        gitDir: string | null;
        lockPath: string | null;
        waitedMs: number;
    }
    | {
        ok: false;
        status: 'stale' | 'timeout';
        gitDir: string;
        lockPath: string;
        ageMs: number;
        waitedMs: number;
        message: string;
    };

function isMissingFsError(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
}

function defaultSleep(ms: number): Promise<void> {
    return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function canonicalizePath(targetPath: string): Promise<string> {
    try {
        return await realpath(targetPath);
    } catch {
        return resolve(targetPath);
    }
}

async function isValidGitDirectory(dirPath: string): Promise<boolean> {
    const headStat = await stat(join(dirPath, 'HEAD')).catch(() => null);
    if (!headStat?.isFile()) {
        return false;
    }
    const [objectsStat, commonDirStat] = await Promise.all([
        stat(join(dirPath, 'objects')).catch(() => null),
        stat(join(dirPath, 'commondir')).catch(() => null)
    ]);
    return Boolean(objectsStat?.isDirectory() || commonDirStat?.isFile());
}

/**
 * Parse the `gitdir: <path>` pointer from a `.git` file (used by linked
 * worktrees and submodules). Only the first line counts, matching Git's own
 * gitfile reader.
 */
export function parseGitdirPointer(content: string): string | null {
    const match = /^gitdir:([^\n]*)/i.exec(content);
    if (!match) {
        return null;
    }
    const payload = match[1];
    let start = 0;
    let end = payload.length;
    while (start < end && ASCII_PADDING.includes(payload[start])) {
        start += 1;
    }
    while (end > start && ASCII_PADDING.includes(payload[end - 1])) {
        end -= 1;
    }
    return payload.slice(start, end) || null;
}

/**
 * Resolve the actual Git directory for a primary repository (`.git` directory),
 * linked worktree (`.git` file containing `gitdir:`), subdirectory of either,
 * or bare repository.
 */
export async function resolveGitDir(targetPath: string): Promise<string | null> {
    let current: string;
    try {
        current = await realpath(targetPath);
    } catch {
        return null;
    }

    for (let depth = 0; depth < MAX_PARENT_WALK_DEPTH; depth += 1) {
        const dotGitPath = join(current, '.git');
        let dotGitStat: Stats | null = null;
        try {
            dotGitStat = await stat(dotGitPath);
        } catch (error) {
            if (!isMissingFsError(error)) {
                return null;
            }
        }

        if (dotGitStat) {
            if (dotGitStat.isDirectory()) {
                return (await isValidGitDirectory(dotGitPath))
                    ? await canonicalizePath(dotGitPath)
                    : null;
            }
            if (dotGitStat.isFile()) {
                if (dotGitStat.size > MAX_GITFILE_BYTES) {
                    return null;
                }
                try {
                    const content = await readFile(dotGitPath, 'utf8');
                    const pointer = parseGitdirPointer(content);
                    if (!pointer) {
                        return null;
                    }
                    const resolvedGitDir = resolve(current, pointer);
                    const resolvedStat = await stat(resolvedGitDir);
                    if (!resolvedStat.isDirectory() || !(await isValidGitDirectory(resolvedGitDir))) {
                        return null;
                    }
                    return await canonicalizePath(resolvedGitDir);
                } catch {
                    return null;
                }
            }
            return null;
        }

        if (await isValidGitDirectory(current)) {
            return current;
        }

        const parent = dirname(current);
        if (parent === current) {
            break;
        }
        current = parent;
    }

    return null;
}

export async function resolveGitIndexLockPath(targetPath: string): Promise<GitIndexLockLocation | null> {
    const gitDir = await resolveGitDir(targetPath);
    if (!gitDir) {
        return null;
    }
    return {
        gitDir,
        lockPath: join(gitDir, 'index.lock')
    };
}

async function inspectLockFile(lockPath: string): Promise<Stats | null> {
    try {
        return await lstat(lockPath);
    } catch (error) {
        if (isMissingFsError(error)) {
            return null;
        }
        throw error;
    }
}

function formatGitIndexLockError(
    status: 'stale' | 'timeout',
    lockPath: string,
    ageMs: number,
    waitedMs: number
): string {
    if (status === 'stale') {
        const ageMinutes = Math.max(1, Math.floor(ageMs / 60_000));
        return `检测到陈旧的 Git 索引锁文件（已遗留约 ${ageMinutes} 分钟），dugong 不会自动删除锁文件：${lockPath}。请确认当前没有活跃的 git 进程后，手动清理该锁文件再重试。`;
    }
    return `Git 索引锁文件持续被占用（等待 ${waitedMs}ms 后仍未释放），dugong 不会自动删除锁文件：${lockPath}。请等待活跃的 git 进程结束，或确认无活跃 git 进程后手动清理该锁文件再重试。`;
}

async function waitForResolvedIndexLock(
    location: GitIndexLockLocation,
    options: WaitForGitIndexLockOptions = {}
): Promise<GitIndexLockResult> {
    const pollIntervalMs = Math.max(1, options.pollIntervalMs ?? DEFAULT_INDEX_LOCK_POLL_INTERVAL_MS);
    const maxWaitMs = Math.max(0, options.maxWaitMs ?? DEFAULT_INDEX_LOCK_MAX_WAIT_MS);
    const staleMs = Math.max(0, options.staleMs ?? DEFAULT_INDEX_LOCK_STALE_MS);
    const now = options.now ?? Date.now;
    const sleep = options.sleep ?? defaultSleep;
    const { gitDir, lockPath } = location;

    const initialStat = await inspectLockFile(lockPath);
    if (!initialStat) {
        return {
            ok: true,
            status: 'clear',
            gitDir,
            lockPath,
            waitedMs: 0
        };
    }

    const startedAt = now();
    const initialAgeMs = Math.max(0, startedAt - initialStat.mtimeMs);
    if (initialAgeMs > staleMs) {
        return {
            ok: false,
            status: 'stale',
            gitDir,
            lockPath,
            ageMs: initialAgeMs,
            waitedMs: 0,
            message: formatGitIndexLockError('stale', lockPath, initialAgeMs, 0)
        };
    }

    const maxIterations = maxWaitMs === 0 ? 0 : Math.ceil(maxWaitMs / pollIntervalMs) + 1;
    let lastStat = initialStat;

    for (let iteration = 0; iteration < maxIterations; iteration += 1) {
        const elapsedMs = Math.max(0, now() - startedAt);
        if (elapsedMs >= maxWaitMs) {
            break;
        }
        const remainingMs = maxWaitMs - elapsedMs;
        await sleep(Math.min(pollIntervalMs, Math.max(1, remainingMs)));

        const currentStat = await inspectLockFile(lockPath);
        if (!currentStat) {
            return {
                ok: true,
                status: 'released',
                gitDir,
                lockPath,
                waitedMs: Math.max(0, now() - startedAt)
            };
        }

        lastStat = currentStat;
        const currentAgeMs = Math.max(0, now() - currentStat.mtimeMs);
        if (currentAgeMs > staleMs) {
            const waitedMs = Math.max(0, now() - startedAt);
            return {
                ok: false,
                status: 'stale',
                gitDir,
                lockPath,
                ageMs: currentAgeMs,
                waitedMs,
                message: formatGitIndexLockError('stale', lockPath, currentAgeMs, waitedMs)
            };
        }
    }

    const finalStat = await inspectLockFile(lockPath);
    const waitedMs = Math.max(0, now() - startedAt);
    if (!finalStat) {
        return {
            ok: true,
            status: 'released',
            gitDir,
            lockPath,
            waitedMs
        };
    }

    const finalAgeMs = Math.max(0, now() - (finalStat.mtimeMs ?? lastStat.mtimeMs));
    if (finalAgeMs > staleMs) {
        return {
            ok: false,
            status: 'stale',
            gitDir,
            lockPath,
            ageMs: finalAgeMs,
            waitedMs,
            message: formatGitIndexLockError('stale', lockPath, finalAgeMs, waitedMs)
        };
    }

    return {
        ok: false,
        status: 'timeout',
        gitDir,
        lockPath,
        ageMs: finalAgeMs,
        waitedMs,
        message: formatGitIndexLockError('timeout', lockPath, finalAgeMs, waitedMs)
    };
}

/**
 * Inspect `index.lock` for the Git repository or linked worktree at `targetPath`.
 *
 * - Missing lock: returns immediately (`status: 'clear'`).
 * - Recent active lock (`age <= staleMs`, default 10 min): polls briefly (default
 *   every 100ms up to 1500ms) and proceeds if released (`status: 'released'`).
 * - Stale lock (`age > staleMs`) or wait timeout: NEVER removes the lock file;
 *   returns a structured diagnostic pointing to the exact `index.lock` path.
 */
export async function waitForGitIndexLock(
    targetPath: string,
    options: WaitForGitIndexLockOptions = {}
): Promise<GitIndexLockResult> {
    const location = await resolveGitIndexLockPath(targetPath);
    if (!location) {
        return {
            ok: true,
            status: 'clear',
            gitDir: null,
            lockPath: null,
            waitedMs: 0
        };
    }
    return await waitForResolvedIndexLock(location, options);
}

/**
 * Check multiple paths (for example a linked worktree and its owning repository)
 * while deduplicating by resolved `index.lock` path.
 */
export async function waitForGitIndexLockForPaths(
    targetPaths: readonly string[],
    options: WaitForGitIndexLockOptions = {}
): Promise<GitIndexLockResult> {
    const seen = new Set<string>();
    const locations: GitIndexLockLocation[] = [];

    for (const targetPath of targetPaths) {
        const location = await resolveGitIndexLockPath(targetPath);
        if (!location || seen.has(location.lockPath)) {
            continue;
        }
        seen.add(location.lockPath);
        locations.push(location);
    }

    let totalWaitedMs = 0;
    let lastReleased: Extract<GitIndexLockResult, { ok: true }> | null = null;
    let lastClear: Extract<GitIndexLockResult, { ok: true }> | null = null;

    for (const location of locations) {
        const result = await waitForResolvedIndexLock(location, options);
        totalWaitedMs += result.waitedMs;
        if (!result.ok) {
            return result;
        }
        if (result.status === 'released') {
            lastReleased = result;
        } else {
            lastClear = result;
        }
    }

    const summary = lastReleased ?? lastClear;
    if (!summary) {
        return {
            ok: true,
            status: 'clear',
            gitDir: null,
            lockPath: null,
            waitedMs: 0
        };
    }
    return {
        ...summary,
        waitedMs: totalWaitedMs
    };
}
