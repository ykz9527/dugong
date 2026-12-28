import { readFileSync, statSync } from 'node:fs'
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
    ino: number
    mtimeMs: number
    size: number
    keys: ReadonlySet<string>
}

const syncCache = new Map<string, CachedMutedSignIns>()

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
    if (left.length !== right.length) return false
    for (let i = 0; i < left.length; i += 1) {
        if (left[i] !== right[i]) return false
    }
    return true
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

function updateSyncCache(settingsFile: string, mutedSignIns: readonly string[]): void {
    try {
        const stats = statSync(settingsFile)
        syncCache.set(settingsFile, {
            ino: stats.ino,
            mtimeMs: stats.mtimeMs,
            size: stats.size,
            keys: new Set(mutedSignIns)
        })
    } catch {
        syncCache.delete(settingsFile)
    }
}

export function getMutedSignInsFromSettings(settings: Settings): string[] {
    return normalizeMutedSignIns(settings.mutedSignIns)
}

export async function readMutedSignIns(dataDir: string): Promise<string[]> {
    const settingsFile = getSettingsFile(dataDir)
    const settings = await readSettingsOrThrow(settingsFile)
    const normalized = getMutedSignInsFromSettings(settings)
    updateSyncCache(settingsFile, normalized)
    return normalized
}

export async function updateMutedSignIns(
    dataDir: string,
    keys: readonly string[],
    muted: boolean
): Promise<{ mutedSignIns: string[]; changed: boolean }> {
    const settingsFile = getSettingsFile(dataDir)
    const targetKeys = normalizeMutedSignIns(keys)
    return updateSettings(settingsFile, (current) => {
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
                updateSyncCache(settingsFile, after)
            }
        }
    })
}

/**
 * Synchronous check for alert paths (such as Weixin alert guardrails) backed
 * by `settings.json` with inode/mtime/size cache validation.
 */
export function isSignInMutedSync(dataDir: string, signInKey: string): boolean {
    const settingsFile = getSettingsFile(dataDir)
    let stats: ReturnType<typeof statSync>
    try {
        stats = statSync(settingsFile)
    } catch {
        syncCache.delete(settingsFile)
        return false
    }

    const cached = syncCache.get(settingsFile)
    if (
        cached
        && cached.ino === stats.ino
        && cached.mtimeMs === stats.mtimeMs
        && cached.size === stats.size
    ) {
        return cached.keys.has(signInKey)
    }

    try {
        const parsed = JSON.parse(readFileSync(settingsFile, 'utf8')) as Settings
        const keys = new Set(getMutedSignInsFromSettings(parsed))
        syncCache.set(settingsFile, {
            ino: stats.ino,
            mtimeMs: stats.mtimeMs,
            size: stats.size,
            keys
        })
        return keys.has(signInKey)
    } catch {
        return cached?.keys.has(signInKey) ?? false
    }
}
