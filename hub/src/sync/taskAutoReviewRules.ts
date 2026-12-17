import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

async function gitHasObject(repoDir: string, spec: string): Promise<boolean> {
    const result = await runCommand(['git', '-C', repoDir, 'cat-file', '-e', spec], { timeoutMs: 10_000 })
    return result.code === 0
}

async function gitShowBytes(repoDir: string, spec: string): Promise<Uint8Array | null> {
    const result = await runCommand(['git', '-C', repoDir, 'show', spec], { timeoutMs: 15_000 })
    if (result.code !== 0) return null
    return result.stdout
}

async function gitListTree(repoDir: string, ref: string, dirPath: string): Promise<string[]> {
    const result = await runCommand(['git', '-C', repoDir, 'ls-tree', '-r', '--name-only', ref, '--', dirPath], { timeoutMs: 10_000 })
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

function writeSanitizedSgConfig(stageDir: string, config: { ruleDirs: string[]; utilDirs: string[] }): void {
    const lines = [
        'ruleDirs:',
        ...config.ruleDirs.map((dir) => `  - ${JSON.stringify(dir)}`)
    ]
    if (config.utilDirs.length > 0) {
        lines.push('utilDirs:', ...config.utilDirs.map((dir) => `  - ${JSON.stringify(dir)}`))
    }
    writeFileSync(join(stageDir, 'sgconfig.yml'), `${lines.join('\n')}\n`, 'utf8')
}

function collectYamlFilesOnDisk(baseDir: string, relDir: string): Array<{ relPath: string; bytes: Uint8Array }> {
    const root = resolve(baseDir)
    const start = resolve(root, relDir)
    if (start !== root && !start.startsWith(`${root}/`)) return []
    if (!existsSync(start)) return []

    const results: Array<{ relPath: string; bytes: Uint8Array }> = []
    const walk = (absDir: string, currentRel: string): void => {
        for (const entry of readdirSync(absDir)) {
            const absChild = join(absDir, entry)
            const stat = lstatSync(absChild)
            if (stat.isSymbolicLink()) continue
            const childRel = `${currentRel}/${entry}`
            if (!isSafeRepoRelPath(childRel)) continue
            if (stat.isDirectory()) {
                walk(absChild, childRel)
            } else if (stat.isFile() && /\.(?:ya?ml)$/i.test(entry)) {
                results.push({ relPath: childRel, bytes: readFileSync(absChild) })
            }
        }
    }
    walk(start, relDir)
    return results
}

function stageFromDiskConfig(configPath: string, stageDir: string): string[] | null {
    if (!existsSync(configPath)) return null
    const parsed = parseSgConfig(readFileSync(configPath, 'utf8'))
    if (!parsed) return null
    const baseDir = dirname(resolve(configPath))
    const stagedRulePrefixes: string[] = []
    let ruleFileCount = 0
    for (const dir of [...parsed.ruleDirs, ...parsed.utilDirs]) {
        stagedRulePrefixes.push(`${dir}/`)
        for (const item of collectYamlFilesOnDisk(baseDir, dir)) {
            const dest = join(stageDir, item.relPath)
            mkdirSync(dirname(dest), { recursive: true })
            writeFileSync(dest, item.bytes)
            ruleFileCount += 1
        }
    }
    if (ruleFileCount === 0) return null
    writeSanitizedSgConfig(stageDir, parsed)
    return stagedRulePrefixes
}

async function stageFromRepoConfig(
    repoDir: string,
    pull: TaskAutoReviewRulePull,
    stageDir: string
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

    const stagedRulePrefixes: string[] = []
    let ruleFileCount = 0
    for (const dir of [...parsed.ruleDirs, ...parsed.utilDirs]) {
        stagedRulePrefixes.push(`${dir}/`)
        const files = await gitListTree(repoDir, configRef, dir)
        for (const file of files) {
            if (!/\.(?:ya?ml)$/i.test(file)) continue
            const bytes = await gitShowBytes(repoDir, `${configRef}:${file}`)
            if (!bytes) continue
            const dest = join(stageDir, file)
            mkdirSync(dirname(dest), { recursive: true })
            writeFileSync(dest, bytes)
            ruleFileCount += 1
        }
    }
    if (ruleFileCount === 0) return null
    writeSanitizedSgConfig(stageDir, parsed)
    return stagedRulePrefixes
}

async function resolveRepoWithCommit(task: TaskAutoReviewRuleTask, headSha: string): Promise<string | null> {
    const candidates = Array.from(new Set([task.worktreePath, task.workdir].filter((value): value is string => Boolean(value && existsSync(value)))))
    for (const dir of candidates) {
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

        const stageDir = mkdtempSync(join(tmpdir(), 'dugong-ast-grep-'))
        try {
            const rulePrefixes = configPathOverride
                ? stageFromDiskConfig(configPathOverride, stageDir)
                : await stageFromRepoConfig(repoDir, pull, stageDir)
            if (!rulePrefixes) return []

            const stagedFiles: string[] = []
            for (const filePath of addedLines.keys()) {
                if (stagedFiles.length >= MAX_STAGED_FILES) break
                // Never let PR files overwrite the staged sgconfig or rule definitions.
                if (filePath === 'sgconfig.yml' || rulePrefixes.some((prefix) => filePath.startsWith(prefix))) continue
                const bytes = await gitShowBytes(repoDir, `${pull.headSha}:${filePath}`)
                if (!bytes || bytes.byteLength > MAX_FILE_BYTES) continue
                const dest = join(stageDir, filePath)
                mkdirSync(dirname(dest), { recursive: true })
                writeFileSync(dest, bytes)
                stagedFiles.push(filePath)
            }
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
            rmSync(stageDir, { recursive: true, force: true })
        }
    }
}
