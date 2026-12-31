import type { Dirent } from 'node:fs'
import fsp from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
    defaultGardenerName,
    isOwnedByWorkspaceUser,
    normalizeWorkspacePath,
    type DiscoveredWorkspaceRepo,
    type MachineDirectoryEntry
} from '@hapi/protocol'
import type { StoredTask } from '../store'
import type { SyncEngine } from './syncEngine'

const DEFAULT_REMOTE_PROBE_TIMEOUT_MS = 2_000
const MAX_LOCAL_CHILDREN_PER_ROOT = 200
const MAX_REMOTE_CHILD_PROBES_PER_ROOT = 20
const LOCAL_FS_CONCURRENCY = 8
const VALID_REPO_SEGMENT = /^[A-Za-z0-9._-]+$/
const REPO_NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: 'base' })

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

export type NormalizedDiscoveredRepo = {
    repoUrl: string
    host: string
    owner: string
    repo: string
    displaySlug: string
}

export type DiscoverWorkspaceReposOptions = {
    userPaths: readonly string[]
    tasks?: ReadonlyArray<Pick<StoredTask, 'workdir' | 'machineId' | 'pullRequest' | 'isolation' | 'updatedAt'>>
    namespace?: string
    syncEngine?: Pick<SyncEngine, 'getOnlineMachinesByNamespace' | 'listMachineDirectory'> | null
    /** Optional SSH config contents; `undefined` reads `~/.ssh/config`, `null` skips SSH config lookup. */
    sshConfigText?: string | null
    /** Skip local filesystem probing (useful for tests or pure remote fallback). */
    disableLocalFs?: boolean
    /** Per-RPC timeout for remote machine directory probes (ms). */
    remoteProbeTimeoutMs?: number
}

export type ResolveRepoFromWorkdirOptions = {
    workdir: string
    userPaths: readonly string[]
    tasks?: ReadonlyArray<Pick<StoredTask, 'workdir' | 'pullRequest' | 'updatedAt'>>
    sshConfigText?: string | null
    disableLocalFs?: boolean
}

export function shouldSkipDiscoveryDirName(name: string): boolean {
    const trimmed = name.trim()
    if (!trimmed) return true
    if (trimmed.startsWith('.')) return true
    if (trimmed === 'node_modules') return true
    if (trimmed.endsWith('-worktrees')) return true
    return false
}

function wildcardPatternToRegExp(pattern: string): RegExp {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.')
    return new RegExp(`^${escaped}$`, 'i')
}

/**
 * Pure read-only OpenSSH config `HostName` lookup for SSH host aliases
 * (e.g. `Host github-ykz` -> `HostName github.com`).
 * Never executes `ssh` or mutates any file.
 */
export function resolveSshHostAlias(alias: string, sshConfigText: string | null | undefined): string | null {
    const target = alias.trim()
    if (!target || !sshConfigText) return null

    let inMatchingHostBlock = false
    let inMatchBlock = false

    for (const rawLine of sshConfigText.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#')) continue

        const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/.exec(line)
        if (!match) continue
        const key = match[1].toLowerCase()
        const value = match[2].trim()

        if (key === 'host') {
            inMatchBlock = false
            const patterns = value.split(/\s+/).filter(Boolean)
            let matchedPositive = false
            let matchedNegated = false
            for (const pattern of patterns) {
                if (pattern.startsWith('!')) {
                    const neg = pattern.slice(1)
                    if (neg && wildcardPatternToRegExp(neg).test(target)) {
                        matchedNegated = true
                    }
                } else {
                    // Ignore pure catch-all `Host *` blocks so global settings don't override specific aliases.
                    if (pattern === '*') continue
                    if (wildcardPatternToRegExp(pattern).test(target)) {
                        matchedPositive = true
                    }
                }
            }
            inMatchingHostBlock = matchedPositive && !matchedNegated
            continue
        }

        if (key === 'match') {
            inMatchBlock = true
            inMatchingHostBlock = false
            continue
        }

        if (key === 'hostname' && inMatchingHostBlock && !inMatchBlock) {
            const candidate = value.replace(/^["']|["']$/g, '').trim().toLowerCase()
            if (candidate && !candidate.includes('%')) {
                return candidate
            }
        }
    }

    return null
}

async function readDefaultSshConfig(): Promise<string | null> {
    try {
        return await fsp.readFile(join(homedir(), '.ssh', 'config'), 'utf8')
    } catch {
        return null
    }
}

function normalizeForgeHost(
    rawHost: string,
    options: { isSsh: boolean; sshConfigText?: string | null; fallbackHost?: string | null }
): string {
    let host = rawHost.trim().toLowerCase()
    if (!host) return ''

    if (options.isSsh) {
        const mapped = resolveSshHostAlias(host, options.sshConfigText)
        if (mapped) {
            host = mapped
        }
    }

    // Recognize common forge SSH aliases and SSH-over-443 endpoints (`ssh.github.com`, `altssh.gitlab.com`, `github-ykz`, etc.).
    if (
        host === 'github.com'
        || host === 'ssh.github.com'
        || /^github(?:[._-].*)?$/i.test(host)
        || /^github\.com[._-]/i.test(host)
    ) {
        return 'github.com'
    }
    if (
        host === 'gitlab.com'
        || host === 'altssh.gitlab.com'
        || /^gitlab(?:[._-].*)?$/i.test(host)
        || /^gitlab\.com[._-]/i.test(host)
    ) {
        return 'gitlab.com'
    }
    if (host === 'gitee.com' || /^gitee(?:[._-].*)?$/i.test(host) || /^gitee\.com[._-]/i.test(host)) {
        return 'gitee.com'
    }

    // Unresolved dotless SSH alias (e.g. `git@custom-alias:owner/repo.git`):
    // prefer a real host observed in historical PRs, otherwise default to github.com.
    if (options.isSsh && !host.includes('.')) {
        const fallback = options.fallbackHost?.trim().toLowerCase()
        if (fallback && fallback.includes('.')) {
            return fallback
        }
        return 'github.com'
    }

    return host
}

function buildNormalizedDiscoveredRepo(
    host: string,
    rawSegments: readonly string[]
): NormalizedDiscoveredRepo | null {
    const cleanHost = host.trim().toLowerCase()
    if (!cleanHost) return null

    const segments = rawSegments
        .map((seg, idx) => (idx === rawSegments.length - 1 ? seg.trim().replace(/\.git$/i, '') : seg.trim()))
        .filter(Boolean)
    if (segments.length < 2) return null

    for (const seg of segments) {
        if (!VALID_REPO_SEGMENT.test(seg) || seg === '.' || seg === '..') {
            return null
        }
    }

    const repo = segments[segments.length - 1]
    const owner = segments.slice(0, -1).join('/')
    const repoUrl = `https://${cleanHost}/${owner}/${repo}`
    const displaySlug = cleanHost === 'github.com'
        ? `${owner}/${repo}`
        : `${cleanHost}/${owner}/${repo}`
    return { repoUrl, host: cleanHost, owner, repo, displaySlug }
}

/**
 * Normalize a git remote URL (HTTPS, SSH, SCP-style, or SSH alias) into a
 * canonical HTTPS repository URL and display slug.
 */
export function normalizeDiscoveredRemoteUrl(
    raw: string,
    options: { sshConfigText?: string | null; fallbackHost?: string | null } = {}
): NormalizedDiscoveredRepo | null {
    const trimmed = raw.trim().replace(/\/+$/, '')
    if (!trimmed) return null
    if (
        trimmed.startsWith('/')
        || trimmed.startsWith('~')
        || trimmed.startsWith('.')
        || /^file:\/\//i.test(trimmed)
    ) {
        return null
    }

    // SCP-like SSH remote: git@github.com:owner/repo.git or git@custom-alias:owner/repo.git
    const scpMatch = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)([^\s]+)$/.exec(trimmed)
    if (scpMatch && !/^[a-z]+:\/\//i.test(trimmed)) {
        const host = normalizeForgeHost(scpMatch[1], {
            isSsh: true,
            sshConfigText: options.sshConfigText,
            fallbackHost: options.fallbackHost
        })
        const segments = scpMatch[2].replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
        return buildNormalizedDiscoveredRepo(host, segments)
    }

    try {
        const parsed = new URL(trimmed)
        const protocol = parsed.protocol.toLowerCase()
        if (protocol !== 'https:' && protocol !== 'http:' && protocol !== 'ssh:' && protocol !== 'git:') {
            return null
        }
        const isSsh = protocol === 'ssh:'
        const host = normalizeForgeHost(parsed.hostname, {
            isSsh,
            sshConfigText: options.sshConfigText,
            fallbackHost: options.fallbackHost
        })
        const segments = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
        return buildNormalizedDiscoveredRepo(host, segments)
    } catch {
        return null
    }
}

/**
 * Derive repository URL + slug from a GitHub / GitLab / Gitee pull/merge request URL.
 */
export function extractRepoFromPullRequestUrl(url: string): NormalizedDiscoveredRepo | null {
    const trimmed = url.trim()
    if (!trimmed) return null
    try {
        const parsed = new URL(trimmed)
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
        const host = parsed.hostname.toLowerCase()
        if (!host) return null
        const segments = parsed.pathname.split('/').filter(Boolean)

        // GitLab: /<group>[/<subgroup>...]/<repo>/-/merge_requests/<n>
        const dashMrIndex = segments.findIndex((seg, idx) => seg === '-' && segments[idx + 1] === 'merge_requests')
        if (dashMrIndex >= 2) {
            return buildNormalizedDiscoveredRepo(host, segments.slice(0, dashMrIndex))
        }

        // GitHub / GHE: /<owner>/<repo>/pull/<n>
        const pullIndex = segments.indexOf('pull')
        if (pullIndex >= 2) {
            return buildNormalizedDiscoveredRepo(host, segments.slice(0, pullIndex))
        }

        // Gitee: /<owner>/<repo>/pulls/<n>
        const pullsIndex = segments.indexOf('pulls')
        if (pullsIndex >= 2) {
            return buildNormalizedDiscoveredRepo(host, segments.slice(0, pullsIndex))
        }

        // GitLab shorthand without /-/: /<group>/<repo>/merge_requests/<n>
        const mrIndex = segments.indexOf('merge_requests')
        if (mrIndex >= 2) {
            return buildNormalizedDiscoveredRepo(host, segments.slice(0, mrIndex))
        }

        return null
    } catch {
        return null
    }
}

/**
 * Pure INI parser for `.git/config`: extracts `[remote "origin"] url = ...`,
 * falling back to the first other `[remote "..."]` section with a `url` if `origin` is absent.
 */
export function extractOriginUrlFromGitConfig(configText: string): string | null {
    let currentRemote: string | null = null
    let originUrl: string | null = null
    let firstOtherUrl: string | null = null

    for (const rawLine of configText.split(/\r?\n/)) {
        const trimmed = rawLine.trim()
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue

        if (trimmed.startsWith('[')) {
            const remoteHeader = /^\[\s*remote\s+"([^"]+)"\s*\]/i.exec(trimmed)
            currentRemote = remoteHeader ? remoteHeader[1] : null
            continue
        }

        if (!currentRemote) continue

        const kv = /^url\s*=\s*(.+)$/i.exec(trimmed)
        if (!kv) continue

        let val = kv[1].trim()
        if (val.startsWith('"')) {
            const endQuote = val.indexOf('"', 1)
            val = endQuote > 0 ? val.slice(1, endQuote) : val.slice(1)
        } else {
            val = val.replace(/\s+[#;].*$/, '').trim()
        }
        if (!val) continue

        if (currentRemote === 'origin') {
            if (!originUrl) originUrl = val
        } else if (!firstOtherUrl) {
            firstOtherUrl = val
        }
    }

    return originUrl ?? firstOtherUrl
}

type LocalGitKind = 'directory' | 'file'

async function isLocalDir(path: string): Promise<boolean> {
    try {
        return (await fsp.stat(path)).isDirectory()
    } catch {
        return false
    }
}

async function detectLocalGitKind(dir: string): Promise<LocalGitKind | null> {
    try {
        const st = await fsp.stat(join(dir, '.git'))
        if (st.isDirectory()) return 'directory'
        if (st.isFile()) return 'file'
        return null
    } catch {
        return null
    }
}

export async function isLocalGitRepo(dir: string): Promise<boolean> {
    return (await detectLocalGitKind(dir)) !== null
}

async function readLocalGitRemoteUrlWithKind(
    dir: string,
    knownKind?: LocalGitKind | null
): Promise<string | null> {
    const dotGitPath = join(dir, '.git')
    const kind = knownKind === undefined ? await detectLocalGitKind(dir) : knownKind
    if (!kind) return null

    const configCandidates: string[] = []
    if (kind === 'directory') {
        configCandidates.push(join(dotGitPath, 'config'))
    } else {
        let dotGitContent: string
        try {
            dotGitContent = await fsp.readFile(dotGitPath, 'utf8')
        } catch {
            return null
        }
        const match = /^gitdir:\s*(.+)$/im.exec(dotGitContent)
        if (!match) return null
        const gitDir = resolve(dir, match[1].trim())
        configCandidates.push(join(gitDir, 'config'))

        // Git worktrees store shared remotes in `<commondir>/config`.
        try {
            const commonDirRaw = (await fsp.readFile(join(gitDir, 'commondir'), 'utf8')).trim()
            if (commonDirRaw) {
                configCandidates.push(join(resolve(gitDir, commonDirRaw), 'config'))
            }
        } catch {
            // Fallback for worktrees without an explicit commondir file.
            if (basename(resolve(gitDir, '..')) === 'worktrees') {
                configCandidates.push(join(resolve(gitDir, '..', '..'), 'config'))
            }
        }
    }

    for (const configPath of configCandidates) {
        try {
            const text = await fsp.readFile(configPath, 'utf8')
            const url = extractOriginUrlFromGitConfig(text)
            if (url) return url
        } catch {
            // Try next candidate
        }
    }
    return null
}

/**
 * Read-only lookup of a local git repository's remote URL from `<dir>/.git/config`
 * or a git worktree / submodule `.git` pointer file.
 */
export async function readLocalGitRemoteUrl(dir: string): Promise<string | null> {
    return readLocalGitRemoteUrlWithKind(dir)
}

function extractTaskPrUrl(pullRequest: unknown): string | null {
    if (!pullRequest || typeof pullRequest !== 'object') return null
    const url = (pullRequest as { url?: unknown }).url
    return typeof url === 'string' && url.trim() ? url.trim() : null
}

async function listMachineDirectoryWithTimeout(
    engine: Pick<SyncEngine, 'listMachineDirectory'>,
    machineId: string,
    path: string,
    timeoutMs: number
) {
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
        return await Promise.race([
            engine.listMachineDirectory(machineId, path, true),
            new Promise<null>((resolvePromise) => {
                timer = setTimeout(() => resolvePromise(null), timeoutMs)
            })
        ])
    } catch {
        return null
    } finally {
        if (timer) clearTimeout(timer)
    }
}

/**
 * Resolve a single workdir's canonical remote URL + display slug (read-only).
 * Used when `POST /api/triggers` omits `repoUrl`.
 */
export async function resolveRepoFromWorkdir(
    options: ResolveRepoFromWorkdirOptions
): Promise<NormalizedDiscoveredRepo | null> {
    const normalizedRoots = Array.from(
        new Set(options.userPaths.map((p) => normalizeWorkspacePath(p)).filter(Boolean))
    )
    const workdir = normalizeWorkspacePath(options.workdir)
    if (!workdir || normalizedRoots.length === 0 || !isOwnedByWorkspaceUser([workdir], normalizedRoots)) {
        return null
    }

    let prRepo: NormalizedDiscoveredRepo | null = null
    let prUpdatedAt = -1
    for (const task of options.tasks ?? []) {
        if (normalizeWorkspacePath(task.workdir) !== workdir) continue
        const prUrl = extractTaskPrUrl(task.pullRequest)
        if (!prUrl) continue
        const parsed = extractRepoFromPullRequestUrl(prUrl)
        if (parsed && task.updatedAt >= prUpdatedAt) {
            prRepo = parsed
            prUpdatedAt = task.updatedAt
        }
    }

    if (!options.disableLocalFs) {
        const rawRemote = await readLocalGitRemoteUrl(workdir)
        if (rawRemote) {
            const sshConfigText = options.sshConfigText === undefined
                ? await readDefaultSshConfig()
                : options.sshConfigText
            const normalized = normalizeDiscoveredRemoteUrl(rawRemote, {
                sshConfigText,
                fallbackHost: prRepo?.host ?? null
            })
            if (normalized) return normalized
        }
    }

    return prRepo
}

type TaskMetaRecord = {
    lastActiveAt: number
    machineId: string | null
    machineUpdatedAt: number
    hasWorktreeTask: boolean
    prRepo: NormalizedDiscoveredRepo | null
    prUpdatedAt: number
}

type CandidateRecord = {
    workdir: string
    name: string
    machineId: string | null
    lastActiveAt: number
    prRepo: NormalizedDiscoveredRepo | null
}

async function scanLocalWorkspaceRoots(options: {
    normalizedRoots: readonly string[]
    localReadableRoots: Set<string>
    localGitKind: Map<string, LocalGitKind | null>
    registerCandidate: (workdir: string, machineId?: string | null) => void
}): Promise<void> {
    const { normalizedRoots, localReadableRoots, localGitKind, registerCandidate } = options
    for (const root of normalizedRoots) {
        if (!(await isLocalDir(root))) continue
        localReadableRoots.add(root)

        const rootGitKind = await detectLocalGitKind(root)
        localGitKind.set(root, rootGitKind)
        if (rootGitKind) {
            registerCandidate(root)
            continue
        }

        let entries: Dirent[]
        try {
            entries = await fsp.readdir(root, { withFileTypes: true })
        } catch {
            continue
        }

        const candidateDirs: string[] = []
        for (const entry of entries) {
            if (candidateDirs.length >= MAX_LOCAL_CHILDREN_PER_ROOT) break
            const name = typeof entry.name === 'string' ? entry.name : String(entry.name)
            if (shouldSkipDiscoveryDirName(name)) continue

            const childPath = normalizeWorkspacePath(join(root, name))
            if (!isOwnedByWorkspaceUser([childPath], normalizedRoots)) continue

            if (entry.isDirectory() || (entry.isSymbolicLink() && (await isLocalDir(childPath)))) {
                candidateDirs.push(childPath)
            }
        }

        const probed = await mapWithConcurrency(
            candidateDirs,
            LOCAL_FS_CONCURRENCY,
            async (childPath) => ({ childPath, gitKind: await detectLocalGitKind(childPath) })
        )
        for (const item of probed) {
            localGitKind.set(item.childPath, item.gitKind)
            if (item.gitKind) {
                registerCandidate(item.childPath)
            }
        }
    }
}

async function registerTaskCandidates(options: {
    taskIndex: ReadonlyMap<string, TaskMetaRecord>
    candidates: ReadonlyMap<string, CandidateRecord>
    localGitKind: Map<string, LocalGitKind | null>
    disableLocalFs: boolean
    registerCandidate: (workdir: string, machineId?: string | null) => void
}): Promise<void> {
    const { taskIndex, candidates, localGitKind, disableLocalFs, registerCandidate } = options
    const pendingLocalChecks: Array<{ dir: string; meta: TaskMetaRecord }> = []

    for (const [dir, meta] of taskIndex.entries()) {
        if (candidates.has(dir)) continue
        if (meta.prRepo) {
            registerCandidate(dir, meta.machineId)
            continue
        }
        if (disableLocalFs) {
            if (meta.hasWorktreeTask) {
                registerCandidate(dir, meta.machineId)
            }
            continue
        }
        pendingLocalChecks.push({ dir, meta })
    }

    const checked = await mapWithConcurrency(
        pendingLocalChecks,
        LOCAL_FS_CONCURRENCY,
        async ({ dir, meta }) => {
            const existsLocally = await isLocalDir(dir)
            if (existsLocally) {
                const gitKind = await detectLocalGitKind(dir)
                return { dir, meta, gitKind, register: gitKind !== null }
            }
            return { dir, meta, gitKind: null as LocalGitKind | null, register: meta.hasWorktreeTask }
        }
    )

    for (const item of checked) {
        localGitKind.set(item.dir, item.gitKind)
        if (item.register) {
            registerCandidate(item.dir, item.meta.machineId)
        }
    }
}

async function resolveDiscoveredCandidates(options: {
    candidates: readonly CandidateRecord[]
    localGitKind: ReadonlyMap<string, LocalGitKind | null>
    disableLocalFs: boolean
    sshConfigText: string | null | undefined
}): Promise<Array<DiscoveredWorkspaceRepo & { _lastActiveAt: number }>> {
    const { candidates, localGitKind, disableLocalFs } = options
    const sshConfigText = !disableLocalFs && candidates.length > 0 && options.sshConfigText === undefined
        ? await readDefaultSshConfig()
        : options.sshConfigText

    return mapWithConcurrency(candidates, LOCAL_FS_CONCURRENCY, async (record) => {
        let normalizedRepo: NormalizedDiscoveredRepo | null = null
        if (!disableLocalFs) {
            const knownKind = localGitKind.has(record.workdir)
                ? localGitKind.get(record.workdir)
                : undefined
            const rawRemote = await readLocalGitRemoteUrlWithKind(record.workdir, knownKind)
            if (rawRemote) {
                normalizedRepo = normalizeDiscoveredRemoteUrl(rawRemote, {
                    sshConfigText,
                    fallbackHost: record.prRepo?.host ?? null
                })
            }
        }
        if (!normalizedRepo && record.prRepo) {
            normalizedRepo = record.prRepo
        }

        return {
            workdir: record.workdir,
            name: record.name,
            repoUrl: normalizedRepo?.repoUrl ?? null,
            displaySlug: normalizedRepo?.displaySlug ?? null,
            machineId: record.machineId,
            _lastActiveAt: record.lastActiveAt
        }
    })
}

/**
 * Discover Git repositories inside a workspace user's authorized paths (`user.paths`):
 * 1. Scans local `user.paths` (both root itself and 1st-level subdirectories, skipping hidden dirs, `node_modules`, `*-worktrees`);
 * 2. Incorporates historical tasks' `workdir` & `pullRequest.url` (strictly owned by `user.paths`);
 * 3. Probes online machines via `syncEngine.listMachineDirectory` for roots not readable locally;
 * 4. Resolves remote URLs read-only from `.git/config` (and worktree `.git` files) with PR-URL fallback.
 */
export async function discoverWorkspaceRepos(
    options: DiscoverWorkspaceReposOptions
): Promise<DiscoveredWorkspaceRepo[]> {
    const normalizedRoots = Array.from(
        new Set(options.userPaths.map((p) => normalizeWorkspacePath(p)).filter(Boolean))
    )
    if (normalizedRoots.length === 0) return []

    const taskIndex = new Map<string, TaskMetaRecord>()

    for (const task of options.tasks ?? []) {
        const dir = normalizeWorkspacePath(task.workdir)
        if (!dir || !isOwnedByWorkspaceUser([dir], normalizedRoots)) continue
        if (shouldSkipDiscoveryDirName(basename(dir))) continue

        let entry = taskIndex.get(dir)
        if (!entry) {
            entry = {
                lastActiveAt: 0,
                machineId: null,
                machineUpdatedAt: -1,
                hasWorktreeTask: false,
                prRepo: null,
                prUpdatedAt: -1
            }
            taskIndex.set(dir, entry)
        }
        if (task.updatedAt > entry.lastActiveAt) {
            entry.lastActiveAt = task.updatedAt
        }
        if (task.machineId && task.updatedAt >= entry.machineUpdatedAt) {
            entry.machineId = task.machineId
            entry.machineUpdatedAt = task.updatedAt
        }
        if (task.isolation === 'worktree') {
            entry.hasWorktreeTask = true
        }
        const prUrl = extractTaskPrUrl(task.pullRequest)
        if (prUrl) {
            const parsed = extractRepoFromPullRequestUrl(prUrl)
            if (parsed && task.updatedAt >= entry.prUpdatedAt) {
                entry.prRepo = parsed
                entry.prUpdatedAt = task.updatedAt
            }
        }
    }

    const candidates = new Map<string, CandidateRecord>()
    const registerCandidate = (workdir: string, machineId?: string | null) => {
        const normalized = normalizeWorkspacePath(workdir)
        if (!normalized || !isOwnedByWorkspaceUser([normalized], normalizedRoots)) return
        const taskMeta = taskIndex.get(normalized)
        const existing = candidates.get(normalized)
        if (existing) {
            if (!existing.machineId && machineId) {
                existing.machineId = machineId
            }
            return
        }
        candidates.set(normalized, {
            workdir: normalized,
            name: defaultGardenerName(normalized),
            machineId: taskMeta?.machineId ?? machineId ?? null,
            lastActiveAt: taskMeta?.lastActiveAt ?? 0,
            prRepo: taskMeta?.prRepo ?? null
        })
    }

    const localReadableRoots = new Set<string>()
    const localGitKind = new Map<string, LocalGitKind | null>()
    const disableLocalFs = Boolean(options.disableLocalFs)
    if (!disableLocalFs) {
        await scanLocalWorkspaceRoots({
            normalizedRoots,
            localReadableRoots,
            localGitKind,
            registerCandidate
        })
    }

    // Include historical task workdirs that are local git repos or remote worktree/PR repos.
    await registerTaskCandidates({
        taskIndex,
        candidates,
        localGitKind,
        disableLocalFs,
        registerCandidate
    })

    // Probe online machines for workspace roots that are not readable locally.
    const remoteRoots = normalizedRoots.filter((root) => !localReadableRoots.has(root))
    const syncEngine = options.syncEngine
    const namespace = options.namespace
    if (remoteRoots.length > 0 && syncEngine && namespace && typeof syncEngine.getOnlineMachinesByNamespace === 'function') {
        const onlineMachines = syncEngine.getOnlineMachinesByNamespace(namespace)
        const timeoutMs = options.remoteProbeTimeoutMs ?? DEFAULT_REMOTE_PROBE_TIMEOUT_MS
        if (onlineMachines.length > 0 && typeof syncEngine.listMachineDirectory === 'function') {
            await Promise.all(
                remoteRoots.map(async (root) => {
                    const eligibleMachines = onlineMachines.filter((machine) => {
                        const roots = machine.metadata?.workspaceRoots
                        if (!roots || roots.length === 0) return true
                        return isOwnedByWorkspaceUser([root], roots)
                    })
                    await Promise.all(
                        eligibleMachines.map(async (machine) => {
                            const res = await listMachineDirectoryWithTimeout(syncEngine, machine.id, root, timeoutMs)
                            if (!res?.success || !Array.isArray(res.entries)) return

                            const entries = res.entries as MachineDirectoryEntry[]
                            const rootHasGit = entries.some(
                                (entry) => entry.name === '.git' && (entry.type === 'directory' || entry.type === 'file')
                            )
                            if (rootHasGit) {
                                registerCandidate(root, machine.id)
                                return
                            }

                            const fallbackProbeDirs: string[] = []
                            for (const entry of entries) {
                                if (entry.type !== 'directory') continue
                                if (shouldSkipDiscoveryDirName(entry.name)) continue
                                const childPath = normalizeWorkspacePath(`${root}/${entry.name}`)
                                if (!isOwnedByWorkspaceUser([childPath], normalizedRoots)) continue

                                if (entry.isGitRepo === true) {
                                    registerCandidate(childPath, machine.id)
                                } else if (entry.isGitRepo === undefined && fallbackProbeDirs.length < MAX_REMOTE_CHILD_PROBES_PER_ROOT) {
                                    fallbackProbeDirs.push(childPath)
                                }
                            }

                            if (fallbackProbeDirs.length > 0) {
                                await Promise.all(
                                    fallbackProbeDirs.map(async (childPath) => {
                                        const childRes = await listMachineDirectoryWithTimeout(syncEngine, machine.id, childPath, timeoutMs)
                                        if (!childRes?.success || !Array.isArray(childRes.entries)) return
                                        const childHasGit = childRes.entries.some(
                                            (e) => e.name === '.git' && (e.type === 'directory' || e.type === 'file')
                                        )
                                        if (childHasGit) {
                                            registerCandidate(childPath, machine.id)
                                        }
                                    })
                                )
                            }
                        })
                    )
                })
            )
        }
    }

    const resolved = await resolveDiscoveredCandidates({
        candidates: Array.from(candidates.values()),
        localGitKind,
        disableLocalFs,
        sshConfigText: options.sshConfigText
    })

    resolved.sort((a, b) => {
        if (a._lastActiveAt !== b._lastActiveAt) {
            return b._lastActiveAt - a._lastActiveAt
        }
        const aHasRepo = a.repoUrl ? 1 : 0
        const bHasRepo = b.repoUrl ? 1 : 0
        if (aHasRepo !== bHasRepo) {
            return bHasRepo - aHasRepo
        }
        const byName = REPO_NAME_COLLATOR.compare(a.name, b.name)
        if (byName !== 0) return byName
        return a.workdir.localeCompare(b.workdir)
    })

    return resolved.map(({ _lastActiveAt: _ignored, ...repo }) => repo)
}
