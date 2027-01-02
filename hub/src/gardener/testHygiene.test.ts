import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { countIo, expectIoAtScale, type IoCounter } from '@hapi/protocol/testing/operationCount'
import { scanTestHygiene } from './testHygiene'

let activeIo: IoCounter | null = null
const tempDirs: string[] = []
afterEach(() => {
    if (activeIo) {
        activeIo.restore()
        activeIo = null
    }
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
    it('skips cleanly when a repository has no test files', async () => {
        const repo = makeTempRepo()
        writeFileSync(join(repo, 'README.md'), '# Docs only\n', 'utf8')

        const result = await scanTestHygiene(repo)
        expect(result.summary.check).toBe('test_hygiene')
        expect(result.summary.status).toBe('skipped')
        expect(result.findings).toEqual([])
    })

    it('detects dead test-only exports while ignoring intentional ForTests hooks and symmetric crypto pairs', async () => {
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

        const result = await scanTestHygiene(repo)
        expect(result.summary.status).toBe('issues')
        const dead = result.findings.find((f) => f.key === 'test_hygiene:dead-exports')
        expect(dead?.count).toBe(1)
        expect(dead?.samples[0]).toContain('zombieHelper')
        expect(dead?.samples[0]).not.toContain('_resetCacheForTests')
        expect(dead?.samples[0]).not.toContain('decryptBox')
    })

    it('flags fragmented sibling suites and smell hotspots without false-flagging clean tests', async () => {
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

        const result = await scanTestHygiene(repo)
        expect(result.findings.map((f) => f.key)).toEqual([
            'test_hygiene:fragmented-suites',
            'test_hygiene:smell-hotspots'
        ])
        expect(result.findings[0]?.samples[0]).toContain('src/Widget (4 files')
        expect(result.findings[1]?.samples[0]).toContain('src/constants.test.ts (Object.keys tautology)')
    })

    it('does not lose internal symbol references after regex literals containing quotes', async () => {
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

        const result = await scanTestHygiene(repo)
        expect(result.findings.find((f) => f.key === 'test_hygiene:dead-exports')).toBeUndefined()
    })

    it('reads each production and test file at most once with strict linear async I/O at N and 10N scale without blocking the event loop', async () => {
        activeIo = countIo()
        await expectIoAtScale(
            (size) => {
                const repo = makeTempRepo()
                mkdirSync(join(repo, 'src'), { recursive: true })
                mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true })
                writeFileSync(join(repo, 'node_modules', 'pkg', 'ignored.ts'), 'export const nope = 1\n', 'utf8')

                const imports: string[] = []
                for (let i = 0; i < size; i += 1) {
                    const id = String(i).padStart(3, '0')
                    writeFileSync(
                        join(repo, 'src', `mod${id}.ts`),
                        `export function fn${id}() { return ${i} }\n`,
                        'utf8'
                    )
                    writeFileSync(
                        join(repo, 'src', `mod${id}.test.ts`),
                        `import { fn${id} } from './mod${id}'\nit('runs ${id}', () => { expect(fn${id}()).toBe(${i}) })\n`,
                        'utf8'
                    )
                    imports.push(`import { fn${id} } from './mod${id}'\nexport const call${id} = fn${id}()`)
                }
                writeFileSync(join(repo, 'src', 'index.ts'), `${imports.join('\n')}\n`, 'utf8')
                return { repo }
            },
            async (state, size) => {
                let loopTurns = 0
                let finished = false
                const tick = () => {
                    if (finished) return
                    loopTurns += 1
                    setImmediate(tick)
                }
                setImmediate(tick)

                try {
                    const result = await scanTestHygiene(state.repo)
                    expect(result.summary.status).toBe('clean')
                    expect(result.summary.detail).toContain(`Scanned ${size} test file(s)`)
                    expect(result.findings).toEqual([])
                } finally {
                    finished = true
                }
                expect(loopTurns).toBeGreaterThan(0)
            },
            {
                n: 5,
                // 1 access (root) + 2 readdir (root, src; node_modules skipped)
                // + 2 * (size + 1) prod stat+readFile (each prod file read once, including index.ts)
                // + 2 * size test stat+readFile = 5 + 4 * size.
                ceiling: (size) => ({ fs: 5 + 4 * size, rpc: 0, sql: 0 }),
                io: activeIo
            }
        )
    })
})
