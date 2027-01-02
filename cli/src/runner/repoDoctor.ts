import { type ChildProcess, spawn } from 'node:child_process'
import { access, lstat, readFile as fsReadFile, realpath as fsRealpath, stat, statfs } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { isMap, parseAllDocuments } from 'yaml'
import { resolveExecutable } from '@/agent/agentLaunchCommand'
import { parseGitdirPointer } from '@/utils/gitIndexLock'
import { type DugongWorktreeConfig, loadDugongConfig } from './worktreeSetup'

const PROBE_TIMEOUT_MS = 5_000
const KILL_ESCALATION_MS = 200
const MAX_CAPTURE_BYTES = 512 * 1024

const GIB = 1024 ** 3
const DISK_FAIL_BYTES = 1 * GIB
const DISK_WARN_BYTES = 5 * GIB

const DUGONG_YAML_FILENAME = 'dugong.yaml'
const WORKTREE_INCLUDE_FILENAME = '.worktreeinclude'
const MAX_CONFIG_FILE_BYTES = 256 * 1024
const MAX_CONFIG_FILE_UTF16_UNITS = 256 * 1024
const MAX_STRING_FIELD_BYTES = 64 * 1024
const MAX_STRING_FIELD_UTF16_UNITS = 64 * 1024
const MAX_SHARED_DIRECTORIES = 100
const MAX_YAML_ALIAS_COUNT = 100

type RepoDoctorCategory = 'workspace' | 'tools' | 'git' | 'setup' | 'agents' | 'disk'
type RepoDoctorStatus = 'pass' | 'warn' | 'fail'

type RepoDoctorCheck = {
    category: RepoDoctorCategory
    id: string
    status: RepoDoctorStatus
    message: string
    remediation?: string
}

type RepoDoctorSummary = {
    pass: number
    warn: number
    fail: number
}

export type RepoDoctorResult = {
    repoPath: string
    ok: boolean
    summary: RepoDoctorSummary
    checks: RepoDoctorCheck[]
}

type RepoDoctorCommandResult = {
    code: number | null
    stdout: string
    stderr: string
    timedOut: boolean
}

type RepoDoctorRunOptions = {
    cwd: string
    timeoutMs: number
    stdin?: string
    guardGitPrompts?: boolean
}

type FileStatInfo = {
    isFile: boolean
    isDirectory: boolean
    isSymbolicLink: boolean
    size: number
}

type RepoDoctorDeps = {
    platform: NodeJS.Platform
    probeTimeoutMs: number
    runCommand: (
        command: string,
        args: readonly string[],
        options: RepoDoctorRunOptions
    ) => Promise<RepoDoctorCommandResult>
    findCommands: (commands: readonly string[]) => Promise<Set<string>>
    readFile: (path: string) => Promise<string | null>
    exists: (path: string) => Promise<boolean>
    isDirectory: (path: string) => Promise<boolean>
    lstatPath: (path: string) => Promise<FileStatInfo | null>
    statPath: (path: string) => Promise<FileStatInfo | null>
    realpath: (path: string) => Promise<string | null>
    freeBytes: (path: string) => Promise<number | null>
    loadDugongConfig?: (directory: string) => Promise<DugongWorktreeConfig | null>
}

type ParsedRepoDoctorArgs =
    | { ok: true; repoPath: string; json: boolean }
    | { ok: false; error: string }

type ToolRequirement = {
    command: string
    fallbackCommands?: readonly string[]
    reason: string
    missingStatus: 'fail' | 'warn'
}

type GitCheckoutProbe =
    | { kind: 'checkout'; root: string }
    | { kind: 'not-repo' }
    | { kind: 'error'; detail: string }

type GitProbeOutcome = {
    checks: RepoDoctorCheck[]
    hasGitHubRemote: boolean
}

type IncludeLiteralEntry = {
    path: string
    dirOnly: boolean
}

type IncludePatternRule = {
    negated: boolean
    dirOnly: boolean
    regex: RegExp
}

type AgentSignInProbe = {
    id: string
    command: string
    args: readonly string[]
    signInCommand: string
}

const CATEGORY_ORDER: readonly RepoDoctorCategory[] = [
    'workspace',
    'tools',
    'git',
    'setup',
    'agents',
    'disk'
]

const TOOL_REMEDIATIONS: Readonly<Record<string, string>> = {
    git: 'Install git (e.g. brew install git or sudo apt-get install -y git).',
    bun: 'curl -fsSL https://bun.sh/install | bash',
    pnpm: 'corepack enable && corepack prepare pnpm@latest --activate',
    yarn: 'corepack enable && corepack prepare yarn@stable --activate',
    node: 'Install Node.js LTS (e.g. fnm install --lts or https://nodejs.org/).',
    cargo: 'curl --proto \'=https\' --tlsv1.2 -sSf https://sh.rustup.rs | sh',
    go: 'Install Go (e.g. brew install go or https://go.dev/dl/).',
    uv: 'curl -LsSf https://astral.sh/uv/install.sh | sh',
    python3: 'Install Python 3 (e.g. brew install python or sudo apt-get install -y python3).',
    python: 'Install Python 3 (e.g. winget install Python.Python.3.12 or https://www.python.org/).',
    gh: 'Install GitHub CLI (e.g. brew install gh or sudo apt-get install -y gh).'
}

// Exit-code-only probes: CLI status wording changes across versions.
const AGENT_SIGN_IN_PROBES: readonly AgentSignInProbe[] = [
    {
        id: 'claude',
        command: 'claude',
        args: ['auth', 'status'],
        signInCommand: 'claude auth login'
    },
    {
        id: 'codex',
        command: 'codex',
        args: ['login', 'status'],
        signInCommand: 'codex login --device-auth'
    }
]

const OTHER_SUPPORTED_AGENTS = ['agy', 'copilot', 'opencode', 'kimi', 'grok', 'pi'] as const
const ALL_SUPPORTED_AGENTS: readonly string[] = [
    ...AGENT_SIGN_IN_PROBES.map((probe) => probe.command),
    ...OTHER_SUPPORTED_AGENTS
]

function makeCheck(
    category: RepoDoctorCategory,
    id: string,
    status: RepoDoctorStatus,
    message: string,
    remediation?: string
): RepoDoctorCheck {
    return remediation ? { category, id, status, message, remediation } : { category, id, status, message }
}

function buildResult(repoPath: string, checks: RepoDoctorCheck[]): RepoDoctorResult {
    const summary: RepoDoctorSummary = { pass: 0, warn: 0, fail: 0 }
    for (const item of checks) {
        summary[item.status] += 1
    }
    return {
        repoPath,
        ok: summary.fail === 0,
        summary,
        checks
    }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false
    }
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
}

function isWithinRoot(candidatePath: string, rootPath: string): boolean {
    const rel = relative(rootPath, candidatePath)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function normalizeSafeRelativePath(rawPath: string): string | null {
    if (rawPath.includes('\0')) {
        return null
    }
    let normalized = rawPath.replace(/\\/g, '/').trim()
    if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
        return null
    }
    while (normalized.startsWith('./')) {
        normalized = normalized.slice(2)
    }
    if (normalized.endsWith('/')) {
        normalized = normalized.slice(0, -1)
    }
    if (!normalized) {
        return null
    }
    const segments = normalized.split('/')
    for (const seg of segments) {
        if (seg === '' || seg === '.' || seg === '..' || seg === '.git') {
            return null
        }
    }
    return segments.join('/')
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals, platform: NodeJS.Platform): void {
    const pid = child.pid
    if (!pid) {
        return
    }
    if (platform !== 'win32') {
        try {
            process.kill(-pid, signal)
            return
        } catch {
            // Fall back to direct child kill.
        }
    }
    try {
        child.kill(signal)
    } catch {
        // Ignore already-exited child.
    }
}

function defaultRunCommand(
    command: string,
    args: readonly string[],
    options: RepoDoctorRunOptions,
    platform: NodeJS.Platform
): Promise<RepoDoctorCommandResult> {
    return new Promise((resolvePromise) => {
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            ...(options.guardGitPrompts
                ? {
                    GIT_TERMINAL_PROMPT: '0',
                    GCM_INTERACTIVE: 'never',
                    GIT_ASKPASS: '',
                    SSH_ASKPASS: '',
                    SSH_ASKPASS_REQUIRE: 'never'
                }
                : {})
        }

        const child = spawn(command, [...args], {
            cwd: options.cwd,
            env,
            stdio: [options.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
            detached: platform !== 'win32'
        })

        const stdoutChunks: Buffer[] = []
        const stderrChunks: Buffer[] = []
        let stdoutBytes = 0
        let stderrBytes = 0
        let settled = false

        const finish = (result: RepoDoctorCommandResult) => {
            if (settled) {
                return
            }
            settled = true
            clearTimeout(timeoutHandle)
            resolvePromise(result)
        }

        const timeoutHandle = setTimeout(() => {
            killProcessTree(child, 'SIGTERM', platform)
            const escalate = setTimeout(() => {
                killProcessTree(child, 'SIGKILL', platform)
            }, KILL_ESCALATION_MS)
            escalate.unref()
            child.stdout?.destroy()
            child.stderr?.destroy()
            finish({
                code: null,
                stdout: Buffer.concat(stdoutChunks).toString('utf8'),
                stderr: Buffer.concat(stderrChunks).toString('utf8'),
                timedOut: true
            })
        }, options.timeoutMs)
        timeoutHandle.unref()

        child.stdout?.on('data', (chunk: Buffer) => {
            if (stdoutBytes < MAX_CAPTURE_BYTES) {
                const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - stdoutBytes)
                stdoutChunks.push(slice)
                stdoutBytes += slice.length
            }
        })
        child.stderr?.on('data', (chunk: Buffer) => {
            if (stderrBytes < MAX_CAPTURE_BYTES) {
                const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - stderrBytes)
                stderrChunks.push(slice)
                stderrBytes += slice.length
            }
        })
        child.on('error', (error) => {
            finish({
                code: null,
                stdout: Buffer.concat(stdoutChunks).toString('utf8'),
                stderr: error.message,
                timedOut: false
            })
        })
        child.on('close', (code) => {
            finish({
                code,
                stdout: Buffer.concat(stdoutChunks).toString('utf8'),
                stderr: Buffer.concat(stderrChunks).toString('utf8'),
                timedOut: false
            })
        })

        if (options.stdin !== undefined && child.stdin) {
            child.stdin.on('error', () => {
                // Ignore EPIPE when child exits before reading stdin.
            })
            child.stdin.end(options.stdin, 'utf8')
        }
    })
}

async function defaultStatInfo(targetPath: string, followSymlinks: boolean): Promise<FileStatInfo | null> {
    try {
        const info = followSymlinks ? await stat(targetPath) : await lstat(targetPath)
        return {
            isFile: info.isFile(),
            isDirectory: info.isDirectory(),
            isSymbolicLink: info.isSymbolicLink(),
            size: info.size
        }
    } catch {
        return null
    }
}

async function defaultFreeBytes(targetPath: string): Promise<number | null> {
    try {
        const stats = await statfs(targetPath)
        const blockSize = Number(stats.bsize)
        const availBlocks = Number(stats.bavail)
        if (!Number.isFinite(blockSize) || blockSize <= 0) {
            return null
        }
        if (!Number.isFinite(availBlocks) || availBlocks < 0) {
            return null
        }
        return Math.floor(availBlocks * blockSize)
    } catch {
        return null
    }
}

function createDefaultDeps(overrides?: Partial<RepoDoctorDeps>): RepoDoctorDeps {
    const platform = overrides?.platform ?? process.platform
    const hasCustomFs = Boolean(
        overrides?.readFile ||
        overrides?.exists ||
        overrides?.lstatPath ||
        overrides?.statPath ||
        overrides?.realpath
    )

    return {
        platform,
        probeTimeoutMs: overrides?.probeTimeoutMs ?? PROBE_TIMEOUT_MS,
        runCommand: overrides?.runCommand ?? ((command, args, options) => defaultRunCommand(command, args, options, platform)),
        findCommands: overrides?.findCommands ?? (async (commands) => {
            const found = new Set<string>()
            for (const command of commands) {
                if (resolveExecutable(command, { platform }) !== null) {
                    found.add(command)
                }
            }
            return found
        }),
        readFile: overrides?.readFile ?? (async (targetPath) => {
            try {
                return await fsReadFile(targetPath, 'utf8')
            } catch {
                return null
            }
        }),
        exists: overrides?.exists ?? (async (targetPath) => {
            try {
                await access(targetPath)
                return true
            } catch {
                return false
            }
        }),
        isDirectory: overrides?.isDirectory ?? (async (targetPath) => {
            const info = await defaultStatInfo(targetPath, true)
            return info?.isDirectory === true
        }),
        lstatPath: overrides?.lstatPath ?? ((targetPath) => defaultStatInfo(targetPath, false)),
        statPath: overrides?.statPath ?? ((targetPath) => defaultStatInfo(targetPath, true)),
        realpath: overrides?.realpath ?? (async (targetPath) => {
            try {
                return await fsRealpath(targetPath)
            } catch {
                return null
            }
        }),
        freeBytes: overrides?.freeBytes ?? defaultFreeBytes,
        loadDugongConfig: overrides?.loadDugongConfig ?? (hasCustomFs ? undefined : loadDugongConfig)
    }
}

async function runSafely(
    deps: RepoDoctorDeps,
    command: string,
    args: readonly string[],
    options: Omit<RepoDoctorRunOptions, 'timeoutMs'> & { timeoutMs?: number }
): Promise<RepoDoctorCommandResult> {
    const timeoutMs = options.timeoutMs ?? deps.probeTimeoutMs
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<RepoDoctorCommandResult>((resolvePromise) => {
        timer = setTimeout(() => {
            resolvePromise({
                code: null,
                stdout: '',
                stderr: `Command timed out after ${timeoutMs}ms`,
                timedOut: true
            })
        }, timeoutMs)
        timer.unref?.()
    })

    try {
        return await Promise.race([
            deps.runCommand(command, args, { ...options, timeoutMs }).catch((error: unknown): RepoDoctorCommandResult => ({
                code: null,
                stdout: '',
                stderr: error instanceof Error ? error.message : String(error),
                timedOut: false
            })),
            timeoutPromise
        ])
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer)
        }
    }
}

function runGitReadOnly(
    deps: RepoDoctorDeps,
    cwd: string,
    args: readonly string[],
    stdin?: string
): Promise<RepoDoctorCommandResult> {
    const fullArgs = args[0] === '--no-optional-locks' ? [...args] : ['--no-optional-locks', ...args]
    return runSafely(deps, 'git', fullArgs, { cwd, stdin, guardGitPrompts: true })
}

async function probeGitCheckout(targetPath: string, deps: RepoDoctorDeps): Promise<GitCheckoutProbe> {
    const result = await runGitReadOnly(deps, targetPath, ['rev-parse', '--show-toplevel'])
    if (result.code === 0 && !result.timedOut) {
        const root = result.stdout.trim()
        if (root) {
            return { kind: 'checkout', root: resolve(root) }
        }
        return { kind: 'not-repo' }
    }
    if (/not a git repository/i.test(result.stderr)) {
        return { kind: 'not-repo' }
    }
    const detail = result.timedOut
        ? `git rev-parse timed out after ${deps.probeTimeoutMs}ms`
        : (result.stderr.trim() || result.stdout.trim() || `exit code ${result.code ?? 'unknown'}`)
    return { kind: 'error', detail }
}

function parsePackageManagerField(rawPackageJson: string | null): 'bun' | 'pnpm' | 'yarn' | 'npm' | null {
    if (!rawPackageJson) {
        return null
    }
    try {
        const parsed: unknown = JSON.parse(rawPackageJson)
        if (!isPlainRecord(parsed) || typeof parsed.packageManager !== 'string') {
            return null
        }
        const value = parsed.packageManager.trim().toLowerCase()
        const match = /^(bun|pnpm|yarn|npm)(?:@|$)/.exec(value)
        return (match?.[1] as 'bun' | 'pnpm' | 'yarn' | 'npm' | undefined) ?? null
    } catch {
        return null
    }
}

async function inferManifestRequirements(root: string, deps: RepoDoctorDeps): Promise<{
    requirements: ToolRequirement[]
    hasGitHubDir: boolean
}> {
    const [
        packageJsonRaw,
        hasBunLock,
        hasBunLockb,
        hasPnpmLock,
        hasYarnLock,
        hasPackageLock,
        hasCargoToml,
        hasGoMod,
        hasUvLock,
        hasPyproject,
        hasRequirementsTxt,
        hasGitHubDir
    ] = await Promise.all([
        deps.readFile(join(root, 'package.json')),
        deps.exists(join(root, 'bun.lock')),
        deps.exists(join(root, 'bun.lockb')),
        deps.exists(join(root, 'pnpm-lock.yaml')),
        deps.exists(join(root, 'yarn.lock')),
        deps.exists(join(root, 'package-lock.json')),
        deps.exists(join(root, 'Cargo.toml')),
        deps.exists(join(root, 'go.mod')),
        deps.exists(join(root, 'uv.lock')),
        deps.exists(join(root, 'pyproject.toml')),
        deps.exists(join(root, 'requirements.txt')),
        deps.isDirectory(join(root, '.github'))
    ])

    const requirements: ToolRequirement[] = []
    const add = (req: ToolRequirement): void => {
        if (!requirements.some((existing) => existing.command === req.command)) {
            requirements.push(req)
        }
    }

    const declaredManager = parsePackageManagerField(packageJsonRaw)
    const hasPackageJson = packageJsonRaw !== null

    const usesBun = hasBunLock || hasBunLockb || declaredManager === 'bun'
    const usesPnpm = hasPnpmLock || declaredManager === 'pnpm'
    const usesYarn = hasYarnLock || declaredManager === 'yarn'

    if (usesBun) {
        const reason = hasBunLock ? 'bun.lock' : hasBunLockb ? 'bun.lockb' : 'package.json (packageManager)'
        add({ command: 'bun', reason, missingStatus: 'fail' })
    }
    if (usesPnpm) {
        const reason = hasPnpmLock ? 'pnpm-lock.yaml' : 'package.json (packageManager)'
        add({ command: 'pnpm', reason, missingStatus: 'fail' })
    }
    if (usesYarn) {
        const reason = hasYarnLock ? 'yarn.lock' : 'package.json (packageManager)'
        add({ command: 'yarn', reason, missingStatus: 'fail' })
    }

    const bunOnlyJs = usesBun && !usesPnpm && !usesYarn && !hasPackageLock && declaredManager !== 'npm'
    if (hasPackageLock) {
        add({ command: 'node', reason: 'package-lock.json', missingStatus: 'fail' })
    } else if ((hasPackageJson || usesPnpm || usesYarn) && !bunOnlyJs) {
        add({ command: 'node', reason: 'package.json', missingStatus: 'fail' })
    }

    if (hasCargoToml) {
        add({ command: 'cargo', reason: 'Cargo.toml', missingStatus: 'fail' })
    }
    if (hasGoMod) {
        add({ command: 'go', reason: 'go.mod', missingStatus: 'fail' })
    }
    if (hasUvLock) {
        add({ command: 'uv', reason: 'uv.lock', missingStatus: 'fail' })
    } else if (hasPyproject || hasRequirementsTxt) {
        const primary = deps.platform === 'win32' ? 'python' : 'python3'
        const fallback = primary === 'python3' ? ['python'] : ['python3']
        add({
            command: primary,
            fallbackCommands: fallback,
            reason: hasPyproject ? 'pyproject.toml' : 'requirements.txt',
            missingStatus: 'fail'
        })
    }

    return { requirements, hasGitHubDir }
}

async function buildToolChecks(
    hasGit: boolean,
    manifest: { requirements: ToolRequirement[]; hasGitHubDir: boolean },
    hasGitHubRemote: boolean,
    deps: RepoDoctorDeps
): Promise<RepoDoctorCheck[]> {
    const requirements: ToolRequirement[] = [...manifest.requirements]
    if (manifest.hasGitHubDir || hasGitHubRemote) {
        requirements.push({
            command: 'gh',
            reason: manifest.hasGitHubDir ? '.github/' : 'GitHub remote',
            missingStatus: 'warn'
        })
    }

    const probeCommands = new Set<string>()
    for (const req of requirements) {
        probeCommands.add(req.command)
        for (const fallback of req.fallbackCommands ?? []) {
            probeCommands.add(fallback)
        }
    }

    const found = probeCommands.size > 0
        ? await deps.findCommands([...probeCommands])
        : new Set<string>()

    const checks: RepoDoctorCheck[] = [
        hasGit
            ? makeCheck('tools', 'tool.git', 'pass', 'git is available on PATH (required for repository and worktree operations).')
            : makeCheck('tools', 'tool.git', 'fail', 'git is not found on PATH.', TOOL_REMEDIATIONS.git)
    ]

    for (const req of requirements) {
        const matchedCommand = found.has(req.command)
            ? req.command
            : req.fallbackCommands?.find((candidate) => found.has(candidate))

        if (matchedCommand) {
            checks.push(
                makeCheck(
                    'tools',
                    `tool.${req.command}`,
                    'pass',
                    `${matchedCommand} is available on PATH (inferred from ${req.reason}).`
                )
            )
            continue
        }

        const remediation = TOOL_REMEDIATIONS[req.command] ?? `Install ${req.command} and ensure it is on PATH.`
        checks.push(
            makeCheck(
                'tools',
                `tool.${req.command}`,
                req.missingStatus,
                `${req.command} is not found on PATH (inferred from ${req.reason}).`,
                remediation
            )
        )
    }

    return checks
}

function parseGitRemotes(stdout: string): { names: string[]; hasGitHubRemote: boolean } {
    const names = new Set<string>()
    let hasGitHubRemote = false
    for (const rawLine of stdout.split(/\r?\n/)) {
        const trimmed = rawLine.trim()
        if (!trimmed) {
            continue
        }
        const match = /^(\S+)\s+(\S+)/.exec(trimmed)
        if (!match) {
            continue
        }
        names.add(match[1])
        if (/(?:^|[@/])github\.com[:/]/i.test(match[2])) {
            hasGitHubRemote = true
        }
    }
    return { names: [...names], hasGitHubRemote }
}

async function resolveRepoIndexLockPath(root: string, deps: RepoDoctorDeps): Promise<string> {
    const dotGitPath = join(root, '.git')
    const dotGitStat = await deps.lstatPath(dotGitPath)
    if (dotGitStat?.isFile) {
        const content = await deps.readFile(dotGitPath)
        const pointer = content ? parseGitdirPointer(content) : null
        if (pointer) {
            return join(resolve(root, pointer), 'index.lock')
        }
    }
    return join(dotGitPath, 'index.lock')
}

async function checkGitHealth(
    checkout: GitCheckoutProbe,
    targetPath: string,
    deps: RepoDoctorDeps
): Promise<GitProbeOutcome> {
    if (checkout.kind === 'not-repo') {
        return {
            checks: [
                makeCheck(
                    'git',
                    'git.repo',
                    'fail',
                    `Target directory is not a Git repository: ${targetPath}`,
                    `git -C "${targetPath}" init`
                )
            ],
            hasGitHubRemote: false
        }
    }

    if (checkout.kind === 'error') {
        const isDubious = /dubious ownership/i.test(checkout.detail)
        const remediation = isDubious
            ? `git config --global --add safe.directory "${targetPath}"`
            : `git --no-optional-locks -C "${targetPath}" status`
        return {
            checks: [
                makeCheck('git', 'git.repo', 'fail', `Git cannot read repository: ${checkout.detail}`, remediation)
            ],
            hasGitHubRemote: false
        }
    }

    const root = checkout.root
    const [lockPath, userNameRes, userEmailRes, remotesRes] = await Promise.all([
        resolveRepoIndexLockPath(root, deps),
        runGitReadOnly(deps, root, ['config', '--get', 'user.name']),
        runGitReadOnly(deps, root, ['config', '--get', 'user.email']),
        runGitReadOnly(deps, root, ['remote', '-v'])
    ])

    const lockExists = (await deps.lstatPath(lockPath)) !== null || (await deps.exists(lockPath))
    const checks: RepoDoctorCheck[] = [
        makeCheck('git', 'git.repo', 'pass', `Valid Git repository root: ${root}`)
    ]

    if (lockExists) {
        checks.push(
            makeCheck(
                'git',
                'git.indexLock',
                'warn',
                `Stale or active Git index lock detected at ${lockPath} (dugong never auto-deletes lock files).`,
                `Verify no git process is running (pgrep -af git), then remove the lock manually: rm "${lockPath}"`
            )
        )
    } else {
        checks.push(makeCheck('git', 'git.indexLock', 'pass', 'No stale .git/index.lock found.'))
    }

    const userName = userNameRes.code === 0 ? userNameRes.stdout.trim() : ''
    const userEmail = userEmailRes.code === 0 ? userEmailRes.stdout.trim() : ''
    if (userName && userEmail) {
        checks.push(makeCheck('git', 'git.identity', 'pass', `Git author identity configured (${userName} <${userEmail}>).`))
    } else {
        const missing: string[] = []
        const fixCommands: string[] = []
        if (!userName) {
            missing.push('user.name')
            fixCommands.push('git config user.name "Your Name"')
        }
        if (!userEmail) {
            missing.push('user.email')
            fixCommands.push('git config user.email "you@example.com"')
        }
        checks.push(
            makeCheck(
                'git',
                'git.identity',
                'warn',
                `Missing Git config: ${missing.join(', ')}.`,
                fixCommands.join(' && ')
            )
        )
    }

    const remotes = remotesRes.code === 0
        ? parseGitRemotes(remotesRes.stdout)
        : { names: [], hasGitHubRemote: false }

    if (remotes.names.length > 0) {
        checks.push(makeCheck('git', 'git.remote', 'pass', `Git remote configured (${remotes.names.join(', ')}).`))
    } else {
        checks.push(
            makeCheck(
                'git',
                'git.remote',
                'warn',
                'No Git remote configured; pushing branches or opening PRs will fail.',
                'git remote add origin <repo-url>'
            )
        )
    }

    return { checks, hasGitHubRemote: remotes.hasGitHubRemote }
}

function validateStringField(value: unknown, fieldName: string, warnings: string[]): string | undefined {
    if (value === undefined) {
        return undefined
    }
    if (typeof value !== 'string') {
        warnings.push(`${fieldName} must be a string`)
        return undefined
    }
    if (value.length > MAX_STRING_FIELD_UTF16_UNITS || Buffer.byteLength(value, 'utf8') > MAX_STRING_FIELD_BYTES) {
        warnings.push(`${fieldName} exceeds 64 KiB limit`)
        return undefined
    }
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
}

function validateSharedDirectoriesField(rawList: unknown, warnings: string[]): string[] {
    if (rawList === undefined) {
        return []
    }
    if (!Array.isArray(rawList)) {
        warnings.push('worktree.sharedDirectories must be an array')
        return []
    }
    if (rawList.length > MAX_SHARED_DIRECTORIES) {
        warnings.push(`worktree.sharedDirectories has ${rawList.length} entries (only first ${MAX_SHARED_DIRECTORIES} are used)`)
    }
    const capped = rawList.slice(0, MAX_SHARED_DIRECTORIES)
    const seen = new Set<string>()
    const normalized: string[] = []
    for (let index = 0; index < capped.length; index += 1) {
        const entry = validateStringField(capped[index], `worktree.sharedDirectories[${index}]`, warnings)
        if (!entry) {
            continue
        }
        const safePath = normalizeSafeRelativePath(entry)
        if (!safePath) {
            warnings.push(`worktree.sharedDirectories[${index}] ("${entry}") is not a safe repo-relative path`)
            continue
        }
        if (!seen.has(safePath)) {
            seen.add(safePath)
            normalized.push(safePath)
        }
    }
    return normalized
}

type DugongYamlValidation = {
    check: RepoDoctorCheck
    sharedDirectories: string[]
}

function validateDugongYamlFields(raw: Record<string, unknown>): {
    warnings: string[]
    sharedDirectories: string[]
} {
    const warnings: string[] = []

    if (raw.scripts !== undefined) {
        if (!isPlainRecord(raw.scripts)) {
            warnings.push('scripts must be a YAML mapping')
        } else {
            validateStringField(raw.scripts.setup, 'scripts.setup', warnings)
            validateStringField(raw.scripts.archive, 'scripts.archive', warnings)
        }
    }

    if (raw.setupAgentStartupPolicy !== undefined) {
        const policy = validateStringField(raw.setupAgentStartupPolicy, 'setupAgentStartupPolicy', warnings)
        if (policy && policy !== 'start-immediately' && policy !== 'wait-for-setup') {
            warnings.push(`setupAgentStartupPolicy "${policy}" is invalid (expected "start-immediately" or "wait-for-setup")`)
        }
    }

    let sharedDirectories: string[] = []
    if (raw.worktree !== undefined) {
        if (!isPlainRecord(raw.worktree)) {
            warnings.push('worktree must be a YAML mapping')
        } else {
            sharedDirectories = validateSharedDirectoriesField(raw.worktree.sharedDirectories, warnings)
        }
    }

    return { warnings, sharedDirectories }
}

type BoundedConfigReadResult =
    | { kind: 'missing' }
    | { kind: 'ok'; content: string }
    | { kind: 'error'; check: RepoDoctorCheck }

async function readBoundedConfigFile(
    root: string,
    filename: string,
    checkId: string,
    deps: RepoDoctorDeps
): Promise<BoundedConfigReadResult> {
    const filePath = join(root, filename)
    const linkInfo = await deps.lstatPath(filePath)
    if (!linkInfo) {
        return { kind: 'missing' }
    }

    if (linkInfo.isSymbolicLink) {
        const [realRoot, realTarget] = await Promise.all([deps.realpath(root), deps.realpath(filePath)])
        if (!realRoot || !realTarget || !isWithinRoot(realTarget, realRoot)) {
            return {
                kind: 'error',
                check: makeCheck(
                    'setup',
                    checkId,
                    'fail',
                    `${filename} symlink points outside the repository root and will be rejected.`,
                    `Replace ${filename} with a regular file inside the repository root.`
                )
            }
        }
    }

    const fileInfo = linkInfo.isSymbolicLink ? await deps.statPath(filePath) : linkInfo
    if (!fileInfo || !fileInfo.isFile) {
        return {
            kind: 'error',
            check: makeCheck(
                'setup',
                checkId,
                'fail',
                `${filename} is not a regular file.`,
                `Ensure ${filename} is a regular UTF-8 file.`
            )
        }
    }

    if (fileInfo.size > MAX_CONFIG_FILE_BYTES) {
        return {
            kind: 'error',
            check: makeCheck(
                'setup',
                checkId,
                'fail',
                `${filename} exceeds the 256 KiB limit (${fileInfo.size} bytes) and will be rejected.`,
                `Shrink ${filename} below 256 KiB.`
            )
        }
    }

    const content = await deps.readFile(filePath)
    if (content === null) {
        return {
            kind: 'error',
            check: makeCheck(
                'setup',
                checkId,
                'fail',
                `Unable to read ${filename}.`,
                `Check read permissions on ${filename}.`
            )
        }
    }

    if (content.length > MAX_CONFIG_FILE_UTF16_UNITS || Buffer.byteLength(content, 'utf8') > MAX_CONFIG_FILE_BYTES) {
        return {
            kind: 'error',
            check: makeCheck(
                'setup',
                checkId,
                'fail',
                `${filename} exceeds the 256 KiB content limit and will be rejected.`,
                `Shrink ${filename} below 256 KiB.`
            )
        }
    }

    return { kind: 'ok', content }
}

type ParsedDugongYamlOutcome =
    | { kind: 'empty'; message: string }
    | { kind: 'error'; check: RepoDoctorCheck }
    | { kind: 'parsed'; warnings: string[]; sharedDirectories: string[] }

function parseAndValidateDugongYaml(content: string): ParsedDugongYamlOutcome {
    const docs = parseAllDocuments(content, { uniqueKeys: true, logLevel: 'silent' })
    if (docs.length === 0) {
        return { kind: 'empty', message: `${DUGONG_YAML_FILENAME} is empty.` }
    }
    if (docs.length > 1) {
        return {
            kind: 'error',
            check: makeCheck(
                'setup',
                'setup.config',
                'fail',
                `Invalid ${DUGONG_YAML_FILENAME}: multiple YAML documents are not allowed.`,
                `Keep only a single YAML mapping document in ${DUGONG_YAML_FILENAME}.`
            )
        }
    }

    const doc = docs[0]
    if (doc.errors.length > 0) {
        const firstError = doc.errors[0].message.split(/\r?\n/)[0]
        return {
            kind: 'error',
            check: makeCheck(
                'setup',
                'setup.config',
                'fail',
                `Invalid ${DUGONG_YAML_FILENAME}: ${firstError}`,
                `Fix YAML syntax and remove any duplicate keys in ${DUGONG_YAML_FILENAME}.`
            )
        }
    }
    if (doc.contents === null) {
        return {
            kind: 'empty',
            message: `${DUGONG_YAML_FILENAME} has no active keys (empty or comments only).`
        }
    }
    if (!isMap(doc.contents)) {
        return {
            kind: 'error',
            check: makeCheck(
                'setup',
                'setup.config',
                'fail',
                `Invalid ${DUGONG_YAML_FILENAME}: root document must be a YAML mapping.`,
                `Use a top-level YAML mapping (key: value) in ${DUGONG_YAML_FILENAME}.`
            )
        }
    }

    let raw: unknown
    try {
        raw = doc.toJS({ maxAliasCount: MAX_YAML_ALIAS_COUNT })
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
            kind: 'error',
            check: makeCheck(
                'setup',
                'setup.config',
                'fail',
                `Invalid ${DUGONG_YAML_FILENAME}: ${message}`,
                `Reduce YAML alias expansions in ${DUGONG_YAML_FILENAME} (limit: ${MAX_YAML_ALIAS_COUNT}).`
            )
        }
    }

    if (!isPlainRecord(raw)) {
        return {
            kind: 'error',
            check: makeCheck(
                'setup',
                'setup.config',
                'fail',
                `Invalid ${DUGONG_YAML_FILENAME}: root document must resolve to a plain object.`,
                `Use a standard YAML mapping at the root of ${DUGONG_YAML_FILENAME}.`
            )
        }
    }

    const { warnings, sharedDirectories } = validateDugongYamlFields(raw)
    return { kind: 'parsed', warnings, sharedDirectories }
}

async function checkDugongYaml(root: string, deps: RepoDoctorDeps): Promise<DugongYamlValidation> {
    const readOutcome = await readBoundedConfigFile(root, DUGONG_YAML_FILENAME, 'setup.config', deps)
    if (readOutcome.kind === 'missing') {
        return {
            check: makeCheck('setup', 'setup.config', 'pass', `No ${DUGONG_YAML_FILENAME} configured (default worktree behavior applies).`),
            sharedDirectories: []
        }
    }
    if (readOutcome.kind === 'error') {
        return { check: readOutcome.check, sharedDirectories: [] }
    }

    const parsed = parseAndValidateDugongYaml(readOutcome.content)
    if (parsed.kind === 'empty') {
        return {
            check: makeCheck('setup', 'setup.config', 'pass', parsed.message),
            sharedDirectories: []
        }
    }
    if (parsed.kind === 'error') {
        return { check: parsed.check, sharedDirectories: [] }
    }

    let resolvedSharedDirs = parsed.sharedDirectories
    if (deps.loadDugongConfig) {
        const loaded = await deps.loadDugongConfig(root)
        if (loaded === null) {
            return {
                check: makeCheck(
                    'setup',
                    'setup.config',
                    'fail',
                    `${DUGONG_YAML_FILENAME} was rejected by the worktree setup loader.`,
                    `Verify ${DUGONG_YAML_FILENAME} is a valid regular YAML file under 256 KiB inside the repo.`
                ),
                sharedDirectories: []
            }
        }
        resolvedSharedDirs = loaded.worktree?.sharedDirectories ?? []
    }

    if (parsed.warnings.length > 0) {
        return {
            check: makeCheck(
                'setup',
                'setup.config',
                'warn',
                `${DUGONG_YAML_FILENAME} contains ignored/invalid fields: ${parsed.warnings.join('; ')}.`,
                `Fix or remove the invalid fields in ${DUGONG_YAML_FILENAME}.`
            ),
            sharedDirectories: resolvedSharedDirs
        }
    }

    return {
        check: makeCheck('setup', 'setup.config', 'pass', `${DUGONG_YAML_FILENAME} is valid.`),
        sharedDirectories: resolvedSharedDirs
    }
}

async function filterGitIgnored(
    root: string,
    relPaths: readonly string[],
    deps: RepoDoctorDeps
): Promise<Set<string>> {
    if (relPaths.length === 0) {
        return new Set()
    }
    const result = await runGitReadOnly(deps, root, ['check-ignore', '-z', '--stdin'], `${relPaths.join('\0')}\0`)
    if (result.code !== 0 || result.timedOut) {
        return new Set()
    }
    const ignored = new Set<string>()
    for (const entry of result.stdout.split('\0')) {
        if (entry.length > 0) {
            ignored.add(entry)
        }
    }
    return ignored
}

async function checkSharedDirectories(
    root: string,
    sharedDirectories: readonly string[],
    isGitRepo: boolean,
    deps: RepoDoctorDeps
): Promise<RepoDoctorCheck | null> {
    if (sharedDirectories.length === 0) {
        return null
    }

    const realRoot = await deps.realpath(root)
    const missing: string[] = []
    const notDirs: string[] = []
    const escaping: string[] = []
    const existingDirs: string[] = []

    const stats = await Promise.all(
        sharedDirectories.map(async (relPath) => {
            const absPath = join(root, relPath)
            const linkInfo = await deps.lstatPath(absPath)
            const realTarget = linkInfo ? await deps.realpath(absPath) : null
            const targetInfo = linkInfo?.isSymbolicLink ? await deps.statPath(absPath) : linkInfo
            return { relPath, linkInfo, realTarget, targetInfo }
        })
    )

    for (const item of stats) {
        if (!item.linkInfo) {
            missing.push(item.relPath)
            continue
        }
        if (realRoot && item.realTarget && !isWithinRoot(item.realTarget, realRoot)) {
            escaping.push(item.relPath)
            continue
        }
        if (!item.targetInfo?.isDirectory) {
            notDirs.push(item.relPath)
            continue
        }
        existingDirs.push(item.relPath)
    }

    const ignored = isGitRepo ? await filterGitIgnored(root, existingDirs, deps) : new Set(existingDirs)
    const unignored = isGitRepo ? existingDirs.filter((relPath) => !ignored.has(relPath)) : []

    const problems: string[] = []
    if (missing.length > 0) {
        problems.push(`missing: ${missing.join(', ')}`)
    }
    if (notDirs.length > 0) {
        problems.push(`not a directory: ${notDirs.join(', ')}`)
    }
    if (escaping.length > 0) {
        problems.push(`symlink escapes repo root: ${escaping.join(', ')}`)
    }
    if (unignored.length > 0) {
        problems.push(`not gitignored: ${unignored.join(', ')}`)
    }

    if (problems.length === 0) {
        return makeCheck(
            'setup',
            'setup.sharedDirectories',
            'pass',
            `All ${sharedDirectories.length} worktree.sharedDirectories exist and are gitignored.`
        )
    }

    const fixParts: string[] = []
    if (missing.length > 0) {
        fixParts.push(`mkdir -p ${missing.map((dir) => `"${dir}"`).join(' ')}`)
    }
    if (unignored.length > 0) {
        fixParts.push(`printf '%s\\n' ${unignored.map((dir) => `'${dir}/'`).join(' ')} >> .gitignore`)
    }
    const remediation = fixParts.length > 0
        ? fixParts.join(' && ')
        : `Fix worktree.sharedDirectories paths in ${DUGONG_YAML_FILENAME}.`

    return makeCheck(
        'setup',
        'setup.sharedDirectories',
        'warn',
        `worktree.sharedDirectories issues (${problems.join('; ')}).`,
        remediation
    )
}

function escapeRegexChar(ch: string): string {
    return /[\\^$.|+()[\]{}]/.test(ch) ? `\\${ch}` : ch
}

function compileGlobPattern(pattern: string, anchored: boolean): RegExp {
    let regexStr = anchored ? '^' : '^(?:.+/)?'
    let index = 0
    while (index < pattern.length) {
        const ch = pattern[index]
        if (ch === '*') {
            if (pattern[index + 1] === '*') {
                if (pattern[index + 2] === '/') {
                    regexStr += '(?:.+/)?'
                    index += 3
                    continue
                }
                regexStr += '.*'
                index += 2
                continue
            }
            regexStr += '[^/]*'
            index += 1
            continue
        }
        if (ch === '?') {
            regexStr += '[^/]'
            index += 1
            continue
        }
        if (ch === '[') {
            const closeIdx = pattern.indexOf(']', index + 1)
            if (closeIdx > index + 1 && !pattern.slice(index + 1, closeIdx).includes('/')) {
                let body = pattern.slice(index + 1, closeIdx)
                if (body.startsWith('!')) {
                    body = `^${body.slice(1)}`
                }
                regexStr += `[${body}]`
                index = closeIdx + 1
                continue
            }
            regexStr += '\\['
            index += 1
            continue
        }
        regexStr += escapeRegexChar(ch)
        index += 1
    }
    regexStr += '$'
    return new RegExp(regexStr)
}

function parseIncludePatternRule(rawLine: string): IncludePatternRule | null {
    if (rawLine.includes('\0')) {
        return null
    }
    let text = rawLine.replace(/\\/g, '/').trim()
    const negated = text.startsWith('!')
    if (negated) {
        text = text.slice(1)
    }
    if (!text || /^[a-zA-Z]:/.test(text)) {
        return null
    }
    let anchored = false
    if (text.startsWith('/')) {
        anchored = true
        text = text.slice(1)
    } else if (text.startsWith('./')) {
        anchored = true
        while (text.startsWith('./')) {
            text = text.slice(2)
        }
    }
    let dirOnly = false
    if (text.endsWith('/')) {
        dirOnly = true
        text = text.slice(0, -1)
    }
    if (!text) {
        return null
    }
    const segments = text.split('/')
    for (const seg of segments) {
        if (seg === '' || seg === '.' || seg === '..' || seg === '.git') {
            return null
        }
    }
    if (segments.length > 1) {
        anchored = true
    }
    return {
        negated,
        dirOnly,
        regex: compileGlobPattern(text, anchored)
    }
}

function parseWorktreeIncludeLines(content: string): {
    literals: IncludeLiteralEntry[]
    patterns: IncludePatternRule[]
    invalidEntries: string[]
} {
    const literals: IncludeLiteralEntry[] = []
    const seenLiterals = new Set<string>()
    const patterns: IncludePatternRule[] = []
    const invalidEntries: string[] = []

    for (const rawLine of content.split(/\r?\n/)) {
        const trimmed = rawLine.trim()
        if (!trimmed || trimmed.startsWith('#')) {
            continue
        }
        const isPattern = trimmed.startsWith('!') || /[*?[\]]/.test(trimmed)
        if (isPattern) {
            const rule = parseIncludePatternRule(trimmed)
            if (rule) {
                patterns.push(rule)
            } else {
                invalidEntries.push(trimmed)
            }
            continue
        }
        const dirOnly = trimmed.endsWith('/') || trimmed.endsWith('\\')
        const safePath = normalizeSafeRelativePath(trimmed)
        if (!safePath) {
            invalidEntries.push(trimmed)
            continue
        }
        if (!seenLiterals.has(safePath)) {
            seenLiterals.add(safePath)
            literals.push({ path: safePath, dirOnly })
        }
    }

    return { literals, patterns, invalidEntries }
}

async function countWorktreeIncludeMatches(
    root: string,
    literals: readonly IncludeLiteralEntry[],
    patterns: readonly IncludePatternRule[],
    isGitRepo: boolean,
    deps: RepoDoctorDeps
): Promise<number> {
    const matched = new Set<string>()

    if (literals.length > 0) {
        const existingLiterals: string[] = []
        const checks = await Promise.all(
            literals.map(async (entry) => {
                const info = await deps.lstatPath(join(root, entry.path))
                if (!info) {
                    return null
                }
                if (entry.dirOnly && !info.isDirectory) {
                    return null
                }
                return entry.path
            })
        )
        for (const path of checks) {
            if (path) {
                existingLiterals.push(path)
            }
        }
        const eligible = isGitRepo
            ? await filterGitIgnored(root, existingLiterals, deps)
            : new Set(existingLiterals)
        for (const path of eligible) {
            matched.add(path)
        }
    }

    const positivePatterns = patterns.filter((rule) => !rule.negated)
    if (positivePatterns.length > 0 && isGitRepo) {
        const listed = await runGitReadOnly(
            deps,
            root,
            ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']
        )
        if (listed.code === 0 && !listed.timedOut && listed.stdout) {
            for (const rawEntry of listed.stdout.split('\0')) {
                if (!rawEntry) {
                    continue
                }
                const isDir = rawEntry.endsWith('/')
                const relPath = normalizeSafeRelativePath(rawEntry)
                if (!relPath) {
                    continue
                }
                let isMatched = false
                for (const rule of patterns) {
                    if (rule.dirOnly && !isDir) {
                        continue
                    }
                    if (rule.regex.test(relPath)) {
                        isMatched = !rule.negated
                    }
                }
                if (isMatched) {
                    matched.add(relPath)
                }
            }
        }
    }

    return matched.size
}

async function checkWorktreeInclude(
    root: string,
    isGitRepo: boolean,
    deps: RepoDoctorDeps
): Promise<RepoDoctorCheck | null> {
    const readOutcome = await readBoundedConfigFile(root, WORKTREE_INCLUDE_FILENAME, 'setup.worktreeinclude', deps)
    if (readOutcome.kind === 'missing') {
        return null
    }
    if (readOutcome.kind === 'error') {
        return readOutcome.check
    }

    const { literals, patterns, invalidEntries } = parseWorktreeIncludeLines(readOutcome.content)
    const positivePatterns = patterns.filter((rule) => !rule.negated)
    const matchedCount = await countWorktreeIncludeMatches(root, literals, patterns, isGitRepo, deps)

    if (invalidEntries.length > 0) {
        const sample = invalidEntries.slice(0, 5).join(', ')
        const extraNote = matchedCount === 0 && (literals.length > 0 || positivePatterns.length > 0)
            ? '; also matched 0 existing gitignored targets'
            : ''
        return makeCheck(
            'setup',
            'setup.worktreeinclude',
            'warn',
            `${WORKTREE_INCLUDE_FILENAME} contains disallowed paths/patterns (traversal, absolute, or .git): ${sample}${extraNote}.`,
            `Remove path traversal (".."), absolute paths, and ".git" entries from ${WORKTREE_INCLUDE_FILENAME}.`
        )
    }

    if (literals.length === 0 && positivePatterns.length === 0) {
        return makeCheck(
            'setup',
            'setup.worktreeinclude',
            'warn',
            `${WORKTREE_INCLUDE_FILENAME} has no active include rules.`,
            `Add gitignored file paths or patterns to ${WORKTREE_INCLUDE_FILENAME}, or remove the empty file.`
        )
    }

    if (matchedCount === 0) {
        return makeCheck(
            'setup',
            'setup.worktreeinclude',
            'warn',
            `${WORKTREE_INCLUDE_FILENAME} matched no existing gitignored files or directories.`,
            `Ensure targets listed in ${WORKTREE_INCLUDE_FILENAME} exist locally and are ignored by .gitignore.`
        )
    }

    return makeCheck(
        'setup',
        'setup.worktreeinclude',
        'pass',
        `${WORKTREE_INCLUDE_FILENAME} is valid (${matchedCount} matching gitignored target(s)).`
    )
}

async function checkSetupHealth(
    root: string,
    isGitRepo: boolean,
    deps: RepoDoctorDeps
): Promise<RepoDoctorCheck[]> {
    const [yamlOutcome, includeCheck] = await Promise.all([
        checkDugongYaml(root, deps),
        checkWorktreeInclude(root, isGitRepo, deps)
    ])

    const sharedCheck = await checkSharedDirectories(root, yamlOutcome.sharedDirectories, isGitRepo, deps)
    const checks: RepoDoctorCheck[] = [yamlOutcome.check]
    if (sharedCheck) {
        checks.push(sharedCheck)
    }
    if (includeCheck) {
        checks.push(includeCheck)
    }
    return checks
}

async function checkAgentClis(root: string, deps: RepoDoctorDeps): Promise<RepoDoctorCheck[]> {
    const found = await deps.findCommands(ALL_SUPPORTED_AGENTS)
    const installedProbes = AGENT_SIGN_IN_PROBES.filter((probe) => found.has(probe.command))
    const installedOthers = OTHER_SUPPORTED_AGENTS.filter((agent) => found.has(agent))

    if (installedProbes.length === 0 && installedOthers.length === 0) {
        return [
            makeCheck(
                'agents',
                'agent.cli',
                'fail',
                'No supported coding-agent CLI is installed on PATH.',
                'Install Claude Code (npm install -g @anthropic-ai/claude-code) or Codex CLI (npm install -g @openai/codex).'
            )
        ]
    }

    const probeChecks = await Promise.all(
        installedProbes.map(async (probe): Promise<RepoDoctorCheck> => {
            const result = await runSafely(deps, probe.command, probe.args, { cwd: root })
            if (result.timedOut) {
                return makeCheck(
                    'agents',
                    `agent.${probe.id}`,
                    'warn',
                    `${probe.id} CLI is installed, but sign-in check timed out after ${deps.probeTimeoutMs}ms.`,
                    probe.signInCommand
                )
            }
            if (result.code === 0) {
                return makeCheck('agents', `agent.${probe.id}`, 'pass', `${probe.id} CLI is installed and signed in.`)
            }
            return makeCheck(
                'agents',
                `agent.${probe.id}`,
                'warn',
                `${probe.id} CLI is installed, but sign-in check exited with code ${result.code ?? 'unknown'}.`,
                probe.signInCommand
            )
        })
    )

    if (installedOthers.length > 0) {
        probeChecks.push(
            makeCheck(
                'agents',
                'agent.other',
                'pass',
                `Additional agent CLI(s) installed: ${installedOthers.join(', ')}.`
            )
        )
    }

    return probeChecks
}

async function checkDiskHealth(root: string, deps: RepoDoctorDeps): Promise<RepoDoctorCheck[]> {
    const free = await deps.freeBytes(root).catch(() => null)
    if (free === null) {
        return [
            makeCheck(
                'disk',
                'disk.free',
                'warn',
                `Could not determine free disk space for ${root}.`,
                `df -h "${root}"`
            )
        ]
    }

    const freeGiB = (free / GIB).toFixed(1)
    if (free < DISK_FAIL_BYTES) {
        return [
            makeCheck(
                'disk',
                'disk.free',
                'fail',
                `Insufficient free disk space: ${freeGiB} GiB available (< 1.0 GiB required to safely create worktrees or run tests).`,
                `Free disk space on this filesystem (check with: df -h "${root}").`
            )
        ]
    }

    if (free < DISK_WARN_BYTES) {
        return [
            makeCheck(
                'disk',
                'disk.free',
                'warn',
                `Low free disk space: ${freeGiB} GiB available (< 5.0 GiB default runner worktree threshold).`,
                `Free disk space to at least 5 GiB or adjust DUGONG_MIN_FREE_DISK_GB (check with: df -h "${root}").`
            )
        ]
    }

    return [
        makeCheck('disk', 'disk.free', 'pass', `Available disk space: ${freeGiB} GiB.`)
    ]
}

export async function runRepoDoctor(
    targetPath: string,
    overrides?: Partial<RepoDoctorDeps>
): Promise<RepoDoctorResult> {
    const deps = createDefaultDeps(overrides)
    const normalizedTarget = resolve(targetPath)

    if (!(await deps.isDirectory(normalizedTarget))) {
        return buildResult(normalizedTarget, [
            makeCheck(
                'workspace',
                'workspace.path',
                'fail',
                `Target path does not exist or is not a directory: ${normalizedTarget}`,
                'Run with a valid repository path: dugong doctor --repo <path>'
            )
        ])
    }

    const hasGit = (await deps.findCommands(['git'])).has('git')
    const checkout: GitCheckoutProbe = hasGit
        ? await probeGitCheckout(normalizedTarget, deps)
        : { kind: 'not-repo' }
    const root = checkout.kind === 'checkout' ? checkout.root : normalizedTarget
    const isGitRepo = hasGit && checkout.kind === 'checkout'

    const workspaceChecks: RepoDoctorCheck[] = [
        makeCheck('workspace', 'workspace.path', 'pass', `Workspace directory is accessible: ${root}`)
    ]

    const [manifest, gitOutcome, setupChecks, agentChecks, diskChecks] = await Promise.all([
        inferManifestRequirements(root, deps),
        hasGit
            ? checkGitHealth(checkout, normalizedTarget, deps)
            : Promise.resolve<GitProbeOutcome>({ checks: [], hasGitHubRemote: false }),
        checkSetupHealth(root, isGitRepo, deps),
        checkAgentClis(root, deps),
        checkDiskHealth(root, deps)
    ])

    const toolChecks = await buildToolChecks(hasGit, manifest, gitOutcome.hasGitHubRemote, deps)

    return buildResult(root, [
        ...workspaceChecks,
        ...toolChecks,
        ...gitOutcome.checks,
        ...setupChecks,
        ...agentChecks,
        ...diskChecks
    ])
}

export function parseRepoDoctorArgs(
    commandArgs: readonly string[],
    cwd: string = process.cwd()
): ParsedRepoDoctorArgs | null {
    const hasRepoFlag = commandArgs.some((arg) => arg === '--repo' || arg.startsWith('--repo='))
    if (!hasRepoFlag) {
        return null
    }

    let seenRepo = false
    let repoPath: string | undefined
    let json = false

    for (let index = 0; index < commandArgs.length; index += 1) {
        const arg = commandArgs[index]
        if (arg === '--json') {
            json = true
            continue
        }
        if (arg.startsWith('--repo=')) {
            if (seenRepo) {
                return { ok: false, error: 'Duplicate --repo option. Usage: dugong doctor --repo [path] [--json]' }
            }
            seenRepo = true
            const rawPath = arg.slice('--repo='.length).trim()
            if (!rawPath) {
                return { ok: false, error: 'Missing path for --repo=. Usage: dugong doctor --repo [path] [--json]' }
            }
            repoPath = resolve(cwd, rawPath)
            continue
        }
        if (arg === '--repo') {
            if (seenRepo) {
                return { ok: false, error: 'Duplicate --repo option. Usage: dugong doctor --repo [path] [--json]' }
            }
            seenRepo = true
            const next = commandArgs[index + 1]
            if (next !== undefined && !next.startsWith('-')) {
                repoPath = resolve(cwd, next)
                index += 1
            }
            continue
        }
        if (arg.startsWith('-')) {
            return { ok: false, error: `Unknown option: ${arg}. Usage: dugong doctor --repo [path] [--json]` }
        }
        if (repoPath === undefined) {
            repoPath = resolve(cwd, arg)
            continue
        }
        return { ok: false, error: `Unexpected argument: ${arg}. Usage: dugong doctor --repo [path] [--json]` }
    }

    return {
        ok: true,
        repoPath: repoPath ?? resolve(cwd),
        json
    }
}

export function formatRepoDoctorReport(result: RepoDoctorResult): string {
    const lines: string[] = [`dugong doctor --repo: ${result.repoPath}`]

    for (const category of CATEGORY_ORDER) {
        const items = result.checks.filter((item) => item.category === category)
        if (items.length === 0) {
            continue
        }
        lines.push('', `[${category}]`)
        for (const item of items) {
            const tag = item.status === 'pass' ? '[PASS]' : item.status === 'warn' ? '[WARN]' : '[FAIL]'
            lines.push(`  ${tag} ${item.message}`)
            if (item.remediation && item.status !== 'pass') {
                lines.push(`         fix: ${item.remediation}`)
            }
        }
    }

    lines.push(
        '',
        `Summary: ${result.summary.pass} pass, ${result.summary.warn} warn, ${result.summary.fail} fail`
    )
    return lines.join('\n')
}
