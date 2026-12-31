import { AssertionError } from 'node:assert'
import fs from 'node:fs'
import files from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { setImmediate as nextLoopTurn } from 'node:timers/promises'

export type IoKind = 'fs' | 'rpc' | 'sql'
export type IoCounts = Record<IoKind, number>

const IO_KINDS: readonly IoKind[] = ['fs', 'rpc', 'sql']

const FS_BASE = [
    'readdir',
    'opendir',
    'stat',
    'lstat',
    'readFile',
    'open',
    'readlink',
    'writeFile',
    'appendFile',
    'mkdir',
    'rm',
    'unlink',
    'rename',
    'copyFile'
] as const

const FS_SYNC = [
    ...FS_BASE.map((method) => `${method}Sync`),
    'existsSync',
    'realpathSync',
    'accessSync',
    'statfsSync',
    'createReadStream',
    'globSync',
    ...FS_BASE
] as const

const FS_PROMISES = [...FS_BASE, 'realpath', 'access', 'statfs', 'glob'] as const

type AnyCallable = (...args: never[]) => unknown

const totals: IoCounts = { fs: 0, rpc: 0, sql: 0 }
let active = false
const wrappedFunctions = new WeakSet<AnyCallable>()

interface RestoreRecord {
    readonly target: object
    readonly method: string
    readonly hadOwnProperty: boolean
    readonly descriptor: PropertyDescriptor | undefined
}

function isRecursiveReaddir(method: string, args: readonly unknown[]): boolean {
    if (method !== 'readdir' && method !== 'readdirSync') {
        return false
    }
    const opt = args[1]
    return typeof opt === 'object' && opt !== null && 'recursive' in opt && Boolean(opt.recursive)
}

function safeSyncBuiltinExports(): void {
    try {
        syncBuiltinESMExports()
    } catch {
        // Some runtimes expose a stub or disallow syncing in restricted sandboxes.
    }
}

export function wrapIo<T extends (...args: never[]) => unknown>(kind: IoKind, fn: T): T {
    const wrapped = function (this: unknown, ...args: Parameters<T>) {
        totals[kind] += 1
        return fn.apply(this, args)
    } as T
    wrappedFunctions.add(wrapped)
    return wrapped
}

export interface IoCounter {
    readonly read: () => IoCounts
    readonly delta: (before: IoCounts) => IoCounts
    readonly wrap: typeof wrapIo
    readonly spy: <T extends object>(kind: IoKind, target: T, ...methods: readonly string[]) => void
    /** Waits out spied async calls in flight, any calls their answers start, and `alongside` work. */
    readonly settled: (alongside?: () => Promise<unknown>) => Promise<void>
    readonly restore: () => void
}

/**
 * Intercepts and deterministically counts `fs`, `rpc`, and `sql` operations without
 * relying on wall-clock timing. Works under both `bun test` and `vitest`.
 *
 * Note: under Node/Vitest, `syncBuiltinESMExports()` also intercepts named ESM imports
 * from `node:fs` and `node:fs/promises`. Under Bun, `fs.*` / `fs.promises.*` /
 * `io.spy(...)` / `wrapIo(...)` calls are intercepted directly.
 */
export function countIo(): IoCounter {
    if (active) {
        throw new Error('countIo() is already active; call restore() before starting another counter.')
    }
    active = true
    const restores: RestoreRecord[] = []
    const inFlight = new Set<Promise<unknown>>()

    const spy = <T extends object>(kind: IoKind, target: T, ...methods: readonly string[]): void => {
        for (const method of methods) {
            const orig: unknown = Reflect.get(target, method)
            if (typeof orig !== 'function' || wrappedFunctions.has(orig as AnyCallable)) {
                continue
            }
            const hadOwnProperty = Object.prototype.hasOwnProperty.call(target, method)
            const descriptor = Object.getOwnPropertyDescriptor(target, method)
            if (descriptor && descriptor.configurable === false && descriptor.writable === false) {
                continue
            }

            const fn = orig as (...args: never[]) => unknown
            const wrapped = function (this: unknown, ...args: never[]) {
                totals[kind] += 1
                const out = fn.apply(this, args)
                if (out instanceof Promise) {
                    inFlight.add(out)
                    const done = () => {
                        inFlight.delete(out)
                    }
                    out.then(done, done)
                }
                if (kind === 'fs' && isRecursiveReaddir(method, args)) {
                    if (Array.isArray(out) && out.length > 1) {
                        totals.fs += out.length - 1
                    } else if (out instanceof Promise) {
                        return out.then((entries: unknown) => {
                            if (Array.isArray(entries) && entries.length > 1) {
                                totals.fs += entries.length - 1
                            }
                            return entries
                        })
                    }
                }
                return out
            }
            wrappedFunctions.add(wrapped)

            const applied = Reflect.set(target, method, wrapped)
            if (applied) {
                restores.push({ target, method, hadOwnProperty, descriptor })
            }
        }
    }

    spy('fs', fs, ...FS_SYNC)
    if (typeof fs.realpathSync.native === 'function') {
        spy('fs', fs.realpathSync, 'native')
    }
    spy('fs', files, ...FS_PROMISES)
    safeSyncBuiltinExports()

    return {
        read: (): IoCounts => ({ ...totals }),
        delta: (before: IoCounts): IoCounts => ({
            fs: totals.fs - before.fs,
            rpc: totals.rpc - before.rpc,
            sql: totals.sql - before.sql
        }),
        wrap: wrapIo,
        spy,
        settled: async (alongside?: () => Promise<unknown>): Promise<void> => {
            let before: number
            do {
                before = totals.fs + totals.rpc + totals.sql
                await Promise.allSettled(inFlight)
                await alongside?.()
                await nextLoopTurn()
            } while (inFlight.size > 0 || totals.fs + totals.rpc + totals.sql !== before)
        },
        restore: (): void => {
            for (const record of restores.splice(0).reverse()) {
                if (record.hadOwnProperty && record.descriptor) {
                    Object.defineProperty(record.target, record.method, record.descriptor)
                } else {
                    Reflect.deleteProperty(record.target, record.method)
                }
            }
            active = false
            safeSyncBuiltinExports()
        }
    }
}

export interface ExpectIoAtScaleOptions<T> {
    readonly n: number
    readonly ceiling: IoCounts | ((size: number) => IoCounts)
    readonly io: IoCounter
    readonly cleanup?: (state: T) => Promise<void> | void
    /** Default `'ceiling'` enforces `actual[k] <= ceiling[k]`; `'exact'` requires equality. */
    readonly mode?: 'ceiling' | 'exact'
}

export async function expectIoAtScale<T>(
    seed: (size: number) => Promise<T> | T,
    act: (state: T, size: number) => Promise<void> | void,
    options: ExpectIoAtScaleOptions<T>
): Promise<void> {
    const mode = options.mode ?? 'ceiling'
    for (const size of [options.n, options.n * 10]) {
        const state = await seed(size)
        try {
            const before = options.io.read()
            await act(state, size)
            const actual = options.io.delta(before)
            const limit =
                typeof options.ceiling === 'function' ? options.ceiling(size) : options.ceiling

            for (const kind of IO_KINDS) {
                const violated = mode === 'exact'
                    ? actual[kind] !== limit[kind]
                    : actual[kind] > limit[kind]
                if (violated) {
                    const verb = mode === 'exact' ? 'mismatch' : 'ceiling exceeded'
                    throw new AssertionError({
                        message: `I/O ${verb} at size ${size} for ${kind}: actual=${actual[kind]}, ${mode === 'exact' ? 'expected' : 'ceiling'}=${limit[kind]} (actual=${JSON.stringify(actual)}, limit=${JSON.stringify(limit)})`,
                        actual,
                        expected: limit,
                        operator: mode === 'exact' ? 'deepStrictEqual' : '<='
                    })
                }
            }
        } finally {
            await options.cleanup?.(state)
        }
    }
}
