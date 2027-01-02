import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { countIo, expectIoAtScale, type IoCounter } from '@hapi/protocol/testing/operationCount'
import {
    assertSafeQaPort,
    buildGuiRegressionFindingKey,
    discoverGuiQaTargets,
    matchGuiQaTarget,
    parsePlaywrightResultsJson,
    parseTargetMarkdown,
    resolveGuiQaDir,
    runGuiRegressionCheck,
    sanitizeGuiRegressionEnv,
    withGuiQaTargetLock
} from './guiRegression'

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

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
}

function createFakeQaSuite(parentDir: string, dirName = 'cokep-qa'): string {
    const qaDir = join(parentDir, dirName)
    mkdirSync(join(qaDir, 'tests'), { recursive: true })
    writeFileSync(join(qaDir, 'tests', 'run.mjs'), '#!/usr/bin/env node\n', 'utf8')

    mkdirSync(join(qaDir, 'targets', 'dugong', 'tests'), { recursive: true })
    writeFileSync(join(qaDir, 'targets', 'dugong', 'tests', 'target.config.ts'), 'export default () => ({})\n', 'utf8')
    writeFileSync(
        join(qaDir, 'targets', 'dugong', 'target.md'),
        [
            '---',
            '名称: dugong',
            '维护人:',
            '---',
            '| 项 | 内容 |',
            '|---|---|',
            '| 被测仓库 | GitHub `ykz9527/dugong`（公开） |',
            '| 维护人 | 待定 |'
        ].join('\n'),
        'utf8'
    )

    mkdirSync(join(qaDir, 'targets', 'cokep', 'tests'), { recursive: true })
    writeFileSync(join(qaDir, 'targets', 'cokep', 'tests', 'target.config.ts'), 'export default () => ({})\n', 'utf8')
    writeFileSync(
        join(qaDir, 'targets', 'cokep', 'target.md'),
        [
            '---',
            '名称: cokep 平台',
            '维护人: 段思成',
            '---',
            '| 项 | 内容 |',
            '|---|---|',
            '| 被测仓库 | GitHub `ykz9527-cokep/cokep-platform`（前端多在子模块 `external/cokep-core`） |',
            '| 维护人 | 段思成（GitHub `LuanJiangXing`） |'
        ].join('\n'),
        'utf8'
    )

    return qaDir
}

describe('guiRegression discovery & target matching', () => {
    it('parses target.md metadata including repo slug, display name, and maintainer', () => {
        const cokep = parseTargetMarkdown(
            [
                '---',
                '名称: cokep 平台',
                '维护人: 段思成',
                '---',
                '| 被测仓库 | GitHub `ykz9527-cokep/cokep-platform`（子模块 `external/cokep-core`） |',
                '| 维护人 | 段思成（GitHub `LuanJiangXing`） |'
            ].join('\n'),
            'cokep'
        )
        expect(cokep).toEqual({
            name: 'cokep 平台',
            repoSlug: 'ykz9527-cokep/cokep-platform',
            repoName: 'cokep-platform',
            maintainer: '段思成'
        })

        const dugong = parseTargetMarkdown(
            [
                '---',
                '名称: dugong',
                '维护人:',
                '---',
                '| 被测仓库 | GitHub `ykz9527/dugong`（2026-11-13 公开） |',
                '| 维护人 | 待定（第 9 条） |'
            ].join('\n'),
            'dugong'
        )
        expect(dugong).toEqual({
            name: 'dugong',
            repoSlug: 'ykz9527/dugong',
            repoName: 'dugong',
            maintainer: null
        })
    })

    it('auto-discovers sibling cokep-qa directory, parses targets, and matches by git remote or override map', async () => {
        const workspace = makeTempDir('dugong-gui-disc-')
        const qaDir = createFakeQaSuite(workspace)
        const dugongDir = join(workspace, 'my-dugong-clone')
        mkdirSync(join(dugongDir, '.git'), { recursive: true })
        writeFileSync(
            join(dugongDir, '.git', 'config'),
            '[remote "origin"]\n\turl = git@github-ykz:ykz9527/dugong.git\n',
            'utf8'
        )

        expect(await resolveGuiQaDir(dugongDir, {})).toBe(qaDir)
        const targets = await discoverGuiQaTargets(qaDir)
        expect(targets.map((t) => t.id)).toEqual(['cokep', 'dugong'])

        const matchedBySlug = matchGuiQaTarget({
            workdir: dugongDir,
            targets,
            resolvedRepo: {
                repoUrl: 'https://github.com/ykz9527/dugong',
                host: 'github.com',
                owner: 'ykz9527',
                repo: 'dugong',
                displaySlug: 'ykz9527/dugong'
            }
        })
        expect(matchedBySlug?.id).toBe('dugong')

        const matchedByDir = matchGuiQaTarget({
            workdir: join(workspace, 'cokep-platform'),
            targets,
            resolvedRepo: null
        })
        expect(matchedByDir?.id).toBe('cokep')

        const matchedByJsonMap = matchGuiQaTarget({
            workdir: join(workspace, 'custom-dir'),
            targets,
            resolvedRepo: null,
            targetMapRaw: JSON.stringify({ 'custom-dir': 'cokep' })
        })
        expect(matchedByJsonMap?.id).toBe('cokep')

        const matchedByPairMap = matchGuiQaTarget({
            workdir: join(workspace, 'alias-repo'),
            targets,
            resolvedRepo: null,
            targetMapRaw: 'alias-repo=dugong'
        })
        expect(matchedByPairMap?.id).toBe('dugong')

        const unmatched = matchGuiQaTarget({
            workdir: join(workspace, 'unrelated-repo'),
            targets,
            resolvedRepo: null
        })
        expect(unmatched).toBeNull()
    })
})

describe('guiRegression environment isolation, port guard & mutex', () => {
    it('strips live hub environment variables, forces isolated QA_REPORT_ROOT, and blocks live ports 3006/3008', () => {
        const qaDir = makeTempDir('dugong-qa-dir-')
        const reportRoot = makeTempDir('dugong-report-root-')

        const cleaned = sanitizeGuiRegressionEnv(
            {
                PATH: '/usr/bin:/bin',
                HOME: '/home/tester',
                DUGONG_HOME: '/home/tester/.dugong',
                DUGONG_LISTEN_PORT: '3008',
                CLI_API_TOKEN: 'secret-token',
                DUGONG_API_URL: 'http://127.0.0.1:3008',
                DUGONG_PILOT_USERS: 'kzz',
                DUGONG_TASK_ID: 'task-123',
                DUGONG_WORKTREE_PATH: '/tmp/wt',
                DUGONG_RUNNER_SUPERVISED: '1',
                PORT: '3006',
                COKEP_KNOWLEDGE_DB: 'postgres://prod',
                QA_PORT: '3119'
            },
            { reportRoot, qaDir }
        )

        expect(cleaned.PATH).toBe('/usr/bin:/bin')
        expect(cleaned.QA_PORT).toBe('3119')
        expect(cleaned.QA_REPORT_ROOT).toBe(reportRoot)
        expect(cleaned.DUGONG_HOME).toBeUndefined()
        expect(cleaned.DUGONG_LISTEN_PORT).toBeUndefined()
        expect(cleaned.CLI_API_TOKEN).toBeUndefined()
        expect(cleaned.DUGONG_API_URL).toBeUndefined()
        expect(cleaned.DUGONG_PILOT_USERS).toBeUndefined()
        expect(cleaned.DUGONG_TASK_ID).toBeUndefined()
        expect(cleaned.DUGONG_WORKTREE_PATH).toBeUndefined()
        expect(cleaned.DUGONG_RUNNER_SUPERVISED).toBeUndefined()
        expect(cleaned.PORT).toBeUndefined()
        expect(cleaned.COKEP_KNOWLEDGE_DB).toBeUndefined()

        expect(() => assertSafeQaPort(3006)).toThrow(/3006/)
        expect(() => assertSafeQaPort('3008')).toThrow(/3008/)
        expect(() => sanitizeGuiRegressionEnv({ QA_PORT: '3008' }, { reportRoot, qaDir })).toThrow(/3008/)
        expect(() => sanitizeGuiRegressionEnv({}, { reportRoot: join(qaDir, 'tests', 'report'), qaDir })).toThrow(/inside QA suite/)
    })

    it('serializes concurrent runs on the same target lock', async () => {
        const events: string[] = []
        const key = 'suite::dugong'
        const first = withGuiQaTargetLock(key, async () => {
            events.push('start-1')
            await new Promise((r) => setTimeout(r, 25))
            events.push('end-1')
            return 1
        })
        const second = withGuiQaTargetLock(key, async () => {
            events.push('start-2')
            events.push('end-2')
            return 2
        })
        expect(await Promise.all([first, second])).toEqual([1, 2])
        expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2'])
    })
})

describe('parsePlaywrightResultsJson', () => {
    it('extracts only unexpected failures, strips ANSI codes, ignores flaky/expected/skipped, and validates screenshot paths', async () => {
        const qaDir = makeTempDir('dugong-pw-qa-')
        const reportRoot = makeTempDir('dugong-pw-rep-')
        const outsideDir = makeTempDir('dugong-pw-outside-')

        const validShot = join(reportRoot, 'cokep', 'artifacts', 'case-1', 'test-failed-1.png')
        mkdirSync(join(reportRoot, 'cokep', 'artifacts', 'case-1'), { recursive: true })
        writeFileSync(validShot, Buffer.from([0x89, 0x50, 0x4e, 0x47]))

        const outsideShot = join(outsideDir, 'secret.png')
        writeFileSync(outsideShot, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
        const escapedSymlink = join(reportRoot, 'cokep', 'artifacts', 'case-1', 'escape.png')
        symlinkSync(outsideShot, escapedSymlink)

        const rawReport = {
            suites: [
                {
                    title: 'M01-01.spec.ts',
                    file: 'M01-01.spec.ts',
                    specs: [
                        {
                            title: '1. 首页正常加载',
                            ok: true,
                            file: 'M01-01.spec.ts',
                            line: 10,
                            tests: [{ status: 'expected', results: [{ status: 'passed' }] }]
                        },
                        {
                            title: '2. 重试后通过的用例',
                            ok: true,
                            file: 'M01-01.spec.ts',
                            line: 20,
                            tests: [{
                                status: 'flaky',
                                results: [{ status: 'failed' }, { status: 'passed' }]
                            }]
                        },
                        {
                            title: '3. 跳过用例',
                            ok: true,
                            file: 'M01-01.spec.ts',
                            line: 30,
                            tests: [{ status: 'skipped', results: [{ status: 'skipped' }] }]
                        },
                        {
                            title: '4. 卡片摘要数量断言失败',
                            ok: false,
                            file: 'M01-01.spec.ts',
                            line: 52,
                            tests: [{
                                status: 'unexpected',
                                results: [{
                                    retry: 0,
                                    status: 'failed',
                                    error: {
                                        message: 'Error: \u001b[2mexpect(\u001b[22m\u001b[31mlocator\u001b[39m).toContainText failed\nExpected substring: \u001b[32m"131 个结点"\u001b[39m\nReceived string: \u001b[31m"0 个结点"\u001b[39m\n\nCall log:\n  - noisy wait line',
                                        location: { file: '/qa/targets/cokep/tests/specs/M01-01.spec.ts', line: 67 }
                                    },
                                    attachments: [
                                        { name: 'screenshot', contentType: 'image/png', path: validShot },
                                        { name: 'escaped', contentType: 'image/png', path: escapedSymlink },
                                        { name: 'outside', contentType: 'image/png', path: outsideShot },
                                        { name: 'trace', contentType: 'application/zip', path: join(reportRoot, 'trace.zip') }
                                    ]
                                }]
                            }]
                        }
                    ]
                }
            ]
        }

        const parsed = await parsePlaywrightResultsJson(rawReport, {
            targetId: 'cokep',
            qaDir,
            reportRoot
        })

        expect(parsed.passedCount).toBe(1)
        expect(parsed.flakyCount).toBe(1)
        expect(parsed.skippedCount).toBe(1)
        expect(parsed.failedCount).toBe(1)
        expect(parsed.findings).toHaveLength(1)

        const finding = parsed.findings[0]!
        expect(finding.check).toBe('gui_regression')
        expect(finding.severity).toBe('error')
        expect(finding.key).toBe(buildGuiRegressionFindingKey('cokep', 'M01-01.spec.ts', '4. 卡片摘要数量断言失败'))
        expect(finding.detail).not.toContain('\u001b[')
        expect(finding.detail).toContain('Expected substring: "131 个结点"')
        expect(finding.detail).not.toContain('noisy wait line')
        expect(finding.samples.some((s) => s.includes('M01-01.spec.ts:67'))).toBe(true)
        expect(finding.samples.some((s) => s.includes('QA_REPORT_ROOT='))).toBe(true)
        expect(finding.screenshots).toHaveLength(1)
        expect(finding.screenshots?.[0]?.label).toBe('screenshot')
    })
})

describe('runGuiRegressionCheck integration', () => {
    it('returns skipped when disabled, missing suite, dry-run, or repo unmatched', async () => {
        const workspace = makeTempDir('dugong-gui-skip-')
        const dataDir = makeTempDir('dugong-gui-data-')
        const repoDir = join(workspace, 'other-repo')
        mkdirSync(repoDir, { recursive: true })
        createFakeQaSuite(workspace)

        const dry = await runGuiRegressionCheck({
            configId: 'c1',
            workdir: repoDir,
            dataDir,
            dryRunMode: true
        })
        expect(dry.summary.status).toBe('skipped')

        const disabled = await runGuiRegressionCheck({
            configId: 'c1',
            workdir: repoDir,
            dataDir,
            env: { DUGONG_GUI_QA_ENABLED: '0' }
        })
        expect(disabled.summary.status).toBe('skipped')

        const unmatched = await runGuiRegressionCheck({
            configId: 'c1',
            workdir: repoDir,
            dataDir,
            env: {}
        })
        expect(unmatched.summary.status).toBe('skipped')
    })

    it('returns clean when all specs pass and error when process times out without results.json', async () => {
        const workspace = makeTempDir('dugong-gui-run-')
        const dataDir = makeTempDir('dugong-gui-data2-')
        const qaDir = createFakeQaSuite(workspace)
        const repoDir = join(workspace, 'dugong')
        mkdirSync(repoDir, { recursive: true })

        const cleanRes = await runGuiRegressionCheck({
            configId: 'cfg-1',
            workdir: repoDir,
            dataDir,
            now: 1_700_000_000_000,
            env: { DUGONG_GUI_QA_DIR: qaDir, DUGONG_LISTEN_PORT: '3008' },
            runner: async (req) => {
                expect(req.env.DUGONG_LISTEN_PORT).toBeUndefined()
                expect(req.env.QA_REPORT_ROOT).toBe(req.reportRoot)
                mkdirSync(join(req.reportRoot, req.target.id), { recursive: true })
                writeFileSync(
                    join(req.reportRoot, req.target.id, 'results.json'),
                    JSON.stringify({
                        suites: [{
                            title: 'M02-01.spec.ts',
                            file: 'M02-01.spec.ts',
                            specs: [{
                                title: 'Create task',
                                ok: true,
                                tests: [{ status: 'expected', results: [{ status: 'passed' }] }]
                            }]
                        }]
                    }),
                    'utf8'
                )
                return {
                    exitCode: 0,
                    timedOut: false,
                    stdout: '',
                    stderr: '',
                    resultsJsonPath: join(req.reportRoot, req.target.id, 'results.json')
                }
            }
        })
        expect(cleanRes.summary.status).toBe('clean')
        expect(cleanRes.findings).toEqual([])
        expect(cleanRes.meta?.targetId).toBe('dugong')

        const timeoutRes = await runGuiRegressionCheck({
            configId: 'cfg-1',
            workdir: repoDir,
            dataDir,
            now: 1_700_000_000_001,
            env: { DUGONG_GUI_QA_DIR: qaDir },
            runner: async (req) => ({
                exitCode: null,
                timedOut: true,
                stdout: '',
                stderr: '',
                resultsJsonPath: join(req.reportRoot, req.target.id, 'results.json')
            })
        })
        expect(timeoutRes.summary.status).toBe('error')
        expect(timeoutRes.summary.detail).toContain('timed out')
    })

    it('scales target discovery and Playwright screenshot validation linearly at N and 10N without re-resolving reportRoot per case', async () => {
        activeIo = countIo()
        await expectIoAtScale(
            (size) => {
                const qaDir = makeTempDir('dugong-gui-scale-qa-')
                const reportRoot = makeTempDir('dugong-gui-scale-rep-')
                mkdirSync(join(qaDir, 'tests'), { recursive: true })
                writeFileSync(join(qaDir, 'tests', 'run.mjs'), '#!/usr/bin/env node\n', 'utf8')
                const specs: Array<Record<string, unknown>> = []
                for (let i = 0; i < size; i += 1) {
                    const id = `target-${String(i).padStart(3, '0')}`
                    mkdirSync(join(qaDir, 'targets', id, 'tests'), { recursive: true })
                    writeFileSync(join(qaDir, 'targets', id, 'tests', 'target.config.ts'), 'export default () => ({})\n', 'utf8')
                    writeFileSync(join(qaDir, 'targets', id, 'target.md'), `---\n名称: ${id}\n---\n`, 'utf8')

                    const shotDir = join(reportRoot, 'artifacts', id)
                    mkdirSync(shotDir, { recursive: true })
                    const shotPath = join(shotDir, 'fail.png')
                    writeFileSync(shotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
                    specs.push({
                        title: `case-${i}`,
                        ok: false,
                        file: `spec-${i}.spec.ts`,
                        line: 10,
                        tests: [{
                            status: 'unexpected',
                            results: [{
                                status: 'failed',
                                error: { message: `failed ${i}` },
                                attachments: [{ name: 'screenshot', contentType: 'image/png', path: shotPath }]
                            }]
                        }]
                    })
                }
                return { qaDir, reportRoot, rawReport: { suites: [{ title: 'suite', specs }] } }
            },
            async (state, size) => {
                const targets = await discoverGuiQaTargets(state.qaDir)
                expect(targets).toHaveLength(size)
                const parsed = await parsePlaywrightResultsJson(state.rawReport, {
                    targetId: 'target-000',
                    qaDir: state.qaDir,
                    reportRoot: state.reportRoot
                })
                expect(parsed.findings).toHaveLength(size)
                expect(parsed.findings.every((f) => (f.screenshots?.length ?? 0) === 1)).toBe(true)
            },
            {
                n: 4,
                // discoverGuiQaTargets: 1 readdir + 2*size (stat config + readFile target.md)
                // parsePlaywrightResultsJson: 1 realpath(reportRoot) + 2*size (realpath shot + stat shot)
                // Total = 2 + 4*size.
                ceiling: (size) => ({ fs: 2 + 4 * size, rpc: 0, sql: 0 }),
                io: activeIo
            }
        )
    })
})
