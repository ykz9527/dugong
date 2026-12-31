import { afterEach, describe, expect, it } from 'bun:test'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { countIo, expectIoAtScale, wrapIo, type IoCounter } from './operationCount'

let activeIo: IoCounter | null = null
const tempDirs: string[] = []

function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'dugong-opcount-'))
    tempDirs.push(dir)
    return dir
}

afterEach(() => {
    if (activeIo) {
        activeIo.restore()
        activeIo = null
    }
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir) fs.rmSync(dir, { recursive: true, force: true })
    }
})

describe('operationCount', () => {
    it('tracks fs sync/async calls, recursive readdir fan-out, rpc/sql spies, and wrapIo', async () => {
        const dir = makeTempDir()
        fs.writeFileSync(path.join(dir, 'a.txt'), 'a')
        fs.writeFileSync(path.join(dir, 'b.txt'), 'b')
        fs.writeFileSync(path.join(dir, 'c.txt'), 'c')

        activeIo = countIo()
        const rpcClient = {
            call: async (method: string) => `ok:${method}`
        }
        const sqlDb = {
            query: (sql: string) => [sql]
        }
        activeIo.spy('rpc', rpcClient, 'call')
        activeIo.spy('sql', sqlDb, 'query')
        const wrappedRpc = wrapIo('rpc', (x: number) => x + 1)

        const start = activeIo.read()
        fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')
        await fsp.readFile(path.join(dir, 'b.txt'), 'utf8')
        const entries = fs.readdirSync(dir, { recursive: true })
        expect(entries.length).toBe(3)
        await rpcClient.call('ping')
        expect(wrappedRpc(1)).toBe(2)
        sqlDb.query('SELECT 1')
        await activeIo.settled()

        // fs: 1 readFileSync + 1 readFile + 3 from recursive readdirSync(3 entries) = 5
        expect(activeIo.delta(start)).toEqual({ fs: 5, rpc: 2, sql: 1 })

        activeIo.restore()
        const afterRestore = activeIo.read()
        activeIo = null

        fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')
        await rpcClient.call('after-restore')
        sqlDb.query('SELECT 2')

        // Re-creating counter should see zero additional ops recorded while restored.
        activeIo = countIo()
        expect(activeIo.delta(afterRestore)).toEqual({ fs: 0, rpc: 0, sql: 0 })
    })

    it('rejects nested active countIo() instances until restored', () => {
        activeIo = countIo()
        expect(() => countIo()).toThrow(/already active/)
    })

    it('verifies O(1) ceilings at N and 10N and fails when 10N regresses to O(N)', async () => {
        activeIo = countIo()
        const sqlStore = {
            fetchBatch: (ids: readonly number[]) => ids.length,
            fetchOne: (id: number) => id
        }
        activeIo.spy('sql', sqlStore, 'fetchBatch', 'fetchOne')

        const seenSizes: number[] = []
        const cleanedSizes: number[] = []

        // Passing constant-time batch contract across N=5 and 10N=50
        await expectIoAtScale(
            (size) => {
                seenSizes.push(size)
                return { size, ids: Array.from({ length: size }, (_, i) => i) }
            },
            (state) => {
                sqlStore.fetchBatch(state.ids)
            },
            {
                n: 5,
                ceiling: { fs: 0, rpc: 0, sql: 1 },
                io: activeIo,
                cleanup: (state) => {
                    cleanedSizes.push(state.size)
                }
            }
        )
        expect(seenSizes).toEqual([5, 50])
        expect(cleanedSizes).toEqual([5, 50])

        // Failing N+1 regression caught at 10N=50 (cleanup still runs)
        const cleanupOnFail: number[] = []
        let failureMessage = ''
        try {
            await expectIoAtScale(
                (size) => ({ size, ids: Array.from({ length: size }, (_, i) => i) }),
                (state) => {
                    for (const id of state.ids) {
                        sqlStore.fetchOne(id)
                    }
                },
                {
                    n: 2,
                    ceiling: { fs: 0, rpc: 0, sql: 5 },
                    io: activeIo,
                    cleanup: (state) => {
                        cleanupOnFail.push(state.size)
                    }
                }
            )
        } catch (error) {
            failureMessage = error instanceof Error ? error.message : String(error)
        }
        expect(failureMessage).toContain('at size 20')
        expect(failureMessage).toContain('sql')
        expect(cleanupOnFail).toEqual([2, 20])
    })
})
