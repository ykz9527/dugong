import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanTestHygiene } from './testHygiene'

const tempDirs: string[] = []
afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
})

function makeTempRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), 'dugong-test-hygiene-'))
    tempDirs.push(dir)
    return dir
}

describe('scanTestHygiene', () => {
    it('skips cleanly when a repository has no test files', () => {
        const repo = makeTempRepo()
        writeFileSync(join(repo, 'README.md'), '# Docs only\n', 'utf8')

        const result = scanTestHygiene(repo)
        expect(result.summary.check).toBe('test_hygiene')
        expect(result.summary.status).toBe('skipped')
        expect(result.findings).toEqual([])
    })

    it('detects dead test-only exports while ignoring intentional ForTests hooks and symmetric crypto pairs', () => {
        const repo = makeTempRepo()
        mkdirSync(join(repo, 'src'), { recursive: true })
        writeFileSync(
            join(repo, 'src', 'feature.ts'),
            [
                'export function liveHelper() { return 1 }',
                'export function zombieHelper() { return 2 }',
                'export function _resetCacheForTests() {}',
                'export function encryptBox(v: string) { return v }',
                'export function decryptBox(v: string) { return v }',
                ''
            ].join('\n'),
            'utf8'
        )
        writeFileSync(
            join(repo, 'src', 'app.ts'),
            [
                'import { liveHelper, encryptBox } from "./feature"',
                'export function run() { return encryptBox(String(liveHelper())) }',
                ''
            ].join('\n'),
            'utf8'
        )
        writeFileSync(
            join(repo, 'src', 'feature.test.ts'),
            [
                'import { zombieHelper, _resetCacheForTests, decryptBox } from "./feature"',
                'it("tests helpers", () => {',
                '  _resetCacheForTests()',
                '  expect(zombieHelper()).toBe(2)',
                '  expect(decryptBox("x")).toBe("x")',
                '})',
                ''
            ].join('\n'),
            'utf8'
        )

        const result = scanTestHygiene(repo)
        expect(result.summary.status).toBe('issues')
        const dead = result.findings.find((f) => f.key === 'test_hygiene:dead-exports')
        expect(dead?.count).toBe(1)
        expect(dead?.samples[0]).toContain('zombieHelper')
        expect(dead?.samples[0]).not.toContain('_resetCacheForTests')
        expect(dead?.samples[0]).not.toContain('decryptBox')
    })

    it('flags fragmented sibling suites and smell hotspots without false-flagging clean tests', () => {
        const repo = makeTempRepo()
        mkdirSync(join(repo, 'src'), { recursive: true })
        for (const suffix of ['a', 'b', 'c', 'd']) {
            writeFileSync(
                join(repo, 'src', `Widget.${suffix}.test.ts`),
                'it("works", () => { expect(1).toBe(1) })\n',
                'utf8'
            )
        }
        writeFileSync(
            join(repo, 'src', 'constants.test.ts'),
            [
                'for (const key of ALL_KEYS) {',
                '  expect(LABELS[key]).toBeDefined()',
                '}',
                ''
            ].join('\n'),
            'utf8'
        )

        const result = scanTestHygiene(repo)
        expect(result.findings.map((f) => f.key)).toEqual([
            'test_hygiene:fragmented-suites',
            'test_hygiene:smell-hotspots'
        ])
        expect(result.findings[0]?.samples[0]).toContain('src/Widget (4 files')
        expect(result.findings[1]?.samples[0]).toContain('src/constants.test.ts (Object.keys tautology)')
    })

    it('does not lose internal symbol references after regex literals containing quotes', () => {
        const repo = makeTempRepo()
        mkdirSync(join(repo, 'src'), { recursive: true })
        writeFileSync(
            join(repo, 'src', 'parser.ts'),
            [
                'export function isValidPath(p: string) { return p.length > 0 }',
                'function stripQuotes(s: string) { return s.replace(/\\"/g, \'"\') }',
                'export function parse(raw: string) { return isValidPath(stripQuotes(raw)) }',
                ''
            ].join('\n'),
            'utf8'
        )
        writeFileSync(
            join(repo, 'src', 'caller.ts'),
            'import { parse } from "./parser"\nexport const ok = parse("a")\n',
            'utf8'
        )
        writeFileSync(
            join(repo, 'src', 'parser.test.ts'),
            'import { isValidPath } from "./parser"\nit("checks", () => { expect(isValidPath("a")).toBe(true) })\n',
            'utf8'
        )

        const result = scanTestHygiene(repo)
        expect(result.findings.find((f) => f.key === 'test_hygiene:dead-exports')).toBeUndefined()
    })
})
