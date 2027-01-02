import { afterEach, describe, expect, it } from 'bun:test'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { countIo, expectIoAtScale, type IoCounter } from '@hapi/protocol/testing/operationCount'
import {
    createAstGrepRuleChecker,
    extractAddedLinesFromDiff,
    findingsFromAstGrepMatches,
    isSafeRepoRelPath,
    parseAstGrepJson
} from './taskAutoReviewRules'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
let activeIo: IoCounter | null = null
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
}

function runGit(cwd: string, args: string[]): string {
    const result = Bun.spawnSync(['git', '-C', cwd, ...args], {
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test',
            GIT_COMMITTER_EMAIL: 'test@example.com'
        }
    })
    if (result.exitCode !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${new TextDecoder().decode(result.stderr)}`)
    }
    return new TextDecoder().decode(result.stdout)
}

function createRepoWithRules(): { repoDir: string; baseSha: string } {
    const repoDir = makeTempDir('dugong-sg-repo-')
    runGit(repoDir, ['init', '-b', 'main'])

    copyFileSync(join(REPO_ROOT, 'sgconfig.yml'), join(repoDir, 'sgconfig.yml'))
    const srcRulesDir = join(REPO_ROOT, 'rules/ast-grep/rules')
    const dstRulesDir = join(repoDir, 'rules/ast-grep/rules')
    mkdirSync(dstRulesDir, { recursive: true })
    for (const file of readdirSync(srcRulesDir)) {
        if (file.endsWith('.yml') || file.endsWith('.yaml')) {
            copyFileSync(join(srcRulesDir, file), join(dstRulesDir, file))
        }
    }

    mkdirSync(join(repoDir, 'web/src/components'), { recursive: true })
    mkdirSync(join(repoDir, 'hub/src'), { recursive: true })
    writeFileSync(
        join(repoDir, 'web/src/components/Sample.tsx'),
        [
            'export function Sample() {',
            '    return (',
            '        <div className="bg-[#111111]">',
            '            <span className="text-[var(--app-fg)]">ok</span>',
            '        </div>',
            '    )',
            '}',
            ''
        ].join('\n')
    )
    writeFileSync(
        join(repoDir, 'hub/src/worker.ts'),
        [
            'export function stop(pid: number) {',
            '    process.kill(pid, "SIGTERM")',
            '}',
            ''
        ].join('\n')
    )

    runGit(repoDir, ['add', '.'])
    runGit(repoDir, ['commit', '-m', 'base'])
    const baseSha = runGit(repoDir, ['rev-parse', 'HEAD']).trim()
    return { repoDir, baseSha }
}

afterEach(() => {
    if (activeIo) {
        activeIo.restore()
        activeIo = null
    }
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir) rmSync(dir, { recursive: true, force: true })
    }
})

describe('taskAutoReviewRules unit helpers', () => {
    it('extracts 1-based added line numbers across hunks and skips deleted and binary files', () => {
        const diff = [
            'diff --git a/web/src/components/A.tsx b/web/src/components/A.tsx',
            '--- a/web/src/components/A.tsx',
            '+++ b/web/src/components/A.tsx',
            '@@ -1,3 +1,4 @@',
            ' line1',
            '-old2',
            '+new2',
            '+new3',
            ' line4',
            '@@ -10 +11,2 @@',
            ' keep11',
            '+added12',
            'diff --git a/deleted.ts b/deleted.ts',
            '--- a/deleted.ts',
            '+++ /dev/null',
            '@@ -1,2 +0,0 @@',
            '-gone1',
            '-gone2',
            'diff --git a/image.png b/image.png',
            'Binary files a/image.png and b/image.png differ',
            ''
        ].join('\n')

        const added = extractAddedLinesFromDiff(diff)
        expect([...added.keys()]).toEqual(['web/src/components/A.tsx'])
        expect([...(added.get('web/src/components/A.tsx') ?? [])]).toEqual([2, 3, 12])
    })

    it('rejects unsafe paths', () => {
        expect(isSafeRepoRelPath('web/src/App.tsx')).toBe(true)
        expect(isSafeRepoRelPath('../escape.ts')).toBe(false)
        expect(isSafeRepoRelPath('/abs/path.ts')).toBe(false)
        expect(isSafeRepoRelPath('a\\b.ts')).toBe(false)
        expect(isSafeRepoRelPath('')).toBe(false)
    })

    it('parses compact JSON array and stream JSONL output', () => {
        const item = {
            ruleId: 'web-no-hardcoded-color-class',
            severity: 'warning',
            file: 'web/src/components/A.tsx',
            message: 'Hardcoded color in class name',
            note: 'Use --app-* tokens.',
            range: { start: { line: 4 }, end: { line: 4 } }
        }
        expect(parseAstGrepJson(JSON.stringify([item]))).toHaveLength(1)
        expect(parseAstGrepJson(`${JSON.stringify(item)}\nnot-json\n`)).toHaveLength(1)
        expect(parseAstGrepJson('')).toEqual([])
    })

    it('filters ast-grep matches strictly to added lines and maps severities', () => {
        const added = new Map<string, Set<number>>([
            ['web/src/components/A.tsx', new Set([5])],
            ['hub/src/worker.ts', new Set([10])]
        ])
        const matches = parseAstGrepJson(JSON.stringify([
            {
                ruleId: 'web-no-hardcoded-color-class',
                severity: 'warning',
                file: './web/src/components/A.tsx',
                message: 'Hardcoded color in class name',
                note: 'Use tokens.',
                range: { start: { line: 2 }, end: { line: 2 } } // line 3: untouched -> skipped
            },
            {
                ruleId: 'web-no-arbitrary-radius',
                severity: 'warning',
                file: 'web/src/components/A.tsx',
                message: 'Arbitrary border radius',
                note: 'Use rounded-full or 0.',
                range: { start: { line: 4 }, end: { line: 4 } } // line 5: added -> minor
            },
            {
                ruleId: 'no-unscoped-pkill',
                severity: 'error',
                file: 'hub/src/worker.ts',
                message: 'Unscoped pkill process termination',
                note: 'Kill by PID.',
                range: { start: { line: 8 }, end: { line: 10 } } // overlaps line 10 -> major
            }
        ]))

        const findings = findingsFromAstGrepMatches(matches, added)
        expect(findings).toEqual([
            {
                severity: 'major',
                file: 'hub/src/worker.ts',
                line: 10,
                title: 'Unscoped pkill process termination',
                detail: 'Kill by PID. [ast-grep: no-unscoped-pkill]'
            },
            {
                severity: 'minor',
                file: 'web/src/components/A.tsx',
                line: 5,
                title: 'Arbitrary border radius',
                detail: 'Use rounded-full or 0. [ast-grep: web-no-arbitrary-radius]'
            }
        ])
    })
})

describe('createAstGrepRuleChecker', () => {
    it('degrades cleanly and logs once when ast-grep binary is missing', async () => {
        const { repoDir, baseSha } = createRepoWithRules()
        writeFileSync(join(repoDir, 'hub/src/worker.ts'), 'export const x = 1\n')
        runGit(repoDir, ['add', 'hub/src/worker.ts'])
        runGit(repoDir, ['commit', '-m', 'touch'])
        const headSha = runGit(repoDir, ['rev-parse', 'HEAD']).trim()
        const diff = runGit(repoDir, ['diff', baseSha, headSha])

        const logs: string[] = []
        const checker = createAstGrepRuleChecker({
            binary: '/nonexistent/ast-grep-binary-for-test',
            log: (message) => logs.push(message)
        })
        const first = await checker({ workdir: repoDir, worktreePath: null }, { baseBranch: 'main', headSha }, diff)
        const second = await checker({ workdir: repoDir, worktreePath: null }, { baseBranch: 'main', headSha }, diff)

        expect(first).toEqual([])
        expect(second).toEqual([])
        expect(logs).toHaveLength(1)
        expect(logs[0]).toContain('not found')
    })

    it('accepts exit code 1 with valid JSON diagnostics from ast-grep', async () => {
        const { repoDir, baseSha } = createRepoWithRules()
        writeFileSync(join(repoDir, 'hub/src/worker.ts'), 'Bun.spawn(["pkill", "-f", "demo"])\n')
        runGit(repoDir, ['add', 'hub/src/worker.ts'])
        runGit(repoDir, ['commit', '-m', 'bad'])
        const headSha = runGit(repoDir, ['rev-parse', 'HEAD']).trim()
        const diff = runGit(repoDir, ['diff', baseSha, headSha])

        const binDir = makeTempDir('dugong-fake-sg-')
        const fakeBin = join(binDir, 'ast-grep')
        writeFileSync(fakeBin, [
            '#!/usr/bin/env bash',
            'cat <<\'EOF\'',
            '[{"ruleId":"no-unscoped-pkill","severity":"error","file":"hub/src/worker.ts","message":"Unscoped pkill","note":"Use PID.","range":{"start":{"line":0},"end":{"line":0}}}]',
            'EOF',
            'exit 1',
            ''
        ].join('\n'))
        chmodSync(fakeBin, 0o755)

        const checker = createAstGrepRuleChecker({ binary: fakeBin, log: () => {} })
        const findings = await checker({ workdir: repoDir, worktreePath: null }, { baseBranch: 'main', headSha }, diff)
        expect(findings).toEqual([
            {
                severity: 'major',
                file: 'hub/src/worker.ts',
                line: 1,
                title: 'Unscoped pkill',
                detail: 'Use PID. [ast-grep: no-unscoped-pkill]'
            }
        ])
    })

    it('runs real ast-grep rules and reports only added lines (never pre-existing debt)', async () => {
        const binary = Bun.which('ast-grep')
        if (!binary) {
            if (process.env.REQUIRE_AST_GREP === '1') {
                throw new Error('REQUIRE_AST_GREP=1 is set, but ast-grep is not on PATH')
            }
            return
        }

        const { repoDir, baseSha } = createRepoWithRules()
        runGit(repoDir, ['checkout', '-b', 'feat'])

        // Line 3 already had hardcoded bg-[#111111] on main (untouched -> MUST NOT be reported).
        // Line 4 adds rounded-[10px] and bg-blue-500 (added -> MUST be reported as minor).
        writeFileSync(
            join(repoDir, 'web/src/components/Sample.tsx'),
            [
                'export function Sample() {',
                '    return (',
                '        <div className="bg-[#111111]">',
                '            <span className="rounded-[10px] bg-blue-500">bad</span>',
                '        </div>',
                '    )',
                '}',
                ''
            ].join('\n')
        )
        // Adds pkill in hub/src/worker.ts (added -> MUST be reported as major).
        writeFileSync(
            join(repoDir, 'hub/src/worker.ts'),
            [
                'export function stop(pid: number) {',
                '    process.kill(pid, "SIGTERM")',
                '    Bun.spawn(["pkill", "-f", "dugong"])',
                '}',
                ''
            ].join('\n')
        )
        // Even if the PR tries to delete sgconfig.yml, base branch rules still run.
        rmSync(join(repoDir, 'sgconfig.yml'))

        runGit(repoDir, ['add', '-A'])
        runGit(repoDir, ['commit', '-m', 'introduce issues and delete sgconfig'])
        const headSha = runGit(repoDir, ['rev-parse', 'HEAD']).trim()
        const diff = runGit(repoDir, ['diff', baseSha, headSha])

        const checker = createAstGrepRuleChecker({ binary, log: () => {} })
        const findings = await checker({ workdir: repoDir, worktreePath: null }, { baseBranch: 'main', headSha }, diff)

        // Pre-existing line 3 bg-[#111111] must NOT be reported.
        expect(findings.some((finding) => finding.file === 'web/src/components/Sample.tsx' && finding.line === 3)).toBe(false)
        // Added line 3 in hub/src/worker.ts must be reported as major.
        expect(findings).toContainEqual(expect.objectContaining({
            severity: 'major',
            file: 'hub/src/worker.ts',
            line: 3,
            title: 'Unscoped pkill process termination'
        }))
        // Added line 4 in web/src/components/Sample.tsx must be reported as minor.
        expect(findings).toContainEqual(expect.objectContaining({
            severity: 'minor',
            file: 'web/src/components/Sample.tsx',
            line: 4,
            title: 'Arbitrary border radius'
        }))
        expect(findings).toContainEqual(expect.objectContaining({
            severity: 'minor',
            file: 'web/src/components/Sample.tsx',
            line: 4,
            title: 'Non-spec Tailwind palette hue'
        }))
    })

    it('stages disk rules and PR files with strict linear async fs I/O at N and 10N scale without blocking the event loop', async () => {
        const binDir = makeTempDir('dugong-fake-sg-scale-')
        const fakeBin = join(binDir, 'ast-grep')
        writeFileSync(fakeBin, '#!/usr/bin/env bash\necho "[]"\n', 'utf8')
        chmodSync(fakeBin, 0o755)

        activeIo = countIo()
        await expectIoAtScale(
            (size) => {
                const repoDir = makeTempDir('dugong-sg-scale-repo-')
                runGit(repoDir, ['init', '-b', 'main'])
                mkdirSync(join(repoDir, 'src'), { recursive: true })
                writeFileSync(join(repoDir, 'src', 'base.ts'), 'export const base = 1\n', 'utf8')
                runGit(repoDir, ['add', '.'])
                runGit(repoDir, ['commit', '-m', 'base'])
                const baseSha = runGit(repoDir, ['rev-parse', 'HEAD']).trim()

                for (let i = 0; i < size; i += 1) {
                    writeFileSync(
                        join(repoDir, 'src', `file-${String(i).padStart(3, '0')}.ts`),
                        `export const v${i} = ${i}\n`,
                        'utf8'
                    )
                }
                runGit(repoDir, ['add', '.'])
                runGit(repoDir, ['commit', '-m', 'add files'])
                const headSha = runGit(repoDir, ['rev-parse', 'HEAD']).trim()
                const diff = runGit(repoDir, ['diff', baseSha, headSha])
                // Simulate concurrent index.lock so read-only git calls prove --no-optional-locks works.
                writeFileSync(join(repoDir, '.git', 'index.lock'), '')

                const configRoot = makeTempDir('dugong-sg-scale-cfg-')
                const rulesDir = join(configRoot, 'rules')
                mkdirSync(rulesDir, { recursive: true })
                const configPath = join(configRoot, 'sgconfig.yml')
                writeFileSync(configPath, 'ruleDirs:\n  - rules\n', 'utf8')
                for (let i = 0; i < size; i += 1) {
                    writeFileSync(
                        join(rulesDir, `rule-${String(i).padStart(3, '0')}.yml`),
                        `id: synthetic-rule-${i}\nlanguage: TypeScript\nrule:\n  pattern: __never_${i}__\n`,
                        'utf8'
                    )
                }
                // Symlink inside rulesDir must be skipped without extra lstat/readFile overhead.
                symlinkSync(join(rulesDir, 'rule-000.yml'), join(rulesDir, 'symlink-skip.yml'))

                return { repoDir, headSha, diff, configPath }
            },
            async (state) => {
                let loopTurns = 0
                let finished = false
                const tick = () => {
                    if (finished) return
                    loopTurns += 1
                    setImmediate(tick)
                }
                setImmediate(tick)

                const checker = createAstGrepRuleChecker({
                    binary: fakeBin,
                    configPath: state.configPath,
                    log: () => {}
                })
                try {
                    const findings = await checker(
                        { workdir: state.repoDir, worktreePath: null },
                        { baseBranch: 'main', headSha: state.headSha },
                        state.diff
                    )
                    expect(findings).toEqual([])
                } finally {
                    finished = true
                }
                expect(loopTurns).toBeGreaterThan(0)
            },
            {
                n: 3,
                // 1 access (repoDir) + 1 readFile (sgconfig) + 1 readdir (rules) + size rule readFile
                // + 1 mkdir (rules) + size rule writeFile + 1 writeFile (sgconfig)
                // + 1 mkdir (src) + size staged file writeFile + 1 rm (stageDir) = 7 + 3 * size.
                ceiling: (size) => ({ fs: 7 + 3 * size, rpc: 0, sql: 0 }),
                io: activeIo
            }
        )
    })
})
