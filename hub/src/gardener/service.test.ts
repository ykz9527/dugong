import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPilot } from '../pilot'
import { Store, type StoredTask } from '../store'
import { GardenerService } from './service'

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
})
