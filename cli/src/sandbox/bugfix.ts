import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { resolveExecutable } from '@/agent/agentLaunchCommand'
import { encodeProjectDirName } from '@/claude/utils/path'
import { configuration } from '@/configuration'
import { logger } from '@/ui/logger'
import { sanitizeAgentChildEnv } from '@/utils/sanitizeChildEnv'
import { getHappyCliCommand } from '@/utils/spawnHappyCLI'
import { startSandboxBridge, type SandboxBridge } from './bridge'

/**
 * The `bugfix` sandbox (design doc §3.3): a fix card's agent may be steered
 * by text in a bug report, so it runs where it cannot read the hub's token,
 * database or SSH keys, other cards' worktrees or other people's transcripts,
 * cannot reach the runner, the hub or GitHub, and cannot push.
 *
 * Only the agent child is wrapped. The dugong CLI that drives it stays
 * outside: it holds the hub token, serves the session's MCP tools, and runs
 * the hub's `git push` with the machine's credentials once the fix is in.
 */

export type BugfixSandboxFlavor = 'claude' | 'agy'

/** Model API and npm registry for Claude fix cards. `DUGONG_BUGFIX_ALLOWED_DOMAINS` replaces the list. */
export const DEFAULT_CLAUDE_ALLOWED_DOMAINS = [
    'api.anthropic.com',
    '*.anthropic.com',
    'claude.ai',
    '*.claude.ai',
    'claude.com',
    '*.claude.com',
    'registry.npmjs.org'
]

/** Backwards-compatible alias for the Claude default allowlist. */
export const DEFAULT_ALLOWED_DOMAINS = DEFAULT_CLAUDE_ALLOWED_DOMAINS

/**
 * Narrow model API, OAuth, and npm allowlist for agy (Gemini) fix cards.
 * Intentionally omits generic GCS (`storage.googleapis.com`), telemetry
 * (`play.googleapis.com`), and auto-updater (`*.run.app`) endpoints.
 */
export const DEFAULT_AGY_ALLOWED_DOMAINS = [
    'daily-cloudcode-pa.googleapis.com',
    'cloudcode-pa.googleapis.com',
    'aicode.googleapis.com',
    'oauth2.googleapis.com',
    'www.googleapis.com',
    'generativelanguage.googleapis.com',
    'registry.npmjs.org'
]

/** Read-only toolchain under $HOME. `DUGONG_BUGFIX_SANDBOX_RO` (colon-separated) adds more. */
const HOME_TOOLCHAIN = ['.nvm', '.bun', '.local/bin', '.cache/ms-playwright']
const CLAUDE_HOME_TOOLCHAIN = ['.local/share/claude']

/** Top-level directories hidden behind an empty tmpfs. */
const HIDDEN_ROOTS = ['/home', '/tmp', '/run', '/var', '/root', '/mnt', '/media', '/srv', '/data', '/project', '/cdrom']

/** What of ~/.claude the agent must not see: other people's transcripts and history. */
const CLAUDE_HIDDEN_DIRS = ['projects', 'file-history', 'sessions', 'session-env', 'paste-cache', 'plans', 'jobs', 'backups', 'daemon', 'ide', 'feedback', 'downloads', 'shell-snapshots', 'todos']
const CLAUDE_HIDDEN_FILES = ['history.jsonl', 'daemon.log']

/** ~/.claude.json keys the agent needs to start signed in; the rest (projects, MCP servers) stays out. */
const CLAUDE_JSON_KEYS = ['oauthAccount', 'userID', 'hasCompletedOnboarding', 'lastOnboardingVersion', 'installMethod', 'firstStartTime', 'hasAvailableSubscription']

/** Inside the sandbox nothing else listens, so any free number works. */
const INNER_PROXY_PORT = 3128

const SECRET_ENV = /TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL/i
const DROPPED_ENV = new Set([
    'SSH_AUTH_SOCK',
    'SSH_AGENT_PID',
    'SSH_CLIENT',
    'SSH_CONNECTION',
    'SSH_TTY',
    'DBUS_SESSION_BUS_ADDRESS',
    'XDG_RUNTIME_DIR',
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'GPG_AGENT_INFO',
    'DUGONG_API_URL'
])

export function sandboxEnv(env: NodeJS.ProcessEnv, home: string, proxyPort: number = INNER_PROXY_PORT): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(sanitizeAgentChildEnv(env))) {
        if (SECRET_ENV.test(key) || DROPPED_ENV.has(key) || key.startsWith('DUGONG_BUG')) continue
        if (/^(https?|all|no)_proxy$/i.test(key)) continue
        out[key] = value
    }
    const proxy = `http://127.0.0.1:${proxyPort}`
    return {
        ...out,
        HOME: home,
        TMPDIR: '/tmp',
        DUGONG_HOME: '/tmp/dugong-home',
        HTTPS_PROXY: proxy,
        https_proxy: proxy,
        HTTP_PROXY: proxy,
        http_proxy: proxy,
        NO_PROXY: 'localhost,127.0.0.1',
        no_proxy: 'localhost,127.0.0.1'
    }
}

export type BwrapPlan = {
    home: string
    scratchHome: string
    bridgeDir: string
    cwd: string
    gitCommonDir: string | null
    gitDir: string | null
    readOnly: string[]
    claudeDir: string | null
    agyStateDir?: string | null
    agySettingsFile?: string | null
    blankFile: string
    loopbackPorts: readonly number[]
    files: readonly string[]
    emptyDirs: readonly string[]
}

const exists = (path: string) => existsSync(path)

/** The bwrap arguments, before `--`. Later mounts win, so order matters. */
export function buildBwrapArgs(plan: BwrapPlan): string[] {
    const args = ['--unshare-all', '--die-with-parent', '--new-session', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc']
    for (const root of HIDDEN_ROOTS) {
        if (exists(root)) args.push('--tmpfs', root)
    }
    args.push('--bind', plan.scratchHome, plan.home)
    for (const path of plan.readOnly) {
        if (exists(path)) args.push('--ro-bind', path, path)
    }
    const bunCache = join(plan.home, '.bun', 'install', 'cache')
    if (exists(bunCache)) args.push('--bind', bunCache, bunCache)

    if (plan.claudeDir && exists(plan.claudeDir)) {
        args.push('--bind', plan.claudeDir, plan.claudeDir)
        for (const name of CLAUDE_HIDDEN_DIRS) {
            const path = join(plan.claudeDir, name)
            if (exists(path)) args.push('--tmpfs', path)
        }
        for (const name of CLAUDE_HIDDEN_FILES) {
            const path = join(plan.claudeDir, name)
            if (exists(path)) args.push('--bind', plan.blankFile, path)
        }
        // This worktree's own transcripts, so the session can be resumed.
        const project = join(plan.claudeDir, 'projects', encodeProjectDirName(plan.cwd))
        if (exists(project)) args.push('--bind', project, project)
    }

    if (plan.agyStateDir && exists(plan.agyStateDir)) {
        // Isolated per-worktree agy app-data-dir (holds only a copy of the OAuth
        // token and this worktree's own conversations/brain). The real
        // ~/.gemini/antigravity-cli and ~/.gemini/config stay hidden behind /home tmpfs.
        const agyHomeDir = join(plan.home, '.gemini', 'antigravity-cli')
        args.push('--bind', plan.agyStateDir, agyHomeDir)
        if (plan.agySettingsFile && exists(plan.agySettingsFile)) {
            args.push('--ro-bind', plan.agySettingsFile, join(agyHomeDir, 'settings.json'))
        }
    }

    args.push('--bind', plan.cwd, plan.cwd)
    if (plan.gitCommonDir) {
        args.push('--bind', plan.gitCommonDir, plan.gitCommonDir)
        // The hub pushes from this repo outside the sandbox: hooks, config and
        // the pointers that say which repo this is stay out of reach.
        for (const name of ['config', 'hooks', 'info']) {
            const path = join(plan.gitCommonDir, name)
            if (exists(path)) args.push('--ro-bind', path, path)
        }
    }
    const dotGit = join(plan.cwd, '.git')
    if (exists(dotGit) && statSync(dotGit).isFile()) args.push('--ro-bind', dotGit, dotGit)
    if (plan.gitDir && plan.gitDir !== plan.gitCommonDir) {
        for (const name of ['commondir', 'gitdir', 'config.worktree']) {
            const path = join(plan.gitDir, name)
            if (exists(path)) args.push('--ro-bind', path, path)
        }
    }

    for (const file of plan.files) {
        if (exists(file)) args.push('--ro-bind', file, file)
    }
    for (const dir of plan.emptyDirs) args.push('--dir', dir)
    args.push('--bind', plan.bridgeDir, plan.bridgeDir)
    args.push('--chdir', plan.cwd)
    return args
}

/** Paths that follow `--mcp-config` / `--settings`: files the agent must be able to read. */
export function fileArgs(args: readonly string[]): string[] {
    const files: string[] = []
    args.forEach((arg, index) => {
        const next = args[index + 1]
        if ((arg === '--mcp-config' || arg === '--settings') && next && next.startsWith('/')) files.push(next)
    })
    return files
}

/**
 * `--add-dir` values (variadic). They are not mounted (one is the blob
 * directory every session shares); an empty directory stands in so Claude
 * Code does not refuse a missing path.
 */
export function addDirArgs(args: readonly string[]): string[] {
    const dirs: string[] = []
    let collecting = false
    for (const arg of args) {
        if (arg === '--add-dir') {
            collecting = true
        } else if (collecting && !arg.startsWith('-') && arg.startsWith('/')) {
            dirs.push(arg)
        } else {
            collecting = false
        }
    }
    return dirs
}

function realCommand(command: string, pathValue?: string): string | null {
    const located = command.includes('/') ? command : resolveExecutable(command, { pathValue })
    if (!located) return null
    try {
        return realpathSync(located)
    } catch {
        return resolve(located)
    }
}

/** `path`, unless a read-only bind already covers it (binding it again would fail on the read-only mount). */
function outside(path: string, roots: readonly string[]): string[] {
    return roots.some((root) => path === root || path.startsWith(`${root}/`)) ? [] : [path]
}

function gitPath(cwd: string, flag: string): string | null {
    try {
        return resolve(cwd, execFileSync('git', ['rev-parse', '--path-format=absolute', flag], { cwd, encoding: 'utf8' }).trim())
    } catch {
        return null
    }
}

function hostGitIdentity(key: string): string | null {
    try {
        return execFileSync('git', ['config', '--global', key], { encoding: 'utf8' }).trim() || null
    } catch {
        return null
    }
}

function findBwrap(): string {
    for (const candidate of ['/usr/bin/bwrap', '/usr/local/bin/bwrap', '/bin/bwrap']) {
        if (exists(candidate)) return candidate
    }
    throw new Error('The bugfix sandbox needs bubblewrap (bwrap), which is not installed on this machine')
}

export type SpawnSpec = { command: string; args: string[]; env: NodeJS.ProcessEnv }
export type SpawnWrapper = (spec: SpawnSpec) => SpawnSpec

export type BugfixSandbox = {
    wrap: SpawnWrapper
    /** Isolated agy brain directory when flavor === 'agy', for reactive wakeup tracking. */
    agyBrainDir?: string
    close: () => void
}

/**
 * Set the sandbox up once per CLI session: a scratch $HOME, the network
 * bridge for `loopbackPorts`, and the mount plan. Throws when it cannot be
 * built; a bugfix session must not fall back to running unsandboxed.
 */
export async function prepareBugfixSandbox(opts: {
    cwd: string
    loopbackPorts: readonly number[]
    flavor?: BugfixSandboxFlavor
    env?: NodeJS.ProcessEnv
    /** Override for tests; defaults to `os.homedir()`. */
    homeDir?: string
    /** Override for tests; defaults to a per-worktree dir under dugong's home. */
    agyStateDir?: string
}): Promise<BugfixSandbox> {
    const flavor = opts.flavor ?? 'claude'
    const env = opts.env ?? process.env
    const bwrap = findBwrap()
    const home = opts.homeDir ?? homedir()
    const cwd = resolve(opts.cwd)
    const root = mkdtempSync(join(tmpdir(), 'dugong-sbx-'))
    const scratchHome = join(root, 'home')
    const bridgeDir = join(root, 'net')
    mkdirSync(scratchHome, { recursive: true, mode: 0o700 })
    mkdirSync(bridgeDir, { recursive: true, mode: 0o700 })
    const blankFile = join(root, 'blank')
    writeFileSync(blankFile, '')

    const name = env.DUGONG_BUGFIX_GIT_NAME?.trim() || hostGitIdentity('user.name') || 'dugong bugfix'
    const email = env.DUGONG_BUGFIX_GIT_EMAIL?.trim() || hostGitIdentity('user.email') || 'bugfix@dugong.invalid'
    writeFileSync(join(scratchHome, '.gitconfig'), `[user]\n\tname = ${name}\n\temail = ${email}\n[safe]\n\tdirectory = *\n`)

    let claudeDir: string | null = null
    let agyStateDir: string | null = null
    let agySettingsFile: string | null = null
    let agyBrainDir: string | undefined

    if (flavor === 'claude') {
        claudeDir = env.CLAUDE_CONFIG_DIR || join(home, '.claude')
        try {
            const source = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')) as Record<string, unknown>
            const picked: Record<string, unknown> = {}
            for (const key of CLAUDE_JSON_KEYS) if (key in source) picked[key] = source[key]
            picked.projects = { [cwd]: { hasTrustDialogAccepted: true } }
            writeFileSync(join(scratchHome, '.claude.json'), JSON.stringify(picked))
        } catch {
            // Not signed in through ~/.claude.json: the agent reports it.
        }
        mkdirSync(join(claudeDir, 'projects', encodeProjectDirName(cwd)), { recursive: true })
    } else if (flavor === 'agy') {
        const tokenSource = join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
        let tokenData: Buffer
        try {
            tokenData = readFileSync(tokenSource)
        } catch {
            rmSync(root, { recursive: true, force: true })
            throw new Error(`The agy bugfix sandbox requires an Antigravity OAuth token at ${tokenSource}. Run \`agy\` in a terminal to sign in.`)
        }
        agyStateDir = opts.agyStateDir ?? join(configuration.happyHomeDir, 'bugfix-agy', encodeProjectDirName(cwd))
        mkdirSync(agyStateDir, { recursive: true, mode: 0o700 })
        const tokenCopy = join(agyStateDir, 'antigravity-oauth-token')
        // Unlink first and create exclusively so a symlink planted by a prior
        // sandboxed run cannot redirect a host write outside agyStateDir.
        rmSync(tokenCopy, { force: true })
        writeFileSync(tokenCopy, tokenData, { flag: 'wx', mode: 0o600 })
        chmodSync(tokenCopy, 0o600)

        const settingsJson = JSON.stringify({ trustedWorkspaces: [cwd] })
        agySettingsFile = join(root, 'agy-settings.json')
        writeFileSync(agySettingsFile, settingsJson, { mode: 0o600 })
        const agyStateSettings = join(agyStateDir, 'settings.json')
        rmSync(agyStateSettings, { force: true })
        writeFileSync(agyStateSettings, settingsJson, { flag: 'wx', mode: 0o600 })

        mkdirSync(join(scratchHome, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 })
        agyBrainDir = join(agyStateDir, 'brain')
        mkdirSync(agyBrainDir, { recursive: true, mode: 0o700 })
    }

    const cli = getHappyCliCommand([])
    const cliReal = realCommand(cli.command, env.PATH)
    const toolchain = flavor === 'claude' ? [...HOME_TOOLCHAIN, ...CLAUDE_HOME_TOOLCHAIN] : HOME_TOOLCHAIN
    const readOnly = Array.from(new Set([
        ...toolchain.map((path) => join(home, path)),
        ...(env.DUGONG_BUGFIX_SANDBOX_RO ?? '').split(':').filter((path) => path.startsWith('/')),
        cli.command,
        ...(cliReal ? [cliReal] : []),
        // Development runs: the CLI's source tree and its workspace node_modules.
        ...(cli.args[0] === '--cwd' && cli.args[1] ? [dirname(resolve(cli.args[1]))] : [])
    ]))
    const defaultDomains = flavor === 'agy' ? DEFAULT_AGY_ALLOWED_DOMAINS : DEFAULT_CLAUDE_ALLOWED_DOMAINS
    const allowedDomains = env.DUGONG_BUGFIX_ALLOWED_DOMAINS?.split(',').map((d) => d.trim()).filter(Boolean) ?? defaultDomains

    let bridge: SandboxBridge | null = null
    try {
        bridge = await startSandboxBridge({ dir: bridgeDir, loopbackPorts: opts.loopbackPorts, allowedDomains })
    } catch (error) {
        rmSync(root, { recursive: true, force: true })
        throw error
    }
    const gitCommonDir = gitPath(cwd, '--git-common-dir')
    const gitDir = gitPath(cwd, '--git-dir')
    logger.debug(`[sandbox] bugfix sandbox (${flavor}) for ${cwd} (scratch ${root}, ports ${opts.loopbackPorts.join(',')})`)

    return {
        wrap: (spec) => {
            const resolvedCmd = realCommand(spec.command, spec.env.PATH ?? env.PATH)
            const plan: BwrapPlan = {
                home, scratchHome, bridgeDir, cwd, gitCommonDir, gitDir, readOnly, claudeDir,
                agyStateDir, agySettingsFile, blankFile,
                loopbackPorts: opts.loopbackPorts,
                files: [...fileArgs(spec.args), ...(resolvedCmd ? outside(resolvedCmd, readOnly) : [])],
                emptyDirs: addDirArgs(spec.args).filter((dir) => !dir.startsWith(`${cwd}/`) && dir !== cwd)
            }
            const relay = getHappyCliCommand([
                'sandbox-relay', '--dir', bridgeDir, '--cwd', cwd, '--proxy-port', String(INNER_PROXY_PORT),
                ...opts.loopbackPorts.flatMap((port) => ['--port', String(port)]),
                '--run', spec.command, ...spec.args
            ])
            return {
                command: bwrap,
                args: [...buildBwrapArgs(plan), '--', relay.command, ...relay.args],
                env: {
                    ...sandboxEnv(spec.env, home),
                    ...(flavor === 'agy' ? { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' } : {})
                }
            }
        },
        ...(agyBrainDir ? { agyBrainDir } : {}),
        close: () => {
            bridge?.close()
            rmSync(root, { recursive: true, force: true })
        }
    }
}
