import type { Dirent } from 'node:fs'
import fsp from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
    assistantRepoKey,
    type GardenerCheckSummary,
    type GardenerFinding,
    type GardenerFindingScreenshot
} from '@hapi/protocol'
import type { Store } from '../store'
import { parseAstGrepJson, type AstGrepMatch } from '../sync/taskAutoReviewRules'
import { collectActiveWorktreeKeys, isFinishedReclaimCandidate, normalizeWorktreePath } from '../sync/taskWorktreeReaper'
import {
    runGuiRegressionCheck,
    type GuiRegressionCheckMeta,
    type GuiRegressionCheckRunner
} from './guiRegression'
import { scanTestHygiene, type TestHygieneRunner } from './testHygiene'

/**
 * dugong 2.0 F11 deterministic repository hygiene scanner.
 *
 * Runs seven zero-token, repeatable checks on a watched repo directory:
 *  1. `ast_grep`       — scans the repo against its `sgconfig.yml` rule set.
 *  2. `docs`           — detects broken relative markdown links in repo guides
 *                        and missing `components:` paths in `docs/verify/references/features/*.md`.
 *  3. `worktrees`      — counts finished tasks in this repo still holding reclaimable worktrees.
 *  4. `lessons`        — surfaces repo-scoped feedback memories ready to harden into rules/skills
 *                        and stale backlog learning cards untouched for >= 7 days.
 *  5. `stale_tasks`    — flags active review/blocked cards in this repo idle for >= 7 days.
 *  6. `gui_regression` — runs matching external Playwright regression suite (e.g. cokep-qa) in isolation.
 *  7. `test_hygiene`   — detects test-only dead exports, fragmented/bloated suites, and structural test smells.
 */

const DAY_MS = 86_400_000
const STALE_DAYS = 7
const MEMORY_PROMOTION_THRESHOLD = 3
const AST_GREP_TIMEOUT_MS = 45_000
const SCAN_FS_CONCURRENCY = 8

async function pathExists(targetPath: string): Promise<boolean> {
    try {
        await fsp.access(targetPath)
        return true
    } catch {
        return false
    }
}

async function mapWithConcurrency<T, R>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
    if (items.length === 0) return []
    const results = new Array<R>(items.length)
    let nextIndex = 0
    const workerCount = Math.min(Math.max(1, concurrency), items.length)
    await Promise.all(
        Array.from({ length: workerCount }, async () => {
            while (nextIndex < items.length) {
                const current = nextIndex
                nextIndex += 1
                results[current] = await worker(items[current], current)
            }
        })
    )
    return results
}

const GUIDE_CANDIDATES = [
    'README.md',
    'AGENTS.md',
    'web/DESIGN.md',
    'docs/dugong-2.0/README.md'
] as const

export type RawGardenerFinding = Omit<
    GardenerFinding,
    'trend' | 'spawnedTaskId' | 'spawnedSessionId' | 'screenshots'
> & {
    screenshots?: GardenerFindingScreenshot[]
}

export type GardenerScanResult = {
    checks: GardenerCheckSummary[]
    findings: RawGardenerFinding[]
    guiRegressionMeta: GuiRegressionCheckMeta | null
}

export type AstGrepRunner = (input: {
    binary: string
    configPath: string
    cwd: string
}) => Promise<{ ok: true; matches: AstGrepMatch[] } | { ok: false; skipped?: boolean; message: string }>

async function resolveDefaultAstGrepBin(): Promise<string> {
    const fromEnv = process.env.DUGONG_AST_GREP_BIN?.trim()
    if (fromEnv) return fromEnv
    const localBin = join(homedir(), '.local', 'bin', 'ast-grep')
    if (await pathExists(localBin)) return localBin
    return 'ast-grep'
}

async function defaultRunAstGrep(input: {
    binary: string
    configPath: string
    cwd: string
}): Promise<{ ok: true; matches: AstGrepMatch[] } | { ok: false; skipped?: boolean; message: string }> {
    let proc: ReturnType<typeof Bun.spawn>
    try {
        proc = Bun.spawn({
            cmd: [input.binary, 'scan', '--config', input.configPath, '--json=compact'],
            cwd: input.cwd,
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe'
        })
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT') {
            return { ok: false, skipped: true, message: 'ast-grep binary not installed' }
        }
        return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }

    const timer = setTimeout(() => {
        try { proc.kill('SIGKILL') } catch { /* exited */ }
    }, AST_GREP_TIMEOUT_MS)

    try {
        const [stdout, stderr, exitCode] = await Promise.all([
            new Response(proc.stdout as ReadableStream).text(),
            new Response(proc.stderr as ReadableStream).text(),
            proc.exited
        ])
        if (proc.signalCode) {
            return { ok: false, message: 'ast-grep scan timed out' }
        }
        // ast-grep exits 0 when clean or with warnings, and 1 when error-severity rules match.
        if (exitCode !== 0 && exitCode !== 1) {
            return { ok: false, message: stderr.trim() || `ast-grep exited with code ${exitCode}` }
        }
        return { ok: true, matches: parseAstGrepJson(stdout) }
    } finally {
        clearTimeout(timer)
    }
}

function stripCodeFromMarkdown(source: string): string {
    return source
        .replace(/```[\s\S]*?```/g, '')
        .replace(/`[^`\n]+`/g, '')
}

function extractRelativeMarkdownLinks(markdown: string): string[] {
    const cleaned = stripCodeFromMarkdown(markdown)
    const links: string[] = []
    const regex = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
    for (const match of cleaned.matchAll(regex)) {
        const raw = match[1]?.trim()
        if (!raw) continue
        if (/^(?:https?:|mailto:|file:|data:|#|\/)/i.test(raw)) continue
        if (/[<>{}*$]/.test(raw)) continue
        const withoutFragment = raw.split('#')[0]?.split('?')[0]?.trim()
        if (!withoutFragment) continue
        links.push(withoutFragment)
    }
    return links
}

function parseFeatureComponents(markdown: string): string[] {
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)
    if (!fm) return []
    const block = fm[1]
    const lines = block.split(/\r?\n/)
    const components: string[] = []
    let inComponents = false
    for (const line of lines) {
        if (/^components\s*:/.test(line)) {
            inComponents = true
            continue
        }
        if (inComponents) {
            const item = /^\s+-\s+(.+?)\s*$/.exec(line)
            if (item) {
                components.push(item[1].replace(/^['"]|['"]$/g, ''))
            } else if (/^\S/.test(line)) {
                inComponents = false
            }
        }
    }
    return components
}

async function scanDocsHygiene(workdir: string): Promise<{ summary: GardenerCheckSummary; findings: RawGardenerFinding[] }> {
    const root = resolve(workdir)
    const linkChecks: Array<{ label: string; resolved: string }> = []
    const componentChecks: Array<{ label: string; resolved: string }> = []
    let checkedFiles = 0

    const guideDocs = await mapWithConcurrency(GUIDE_CANDIDATES, SCAN_FS_CONCURRENCY, async (relDoc) => {
        const absDoc = join(root, relDoc)
        try {
            const text = await fsp.readFile(absDoc, 'utf8')
            return { relDoc, absDoc, checked: true, text }
        } catch (error) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code
            return { relDoc, absDoc, checked: code !== 'ENOENT' && code !== 'ENOTDIR', text: null as string | null }
        }
    })
    for (const doc of guideDocs) {
        if (!doc.checked) continue
        checkedFiles += 1
        if (doc.text === null) continue
        for (const target of extractRelativeMarkdownLinks(doc.text)) {
            const resolved = resolve(dirname(doc.absDoc), target)
            if (resolved !== root && !resolved.startsWith(`${root}/`)) continue
            linkChecks.push({ label: `${doc.relDoc} -> ${target}`, resolved })
        }
    }

    const featureDir = join(root, 'docs', 'verify', 'references', 'features')
    let featureEntries: Dirent[] = []
    try {
        featureEntries = (await fsp.readdir(featureDir, { withFileTypes: true }))
            .filter((entry) => entry.name.endsWith('.md'))
            .sort((a, b) => a.name.localeCompare(b.name))
    } catch {
        // Feature directory absent or unreadable.
    }

    const featureDocs = await mapWithConcurrency(featureEntries, SCAN_FS_CONCURRENCY, async (entry) => {
        const absFile = join(featureDir, entry.name)
        if (!entry.isFile()) {
            try {
                if (!(await fsp.stat(absFile)).isFile()) return { name: entry.name, checked: false, text: null as string | null }
            } catch {
                return { name: entry.name, checked: false, text: null as string | null }
            }
        }
        try {
            const text = await fsp.readFile(absFile, 'utf8')
            return { name: entry.name, checked: true, text }
        } catch {
            return { name: entry.name, checked: true, text: null as string | null }
        }
    })
    for (const doc of featureDocs) {
        if (!doc.checked) continue
        checkedFiles += 1
        if (doc.text === null) continue
        for (const comp of parseFeatureComponents(doc.text)) {
            const resolved = resolve(root, comp)
            if (resolved !== root && !resolved.startsWith(`${root}/`)) continue
            componentChecks.push({ label: `${doc.name} -> ${comp}`, resolved })
        }
    }

    const uniqueTargets = Array.from(
        new Set([
            ...linkChecks.map((item) => item.resolved),
            ...componentChecks.map((item) => item.resolved)
        ])
    )
    const existsFlags = await mapWithConcurrency(uniqueTargets, SCAN_FS_CONCURRENCY, (target) => pathExists(target))
    const targetExists = new Map<string, boolean>()
    for (let i = 0; i < uniqueTargets.length; i += 1) {
        targetExists.set(uniqueTargets[i], existsFlags[i])
    }

    const brokenLinks = linkChecks.filter((item) => !targetExists.get(item.resolved)).map((item) => item.label)
    const missingComponents = componentChecks.filter((item) => !targetExists.get(item.resolved)).map((item) => item.label)

    if (checkedFiles === 0) {
        return {
            summary: { check: 'docs', status: 'skipped', count: 0, detail: 'No guide docs found' },
            findings: []
        }
    }

    const findings: RawGardenerFinding[] = []
    if (brokenLinks.length > 0) {
        const unique = Array.from(new Set(brokenLinks))
        findings.push({
            key: 'docs:broken-links',
            check: 'docs',
            severity: 'warning',
            title: 'Broken relative links in repository guides',
            detail: `${unique.length} relative markdown link(s) point to missing files.`,
            count: unique.length,
            samples: unique.slice(0, 8)
        })
    }
    if (missingComponents.length > 0) {
        const unique = Array.from(new Set(missingComponents))
        findings.push({
            key: 'docs:missing-feature-components',
            check: 'docs',
            severity: 'warning',
            title: 'Feature map references deleted or renamed files',
            detail: `${unique.length} component path(s) in docs/verify/references/features no longer exist on disk.`,
            count: unique.length,
            samples: unique.slice(0, 8)
        })
    }

    return {
        summary: {
            check: 'docs',
            status: findings.length > 0 ? 'issues' : 'clean',
            count: findings.reduce((sum, item) => sum + item.count, 0),
            detail: findings.length === 0 ? `Checked ${checkedFiles} doc(s)` : null
        },
        findings
    }
}

export async function scanRepositoryHygiene(input: {
    store: Store
    namespace: string
    workspaceUserId: string
    workdir: string
    configId?: string
    dataDir?: string
    dryRunMode?: boolean
    astGrepBin?: string
    runAstGrep?: AstGrepRunner
    runGuiRegression?: GuiRegressionCheckRunner
    runTestHygiene?: TestHygieneRunner
    guiQaDir?: string | null
    guiQaEnv?: NodeJS.ProcessEnv
    now?: number
}): Promise<GardenerScanResult> {
    const now = input.now ?? Date.now()
    const repoKey = assistantRepoKey(input.workdir) || input.workdir
    const checks: GardenerCheckSummary[] = []
    const findings: RawGardenerFinding[] = []

    // 1. Deterministic ast-grep rules
    const sgConfigPath = join(input.workdir, 'sgconfig.yml')
    if (!(await pathExists(input.workdir))) {
        throw new Error(`Repository directory does not exist: ${input.workdir}`)
    }
    if (!(await pathExists(sgConfigPath))) {
        checks.push({ check: 'ast_grep', status: 'skipped', count: 0, detail: 'No sgconfig.yml in repo' })
    } else {
        const runner = input.runAstGrep ?? defaultRunAstGrep
        const sgRes = await runner({
            binary: input.astGrepBin ?? (await resolveDefaultAstGrepBin()),
            configPath: sgConfigPath,
            cwd: input.workdir
        })
        if (!sgRes.ok) {
            checks.push({
                check: 'ast_grep',
                status: sgRes.skipped ? 'skipped' : 'error',
                count: 0,
                detail: sgRes.message
            })
        } else {
            const byRule = new Map<string, { severity: 'error' | 'warning'; message: string; samples: string[]; count: number }>()
            for (const match of sgRes.matches) {
                const entry = byRule.get(match.ruleId) ?? {
                    severity: match.severity.trim().toLowerCase() === 'error' ? 'error' : 'warning',
                    message: match.message?.trim() || match.ruleId,
                    samples: [],
                    count: 0
                }
                if (match.severity.trim().toLowerCase() === 'error') entry.severity = 'error'
                entry.count += 1
                const loc = `${match.file}:${match.range.start.line + 1}`
                if (entry.samples.length < 6 && !entry.samples.includes(loc)) {
                    entry.samples.push(loc)
                }
                byRule.set(match.ruleId, entry)
            }
            const sortedRules = Array.from(byRule.entries()).sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
            for (const [ruleId, info] of sortedRules) {
                findings.push({
                    key: `ast_grep:${ruleId}`,
                    check: 'ast_grep',
                    severity: info.severity,
                    title: `ast-grep rule ${ruleId} (${info.count})`,
                    detail: info.message,
                    count: info.count,
                    samples: info.samples
                })
            }
            checks.push({
                check: 'ast_grep',
                status: sortedRules.length > 0 ? 'issues' : 'clean',
                count: sgRes.matches.length,
                detail: sortedRules.length > 0 ? `${sortedRules.length} rule(s)` : null
            })
        }
    }

    // 2. Repo docs & feature-map drift
    const docsResult = await scanDocsHygiene(input.workdir)
    checks.push(docsResult.summary)
    findings.push(...docsResult.findings)

    // 3. Reclaimable worktrees & stale review/blocked cards for this repo
    const allTasks = input.store.tasks.list(input.namespace, { includeArchived: true })
    const activeWorktreeKeys = collectActiveWorktreeKeys(allTasks)
    const repoTasks = allTasks.filter((task) => (assistantRepoKey(task.workdir) || task.workdir) === repoKey)

    const seenReclaimPaths = new Set<string>()
    const reclaimable = repoTasks.filter((task) => {
        if (!isFinishedReclaimCandidate(task)) return false
        const normalizedPath = normalizeWorktreePath(task.worktreePath!)
        if (activeWorktreeKeys.has(`${task.machineId}\0${normalizedPath}`)) return false
        const key = `${task.machineId}\0${normalizedPath}`
        if (seenReclaimPaths.has(key)) return false
        seenReclaimPaths.add(key)
        return true
    })
    if (reclaimable.length > 0) {
        findings.push({
            key: 'worktrees:reclaimable',
            check: 'worktrees',
            severity: reclaimable.length >= 5 ? 'warning' : 'info',
            title: `${reclaimable.length} finished worktree(s) ready to reclaim`,
            detail: 'Clean up merged/finished task worktrees in Machines to keep disk usage healthy.',
            count: reclaimable.length,
            samples: reclaimable.slice(0, 6).map((t) => t.branch ? `${t.title} (${t.branch})` : t.title)
        })
        checks.push({ check: 'worktrees', status: 'issues', count: reclaimable.length, detail: null })
    } else {
        checks.push({ check: 'worktrees', status: 'clean', count: 0, detail: null })
    }

    // 4. Lessons ready for promotion (repo feedback memories + untouched correction cards)
    const repoFeedbackMemories = input.store.assistant
        .listMemories(input.namespace, input.workspaceUserId)
        .filter((mem) => mem.scope === 'repo' && mem.scopeRef === repoKey && mem.type === 'feedback')
    const staleCorrectionCutoff = now - STALE_DAYS * DAY_MS
    const pendingLearningCards = input.store.taskCorrections
        .listForUser(input.namespace, input.workspaceUserId)
        .filter((entry) => {
            if (entry.target === 'memory' || !entry.createdTaskId) return false
            if (entry.createdAt > staleCorrectionCutoff) return false
            const entryRepo = entry.workdir ? assistantRepoKey(entry.workdir) : null
            if (entryRepo !== repoKey) return false
            const linked = input.store.tasks.getByNamespace(entry.createdTaskId, input.namespace)
            return Boolean(linked && linked.archivedAt === null && linked.column === 'backlog')
        })

    let lessonFindingsCount = 0
    if (repoFeedbackMemories.length >= MEMORY_PROMOTION_THRESHOLD) {
        lessonFindingsCount += repoFeedbackMemories.length
        findings.push({
            key: 'lessons:promote-memories',
            check: 'lessons',
            severity: 'info',
            title: `${repoFeedbackMemories.length} repo feedback memories ready to harden`,
            detail: 'Promote recurring repo memories into AGENTS.md, skills, or ast-grep rules so every agent enforces them automatically.',
            count: repoFeedbackMemories.length,
            samples: repoFeedbackMemories.slice(0, 6).map((m) => m.name)
        })
    }
    if (pendingLearningCards.length > 0) {
        lessonFindingsCount += pendingLearningCards.length
        findings.push({
            key: 'lessons:stale-learning-cards',
            check: 'lessons',
            severity: 'info',
            title: `${pendingLearningCards.length} lesson card(s) sitting in backlog over ${STALE_DAYS}d`,
            detail: 'Start or prune old rule/skill learning cards so captured lessons actually land.',
            count: pendingLearningCards.length,
            samples: pendingLearningCards.slice(0, 6).map((entry) => entry.title)
        })
    }
    checks.push({
        check: 'lessons',
        status: lessonFindingsCount > 0 ? 'issues' : 'clean',
        count: lessonFindingsCount,
        detail: null
    })

    // 5. Stale review/blocked cards idle >= 7 days
    const staleCutoff = now - STALE_DAYS * DAY_MS
    const staleTasks = repoTasks.filter((task) =>
        task.archivedAt === null
        && (task.column === 'review' || task.column === 'blocked')
        && task.updatedAt <= staleCutoff
    )
    if (staleTasks.length > 0) {
        findings.push({
            key: 'stale_tasks:review-blocked',
            check: 'stale_tasks',
            severity: 'warning',
            title: `${staleTasks.length} review/blocked card(s) idle over ${STALE_DAYS}d`,
            detail: 'Review, merge, or archive cards that have been waiting over a week.',
            count: staleTasks.length,
            samples: staleTasks.slice(0, 6).map((t) => `[${t.column}] ${t.title}`)
        })
        checks.push({ check: 'stale_tasks', status: 'issues', count: staleTasks.length, detail: null })
    } else {
        checks.push({ check: 'stale_tasks', status: 'clean', count: 0, detail: null })
    }

    // 6. External zero-LLM GUI regression suite (e.g. cokep-qa)
    let guiRegressionMeta: GuiRegressionCheckMeta | null = null
    if (input.runGuiRegression || input.dataDir) {
        const user = input.store.workspaceUsers.get(input.workspaceUserId, input.namespace)
        const guiRunner = input.runGuiRegression ?? runGuiRegressionCheck
        const guiResult = await guiRunner({
            configId: input.configId ?? 'default',
            workdir: input.workdir,
            dataDir: input.dataDir ?? input.workdir,
            userPaths: user?.paths,
            tasks: allTasks,
            now,
            dryRunMode: input.dryRunMode,
            qaDir: input.guiQaDir,
            env: input.guiQaEnv
        })
        checks.push(guiResult.summary)
        findings.push(...guiResult.findings)
        guiRegressionMeta = guiResult.meta
    } else {
        checks.push({
            check: 'gui_regression',
            status: 'skipped',
            count: 0,
            detail: 'GUI regression report directory not configured'
        })
    }

    // 7. Zero-token test hygiene (dead test-only exports, fragmented/bloated suites, smell hotspots)
    const testHygieneResult = await (input.runTestHygiene ?? scanTestHygiene)(input.workdir)
    checks.push(testHygieneResult.summary)
    findings.push(...testHygieneResult.findings)

    return { checks, findings, guiRegressionMeta }
}
