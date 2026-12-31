import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CREATABLE_AGENT_FLAVORS, HUB_DOMAIN_EVENT } from '@hapi/protocol'
import { createPilot } from '../pilot'
import { Store, type StoredTask } from '../store'
import { HubEventRouter } from '../sync/hubEventRouter'
import type { GuiRegressionCheckOutcome } from './guiRegression'
import { GardenerService, isGardenerAutoWatchEnabled, type GuiRegressionFailureNotice } from './service'

const tempDirs: string[] = []
afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
})

describe('GardenerService', () => {
    it('scans ast-grep, broken doc links, worktrees, repo feedback memories, and stale cards with week-over-week deltas', async () => {
        const root = mkdtempSync(join(tmpdir(), 'dugong-gardener-'))
        tempDirs.push(root)
        const repoDir = join(root, 'demo-repo')
        mkdirSync(join(repoDir, 'docs', 'verify', 'references', 'features'), { recursive: true })
        writeFileSync(join(repoDir, 'sgconfig.yml'), 'ruleDirs:\n  - rules\n', 'utf8')
        writeFileSync(join(repoDir, 'README.md'), '# Demo\nSee [Missing Guide](docs/missing.md) and [External](https://example.com).\n', 'utf8')
        writeFileSync(
            join(repoDir, 'docs', 'verify', 'references', 'features', '01-home.md'),
            '---\nid: home\nroutes:\n  - /\ncomponents:\n  - src/deleted.tsx\n---\n# Home\n',
            'utf8'
        )

        const store = new Store(':memory:')
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: [root] })
        const pilot = createPilot(store.workspaceUsers, ['kzz'])
        const changedTasks: StoredTask[] = []

        const now = 1_700_000_000_000
        const eightDaysAgo = now - 8 * 86_400_000

        // Finished task with reclaimable worktree
        const doneTask = store.tasks.create({
            namespace: 'default',
            title: 'Old merged task',
            prompt: 'done',
            workdir: repoDir,
            machineId: 'box-1',
            column: 'done',
            isolation: 'worktree',
            spawn: { flavor: 'agy' },
            createdAt: eightDaysAgo
        })
        store.tasks.update(doneTask.id, 'default', { branch: 'feat/old', worktreePath: join(root, 'wt-old') })

        // Stale review task idle > 7 days
        store.tasks.create({
            namespace: 'default',
            title: 'Stale PR',
            prompt: 'review me',
            workdir: repoDir,
            machineId: 'box-1',
            column: 'review',
            spawn: { flavor: 'agy' },
            createdAt: eightDaysAgo
        })
        // Ensure updated_at is backdated so it triggers stale check
        const rawDb = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db
        rawDb.prepare('UPDATE tasks SET updated_at = ? WHERE title = ?').run(eightDaysAgo, 'Stale PR')

        // 3 repo-scoped feedback memories ready for promotion
        for (let i = 1; i <= 3; i += 1) {
            store.assistant.createMemory({
                namespace: 'default',
                workspaceUserId: user.id,
                scope: 'repo',
                scopeRef: repoDir,
                name: `Lesson ${i}`,
                description: `Desc ${i}`,
                type: 'feedback',
                body: `Rule ${i}`,
                author: 'human'
            })
        }

        let sgMatches = [
            {
                ruleId: 'no-raw-hex',
                severity: 'error',
                file: 'web/src/Foo.tsx',
                message: 'Use design tokens instead of hex literals',
                range: { start: { line: 9 } }
            }
        ]

        const service = new GardenerService({
            store,
            pilot,
            pickDefaultMachineId: () => 'box-1',
            onTaskChanged: (task) => changedTasks.push(task),
            runAstGrep: async () => ({ ok: true, matches: sgMatches }),
            now: () => now
        })

        const cfg = store.gardener.create({
            namespace: 'default',
            workspaceUserId: user.id,
            name: 'demo-repo',
            workdir: repoDir,
            spawn: { flavor: 'agy' },
            autoCreateCards: false
        })

        // First scan: all 6 findings are marked 'new'
        const first = await service.runScan(cfg.id, 'default')
        expect(first).not.toBeNull()
        expect(first!.report.status).toBe('ok')
        expect(first!.report.totalFindings).toBe(6)
        expect(first!.report.newFindings).toBe(6)
        expect(first!.report.resolvedFindings).toBe(0)
        expect(first!.report.findings.map((f) => f.key)).toEqual([
            'ast_grep:no-raw-hex',
            'docs:broken-links',
            'docs:missing-feature-components',
            'worktrees:reclaimable',
            'lessons:promote-memories',
            'stale_tasks:review-blocked'
        ])

        // Spawn a focused cleanup card for the ast-grep finding
        const spawned = service.spawnCleanupCard(first!.report.id, 'default', 'ast_grep:no-raw-hex')
        expect(spawned.outcome).toBe('ok')
        if (spawned.outcome !== 'ok') return
        expect(spawned.value.task.column).toBe('backlog')
        expect(spawned.value.task.isolation).toBe('worktree')
        expect(spawned.value.task.title).toContain('[Gardener] demo-repo')
        expect(spawned.value.task.prompt).toContain('web/src/Foo.tsx:10')
        expect(changedTasks).toHaveLength(1)
        expect(spawned.value.report.findings.find((f) => f.key === 'ast_grep:no-raw-hex')?.spawnedTaskId).toBe(spawned.value.task.id)

        // Second scan after fixing ast-grep match: 1 resolved, 0 new, remaining 5 persisting
        sgMatches = []
        const second = await service.runScan(cfg.id, 'default')
        expect(second!.report.totalFindings).toBe(5)
        expect(second!.report.newFindings).toBe(0)
        expect(second!.report.resolvedFindings).toBe(1)
        expect(second!.report.findings.every((f) => f.trend === 'persisting')).toBe(true)
        store.close()
    })

    it('auto-creates a single backlog cleanup card for brand-new findings when autoCreateCards is enabled', async () => {
        const root = mkdtempSync(join(tmpdir(), 'dugong-gardener-auto-'))
        tempDirs.push(root)
        writeFileSync(join(root, 'README.md'), 'See [Dead](dead.md)\n', 'utf8')

        const store = new Store(':memory:')
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: [root] })
        const pilot = createPilot(store.workspaceUsers, ['kzz'])
        const changedTasks: StoredTask[] = []

        const service = new GardenerService({
            store,
            pilot,
            pickDefaultMachineId: () => 'box-1',
            onTaskChanged: (task) => changedTasks.push(task)
        })

        const cfg = store.gardener.create({
            namespace: 'default',
            workspaceUserId: user.id,
            name: 'auto-repo',
            workdir: root,
            spawn: { flavor: 'agy' },
            autoCreateCards: true
        })

        const first = await service.runScan(cfg.id, 'default', { scheduled: true })
        expect(first!.autoSpawnedTaskId).toBeTruthy()
        expect(changedTasks).toHaveLength(1)
        expect(changedTasks[0].column).toBe('backlog')

        // Next scan with no NEW findings does not auto-spawn another card
        const second = await service.runScan(cfg.id, 'default', { scheduled: true })
        expect(second!.autoSpawnedTaskId).toBeNull()
        expect(changedTasks).toHaveLength(1)
        store.close()
    })

    it('stays silent on clean gui_regression, auto-creates repair card + notifies only on new failures, reuses open cards, and respects dryRunMode', async () => {
        const root = mkdtempSync(join(tmpdir(), 'dugong-gardener-gui-svc-'))
        tempDirs.push(root)
        const repoDir = join(root, 'cokep-platform')
        mkdirSync(repoDir, { recursive: true })
        writeFileSync(join(repoDir, 'README.md'), '# cokep-platform\n', 'utf8')

        const store = new Store(':memory:')
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: [root] })
        const pilot = createPilot(store.workspaceUsers, ['kzz'])
        const changedTasks: StoredTask[] = []
        const notices: GuiRegressionFailureNotice[] = []

        const shotPath = join(root, 'data', 'gardener-gui-reports', 'cfg', '1', 'cokep', 'artifacts', 'fail.png')
        const reproCmd = 'cd /qa && QA_REPORT_ROOT=/tmp/isolated npm run regression -- cokep'
        let currentOutcome: GuiRegressionCheckOutcome = {
            summary: { check: 'gui_regression', status: 'clean', count: 0, detail: 'cokep: 49 passed' },
            findings: [],
            meta: {
                targetId: 'cokep',
                targetName: 'cokep 平台',
                repoSlug: 'ykz9527-cokep/cokep-platform',
                maintainer: '段思成',
                qaDir: '/qa',
                reportRoot: '/tmp/isolated',
                reproCommand: reproCmd
            }
        }

        const service = new GardenerService({
            store,
            pilot,
            dataDir: join(root, 'data'),
            pickDefaultMachineId: () => 'box-1',
            onTaskChanged: (task) => changedTasks.push(task),
            runGuiRegression: async () => currentOutcome,
            notifyGuiRegressionFailure: (notice) => {
                notices.push(notice)
            }
        })

        const cfg = store.gardener.create({
            namespace: 'default',
            workspaceUserId: user.id,
            name: 'cokep-platform',
            workdir: repoDir,
            spawn: { flavor: 'agy' },
            autoCreateCards: false
        })

        // 1. All-green scan: completely quiet (no task, no notification).
        const cleanScan = await service.runScan(cfg.id, 'default')
        expect(cleanScan!.report.totalFindings).toBe(0)
        expect(cleanScan!.autoSpawnedTaskId).toBeNull()
        expect(changedTasks).toHaveLength(0)
        expect(notices).toHaveLength(0)

        // 2. First regression failure (`trend === 'new'`): auto-creates one focused `[GUI 回归]` backlog card & notifies once.
        currentOutcome = {
            ...currentOutcome,
            summary: { check: 'gui_regression', status: 'issues', count: 1, detail: 'cokep: 1 failed, 48 passed' },
            findings: [{
                key: 'gui_regression:cokep:M01-01.spec.ts:home-counts',
                check: 'gui_regression',
                severity: 'error',
                title: 'M01-01.spec.ts: 首页运行摘要计数',
                detail: 'Expected "131 个结点" but received "0 个结点"',
                count: 1,
                samples: ['M01-01.spec.ts:67', `repro: ${reproCmd}`],
                screenshots: [{ label: 'screenshot', path: shotPath }]
            }]
        }
        const failScan1 = await service.runScan(cfg.id, 'default')
        expect(failScan1!.report.newFindings).toBe(1)
        expect(failScan1!.autoSpawnedTaskId).toBeTruthy()
        expect(changedTasks).toHaveLength(1)
        const repairTask = changedTasks[0]!
        expect(repairTask.column).toBe('backlog')
        expect(repairTask.title).toContain('[GUI 回归]')
        expect(repairTask.title).toContain('cokep-platform')
        expect(repairTask.prompt).toContain('M01-01.spec.ts: 首页运行摘要计数')
        expect(repairTask.prompt).toContain(shotPath)
        expect(repairTask.prompt).toContain(reproCmd)
        expect(failScan1!.report.findings[0]?.spawnedTaskId).toBe(repairTask.id)
        expect(notices).toHaveLength(1)
        expect(notices[0]?.taskId).toBe(repairTask.id)
        expect(notices[0]?.reusedExistingTask).toBe(false)
        expect(notices[0]?.maintainer).toBe('段思成')

        // 3. Same failure persists (`trend === 'persisting'`): no new card, no repeat notification, keeps open task link.
        const persistScan = await service.runScan(cfg.id, 'default')
        expect(persistScan!.report.newFindings).toBe(0)
        expect(persistScan!.autoSpawnedTaskId).toBeNull()
        expect(persistScan!.report.findings[0]?.trend).toBe('persisting')
        expect(persistScan!.report.findings[0]?.spawnedTaskId).toBe(repairTask.id)
        expect(changedTasks).toHaveLength(1)
        expect(notices).toHaveLength(1)

        // 4. Another new GUI failure appears while the first `[GUI 回归]` card is still open: reuses existing card, notifies once.
        currentOutcome = {
            ...currentOutcome,
            summary: { check: 'gui_regression', status: 'issues', count: 2, detail: 'cokep: 2 failed, 47 passed' },
            findings: [
                ...currentOutcome.findings,
                {
                    key: 'gui_regression:cokep:M02-01.spec.ts:glossary-search',
                    check: 'gui_regression',
                    severity: 'error',
                    title: 'M02-01.spec.ts: 术语表搜索',
                    detail: 'Locator timeout waiting for search result',
                    count: 1,
                    samples: ['M02-01.spec.ts:28', `repro: ${reproCmd}`],
                    screenshots: []
                }
            ]
        }
        const failScan2 = await service.runScan(cfg.id, 'default')
        expect(failScan2!.report.newFindings).toBe(1)
        expect(failScan2!.autoSpawnedTaskId).toBeNull()
        expect(changedTasks).toHaveLength(1)
        expect(
            failScan2!.report.findings.find((f) => f.key === 'gui_regression:cokep:M02-01.spec.ts:glossary-search')?.spawnedTaskId
        ).toBe(repairTask.id)
        expect(notices).toHaveLength(2)
        expect(notices[1]?.reusedExistingTask).toBe(true)
        expect(notices[1]?.taskId).toBe(repairTask.id)

        // 5. All recovered: resolved count increments, stays completely silent.
        currentOutcome = {
            ...currentOutcome,
            summary: { check: 'gui_regression', status: 'clean', count: 0, detail: 'cokep: 49 passed' },
            findings: []
        }
        const recoveredScan = await service.runScan(cfg.id, 'default')
        expect(recoveredScan!.report.totalFindings).toBe(0)
        expect(recoveredScan!.report.resolvedFindings).toBe(2)
        expect(notices).toHaveLength(2)
        expect(changedTasks).toHaveLength(1)

        // 6. Dry-run service does not send external notifications.
        const dryNotices: GuiRegressionFailureNotice[] = []
        const dryService = new GardenerService({
            store,
            pilot,
            dataDir: join(root, 'data'),
            dryRunMode: true,
            pickDefaultMachineId: () => 'box-1',
            onTaskChanged: () => {},
            notifyGuiRegressionFailure: (notice) => {
                dryNotices.push(notice)
            }
        })
        const dryScan = await dryService.runScan(cfg.id, 'default')
        expect(dryScan!.report.checks.find((c) => c.check === 'gui_regression')?.status).toBe('skipped')
        expect(dryNotices).toHaveLength(0)

        store.close()
    })

    it('auto-watches active and directly bound repos opt-out, respects paused configs, caps at 10 per user, stays silent when clean, and emits gardener.new_findings on new issues', async () => {
        const root = mkdtempSync(join(tmpdir(), 'dugong-gardener-optout-'))
        tempDirs.push(root)
        const directRepo = join(root, 'bound-direct-repo')
        const parentWorkspace = join(root, 'workspace')
        const activeRepo = join(parentWorkspace, 'demo-app')
        const dormantRepo = join(parentWorkspace, 'dormant-repo')

        for (const dir of [directRepo, activeRepo, dormantRepo]) {
            mkdirSync(join(dir, '.git'), { recursive: true })
            writeFileSync(join(dir, 'README.md'), '# Clean repo\n', 'utf8')
        }

        // Create 12 active repos for a second member to verify the per-member cap of 10.
        const bulkWorkspace = join(root, 'bulk-workspace')
        const bulkRepos: string[] = []
        for (let i = 1; i <= 12; i += 1) {
            const dir = join(bulkWorkspace, `demo-service-${String(i).padStart(2, '0')}`)
            mkdirSync(join(dir, '.git'), { recursive: true })
            writeFileSync(join(dir, 'README.md'), `# Service ${i}\n`, 'utf8')
            bulkRepos.push(dir)
        }

        const store = new Store(':memory:')
        const alice = store.workspaceUsers.create({
            namespace: 'default',
            name: 'alice',
            paths: [directRepo, parentWorkspace]
        })
        const bob = store.workspaceUsers.create({
            namespace: 'default',
            name: 'bob',
            paths: [bulkWorkspace]
        })
        const pilot = createPilot(store.workspaceUsers)
        const now = 1_750_000_000_000
        let clock = now

        // Recent task makes activeRepo eligible; dormantRepo has no tasks and is not a bound root.
        store.tasks.create({
            namespace: 'default',
            title: 'Recent demo work',
            prompt: 'Fix demo-app',
            workdir: activeRepo,
            machineId: 'box-1',
            column: 'review',
            isolation: 'worktree',
            spawn: { flavor: CREATABLE_AGENT_FLAVORS[0] },
            createdAt: now - 2 * 86_400_000
        })
        for (const repoDir of bulkRepos) {
            store.tasks.create({
                namespace: 'default',
                title: `Task for ${repoDir}`,
                prompt: 'Work',
                workdir: repoDir,
                machineId: 'box-1',
                column: 'review',
                isolation: 'worktree',
                spawn: { flavor: CREATABLE_AGENT_FLAVORS[0] },
                createdAt: now - 86_400_000
            })
        }

        const router = new HubEventRouter({
            store,
            getOwnerUserId: () => '1',
            now: () => clock
        })
        const changedTasks: StoredTask[] = []
        const reportNotices: Array<{ configId: string; newFindings: number }> = []
        const service = new GardenerService({
            store,
            pilot,
            pickDefaultMachineId: () => 'box-1',
            onTaskChanged: (task) => changedTasks.push(task),
            onReportCreated: (notice) => {
                reportNotices.push({ configId: notice.config.id, newFindings: notice.report.newFindings })
                router.onGardenerNewFindings(notice)
            },
            autoWatch: true,
            autoWatchIntervalMs: 0,
            now: () => clock
        })

        // 1. First tick auto-watches directRepo + activeRepo (not dormantRepo) and caps bob at 10 repos.
        await service.tick()
        const aliceConfigs = store.gardener.listForUser('default', alice.id)
        expect(aliceConfigs.map((c) => c.workdir).sort()).toEqual([directRepo, activeRepo].sort())
        for (const cfg of aliceConfigs) {
            expect(cfg.enabled).toBe(true)
            expect(cfg.cadenceDays).toBe(7)
            expect(cfg.autoCreateCards).toBe(false)
            expect(cfg.spawn).toEqual({ flavor: CREATABLE_AGENT_FLAVORS[0] })
            expect(cfg.lastRunAt).toBe(now)
        }
        expect(store.gardener.listForUser('default', bob.id)).toHaveLength(10)

        // All-green initial scans produce zero tasks, zero hooks, and zero domain events.
        expect(changedTasks).toHaveLength(0)
        expect(reportNotices).toHaveLength(0)
        expect(router.getUserEventDigest('default', alice.id, { now: clock }).gardenerFindings).toHaveLength(0)

        // 2. Opt-out: user pauses activeRepo -> subsequent ticks MUST NOT re-enable or scan it.
        const activeConfig = aliceConfigs.find((c) => c.workdir === activeRepo)!
        const directConfig = aliceConfigs.find((c) => c.workdir === directRepo)!
        store.gardener.update(activeConfig.id, 'default', { enabled: false })
        writeFileSync(join(activeRepo, 'README.md'), 'See [Broken](missing-optout.md)\n', 'utf8')
        writeFileSync(join(directRepo, 'README.md'), 'See [Broken](missing-direct.md)\n', 'utf8')

        // Advance past the 7-day cadence and run another tick.
        clock += 8 * 86_400_000
        await service.tick()

        const refreshedActive = store.gardener.get(activeConfig.id, 'default')!
        expect(refreshedActive.enabled).toBe(false)
        expect(refreshedActive.lastRunAt).toBe(now) // untouched since pause

        // directRepo stayed enabled, detected the new broken link, emitted gardener.new_findings, and stayed read-only (no cards).
        const refreshedDirect = store.gardener.get(directConfig.id, 'default')!
        expect(refreshedDirect.lastRunAt).toBe(clock)
        expect(changedTasks).toHaveLength(0)
        expect(reportNotices).toEqual([{ configId: directConfig.id, newFindings: 1 }])
        const digest = router.getUserEventDigest('default', alice.id, { now: clock })
        expect(digest.countsByType[HUB_DOMAIN_EVENT.GARDENER_NEW_FINDINGS]).toBe(1)
        expect(digest.gardenerFindings).toHaveLength(1)
        expect(digest.gardenerFindings[0]?.workdir).toBe(directRepo)
        expect(digest.gardenerFindings[0]?.newFindings).toBe(1)

        // 3. Env toggle & dryRunMode disable auto-watch cleanly.
        expect(isGardenerAutoWatchEnabled({})).toBe(true)
        expect(isGardenerAutoWatchEnabled({ DUGONG_GARDENER_AUTO_WATCH: '0' })).toBe(false)
        const dryStore = new Store(':memory:')
        dryStore.workspaceUsers.create({ namespace: 'default', name: 'charlie', paths: [directRepo] })
        const dryService = new GardenerService({
            store: dryStore,
            pilot: createPilot(dryStore.workspaceUsers),
            dryRunMode: true,
            autoWatch: true,
            pickDefaultMachineId: () => 'box-1',
            onTaskChanged: () => {}
        })
        expect(await dryService.syncAutoWatchConfigs(now)).toEqual([])
        expect(dryStore.gardener.listAllEnabled()).toHaveLength(0)

        dryStore.close()
        router.stop()
        store.close()
    })
})
