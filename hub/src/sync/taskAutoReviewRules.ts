import type { Dirent } from 'node:fs'
import fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import type { TaskAutoReviewFinding, TaskPullRequest } from '@hapi/protocol'
import type { StoredTask } from '../store'

/**
 * dugong 2.0 step C2: deterministic ast-grep rule checks merged into a pilot
 * card's automatic review (`docs/dugong-2.0/handoff.md` §7).
 *
 * Rules live in the repo (`sgconfig.yml` + `rules/ast-grep/rules/*.yml`) or at
 * `DUGONG_AST_GREP_CONFIG`. Only files touched by the PR are staged at
 * `headSha`, and only matches intersecting added (`+`) lines in the PR diff
 * are reported — existing debt outside the diff is never flagged.
 */

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_STAGED_FILES = 200
const MAX_FILE_BYTES = 2 * 1024 * 1024
const STAGE_FS_CONCURRENCY = 8
const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]+$/
const SAFE_SHA_RE = /^[0-9a-f]{7,40}$/i

const SgConfigSchema = z.object({
    ruleDirs: z.array(z.string()).default([]),
    utilDirs: z.array(z.string()).optional()
})

const AstGrepMatchSchema = z.object({
    ruleId: z.string().trim().min(1),
    severity: z.string().default('warning'),
    file: z.string().trim().min(1),
    message: z.string().optional(),
    note: z.string().optional(),
    range: z.object({
        start: z.object({ line: z.number().int().nonnegative() }),
        end: z.object({ line: z.number().int().nonnegative() }).optional()
    })
})

export type AstGrepMatch = z.infer<typeof AstGrepMatchSchema>

export type TaskAutoReviewRuleTask = Pick<StoredTask, 'workdir' | 'worktreePath'>
export type TaskAutoReviewRulePull = Pick<TaskPullRequest, 'baseBranch'> & { headSha: string }
export type TaskAutoReviewRuleChecker = (
    task: TaskAutoReviewRuleTask,
    pull: TaskAutoReviewRulePull,
    diff: string
) => Promise<TaskAutoReviewFinding[]>

export type AstGrepRuleCheckerOptions = {
    /** Binary path or command name; defaults to `DUGONG_AST_GREP_BIN` or `ast-grep`. */
    binary?: string
    /** Optional explicit `sgconfig.yml` path override (`DUGONG_AST_GREP_CONFIG`). */
    configPath?: string
    timeoutMs?: number
    log?: (message: string) => void
}

function clip(text: string, max: number): string {
    return text.length > max ? `${text.slice(0, max)}…` : text
}

/** Strict repo-relative POSIX path check: no absolute paths, backslashes, or `..` traversal. */
export function isSafeRepoRelPath(raw: string): boolean {
    if (!raw || raw.includes('\0') || raw.includes('\\') || raw.startsWith('/')) return false
    const segments = raw.split('/')
    return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

function normalizeRelPath(raw: string): string {
    return raw.replace(/\\/g, '/').replace(/^\.\//, '')
}

function unquoteGitPath(raw: string): string {
    const trimmed = raw.trim()
    if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed
    return trimmed
        .slice(1, -1)
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\')
}

function parseTargetPath(chunk: string): string | null {
    const plusHeader = /^\+\+\+ ([^\t\r\n]+)/m.exec(chunk)
    if (plusHeader) {
        const value = unquoteGitPath(plusHeader[1])
        if (value === '/dev/null') return null
        return value.startsWith('b/') ? value.slice(2) : value
    }
    const gitHeader = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk)
    if (!gitHeader) return null
    return unquoteGitPath(gitHeader[2])
}

/**
 * Parse a unified diff into a map from repo-relative file path to the 1-based
 * line numbers added (`+`) in the new version of each file.
 */
export function extractAddedLinesFromDiff(diff: string): Map<string, Set<number>> {
    const addedByFile = new Map<string, Set<number>>()
    const normalized = diff.replace(/\r\n/g, '\n')
    for (const chunk of normalized.split(/^(?=diff --git )/m)) {
        if (!chunk.startsWith('diff --git ')) continue
        if (/^Binary files .+ differ$/m.test(chunk) || /^GIT binary patch$/m.test(chunk)) continue
        const target = parseTargetPath(chunk)
        if (!target) continue
        const filePath = normalizeRelPath(target)
        if (!isSafeRepoRelPath(filePath)) continue

        let nextLine: number | null = null
        let lines = addedByFile.get(filePath)
        for (const line of chunk.split('\n')) {
            const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
            if (hunk) {
                nextLine = Number(hunk[1])
                continue
            }
            if (nextLine === null || line.startsWith('\\')) continue
            if (line.startsWith('+')) {
                if (!lines) {
                    lines = new Set<number>()
                    addedByFile.set(filePath, lines)
                }
                lines.add(nextLine)
                nextLine += 1
            } else if (line.startsWith(' ')) {
                nextLine += 1
            }
        }
    }
    return addedByFile
}

/** Parse `ast-grep scan --json=compact` (JSON array) or `--json=stream` (JSONL) output. */
export function parseAstGrepJson(stdout: string): AstGrepMatch[] {
    const trimmed = stdout.trim()
    if (!trimmed) return []
    const rawItems: unknown[] = []
    if (trimmed.startsWith('[')) {
        try {
            const parsed = JSON.parse(trimmed)
            if (Array.isArray(parsed)) rawItems.push(...parsed)
        } catch {
            return []
        }
    } else {
        for (const line of trimmed.split('\n')) {
            const entry = line.trim()
            if (!entry) continue
            try {
                rawItems.push(JSON.parse(entry))
            } catch {
                // Skip malformed lines rather than losing valid matches.
            }
        }
    }
    const matches: AstGrepMatch[] = []
    for (const item of rawItems) {
        const result = AstGrepMatchSchema.safeParse(item)
        if (result.success) matches.push(result.data)
    }
    return matches
}

/**
 * Convert raw ast-grep matches into `TaskAutoReviewFinding` entries, keeping
 * only matches that overlap at least one added line in the PR diff.
 */
export function findingsFromAstGrepMatches(
    matches: readonly AstGrepMatch[],
    addedLines: ReadonlyMap<string, ReadonlySet<number>>
): TaskAutoReviewFinding[] {
    const findings: TaskAutoReviewFinding[] = []
    const seen = new Set<string>()
    for (const match of matches) {
        const file = normalizeRelPath(match.file)
        const fileAdded = addedLines.get(file)
        if (!fileAdded || fileAdded.size === 0) continue

        const startLine = match.range.start.line + 1
        const endLine = Math.max(startLine, (match.range.end?.line ?? match.range.start.line) + 1)
        let hitLine: number | null = null
        for (let line = startLine; line <= endLine; line += 1) {
            if (fileAdded.has(line)) {
                hitLine = line
                break
            }
        }
        if (hitLine === null) continue

        const key = `${file}:${hitLine}:${match.ruleId}`
        if (seen.has(key)) continue
        seen.add(key)

        const severity = match.severity.trim().toLowerCase() === 'error' ? 'major' : 'minor'
        const title = clip(match.message?.trim() || match.ruleId, 120)
        const note = match.note?.trim()
        const detail = clip(note ? `${note} [ast-grep: ${match.ruleId}]` : `Matched ast-grep rule \`${match.ruleId}\`.`, 1200)
        findings.push({ severity, file, line: hitLine, title, detail })
    }

    findings.sort((a, b) => {
        if (a.severity !== b.severity) return a.severity === 'major' ? -1 : 1
        if (a.file !== b.file) return a.file.localeCompare(b.file)
        return (a.line ?? 0) - (b.line ?? 0)
    })
    return findings
}

type ExecResult = {
    code: number
    stdout: Uint8Array
    stderr: string
    spawnErrorCode?: string
}

async function runCommand(cmd: string[], options: { cwd?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
    let proc: ReturnType<typeof Bun.spawn>
    try {
        proc = Bun.spawn({
            cmd,
            cwd: options.cwd,
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe'
        })
    } catch (error) {
        const spawnErrorCode = (error as NodeJS.ErrnoException | undefined)?.code
        return {
            code: -1,
            stdout: new Uint8Array(),
            stderr: error instanceof Error ? error.message : String(error),
            spawnErrorCode
        }
    }
    const timer = setTimeout(() => {
        try {
            proc.kill('SIGKILL')
        } catch {
            // Process already exited.
        }
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    try {
        const [stdoutBuf, stderr, code] = await Promise.all([
            new Response(proc.stdout as ReadableStream).arrayBuffer(),
            new Response(proc.stderr as ReadableStream).text(),
            proc.exited
        ])
        return {
            code: proc.signalCode ? -1 : code,
            stdout: new Uint8Array(stdoutBuf),
            stderr
        }
    } finally {
        clearTimeout(timer)
    }
}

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

function createDirEnsurer(initialExistingDir: string): (dir: string) => Promise<void> {
    const pending = new Map<string, Promise<void>>([[initialExistingDir, Promise.resolve()]])
    return (dir: string): Promise<void> => {
        let task = pending.get(dir)
        if (!task) {
            task = fsp.mkdir(dir, { recursive: true }).then(() => undefined)
            pending.set(dir, task)
        }
        return task
    }
}

async function gitHasObject(repoDir: string, spec: string): Promise<boolean> {
    const result = await runCommand(['git', '--no-optional-locks', '-C', repoDir, 'cat-file', '-e', spec], { timeoutMs: 10_000 })
    return result.code === 0
}

async function gitShowBytes(repoDir: string, spec: string): Promise<Uint8Array | null> {
    const result = await runCommand(['git', '--no-optional-locks', '-C', repoDir, 'show', spec], { timeoutMs: 15_000 })
    if (result.code !== 0) return null
    return result.stdout
}

async function gitListTree(repoDir: string, ref: string, dirPath: string): Promise<string[]> {
    const result = await runCommand(['git', '--no-optional-locks', '-C', repoDir, 'ls-tree', '-r', '--name-only', ref, '--', dirPath], { timeoutMs: 10_000 })
    if (result.code !== 0) return []
    return new TextDecoder().decode(result.stdout)
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && isSafeRepoRelPath(line))
}

function parseSgConfig(yamlText: string): { ruleDirs: string[]; utilDirs: string[] } | null {
    try {
        const raw = Bun.YAML.parse(yamlText)
        const parsed = SgConfigSchema.safeParse(raw)
        if (!parsed.success) return null
        const ruleDirs = parsed.data.ruleDirs.map(normalizeRelPath).filter(isSafeRepoRelPath)
        const utilDirs = (parsed.data.utilDirs ?? []).map(normalizeRelPath).filter(isSafeRepoRelPath)
        if (ruleDirs.length === 0) return null
        return { ruleDirs, utilDirs }
    } catch {
        return null
    }
}

async function writeSanitizedSgConfig(stageDir: string, config: { ruleDirs: string[]; utilDirs: string[] }): Promise<void> {
    const lines = [
        'ruleDirs:',
        ...config.ruleDirs.map((dir) => `  - ${JSON.stringify(dir)}`)
    ]
    if (config.utilDirs.length > 0) {
        lines.push('utilDirs:', ...config.utilDirs.map((dir) => `  - ${JSON.stringify(dir)}`))
    }
    await fsp.writeFile(join(stageDir, 'sgconfig.yml'), `${lines.join('\n')}\n`, 'utf8')
}

async function collectYamlFilesOnDisk(baseDir: string, relDir: string): Promise<Array<{ relPath: string; bytes: Uint8Array }>> {
    const root = resolve(baseDir)
    const start = resolve(root, relDir)
    if (start !== root && !start.startsWith(`${root}/`)) return []

    const yamlTargets: Array<{ relPath: string; absPath: string }> = []
    let currentDirs: Array<{ absDir: string; currentRel: string }> = [{ absDir: start, currentRel: relDir }]

    while (currentDirs.length > 0) {
        const batch = currentDirs
        currentDirs = []
        const listed = await mapWithConcurrency(batch, STAGE_FS_CONCURRENCY, async ({ absDir, currentRel }) => {
            try {
                const entries = await fsp.readdir(absDir, { withFileTypes: true })
                return { absDir, currentRel, entries }
            } catch {
                return { absDir, currentRel, entries: [] as Dirent[] }
            }
        })

        for (const { absDir, currentRel, entries } of listed) {
            const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name))
            for (const entry of sorted) {
                const childRel = `${currentRel}/${entry.name}`
                if (!isSafeRepoRelPath(childRel)) continue
                const absChild = join(absDir, entry.name)
                let isSymlink = entry.isSymbolicLink()
                let isDir = entry.isDirectory()
                let isFile = entry.isFile()
                if (!isSymlink && !isDir && !isFile) {
                    try {
                        const stat = await fsp.lstat(absChild)
                        isSymlink = stat.isSymbolicLink()
                        isDir = stat.isDirectory()
                        isFile = stat.isFile()
                    } catch {
                        continue
                    }
                }
                if (isSymlink) continue
                if (isDir) {
                    currentDirs.push({ absDir: absChild, currentRel: childRel })
                } else if (isFile && /\.(?:ya?ml)$/i.test(entry.name)) {
                    yamlTargets.push({ relPath: childRel, absPath: absChild })
                }
            }
        }
    }

    const loaded = await mapWithConcurrency(
        yamlTargets,
        STAGE_FS_CONCURRENCY,
        async (target): Promise<{ relPath: string; bytes: Uint8Array } | null> => {
            try {
                const bytes = await fsp.readFile(target.absPath)
                return { relPath: target.relPath, bytes }
            } catch {
                return null
            }
        }
    )
    return loaded.filter((item): item is { relPath: string; bytes: Uint8Array } => item !== null)
}

async function stageFromDiskConfig(
    configPath: string,
    stageDir: string,
    ensureDir: (dir: string) => Promise<void>
): Promise<string[] | null> {
    let rawConfig: string
    try {
        rawConfig = await fsp.readFile(configPath, 'utf8')
    } catch {
        return null
    }
    const parsed = parseSgConfig(rawConfig)
    if (!parsed) return null
    const baseDir = dirname(resolve(configPath))
    const dirs = Array.from(new Set([...parsed.ruleDirs, ...parsed.utilDirs]))
    const stagedRulePrefixes = dirs.map((dir) => `${dir}/`)
    const groups = await mapWithConcurrency(dirs, STAGE_FS_CONCURRENCY, (dir) =>
        collectYamlFilesOnDisk(baseDir, dir)
    )
    const uniqueItems = new Map<string, { relPath: string; bytes: Uint8Array }>()
    for (const item of groups.flat()) {
        if (!uniqueItems.has(item.relPath)) uniqueItems.set(item.relPath, item)
    }
    const items = Array.from(uniqueItems.values())
    if (items.length === 0) return null

    await mapWithConcurrency(items, STAGE_FS_CONCURRENCY, async (item) => {
        const dest = join(stageDir, item.relPath)
        await ensureDir(dirname(dest))
        await fsp.writeFile(dest, item.bytes)
    })
    await writeSanitizedSgConfig(stageDir, parsed)
    return stagedRulePrefixes
}

async function stageFromRepoConfig(
    repoDir: string,
    pull: TaskAutoReviewRulePull,
    stageDir: string,
    ensureDir: (dir: string) => Promise<void>
): Promise<string[] | null> {
    const candidateRefs: string[] = []
    if (pull.baseBranch && SAFE_BRANCH_RE.test(pull.baseBranch) && !pull.baseBranch.includes('..')) {
        candidateRefs.push(`refs/remotes/origin/${pull.baseBranch}`, `refs/heads/${pull.baseBranch}`)
    }
    candidateRefs.push(pull.headSha)

    let configRef: string | null = null
    for (const ref of candidateRefs) {
        if (await gitHasObject(repoDir, `${ref}:sgconfig.yml`)) {
            configRef = ref
            break
        }
    }
    if (!configRef) return null

    const configBytes = await gitShowBytes(repoDir, `${configRef}:sgconfig.yml`)
    if (!configBytes) return null
    const parsed = parseSgConfig(new TextDecoder().decode(configBytes))
    if (!parsed) return null

    const dirs = Array.from(new Set([...parsed.ruleDirs, ...parsed.utilDirs]))
    const stagedRulePrefixes = dirs.map((dir) => `${dir}/`)
    const fileGroups = await mapWithConcurrency(dirs, STAGE_FS_CONCURRENCY, (dir) =>
        gitListTree(repoDir, configRef, dir)
    )
    const yamlFiles = Array.from(new Set(fileGroups.flat().filter((file) => /\.(?:ya?ml)$/i.test(file))))
    const staged = await mapWithConcurrency(yamlFiles, STAGE_FS_CONCURRENCY, async (file) => {
        const bytes = await gitShowBytes(repoDir, `${configRef}:${file}`)
        if (!bytes) return false
        const dest = join(stageDir, file)
        await ensureDir(dirname(dest))
        await fsp.writeFile(dest, bytes)
        return true
    })
    if (!staged.some(Boolean)) return null
    await writeSanitizedSgConfig(stageDir, parsed)
    return stagedRulePrefixes
}

async function resolveRepoWithCommit(task: TaskAutoReviewRuleTask, headSha: string): Promise<string | null> {
    const candidates = Array.from(new Set([task.worktreePath, task.workdir].filter((value): value is string => Boolean(value))))
    for (const dir of candidates) {
        if (!(await pathExists(dir))) continue
        if (await gitHasObject(dir, `${headSha}^{commit}`)) return dir
    }
    return null
}

/**
 * Create a changed-lines-only `ast-grep` rule checker for `TaskAutoReviewService`.
 * Degrades cleanly to `[]` if `ast-grep` is not installed or the repo has no rules.
 */
export function createAstGrepRuleChecker(options: AstGrepRuleCheckerOptions = {}): TaskAutoReviewRuleChecker {
    const binary = options.binary?.trim() || process.env.DUGONG_AST_GREP_BIN?.trim() || 'ast-grep'
    const configPathOverride = options.configPath?.trim() || process.env.DUGONG_AST_GREP_CONFIG?.trim() || null
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const log = options.log ?? ((message: string) => console.log(`[TaskAutoReview] ${message}`))
    let missingBinaryLogged = false

    return async (task, pull, diff) => {
        if (!SAFE_SHA_RE.test(pull.headSha)) return []
        const addedLines = extractAddedLinesFromDiff(diff)
        if (addedLines.size === 0) return []

        const repoDir = await resolveRepoWithCommit(task, pull.headSha)
        if (!repoDir) return []

        const stageDir = await fsp.mkdtemp(join(tmpdir(), 'dugong-ast-grep-'))
        try {
            const ensureDir = createDirEnsurer(stageDir)
            const rulePrefixes = configPathOverride
                ? await stageFromDiskConfig(configPathOverride, stageDir, ensureDir)
                : await stageFromRepoConfig(repoDir, pull, stageDir, ensureDir)
            if (!rulePrefixes) return []

            const eligibleFiles = [...addedLines.keys()]
                .filter((filePath) => filePath !== 'sgconfig.yml' && !rulePrefixes.some((prefix) => filePath.startsWith(prefix)))
                .slice(0, MAX_STAGED_FILES)
            const stagedResults = await mapWithConcurrency(eligibleFiles, STAGE_FS_CONCURRENCY, async (filePath) => {
                const bytes = await gitShowBytes(repoDir, `${pull.headSha}:${filePath}`)
                if (!bytes || bytes.byteLength > MAX_FILE_BYTES) return null
                const dest = join(stageDir, filePath)
                await ensureDir(dirname(dest))
                await fsp.writeFile(dest, bytes)
                return filePath
            })
            const stagedFiles = stagedResults.filter((filePath): filePath is string => filePath !== null)
            if (stagedFiles.length === 0) return []

            const result = await runCommand(
                [binary, 'scan', '--config', join(stageDir, 'sgconfig.yml'), '--custom-languages', 'ignore', '--json=compact', ...stagedFiles],
                { cwd: stageDir, timeoutMs }
            )
            if (result.spawnErrorCode === 'ENOENT') {
                if (!missingBinaryLogged) {
                    missingBinaryLogged = true
                    log(`ast-grep binary "${binary}" not found; skipping rule checks`)
                }
                return []
            }

            const stdout = new TextDecoder().decode(result.stdout)
            // ast-grep exits 1 when error-severity diagnostics are found; stdout still holds JSON.
            if (result.code !== 0 && result.code !== 1) {
                log(`ast-grep scan failed (exit ${result.code}): ${result.stderr.trim().slice(0, 200)}`)
                return []
            }
            return findingsFromAstGrepMatches(parseAstGrepJson(stdout), addedLines)
        } finally {
            await fsp.rm(stageDir, { recursive: true, force: true })
        }
    }
}
