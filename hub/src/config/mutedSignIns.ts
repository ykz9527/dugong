import type { Stats } from 'node:fs'
import fsp from 'node:fs/promises'
import {
    USAGE_MUTED_SIGN_IN_KEY_REGEX,
    USAGE_MUTED_SIGN_IN_MAX_KEYS
} from '@hapi/protocol/apiTypes'
import {
    getSettingsFile,
    readSettingsOrThrow,
    updateSettings,
    type Settings
} from './settings'

type CachedMutedSignIns = {
    ino: number | null
    mtimeMs: number | null
    size: number | null
    keys: ReadonlySet<string>
    generation: number
}

const EMPTY_MUTED_SET: ReadonlySet<string> = new Set<string>()
const mutedCache = new Map<string, CachedMutedSignIns>()
const cacheGenerations = new Map<string, number>()
const inFlightRefreshes = new Map<string, Promise<ReadonlySet<string>>>()

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
    if (left.length !== right.length) return false
    for (let i = 0; i < left.length; i += 1) {
        if (left[i] !== right[i]) return false
    }
    return true
}

function getGeneration(settingsFile: string): number {
    return cacheGenerations.get(settingsFile) ?? 0
}

function nextGeneration(settingsFile: string): number {
    const next = getGeneration(settingsFile) + 1
    cacheGenerations.set(settingsFile, next)
    return next
}

function commitCachedKeys(settingsFile: string, mutedSignIns: readonly string[]): number {
    const generation = nextGeneration(settingsFile)
    mutedCache.set(settingsFile, {
        ino: null,
        mtimeMs: null,
        size: null,
        keys: new Set(mutedSignIns),
        generation
    })
    return generation
}

async function stampCacheStat(settingsFile: string, generation: number): Promise<void> {
    let stats: Stats
    try {
        stats = await fsp.stat(settingsFile)
    } catch {
        const current = mutedCache.get(settingsFile)
        if (current && current.generation === generation && current.keys.size === 0) {
            mutedCache.delete(settingsFile)
        }
        return
    }

    const current = mutedCache.get(settingsFile)
    if (!current || current.generation !== generation) return
    mutedCache.set(settingsFile, {
        ino: stats.ino,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        keys: current.keys,
        generation
    })
}

/**
 * Filter, deduplicate, sort, and bound `mutedSignIns` entries (`${machineId}:${agent}`).
 */
export function normalizeMutedSignIns(raw: unknown): string[] {
    if (!Array.isArray(raw)) return []
    const unique = new Set<string>()
    for (const item of raw) {
        if (typeof item !== 'string') continue
        const trimmed = item.trim()
        if (!USAGE_MUTED_SIGN_IN_KEY_REGEX.test(trimmed)) continue
        unique.add(trimmed)
    }
    return [...unique].sort().slice(0, USAGE_MUTED_SIGN_IN_MAX_KEYS)
}

export function getMutedSignInsFromSettings(settings: Settings): string[] {
    return normalizeMutedSignIns(settings.mutedSignIns)
}

export async function readMutedSignIns(dataDir: string): Promise<string[]> {
    const settingsFile = getSettingsFile(dataDir)
    const generation = nextGeneration(settingsFile)
    const settings = await readSettingsOrThrow(settingsFile)
    const normalized = getMutedSignInsFromSettings(settings)
    if (getGeneration(settingsFile) === generation) {
        mutedCache.set(settingsFile, {
            ino: null,
            mtimeMs: null,
            size: null,
            keys: new Set(normalized),
            generation
        })
        await stampCacheStat(settingsFile, generation)
    }
    return normalized
}

export async function updateMutedSignIns(
    dataDir: string,
    keys: readonly string[],
    muted: boolean
): Promise<{ mutedSignIns: string[]; changed: boolean }> {
    const settingsFile = getSettingsFile(dataDir)
    const targetKeys = normalizeMutedSignIns(keys)
    let committedGeneration = 0
    const result = await updateSettings(settingsFile, (current) => {
        const before = getMutedSignInsFromSettings(current)
        const nextSet = new Set(before)
        for (const key of targetKeys) {
            if (muted) nextSet.add(key)
            else nextSet.delete(key)
        }
        const after = [...nextSet].sort().slice(0, USAGE_MUTED_SIGN_IN_MAX_KEYS)
        const changed = !arraysEqual(before, after)
        const settings: Settings = { ...current }
        if (after.length > 0) {
            settings.mutedSignIns = after
        } else {
            delete settings.mutedSignIns
        }
        return {
            settings,
            write: changed,
            result: { mutedSignIns: after, changed },
            afterCommit: () => {
                committedGeneration = commitCachedKeys(settingsFile, after)
            }
        }
    })
    if (committedGeneration > 0) {
        await stampCacheStat(settingsFile, committedGeneration)
    }
    return result
}

async function refreshMutedSignInsFromDisk(settingsFile: string): Promise<ReadonlySet<string>> {
    const startGeneration = getGeneration(settingsFile)
    let stats: Stats
    try {
        stats = await fsp.stat(settingsFile)
    } catch {
        if (getGeneration(settingsFile) === startGeneration) {
            mutedCache.delete(settingsFile)
            return EMPTY_MUTED_SET
        }
        return mutedCache.get(settingsFile)?.keys ?? EMPTY_MUTED_SET
    }

    const cached = mutedCache.get(settingsFile)
    if (
        cached
        && cached.ino === stats.ino
        && cached.mtimeMs === stats.mtimeMs
        && cached.size === stats.size
    ) {
        return cached.keys
    }

    try {
        const raw = await fsp.readFile(settingsFile, 'utf8')
        const parsed = JSON.parse(raw) as Settings
        const keys = new Set(getMutedSignInsFromSettings(parsed))
        if (getGeneration(settingsFile) === startGeneration) {
            mutedCache.set(settingsFile, {
                ino: stats.ino,
                mtimeMs: stats.mtimeMs,
                size: stats.size,
                keys,
                generation: startGeneration
            })
            return keys
        }
        return mutedCache.get(settingsFile)?.keys ?? keys
    } catch {
        return mutedCache.get(settingsFile)?.keys ?? EMPTY_MUTED_SET
    }
}

/**
 * Asynchronously refresh the in-memory `mutedSignIns` cache from `settings.json`
 * with inode/mtime/size validation and single-flight coalescing.
 */
export async function refreshMutedSignIns(dataDir: string): Promise<ReadonlySet<string>> {
    const settingsFile = getSettingsFile(dataDir)
    const existing = inFlightRefreshes.get(settingsFile)
    if (existing) {
        return existing
    }
    const pending = refreshMutedSignInsFromDisk(settingsFile).finally(() => {
        if (inFlightRefreshes.get(settingsFile) === pending) {
            inFlightRefreshes.delete(settingsFile)
        }
    })
    inFlightRefreshes.set(settingsFile, pending)
    return pending
}

/**
 * Non-blocking cache read for synchronous alert hot paths (such as Weixin alert
 * guardrails). Triggers a coalesced background async refresh via `node:fs/promises`
 * without ever blocking the Hub event loop.
 */
export function isSignInMutedSync(dataDir: string, signInKey: string): boolean {
    const settingsFile = getSettingsFile(dataDir)
    const cached = mutedCache.get(settingsFile)
    void refreshMutedSignIns(dataDir)
    return cached?.keys.has(signInKey) ?? false
}
