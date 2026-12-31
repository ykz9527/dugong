import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../store'
import { scanRepositoryHygiene } from './scanner'

const tempDirs: string[] = []
afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
})

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
}

describe('scanRepositoryHygiene gui_regression integration', () => {
    it('reports 6 checks including gui_regression and merges findings & screenshots', async () => {
        const root = makeTempDir('dugong-scanner-gui-')
        const repoDir = join(root, 'dugong')
        mkdirSync(repoDir, { recursive: true })
        writeFileSync(join(repoDir, 'README.md'), '# dugong\n', 'utf8')

        const store = new Store(':memory:')
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: [root] })

        const res = await scanRepositoryHygiene({
            store,
            namespace: 'default',
            workspaceUserId: user.id,
            workdir: repoDir,
            configId: 'cfg-1',
            dataDir: join(root, 'data'),
            now: 1_700_000_000_000,
            runGuiRegression: async () => ({
                summary: {
                    check: 'gui_regression',
                    status: 'issues',
                    count: 1,
                    detail: 'dugong: 1 failed, 5 passed'
                },
                findings: [{
                    key: 'gui_regression:dugong:M02-01.spec.ts:create-task',
                    check: 'gui_regression',
                    severity: 'error',
                    title: 'M02-01.spec.ts: 新建任务并启动',
                    detail: 'Expected task row to be visible',
                    count: 1,
                    samples: ['M02-01.spec.ts:44', 'repro: QA_REPORT_ROOT=/tmp/r npm run regression -- dugong'],
                    screenshots: [{ label: 'screenshot', path: '/tmp/r/dugong/artifacts/test-failed-1.png' }]
                }],
                meta: {
                    targetId: 'dugong',
                    targetName: 'dugong',
                    repoSlug: 'ykz9527/dugong',
                    maintainer: null,
                    qaDir: '/tmp/cokep-qa',
                    reportRoot: '/tmp/r',
                    reproCommand: 'cd /tmp/cokep-qa && QA_REPORT_ROOT=/tmp/r npm run regression -- dugong'
                }
            })
        })

        expect(res.checks.map((c) => c.check)).toEqual([
            'ast_grep',
            'docs',
            'worktrees',
            'lessons',
            'stale_tasks',
            'gui_regression',
            'test_hygiene'
        ])
        expect(res.checks.find((c) => c.check === 'gui_regression')).toEqual({
            check: 'gui_regression',
            status: 'issues',
            count: 1,
            detail: 'dugong: 1 failed, 5 passed'
        })
        expect(res.findings).toHaveLength(1)
        expect(res.findings[0]?.screenshots).toEqual([
            { label: 'screenshot', path: '/tmp/r/dugong/artifacts/test-failed-1.png' }
        ])
        expect(res.guiRegressionMeta?.targetId).toBe('dugong')
        store.close()
    })

    it('skips gui_regression cleanly in dry-run mode without invoking external suite', async () => {
        const root = makeTempDir('dugong-scanner-dry-')
        const repoDir = join(root, 'dugong')
        mkdirSync(repoDir, { recursive: true })
        writeFileSync(join(repoDir, 'README.md'), '# dugong\n', 'utf8')

        const store = new Store(':memory:')
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: [root] })

        const res = await scanRepositoryHygiene({
            store,
            namespace: 'default',
            workspaceUserId: user.id,
            workdir: repoDir,
            configId: 'cfg-dry',
            dataDir: join(root, 'data'),
            dryRunMode: true
        })

        const guiCheck = res.checks.find((c) => c.check === 'gui_regression')
        expect(guiCheck?.status).toBe('skipped')
        expect(res.findings).toEqual([])
        store.close()
    })
})
