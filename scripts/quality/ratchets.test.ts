import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { compareFileFunctionGrowth } from './function-growth'
import {
    HUB_SYNC_IO_BASELINE_PATH,
    checkHubSyncIoRatchet,
    countHubSyncIoInSource,
    parseRatchetArgs
} from './ratchets'
import { findUnusedNewExports } from './unused-exports'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
}

function writeFiles(root: string, files: Record<string, string>): void {
    for (const [rel, content] of Object.entries(files)) {
        const abs = path.join(root, rel)
        mkdirSync(path.dirname(abs), { recursive: true })
        writeFileSync(abs, content, 'utf8')
    }
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir) rmSync(dir, { recursive: true, force: true })
    }
})

describe('hub-sync-io ratchet', () => {
    it('counts named, namespace, require, and realpathSync.native calls while ignoring comments/strings and async calls', () => {
        const src = [
            "import fs, { existsSync as hasFile, readFileSync, realpathSync } from 'node:fs'",
            "import { execFileSync } from 'node:child_process'",
            "import { readFile } from 'node:fs/promises'",
            '// readFileSync("comment")',
            'export async function sample(p: string) {',
            '    const text = "execSync(fake)"',
            '    if (hasFile(p)) {',
            '        readFileSync(p, "utf8")',
            '        fs.statSync(p)',
            '        fs.realpathSync.native(p)',
            '        realpathSync.native(p)',
            '        execFileSync("git", ["--version"])',
            '        require("node:child_process").execSync("true")',
            '        await readFile(p, "utf8")',
            '    }',
            '    return text',
            '}'
        ].join('\n')
        // hasFile(1) + readFileSync(1) + fs.statSync(1) + fs.realpathSync.native(1) + realpathSync.native(1) + execFileSync(1) + require().execSync(1) = 7
        expect(countHubSyncIoInSource('hub/src/sample.ts', src)).toBe(7)
    })

    it('fails on growth or unregistered files, fails on shrink until --prune tightens baseline', () => {
        const root = makeTempDir('dugong-ratchet-io-')
        writeFiles(root, {
            'hub/src/a.ts': [
                "import { existsSync, readFileSync } from 'node:fs'",
                'export const load = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "")'
            ].join('\n'),
            'hub/src/a.test.ts': [
                "import { readFileSync } from 'node:fs'",
                'readFileSync("ignored-in-test.txt")'
            ].join('\n'),
            [HUB_SYNC_IO_BASELINE_PATH]: '2 hub/src/a.ts # startup check\n'
        })

        // Baseline match -> OK
        expect(checkHubSyncIoRatchet(root).ok).toBe(true)

        // Adding a new unregistered file -> FAIL
        writeFiles(root, {
            'hub/src/newFile.ts': [
                "import { statSync } from 'node:fs'",
                'export const sizeOf = (p: string) => statSync(p).size'
            ].join('\n')
        })
        const withNew = checkHubSyncIoRatchet(root)
        expect(withNew.ok).toBe(false)
        expect(withNew.grown).toEqual([{ file: 'hub/src/newFile.ts', now: 1, allowed: 0 }])

        // Removing the new file and shrinking a.ts from 2 -> 1 -> FAIL asking to prune
        rmSync(path.join(root, 'hub/src/newFile.ts'))
        writeFiles(root, {
            'hub/src/a.ts': [
                "import { existsSync } from 'node:fs'",
                'export const check = (p: string) => existsSync(p)'
            ].join('\n')
        })
        const shrunk = checkHubSyncIoRatchet(root)
        expect(shrunk.ok).toBe(false)
        expect(shrunk.shrunk).toEqual([{ file: 'hub/src/a.ts', now: 1, allowed: 2 }])

        // --prune lowers count and preserves inline `# why` note
        const pruned = checkHubSyncIoRatchet(root, { prune: true })
        expect(pruned.ok).toBe(true)
        const updatedText = readFileSync(path.join(root, HUB_SYNC_IO_BASELINE_PATH), 'utf8')
        expect(updatedText).toContain('1 hub/src/a.ts # startup check')
        expect(checkHubSyncIoRatchet(root).ok).toBe(true)
    })
})

describe('function-growth incremental gate', () => {
    function makeBodyLines(count: number): string {
        return Array.from({ length: count }, (_, i) => `    const v${i} = ${i}`).join('\n')
    }

    function makeBranches(count: number): string {
        return Array.from({ length: count }, (_, i) => `    if (x === ${i}) total += 1`).join('\n')
    }

    it('blocks new functions exceeding 200 lines, 40 branches, or 7 parameters', () => {
        const longFn = `export function tooLong() {\n${makeBodyLines(205)}\n    return v0\n}\n`
        const longViolations = compareFileFunctionGrowth('hub/src/big.ts', null, longFn)
        expect(longViolations).toHaveLength(1)
        expect(longViolations[0]?.metric).toBe('lines')

        const branchyFn = `export function tooBranchy(x: number) {\n    let total = 0\n${makeBranches(41)}\n    return total\n}\n`
        const branchViolations = compareFileFunctionGrowth('hub/src/branch.ts', null, branchyFn)
        expect(branchViolations).toHaveLength(1)
        expect(branchViolations[0]?.metric).toBe('branches')

        const manyParams = 'export function tooMany(a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) {\n    return a + b + c + d + e + f + g + h\n}\n'
        const paramViolations = compareFileFunctionGrowth('hub/src/params.ts', null, manyParams)
        expect(paramViolations).toHaveLength(1)
        expect(paramViolations[0]?.metric).toBe('params')
    })

    it('allows small fixes within net growth allowance on existing oversized functions and blocks excess growth', () => {
        const baseFn = `export function legacyBig(x: number) {\n${makeBodyLines(210)}\n    return x\n}\n`
        const smallFix = `export function legacyBig(x: number) {\n${makeBodyLines(230)}\n    return x\n}\n`
        const bigGrowth = `export function legacyBig(x: number) {\n${makeBodyLines(240)}\n    return x\n}\n`

        expect(compareFileFunctionGrowth('hub/src/legacy.ts', baseFn, smallFix)).toEqual([])
        const violations = compareFileFunctionGrowth('hub/src/legacy.ts', baseFn, bigGrowth)
        expect(violations).toHaveLength(1)
        expect(violations[0]?.metric).toBe('lines')
        expect(violations[0]?.was).toBeGreaterThan(200)
    })

    it('does not count nested function branches toward outer function and honors // function-growth-ok: <reason>', () => {
        const nestedSrc = [
            'export function outer(x: number) {',
            '    const innerA = (y: number) => {',
            '        let total = 0',
            makeBranches(25),
            '        return total + y',
            '    }',
            '    const innerB = (y: number) => {',
            '        let total = 0',
            makeBranches(25),
            '        return total + y',
            '    }',
            '    return innerA(x) + innerB(x)',
            '}'
        ].join('\n')
        expect(compareFileFunctionGrowth('hub/src/nested.ts', null, nestedSrc)).toEqual([])

        const exemptSrc = [
            '// function-growth-ok: wire protocol marshaller keeps positional args',
            'export function marshall(a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) {',
            '    return a + b + c + d + e + f + g + h',
            '}'
        ].join('\n')
        expect(compareFileFunctionGrowth('hub/src/exempt.ts', null, exemptSrc)).toEqual([])
    })
})

describe('unused-export incremental gate', () => {
    it('flags newly introduced exports with zero production callers and passes wired or exempt exports', () => {
        const root = makeTempDir('dugong-unused-exp-')
        writeFiles(root, {
            'shared/package.json': JSON.stringify({
                name: '@hapi/protocol',
                exports: {
                    '.': './src/index.ts',
                    './helpers': './src/helpers.ts'
                }
            }),
            'shared/src/index.ts': "export * from './helpers'\n",
            'shared/src/helpers.ts': [
                'export function existingDead() { return 0 }',
                'export function wiredNew() { return 1 }',
                'export function deadNew() { return 2 }',
                '// unused-export-ok: external plugin contract',
                'export function exemptNew() { return 3 }',
                'export function resetStateForTests() {}'
            ].join('\n'),
            'hub/src/consumer.ts': [
                "import { wiredNew } from '@hapi/protocol'",
                'export const answer = wiredNew()'
            ].join('\n'),
            'hub/src/consumer.test.ts': [
                "import { deadNew } from '@hapi/protocol'",
                'console.log(deadNew())'
            ].join('\n')
        })

        const baseSource = 'export function existingDead() { return 0 }\n'
        const headSource = readFileSync(path.join(root, 'shared/src/helpers.ts'), 'utf8')
        const violations = findUnusedNewExports(root, [
            { file: 'shared/src/helpers.ts', baseSource, headSource }
        ])

        expect(violations.map((v) => v.name)).toEqual(['deadNew'])
    })

    it('parses CLI options cleanly', () => {
        expect(parseRatchetArgs(['--base', 'origin/main', '--only=function-growth'])).toEqual({
            base: 'origin/main',
            prune: false,
            init: false,
            only: 'function-growth',
            help: false
        })
        expect(parseRatchetArgs(['--prune'])).toEqual({
            base: undefined,
            prune: true,
            init: false,
            only: undefined,
            help: false
        })
    })
})
