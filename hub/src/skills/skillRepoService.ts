import { spawn } from 'node:child_process'
import { lstat, mkdir, open, readdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
    isOwnedByWorkspaceUser,
    isValidSkillRepoBranch,
    isValidSkillRepoSubdir,
    isValidSkillRepoUrl,
    type CliResolvedSkill,
    type CorrectionSkillOption,
    type CorrectionSkillRepoOption,
    type SkillRepo,
    type SyncedSkillEntry
} from '@hapi/protocol'
import { parseGitRemote } from '../gitHost'
import type { Store, StoredWorkspaceUser } from '../store'

export const MAX_HUB_SKILL_FILE_BYTES = 128 * 1024
const DEFAULT_GIT_TIMEOUT_MS = 60_000
const DEFAULT_SYNC_INTERVAL_MS = 30 * 60_000

type ParsedSkillRecord = {
    name: string
    description?: string
    body: string
    fileSize: number
    relativePath: string
}

export type SkillRepoSyncOutcome = {
    repo: SkillRepo
    skills: SyncedSkillEntry[]
    ok: boolean
    error: string | null
}

function unquoteYamlScalar(raw: string): string {
    const trimmed = raw.trim()
    if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
        const inner = trimmed.slice(1, -1)
        return trimmed.startsWith('"')
            ? inner.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
            : inner.replace(/''/g, "'")
    }
    return trimmed
}

/**
 * Minimal, dependency-free YAML frontmatter extractor for `SKILL.md`.
 * Supports single-line quoted/unquoted scalars and multi-line folded/literal
 * blocks (`>` / `|` / `>-` / `|-`) for `name` and `description`.
 */
export function parseSkillFrontmatter(fileContent: string): {
    name?: string
    description?: string
    body: string
} {
    const match = fileContent.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
    if (!match) {
        return { body: fileContent.trim() }
    }

    const lines = match[1].split(/\r?\n/)
    const body = match[2].trim()
    const values: Record<string, string> = {}

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        const keyMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/)
        if (!keyMatch) continue
        const key = keyMatch[1].toLowerCase()
        const rawValue = keyMatch[2].trim()

        if (rawValue === '>' || rawValue === '|-' || rawValue === '>-' || rawValue === '|') {
            const blockLines: string[] = []
            while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1])) {
                i += 1
                blockLines.push(lines[i].trim())
            }
            const joined = rawValue.startsWith('|') ? blockLines.join('\n') : blockLines.join(' ')
            values[key] = joined.trim()
            continue
        }

        if (rawValue.length > 0) {
            values[key] = unquoteYamlScalar(rawValue)
        }
    }

    return {
        name: values.name || undefined,
        description: values.description || undefined,
        body
    }
}

export function validateSkillLookupName(raw: string): string | null {
    const trimmed = raw.trim()
    if (
        !trimmed
        || trimmed.length > 128
        || trimmed === '.'
        || trimmed === '..'
        || trimmed.includes('/')
        || trimmed.includes('\\')
        || trimmed.includes('\0')
    ) {
        return null
    }
    return trimmed
}

function isWithinRoot(candidate: string, root: string): boolean {
    const normalizedRoot = resolve(root)
    const normalizedCandidate = resolve(candidate)
    return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}${sep}`)
}

async function isDirectory(path: string): Promise<boolean> {
    return await stat(path).then((info) => info.isDirectory()).catch(() => false)
}

async function readBoundedSkillFile(filePath: string, realRoot: string): Promise<{ content: string; fileSize: number } | null> {
    try {
        const realFile = await realpath(filePath)
        if (!isWithinRoot(realFile, realRoot)) {
            return null
        }
        const file = await open(realFile, 'r')
        try {
            const info = await file.stat()
            if (!info.isFile()) return null
            const bytesToRead = Math.min(info.size, MAX_HUB_SKILL_FILE_BYTES + 1)
            const buffer = Buffer.alloc(bytesToRead)
            const { bytesRead } = await file.read(buffer, 0, bytesToRead, 0)
            return {
                content: buffer.subarray(0, bytesRead).toString('utf-8'),
                fileSize: info.size
            }
        } finally {
            await file.close()
        }
    } catch {
        return null
    }
}

async function scanSkillDirs(scanRoot: string, realRepoRoot: string): Promise<ParsedSkillRecord[]> {
    if (!await isDirectory(scanRoot)) return []
    const realScanRoot = await realpath(scanRoot).catch(() => null)
    if (!realScanRoot || !isWithinRoot(realScanRoot, realRepoRoot)) return []

    const entries = await readdir(realScanRoot).catch(() => [] as string[])
    const results: ParsedSkillRecord[] = []

    for (const entry of entries) {
        if (entry.startsWith('.')) continue
        const skillDir = join(realScanRoot, entry)
        const info = await lstat(skillDir).catch(() => null)
        if (!info) continue
        if (info.isSymbolicLink()) {
            const target = await realpath(skillDir).catch(() => null)
            if (!target || !isWithinRoot(target, realRepoRoot)) continue
        }
        if (!await isDirectory(skillDir)) continue

        const skillFile = join(skillDir, 'SKILL.md')
        const file = await readBoundedSkillFile(skillFile, realRepoRoot)
        if (!file) continue
        const parsed = parseSkillFrontmatter(file.content)
        const rawName = (parsed.name ?? basename(skillDir)).trim()
        const validName = validateSkillLookupName(rawName)
        if (!validName) continue
        const relPath = relative(realRepoRoot, skillFile).split(sep).join('/')

        results.push({
            name: validName,
            description: parsed.description,
            body: parsed.body,
            fileSize: file.fileSize,
            relativePath: relPath
        })
    }

    return results
}

export async function scanCheckoutForSkills(checkoutDir: string, subdir: string | null): Promise<ParsedSkillRecord[]> {
    if (!await isDirectory(checkoutDir)) return []
    const realRepoRoot = await realpath(checkoutDir).catch(() => null)
    if (!realRepoRoot) return []

    const roots = subdir
        ? [join(realRepoRoot, subdir)]
        : [
            join(realRepoRoot, 'skills'),
            join(realRepoRoot, '.agents', 'skills'),
            realRepoRoot
        ]

    const deduped = new Map<string, ParsedSkillRecord>()
    for (const root of roots) {
        if (!isWithinRoot(root, realRepoRoot)) continue
        const discovered = await scanSkillDirs(root, realRepoRoot)
        for (const skill of discovered) {
            if (!deduped.has(skill.name)) {
                deduped.set(skill.name, skill)
            }
        }
    }

    return Array.from(deduped.values()).sort((a, b) => a.name.localeCompare(b.name))
}

async function runGit(args: string[], options: { timeoutMs?: number } = {}): Promise<{ stdout: string; stderr: string }> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
    return await new Promise((resolvePromise, rejectPromise) => {
        const child = spawn('git', args, {
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
                ...process.env,
                GIT_TERMINAL_PROMPT: '0',
                GIT_ASKPASS: 'echo'
            }
        })

        let stdout = ''
        let stderr = ''
        let settled = false

        const timer = setTimeout(() => {
            if (settled) return
            settled = true
            child.kill('SIGTERM')
            rejectPromise(new Error(`git ${args[0] ?? ''} timed out after ${Math.round(timeoutMs / 1000)}s`))
        }, timeoutMs)

        child.stdout.on('data', (chunk: Buffer) => {
            if (stdout.length < 32_768) stdout += chunk.toString('utf-8')
        })
        child.stderr.on('data', (chunk: Buffer) => {
            if (stderr.length < 32_768) stderr += chunk.toString('utf-8')
        })
        child.on('error', (error) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            rejectPromise(error)
        })
        child.on('close', (code) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (code === 0) {
                resolvePromise({ stdout: stdout.trim(), stderr: stderr.trim() })
            } else {
                const detail = stderr.trim() || stdout.trim() || `git exited with code ${code ?? 'unknown'}`
                rejectPromise(new Error(detail.slice(0, 400)))
            }
        })
    })
}

function normalizeGitRepoSlug(rawUrl: string): string | null {
    const parsed = parseGitRemote(rawUrl.trim())
    if (!parsed) return null
    return `${parsed.host.toLowerCase()}/${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}`
}

export function normalizePullUrlRepoSlug(pullUrl: string): string | null {
    try {
        const parsed = new URL(pullUrl.trim())
        const segments = parsed.pathname.split('/').filter(Boolean)
        const pullIndex = segments.indexOf('pull')
        if (pullIndex >= 2) {
            const owner = segments.slice(0, pullIndex - 1).join('/')
            const repo = segments[pullIndex - 1].replace(/\.git$/i, '')
            return `${parsed.host.toLowerCase()}/${owner.toLowerCase()}/${repo.toLowerCase()}`
        }
        const mrDashIndex = segments.indexOf('-')
        if (mrDashIndex >= 2 && segments[mrDashIndex + 1] === 'merge_requests') {
            const owner = segments.slice(0, mrDashIndex - 1).join('/')
            const repo = segments[mrDashIndex - 1].replace(/\.git$/i, '')
            return `${parsed.host.toLowerCase()}/${owner.toLowerCase()}/${repo.toLowerCase()}`
        }
    } catch {
        return null
    }
    return null
}

async function readOriginUrlFast(repoDir: string): Promise<string | null> {
    try {
        const gitPath = join(repoDir, '.git')
        const info = await lstat(gitPath)
        // Skip linked worktrees (where .git is a file) so we always attach to the main checkout.
        if (!info.isDirectory()) return null
        const configText = await readFile(join(gitPath, 'config'), 'utf-8')
        let inOrigin = false
        for (const rawLine of configText.split(/\r?\n/)) {
            const line = rawLine.trim()
            if (line.startsWith('[')) {
                inOrigin = /^\[remote\s+"origin"\]$/i.test(line)
                continue
            }
            if (!inOrigin) continue
            const match = line.match(/^url\s*=\s*(.+)$/)
            if (match?.[1]) return match[1].trim()
        }
    } catch {
        return null
    }
    return null
}

/**
 * Find an existing primary git checkout matching `repoUrl` within `userPaths`
 * (checking each path directly plus one level of subdirectories under non-git roots).
 */
export async function findLocalSkillRepoCheckout(
    repoUrl: string,
    userPaths: readonly string[]
): Promise<string | null> {
    const trimmed = repoUrl.trim()
    if (!trimmed) return null

    if (isAbsolute(trimmed)) {
        const abs = resolve(trimmed)
        if (await isDirectory(join(abs, '.git')) && isOwnedByWorkspaceUser([abs], userPaths)) {
            return abs
        }
    }

    const targetSlug = normalizeGitRepoSlug(trimmed)
    if (!targetSlug) return null

    const seen = new Set<string>()
    const checkCandidate = async (candidate: string): Promise<string | null> => {
        const normalized = resolve(candidate)
        if (seen.has(normalized)) return null
        seen.add(normalized)
        const origin = await readOriginUrlFast(normalized)
        if (!origin) return null
        return normalizeGitRepoSlug(origin) === targetSlug ? normalized : null
    }

    for (const root of userPaths) {
        if (!root.trim()) continue
        const directHit = await checkCandidate(root)
        if (directHit) return directHit
    }

    for (const root of userPaths) {
        if (!root.trim()) continue
        const normalizedRoot = resolve(root)
        if (await isDirectory(join(normalizedRoot, '.git'))) continue
        const entries = await readdir(normalizedRoot, { withFileTypes: true }).catch(() => [])
        for (const entry of entries) {
            if (!entry.isDirectory() || entry.name.startsWith('.')) continue
            const hit = await checkCandidate(join(normalizedRoot, entry.name))
            if (hit) return hit
        }
    }

    return null
}

/** Find a non-git directory under `userPaths` safe to hold cloned personal skill repos. */
export async function findSkillCloneRoot(userPaths: readonly string[]): Promise<string | null> {
    for (const root of userPaths) {
        if (!root.trim()) continue
        const normalized = resolve(root)
        if (!await isDirectory(normalized)) continue
        const gitEntry = await lstat(join(normalized, '.git')).catch(() => null)
        if (!gitEntry) return normalized
    }
    return null
}

function safeRepoDirName(name: string, fallbackId: string): string {
    const slug = name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
    return slug || fallbackId
}

export class SkillRepoService {
    private readonly baseDir: string
    private readonly cache = new Map<string, ParsedSkillRecord[]>()
    private readonly inFlight = new Map<string, Promise<SkillRepoSyncOutcome>>()
    private readonly gitTimeoutMs: number
    private readonly syncIntervalMs: number
    private timer: ReturnType<typeof setInterval> | null = null

    constructor(
        private readonly store: Store,
        dataDir: string,
        options: { gitTimeoutMs?: number; syncIntervalMs?: number } = {}
    ) {
        this.baseDir = join(dataDir, 'skill-repos')
        this.gitTimeoutMs = options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
        const envInterval = Number(process.env.DUGONG_SKILL_SYNC_INTERVAL_MS)
        this.syncIntervalMs = options.syncIntervalMs
            ?? (Number.isFinite(envInterval) && envInterval >= 0 ? envInterval : DEFAULT_SYNC_INTERVAL_MS)
    }

    start(): void {
        if (this.timer || this.syncIntervalMs <= 0) return
        this.timer = setInterval(() => {
            void this.syncAllEnabled()
        }, this.syncIntervalMs)
        this.timer.unref?.()
    }

    stop(): void {
        if (this.timer) {
            clearInterval(this.timer)
            this.timer = null
        }
    }

    checkoutDirFor(repoId: string): string {
        return join(this.baseDir, repoId)
    }

    private toEntries(repo: SkillRepo, records: readonly ParsedSkillRecord[]): SyncedSkillEntry[] {
        const source: 'personal' | 'team' = repo.scope === 'user' ? 'personal' : 'team'
        return records.map((record) => ({
            name: record.name,
            ...(record.description ? { description: record.description } : {}),
            source,
            repoId: repo.id,
            repoName: repo.name
        }))
    }

    private async loadRepoRecords(repo: SkillRepo): Promise<ParsedSkillRecord[]> {
        const cached = this.cache.get(repo.id)
        if (cached) return cached
        const checkoutDir = this.checkoutDirFor(repo.id)
        if (!await isDirectory(checkoutDir)) {
            return []
        }
        const scanned = await scanCheckoutForSkills(checkoutDir, repo.subdir)
        this.cache.set(repo.id, scanned)
        return scanned
    }

    async syncRepo(repo: SkillRepo): Promise<SkillRepoSyncOutcome> {
        const existing = this.inFlight.get(repo.id)
        if (existing) return await existing

        const run = this.performSync(repo).finally(() => {
            this.inFlight.delete(repo.id)
        })
        this.inFlight.set(repo.id, run)
        return await run
    }

    private async performSync(repo: SkillRepo): Promise<SkillRepoSyncOutcome> {
        const syncedAt = Date.now()
        try {
            const requestedBranch = repo.branch.trim()
            if (!isValidSkillRepoUrl(repo.repoUrl)) {
                throw new Error('Invalid repository URL')
            }
            if (requestedBranch && !isValidSkillRepoBranch(requestedBranch)) {
                throw new Error('Invalid git branch name')
            }
            if (repo.subdir && !isValidSkillRepoSubdir(repo.subdir)) {
                throw new Error('Invalid subdirectory path')
            }

            await mkdir(this.baseDir, { recursive: true, mode: 0o700 })
            const checkoutDir = this.checkoutDirFor(repo.id)
            const gitDir = join(checkoutDir, '.git')
            let needsFreshClone = !await isDirectory(gitDir)

            if (!needsFreshClone) {
                const origin = await runGit(['-C', checkoutDir, 'remote', 'get-url', 'origin'], {
                    timeoutMs: this.gitTimeoutMs
                }).catch(() => null)
                if (!origin || origin.stdout.trim() !== repo.repoUrl.trim()) {
                    needsFreshClone = true
                }
            }

            if (needsFreshClone) {
                await rm(checkoutDir, { recursive: true, force: true })
                const cloneArgs = requestedBranch
                    ? ['clone', '--depth', '1', '--branch', requestedBranch, '--single-branch', '--', repo.repoUrl, checkoutDir]
                    : ['clone', '--depth', '1', '--single-branch', '--', repo.repoUrl, checkoutDir]
                await runGit(cloneArgs, { timeoutMs: this.gitTimeoutMs })
            } else {
                const fetchArgs = requestedBranch
                    ? ['-C', checkoutDir, 'fetch', '--depth', '1', 'origin', '--', requestedBranch]
                    : ['-C', checkoutDir, 'fetch', '--depth', '1', 'origin', 'HEAD']
                await runGit(fetchArgs, { timeoutMs: this.gitTimeoutMs })
                await runGit(['-C', checkoutDir, 'reset', '--hard', 'FETCH_HEAD'], { timeoutMs: this.gitTimeoutMs })
                await runGit(['-C', checkoutDir, 'clean', '-fd'], { timeoutMs: this.gitTimeoutMs })
            }

            let detectedBranch: string | undefined
            if (!requestedBranch) {
                const sym = await runGit(['-C', checkoutDir, 'symbolic-ref', '--short', 'HEAD'], {
                    timeoutMs: this.gitTimeoutMs
                }).catch(() => null)
                const candidate = sym?.stdout.trim() ?? ''
                if (candidate && isValidSkillRepoBranch(candidate)) {
                    detectedBranch = candidate
                }
            }

            const head = await runGit(['-C', checkoutDir, 'rev-parse', 'HEAD'], { timeoutMs: this.gitTimeoutMs })
            const commitSha = head.stdout.trim() || null
            const records = await scanCheckoutForSkills(checkoutDir, repo.subdir)
            this.cache.set(repo.id, records)

            const updated = this.store.skillRepos.recordSyncResult(repo.id, repo.namespace, {
                syncedAt,
                ...(detectedBranch ? { branch: detectedBranch } : {}),
                commitSha,
                skillCount: records.length,
                error: null
            }) ?? repo

            return {
                repo: updated,
                skills: this.toEntries(updated, records),
                ok: true,
                error: null
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            const updated = this.store.skillRepos.recordSyncResult(repo.id, repo.namespace, {
                syncedAt,
                error: message
            }) ?? repo
            const fallbackRecords = await this.loadRepoRecords(updated)
            return {
                repo: updated,
                skills: this.toEntries(updated, fallbackRecords),
                ok: false,
                error: message
            }
        }
    }

    async syncAllEnabled(): Promise<void> {
        const repos = this.store.skillRepos.listAllEnabled()
        for (const repo of repos) {
            await this.syncRepo(repo)
        }
    }

    async removeRepoCheckout(repoId: string): Promise<void> {
        this.cache.delete(repoId)
        const checkoutDir = this.checkoutDirFor(repoId)
        if (isWithinRoot(checkoutDir, this.baseDir)) {
            await rm(checkoutDir, { recursive: true, force: true }).catch(() => {})
        }
    }

    invalidateRepoCache(repoId: string): void {
        this.cache.delete(repoId)
    }

    /**
     * Lists merged skills visible to `(namespace, workspaceUserIds)` in priority order:
     * Personal repos (only for the specified workspace users) override Team repos.
     * Passing an empty `workspaceUserIds` array returns Team skills only.
     */
    async listSkillsForScope(
        namespace: string,
        workspaceUserIds: readonly string[] = []
    ): Promise<SyncedSkillEntry[]> {
        const repos = this.store.skillRepos.listForScope(namespace, workspaceUserIds)
            .filter((repo) => repo.enabled)

        const byName = new Map<string, SyncedSkillEntry>()
        for (const repo of repos) {
            const records = await this.loadRepoRecords(repo)
            for (const entry of this.toEntries(repo, records)) {
                if (!byName.has(entry.name)) {
                    byName.set(entry.name, entry)
                }
            }
        }

        return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name))
    }

    async listSkillsForRepo(repo: SkillRepo): Promise<SyncedSkillEntry[]> {
        const records = await this.loadRepoRecords(repo)
        return this.toEntries(repo, records)
    }

    /**
     * Resolves a single skill body by exact name for `(namespace, workspaceUserIds)`.
     * Personal repos belonging to `workspaceUserIds` take precedence over Team repos;
     * personal repos of other workspace users are never consulted.
     */
    async resolveSkillForScope(
        namespace: string,
        workspaceUserIds: readonly string[],
        name: string
    ): Promise<CliResolvedSkill | null> {
        const validName = validateSkillLookupName(name)
        if (!validName) return null

        const repos = this.store.skillRepos.listForScope(namespace, workspaceUserIds)
            .filter((repo) => repo.enabled)

        for (const repo of repos) {
            const records = await this.loadRepoRecords(repo)
            const hit = records.find((record) => record.name === validName)
            if (!hit) continue
            if (hit.fileSize > MAX_HUB_SKILL_FILE_BYTES) {
                throw new Error(`Skill is too large to load (maximum ${MAX_HUB_SKILL_FILE_BYTES} bytes)`)
            }
            return {
                name: hit.name,
                ...(hit.description ? { description: hit.description } : {}),
                body: hit.body,
                source: repo.scope === 'user' ? 'personal' : 'team',
                repoName: repo.name
            }
        }

        return null
    }

    /**
     * Lists synced skill repositories & skills that `user` can refine via a PR task.
     * Personal repos are editable when locally checked out or when a workspace clone root exists;
     * team repos require an existing local checkout under `user.paths` (avoiding doomed PRs against read-only upstreams).
     */
    async listEditableSkillsForUser(
        namespace: string,
        user: Pick<StoredWorkspaceUser, 'id' | 'paths'>
    ): Promise<{ repos: CorrectionSkillRepoOption[]; skills: CorrectionSkillOption[] }> {
        const enabledRepos = this.store.skillRepos.listForScope(namespace, [user.id])
            .filter((repo) => repo.enabled)
        if (enabledRepos.length === 0) {
            return { repos: [], skills: [] }
        }

        const cloneRoot = await findSkillCloneRoot(user.paths)
        const repos: CorrectionSkillRepoOption[] = []
        const skills: CorrectionSkillOption[] = []

        for (const repo of enabledRepos) {
            const localCheckout = await findLocalSkillRepoCheckout(repo.repoUrl, user.paths)
            const writable = Boolean(localCheckout) || (repo.scope === 'user' && Boolean(cloneRoot))
            if (!writable) continue
            repos.push({
                id: repo.id,
                name: repo.name,
                scope: repo.scope,
                writable: true
            })
            const records = await this.loadRepoRecords(repo)
            const source: 'personal' | 'team' = repo.scope === 'user' ? 'personal' : 'team'
            for (const record of records) {
                skills.push({
                    name: record.name,
                    ...(record.description ? { description: record.description } : {}),
                    repoId: repo.id,
                    repoName: repo.name,
                    source,
                    relativePath: record.relativePath
                })
            }
        }

        return { repos, skills }
    }

    async findSkillInRepo(repo: SkillRepo, skillName: string): Promise<CorrectionSkillOption | null> {
        const validName = validateSkillLookupName(skillName)
        if (!validName) return null
        const records = await this.loadRepoRecords(repo)
        const hit = records.find((record) => record.name === validName)
        if (!hit) return null
        return {
            name: hit.name,
            ...(hit.description ? { description: hit.description } : {}),
            repoId: repo.id,
            repoName: repo.name,
            source: repo.scope === 'user' ? 'personal' : 'team',
            relativePath: hit.relativePath
        }
    }

    /**
     * Resolves an editable git working directory inside `user.paths` for `repo`.
     * Prefers an existing local checkout; for personal repos without one, clones a
     * full working copy under `<workspaceRoot>/skill-repos/<repo-name>`.
     */
    async resolveOrPrepareSkillRepoWorkdir(
        repo: SkillRepo,
        user: Pick<StoredWorkspaceUser, 'id' | 'paths'>
    ): Promise<string> {
        const existing = await findLocalSkillRepoCheckout(repo.repoUrl, user.paths)
        if (existing) return existing

        if (repo.scope !== 'user') {
            throw new Error(`Clone "${repo.name}" into your workspace directory first to open a PR against it`)
        }
        const cloneRoot = await findSkillCloneRoot(user.paths)
        if (!cloneRoot) {
            throw new Error(`No workspace root directory available to clone "${repo.name}"`)
        }
        if (!isValidSkillRepoUrl(repo.repoUrl)) {
            throw new Error('Invalid repository URL')
        }
        const requestedBranch = repo.branch.trim()
        if (requestedBranch && !isValidSkillRepoBranch(requestedBranch)) {
            throw new Error('Invalid git branch name')
        }

        const parentDir = join(cloneRoot, 'skill-repos')
        const targetDir = join(parentDir, safeRepoDirName(repo.name, repo.id))
        if (await isDirectory(join(targetDir, '.git'))) {
            return targetDir
        }
        await mkdir(parentDir, { recursive: true })
        const cloneArgs = requestedBranch
            ? ['clone', '--branch', requestedBranch, '--', repo.repoUrl, targetDir]
            : ['clone', '--', repo.repoUrl, targetDir]
        await runGit(cloneArgs, { timeoutMs: this.gitTimeoutMs })
        return targetDir
    }

    /** Re-syncs any enabled skill repositories in `namespace` matching a merged PR URL. */
    async syncMatchingPullUrl(namespace: string, pullUrl: string): Promise<SkillRepoSyncOutcome[]> {
        const targetSlug = normalizePullUrlRepoSlug(pullUrl)
        if (!targetSlug) return []
        const matching = this.store.skillRepos.listAllEnabled()
            .filter((repo) => repo.namespace === namespace && normalizeGitRepoSlug(repo.repoUrl) === targetSlug)
        const outcomes: SkillRepoSyncOutcome[] = []
        for (const repo of matching) {
            const outcome = await this.syncRepo(repo)
            outcomes.push(outcome)
            if (outcome.ok) {
                console.log(`[skills] Auto-synced "${repo.name}" (${outcome.skills.length} skills) after PR merge`)
            } else {
                console.warn(`[skills] Auto-sync failed for "${repo.name}" after PR merge: ${outcome.error}`)
            }
        }
        return outcomes
    }
}

/**
 * Resolves which workspace user(s) own a session, using the exact same path-root
 * ownership rule as `workspaceScope.ts` plus assistant session ownership.
 * Returns an empty array when unowned (so only `team` skill repos apply).
 */
export function resolveSessionOwningWorkspaceUserIds(
    store: Store,
    namespace: string,
    sessionId: string,
    sessionMetadata?: unknown
): string[] {
    const users = store.workspaceUsers.list(namespace)
    if (users.length === 0) return []

    const matched = new Set<string>()

    // 1. Assistant session belongs strictly to its owning workspace user.
    for (const user of users) {
        if (store.assistant.getSessionId(user.id, namespace) === sessionId) {
            matched.add(user.id)
        }
    }
    if (matched.size > 0) {
        return Array.from(matched)
    }

    // 2. Task & session working directory path roots.
    const candidatePaths: Array<string | null | undefined> = []
    const task = store.tasks.getBySession(sessionId)
    if (task && task.namespace === namespace) {
        candidatePaths.push(task.workdir, task.worktreePath)
    }
    if (sessionMetadata && typeof sessionMetadata === 'object') {
        const meta = sessionMetadata as {
            path?: unknown
            worktree?: { basePath?: unknown; worktreePath?: unknown } | null
        }
        if (typeof meta.path === 'string') candidatePaths.push(meta.path)
        if (meta.worktree && typeof meta.worktree === 'object') {
            if (typeof meta.worktree.basePath === 'string') candidatePaths.push(meta.worktree.basePath)
            if (typeof meta.worktree.worktreePath === 'string') candidatePaths.push(meta.worktree.worktreePath)
        }
    }

    for (const user of users) {
        if (isOwnedByWorkspaceUser(candidatePaths, user.paths)) {
            matched.add(user.id)
        }
    }

    return Array.from(matched)
}
