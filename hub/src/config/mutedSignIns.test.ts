import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { countIo, expectIoAtScale, type IoCounter } from '@hapi/protocol/testing/operationCount'
import {
    isSignInMutedSync,
    readMutedSignIns,
    refreshMutedSignIns,
    updateMutedSignIns
} from './mutedSignIns'
import { getSettingsFile } from './settings'

let activeIo: IoCounter | null = null
const tempDirs: string[] = []

async function createTempDataDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'dugong-muted-signins-test-'))
    tempDirs.push(dir)
    return dir
}

afterEach(async () => {
    if (activeIo) {
        activeIo.restore()
        activeIo = null
    }
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('mutedSignIns async cache', () => {
    it('updates in-memory cache on read/update and refreshes external disk edits, corrupt JSON, and deletions asynchronously', async () => {
        const dataDir = await createTempDataDir()
        const settingsFile = getSettingsFile(dataDir)

        // Initially uncached -> non-blocking false
        expect(isSignInMutedSync(dataDir, 'm1:claude')).toBe(false)
        await refreshMutedSignIns(dataDir)

        // Updating via API immediately updates the synchronous hot-path cache
        const updated = await updateMutedSignIns(dataDir, ['m2:codex', 'm1:claude'], true)
        expect(updated).toEqual({ mutedSignIns: ['m1:claude', 'm2:codex'], changed: true })
        expect(isSignInMutedSync(dataDir, 'm1:claude')).toBe(true)
        expect(isSignInMutedSync(dataDir, 'm2:codex')).toBe(true)
        expect(isSignInMutedSync(dataDir, 'm1:agy')).toBe(false)
        await refreshMutedSignIns(dataDir)

        // External write to settings.json is detected by async refreshMutedSignIns
        await writeFile(settingsFile, JSON.stringify({ mutedSignIns: ['m9:agy'] }, null, 2), 'utf8')
        const refreshed = await refreshMutedSignIns(dataDir)
        expect([...refreshed]).toEqual(['m9:agy'])
        expect(isSignInMutedSync(dataDir, 'm9:agy')).toBe(true)
        expect(isSignInMutedSync(dataDir, 'm1:claude')).toBe(false)
        await refreshMutedSignIns(dataDir)

        // Corrupt JSON preserves last known cached entries without crashing
        await writeFile(settingsFile, '{corrupt json', 'utf8')
        const afterCorrupt = await refreshMutedSignIns(dataDir)
        expect([...afterCorrupt]).toEqual(['m9:agy'])
        expect(isSignInMutedSync(dataDir, 'm9:agy')).toBe(true)
        await refreshMutedSignIns(dataDir)

        // Removing settings.json clears the cached entries
        await unlink(settingsFile)
        const afterDelete = await refreshMutedSignIns(dataDir)
        expect([...afterDelete]).toEqual([])
        expect(isSignInMutedSync(dataDir, 'm9:agy')).toBe(false)
        await refreshMutedSignIns(dataDir)
    })

    it('avoids re-reading unchanged settings.json and coalesces burst isSignInMutedSync calls to O(1) async I/O', async () => {
        const dataDir = await createTempDataDir()
        await updateMutedSignIns(dataDir, ['m1:claude'], true)
        expect(await readMutedSignIns(dataDir)).toEqual(['m1:claude'])

        activeIo = countIo()

        // Unchanged file: refreshMutedSignIns does 1 stat and 0 readFile
        const beforeRefresh = activeIo.read()
        const keys = await refreshMutedSignIns(dataDir)
        expect([...keys]).toEqual(['m1:claude'])
        expect(activeIo.delta(beforeRefresh)).toEqual({ fs: 1, rpc: 0, sql: 0 })

        // Burst of N and 10N hot-path reads in one tick coalesces to a single in-flight stat (O(1))
        await expectIoAtScale(
            (size) => Array.from({ length: size }, (_, idx) => (idx === 0 ? 'm1:claude' : `m${idx}:agy`)),
            async (signInKeys) => {
                for (const key of signInKeys) {
                    const muted = isSignInMutedSync(dataDir, key)
                    expect(muted).toBe(key === 'm1:claude')
                }
                await activeIo!.settled()
            },
            {
                n: 5,
                ceiling: { fs: 1, rpc: 0, sql: 0 },
                io: activeIo
            }
        )
    })
})
