import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveExecutable } from '@/agent/agentLaunchCommand'
import { doctorCommand } from '@/commands/doctor'
import { resolveCommand } from '@/commands/registry'
import {
    formatRepoDoctorReport,
    parseRepoDoctorArgs,
    runRepoDoctor,
    type RepoDoctorResult
} from './repoDoctor'

type RepoDoctorDepsOverrides = NonNullable<Parameters<typeof runRepoDoctor>[1]>

const GIB = 1024 ** 3
const VIRTUAL_ROOT = resolve(tmpdir(), 'dugong-repo-doctor-virtual')

type VirtualRepoSpec = {
    root?: string
    isDir?: boolean
    platform?: NodeJS.Platform
    probeTimeoutMs?: number
    files?: Record<string, string>
    dirs?: string[]
    symlinks?: Record<string, string>
    fileSizes?: Record<string, number>
    installedCommands?: string[]
    isGitRepo?: boolean
    gitRevParseError?: string
    gitUserName?: string | null
    gitUserEmail?: string | null
    gitRemotesStdout?: string
    gitIgnoredPaths?: string[]
    gitLsFilesIgnored?: string[]
    agentResults?: Record<string, { code: number | null; stdout?: string; stderr?: string; timedOut?: boolean }>
    hangingAgents?: string[]
    freeBytes?: number | null
}

function createVirtualDeps(spec: VirtualRepoSpec = {}): {
    root: string
    deps: RepoDoctorDepsOverrides
    gitCalls: string[][]
    commandCalls: Array<{ command: string; args: readonly string[] }>
} {
    const root = resolve(spec.root ?? VIRTUAL_ROOT)
    const isDir = spec.isDir ?? true
    const files = new Map<string, string>()
    const dirs = new Set<string>()
    const symlinks = new Map<string, string>()
    const fileSizes = new Map<string, number>()

    if (isDir) {
        dirs.add(root)
    }
    for (const relDir of spec.dirs ?? []) {
        dirs.add(resolve(root, relDir))
    }
    for (const [relPath, content] of Object.entries(spec.files ?? {})) {
        const abs = resolve(root, relPath)
        files.set(abs, content)
        let parent = dirname(abs)
        while (parent !== root && parent.startsWith(root)) {
            dirs.add(parent)
            parent = dirname(parent)
        }
    }
    for (const [relPath, target] of Object.entries(spec.symlinks ?? {})) {
        symlinks.set(resolve(root, relPath), target)
    }
    for (const [relPath, size] of Object.entries(spec.fileSizes ?? {})) {
        fileSizes.set(resolve(root, relPath), size)
    }

    const installed = new Set(spec.installedCommands ?? ['git', 'claude'])
    const ignored = new Set(spec.gitIgnoredPaths ?? [])
    const gitCalls: string[][] = []
    const commandCalls: Array<{ command: string; args: readonly string[] }> = []

    const deps: RepoDoctorDepsOverrides = {
        platform: spec.platform ?? 'linux',
        probeTimeoutMs: spec.probeTimeoutMs ?? 5_000,
        isDirectory: async (targetPath) => dirs.has(resolve(targetPath)),
        exists: async (targetPath) => {
            const abs = resolve(targetPath)
            return files.has(abs) || dirs.has(abs) || symlinks.has(abs)
        },
        readFile: async (targetPath) => {
            const abs = resolve(targetPath)
            if (files.has(abs)) {
                return files.get(abs) ?? null
            }
            const symTarget = symlinks.get(abs)
            if (symTarget && files.has(resolve(symTarget))) {
                return files.get(resolve(symTarget)) ?? null
            }
            return null
        },
        lstatPath: async (targetPath) => {
            const abs = resolve(targetPath)
            if (symlinks.has(abs)) {
                return { isFile: false, isDirectory: false, isSymbolicLink: true, size: 0 }
            }
            if (files.has(abs)) {
                const content = files.get(abs) ?? ''
                return {
                    isFile: true,
                    isDirectory: false,
                    isSymbolicLink: false,
                    size: fileSizes.get(abs) ?? Buffer.byteLength(content, 'utf8')
                }
            }
            if (dirs.has(abs)) {
                return { isFile: false, isDirectory: true, isSymbolicLink: false, size: 0 }
            }
            return null
        },
        statPath: async (targetPath) => {
            const abs = resolve(targetPath)
            const resolved = symlinks.has(abs) ? resolve(symlinks.get(abs)!) : abs
            if (files.has(resolved)) {
                const content = files.get(resolved) ?? ''
                return {
                    isFile: true,
                    isDirectory: false,
                    isSymbolicLink: false,
                    size: fileSizes.get(resolved) ?? Buffer.byteLength(content, 'utf8')
                }
            }
            if (dirs.has(resolved)) {
                return { isFile: false, isDirectory: true, isSymbolicLink: false, size: 0 }
            }
            return null
        },
        realpath: async (targetPath) => {
            const abs = resolve(targetPath)
            if (symlinks.has(abs)) {
                return resolve(symlinks.get(abs)!)
            }
            if (files.has(abs) || dirs.has(abs)) {
                return abs
            }
            return null
        },
        findCommands: async (commands) => new Set(commands.filter((cmd) => installed.has(cmd))),
        freeBytes: async () => (spec.freeBytes === undefined ? 20 * GIB : spec.freeBytes),
        runCommand: async (command, args, options) => {
            commandCalls.push({ command, args })
            if (command === 'git') {
                gitCalls.push([...args])
                const subArgs = args[0] === '--no-optional-locks' ? args.slice(1) : [...args]
                if (subArgs[0] === 'rev-parse' && subArgs[1] === '--show-toplevel') {
                    if (spec.gitRevParseError) {
                        return { code: 128, stdout: '', stderr: spec.gitRevParseError, timedOut: false }
                    }
                    if (spec.isGitRepo === false) {
                        return { code: 128, stdout: '', stderr: 'fatal: not a git repository', timedOut: false }
                    }
                    return { code: 0, stdout: `${root}\n`, stderr: '', timedOut: false }
                }
                if (subArgs[0] === 'config' && subArgs[1] === '--get' && subArgs[2] === 'user.name') {
                    const name = spec.gitUserName === undefined ? 'Test User' : spec.gitUserName
                    return name
                        ? { code: 0, stdout: `${name}\n`, stderr: '', timedOut: false }
                        : { code: 1, stdout: '', stderr: '', timedOut: false }
                }
                if (subArgs[0] === 'config' && subArgs[1] === '--get' && subArgs[2] === 'user.email') {
                    const email = spec.gitUserEmail === undefined ? 'test@example.com' : spec.gitUserEmail
                    return email
                        ? { code: 0, stdout: `${email}\n`, stderr: '', timedOut: false }
                        : { code: 1, stdout: '', stderr: '', timedOut: false }
                }
                if (subArgs[0] === 'remote' && subArgs[1] === '-v') {
                    const remotes = spec.gitRemotesStdout ?? 'origin\thttps://example.local/team/repo.git (fetch)\n'
                    return { code: 0, stdout: remotes, stderr: '', timedOut: false }
                }
                if (subArgs[0] === 'check-ignore') {
                    const requested = (options.stdin ?? '').split('\0').filter(Boolean)
                    const matched = requested.filter((item) => ignored.has(item))
                    return matched.length > 0
                        ? { code: 0, stdout: `${matched.join('\0')}\0`, stderr: '', timedOut: false }
                        : { code: 1, stdout: '', stderr: '', timedOut: false }
                }
                if (subArgs[0] === 'ls-files') {
                    const entries = spec.gitLsFilesIgnored ?? []
                    return {
                        code: 0,
                        stdout: entries.length > 0 ? `${entries.join('\0')}\0` : '',
                        stderr: '',
                        timedOut: false
                    }
                }
                return { code: 1, stdout: '', stderr: 'unexpected git subcommand', timedOut: false }
            }

            if (spec.hangingAgents?.includes(command)) {
                return await new Promise(() => {})
            }
            const agentResult = spec.agentResults?.[command]
            if (agentResult) {
                return {
                    code: agentResult.code,
                    stdout: agentResult.stdout ?? '',
                    stderr: agentResult.stderr ?? '',
                    timedOut: agentResult.timedOut ?? false
                }
            }
            return { code: 0, stdout: '', stderr: '', timedOut: false }
        }
    }

    return { root, deps, gitCalls, commandCalls }
}

function findCheck(result: RepoDoctorResult, id: string) {
    return result.checks.find((entry) => entry.id === id)
}

describe('repoDoctor (dugong doctor --repo)', () => {
    const tempDirs: string[] = []

    afterEach(() => {
        for (const dir of tempDirs.splice(0)) {
            try {
                rmSync(dir, { recursive: true, force: true })
            } catch {
                // Best-effort cleanup.
            }
        }
    })

    function makeTempDir(prefix: string): string {
        const dir = mkdtempSync(join(tmpdir(), prefix))
        tempDirs.push(dir)
        return dir
    }

    function runGitSync(cwd: string, args: string[]): void {
        execFileSync('git', args, {
            cwd,
            stdio: ['ignore', 'ignore', 'pipe'],
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: 'dugong-test',
                GIT_AUTHOR_EMAIL: 'dugong-test@example.com',
                GIT_COMMITTER_NAME: 'dugong-test',
                GIT_COMMITTER_EMAIL: 'dugong-test@example.com'
            }
        })
    }

    describe('1. workspace directory validation', () => {
        it('fails immediately with --repo hint when target path does not exist or is not a directory', async () => {
            const { root, deps, commandCalls } = createVirtualDeps({ isDir: false })
            const result = await runRepoDoctor(root, deps)

            expect(result.ok).toBe(false)
            expect(result.repoPath).toBe(root)
            expect(result.summary).toEqual({ pass: 0, warn: 0, fail: 1 })
            const check = findCheck(result, 'workspace.path')
            expect(check?.status).toBe('fail')
            expect(check?.remediation).toContain('--repo <path>')
            expect(commandCalls).toHaveLength(0)
        })
    })

    describe('2. toolchain inference and PATH probing', () => {
        it('infers bun from bun.lock without requiring node on bun-only repos', async () => {
            const { root, deps } = createVirtualDeps({
                files: {
                    'package.json': JSON.stringify({ name: 'bun-app' }),
                    'bun.lock': ''
                },
                installedCommands: ['git', 'claude']
            })

            const result = await runRepoDoctor(root, deps)
            expect(result.ok).toBe(false)
            expect(findCheck(result, 'tool.bun')?.status).toBe('fail')
            expect(findCheck(result, 'tool.bun')?.message).toContain('bun.lock')
            expect(findCheck(result, 'tool.bun')?.remediation).toContain('bun.sh')
            expect(findCheck(result, 'tool.node')).toBeUndefined()
        })

        it('infers bun from packageManager field and pnpm/yarn/node/go/cargo/uv/python accurately', async () => {
            const polyglot = createVirtualDeps({
                files: {
                    'package.json': JSON.stringify({ packageManager: 'pnpm@9.12.0' }),
                    'pnpm-lock.yaml': 'lockfileVersion: 9',
                    'Cargo.toml': '[package]\nname = "demo"\n',
                    'go.mod': 'module example.com/demo\n',
                    'uv.lock': 'version = 1\n',
                    'pyproject.toml': '[project]\nname = "demo"\n'
                },
                installedCommands: ['git', 'pnpm', 'node', 'cargo', 'go', 'uv', 'claude']
            })

            const resPoly = await runRepoDoctor(polyglot.root, polyglot.deps)
            expect(resPoly.ok).toBe(true)
            expect(findCheck(resPoly, 'tool.pnpm')?.status).toBe('pass')
            expect(findCheck(resPoly, 'tool.node')?.status).toBe('pass')
            expect(findCheck(resPoly, 'tool.cargo')?.status).toBe('pass')
            expect(findCheck(resPoly, 'tool.go')?.status).toBe('pass')
            expect(findCheck(resPoly, 'tool.uv')?.status).toBe('pass')
            // uv manages its own Python interpreter, so python3 is not redundantly required.
            expect(findCheck(resPoly, 'tool.python3')).toBeUndefined()

            const pyOnly = createVirtualDeps({
                files: { 'requirements.txt': 'pytest==8.0.0\n' },
                installedCommands: ['git', 'python', 'claude']
            })
            const resPy = await runRepoDoctor(pyOnly.root, pyOnly.deps)
            expect(findCheck(resPy, 'tool.python3')?.status).toBe('pass')
            expect(findCheck(resPy, 'tool.python3')?.message).toContain('requirements.txt')

            const bunPmOnly = createVirtualDeps({
                files: { 'package.json': JSON.stringify({ packageManager: 'bun@1.3.14' }) },
                installedCommands: ['git', 'bun', 'claude']
            })
            const resBunPm = await runRepoDoctor(bunPmOnly.root, bunPmOnly.deps)
            expect(findCheck(resBunPm, 'tool.bun')?.status).toBe('pass')
            expect(findCheck(resBunPm, 'tool.node')).toBeUndefined()

            const yarnWin = createVirtualDeps({
                platform: 'win32',
                files: {
                    'yarn.lock': '',
                    'pyproject.toml': '[project]\nname = "demo"\n'
                },
                installedCommands: ['git', 'yarn', 'node', 'python', 'claude']
            })
            const resYarnWin = await runRepoDoctor(yarnWin.root, yarnWin.deps)
            expect(resYarnWin.ok).toBe(true)
            expect(findCheck(resYarnWin, 'tool.yarn')?.status).toBe('pass')
            expect(findCheck(resYarnWin, 'tool.node')?.status).toBe('pass')
            expect(findCheck(resYarnWin, 'tool.python')?.status).toBe('pass')
        })

        it('warns when gh is missing on .github/ or GitHub remote repos, and skips gh on pure local repos', async () => {
            const ghDirRepo = createVirtualDeps({
                dirs: ['.github'],
                installedCommands: ['git', 'claude']
            })
            const resGhDir = await runRepoDoctor(ghDirRepo.root, ghDirRepo.deps)
            expect(resGhDir.ok).toBe(true)
            expect(findCheck(resGhDir, 'tool.gh')?.status).toBe('warn')
            expect(findCheck(resGhDir, 'tool.gh')?.message).toContain('.github/')
            expect(findCheck(resGhDir, 'tool.gh')?.remediation).toContain('gh')

            const ghRemoteRepo = createVirtualDeps({
                gitRemotesStdout: 'origin\tgit@github.com:example/repo.git (fetch)\n',
                installedCommands: ['git', 'claude']
            })
            const resGhRemote = await runRepoDoctor(ghRemoteRepo.root, ghRemoteRepo.deps)
            expect(findCheck(resGhRemote, 'tool.gh')?.status).toBe('warn')
            expect(findCheck(resGhRemote, 'tool.gh')?.message).toContain('GitHub remote')

            const localRepo = createVirtualDeps({
                gitRemotesStdout: '',
                installedCommands: ['git', 'claude']
            })
            const resLocal = await runRepoDoctor(localRepo.root, localRepo.deps)
            expect(findCheck(resLocal, 'tool.gh')).toBeUndefined()
        })
    })

    describe('3. git checkout health and --no-optional-locks invariant', () => {
        it('carries --no-optional-locks on every git call, warns on index.lock without deleting it, and checks identity/remote', async () => {
            const { root, deps, gitCalls } = createVirtualDeps({
                files: {
                    '.git/index.lock': ''
                },
                gitUserName: null,
                gitUserEmail: null,
                gitRemotesStdout: ''
            })

            const result = await runRepoDoctor(root, deps)
            expect(gitCalls.length).toBeGreaterThan(0)
            for (const args of gitCalls) {
                expect(args[0]).toBe('--no-optional-locks')
            }

            const lockCheck = findCheck(result, 'git.indexLock')
            expect(lockCheck?.status).toBe('warn')
            expect(lockCheck?.message).toContain('index.lock')
            expect(lockCheck?.remediation).toContain('rm')

            const identityCheck = findCheck(result, 'git.identity')
            expect(identityCheck?.status).toBe('warn')
            expect(identityCheck?.remediation).toContain('git config user.name')
            expect(identityCheck?.remediation).toContain('git config user.email')

            const remoteCheck = findCheck(result, 'git.remote')
            expect(remoteCheck?.status).toBe('warn')
            expect(remoteCheck?.remediation).toContain('git remote add origin')
        })

        it('fails git.repo when directory is not a git repository and resolves index.lock in linked worktrees', async () => {
            const { root, deps } = createVirtualDeps({ isGitRepo: false })
            const result = await runRepoDoctor(root, deps)

            expect(result.ok).toBe(false)
            expect(findCheck(result, 'git.repo')?.status).toBe('fail')
            expect(findCheck(result, 'git.repo')?.remediation).toContain('git -C')

            const linkedRoot = resolve(tmpdir(), 'dugong-linked-wt')
            const linkedGitDir = resolve(tmpdir(), 'dugong-linked-gitdir')
            const linked = createVirtualDeps({
                root: linkedRoot,
                files: {
                    '.git': `gitdir: ${linkedGitDir}\n`
                }
            })
            const baseExists = linked.deps.exists!
            linked.deps.exists = async (targetPath) =>
                resolve(targetPath) === join(linkedGitDir, 'index.lock') || (await baseExists(targetPath))
            const linkedRes = await runRepoDoctor(linked.root, linked.deps)
            expect(findCheck(linkedRes, 'git.indexLock')?.status).toBe('warn')
            expect(findCheck(linkedRes, 'git.indexLock')?.message).toContain(join(linkedGitDir, 'index.lock'))
        })

        it('runs independent probes concurrently via Promise.all', async () => {
            let releaseDisk: (() => void) | null = null
            let agentStarted = false
            let diskStarted = false
            const { root, deps } = createVirtualDeps({
                installedCommands: ['git', 'claude']
            })
            const baseRun = deps.runCommand!
            deps.freeBytes = () =>
                new Promise<number>((resolvePromise) => {
                    diskStarted = true
                    releaseDisk = () => resolvePromise(20 * GIB)
                    if (agentStarted) {
                        releaseDisk()
                    }
                })
            deps.runCommand = async (command, args, options) => {
                if (command === 'claude') {
                    agentStarted = true
                    if (releaseDisk) {
                        releaseDisk()
                    }
                    return { code: 0, stdout: '', stderr: '', timedOut: false }
                }
                return baseRun(command, args, options)
            }

            const result = await runRepoDoctor(root, deps)
            expect(diskStarted).toBe(true)
            expect(agentStarted).toBe(true)
            expect(result.ok).toBe(true)
        })
    })

    describe('4. dugong.yaml, sharedDirectories, and .worktreeinclude validation', () => {
        it('fails dugong.yaml with duplicate keys, excessive aliases, or > 256 KiB size', async () => {
            const dupRepo = createVirtualDeps({
                files: {
                    'dugong.yaml': 'scripts:\n  setup: echo one\n  setup: echo two\n'
                }
            })
            const dupRes = await runRepoDoctor(dupRepo.root, dupRepo.deps)
            expect(dupRes.ok).toBe(false)
            expect(findCheck(dupRes, 'setup.config')?.status).toBe('fail')
            expect(findCheck(dupRes, 'setup.config')?.remediation).toContain('dugong.yaml')

            const aliasRepo = createVirtualDeps({
                files: {
                    'dugong.yaml': [
                        'a: &a [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]',
                        'b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]',
                        'c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]',
                        'd: [*c, *c]'
                    ].join('\n')
                }
            })
            const aliasRes = await runRepoDoctor(aliasRepo.root, aliasRepo.deps)
            expect(aliasRes.ok).toBe(false)
            expect(findCheck(aliasRes, 'setup.config')?.status).toBe('fail')
            expect(findCheck(aliasRes, 'setup.config')?.remediation).toContain('100')

            const bigRepo = createVirtualDeps({
                files: { 'dugong.yaml': 'setupAgentStartupPolicy: wait-for-setup\n' },
                fileSizes: { 'dugong.yaml': 256 * 1024 + 1 }
            })
            const bigRes = await runRepoDoctor(bigRepo.root, bigRepo.deps)
            expect(bigRes.ok).toBe(false)
            expect(findCheck(bigRes, 'setup.config')?.status).toBe('fail')
            expect(findCheck(bigRes, 'setup.config')?.message).toContain('256 KiB')
        })

        it('warns on invalid dugong.yaml fields and missing or unignored sharedDirectories', async () => {
            const { root, deps } = createVirtualDeps({
                files: {
                    'dugong.yaml': [
                        'setupAgentStartupPolicy: bad-policy',
                        'worktree:',
                        '  sharedDirectories:',
                        '    - .cache',
                        '    - dist',
                        '    - ../escape'
                    ].join('\n')
                },
                dirs: ['dist'],
                gitIgnoredPaths: []
            })

            const result = await runRepoDoctor(root, deps)
            expect(findCheck(result, 'setup.config')?.status).toBe('warn')
            expect(findCheck(result, 'setup.config')?.message).toContain('bad-policy')

            const sharedCheck = findCheck(result, 'setup.sharedDirectories')
            expect(sharedCheck?.status).toBe('warn')
            expect(sharedCheck?.message).toContain('missing: .cache')
            expect(sharedCheck?.message).toContain('not gitignored: dist')
            expect(sharedCheck?.remediation).toContain('mkdir -p')
            expect(sharedCheck?.remediation).toContain('.gitignore')
        })

        it('warns on .worktreeinclude path traversal, absolute paths, and unmatched targets', async () => {
            const traversalRepo = createVirtualDeps({
                files: {
                    '.worktreeinclude': '../secret.env\n/etc/passwd\n.env\n',
                    '.env': 'SECRET=1\n'
                },
                gitIgnoredPaths: ['.env']
            })
            const traversalRes = await runRepoDoctor(traversalRepo.root, traversalRepo.deps)
            const incWarn = findCheck(traversalRes, 'setup.worktreeinclude')
            expect(incWarn?.status).toBe('warn')
            expect(incWarn?.message).toContain('../secret.env')
            expect(incWarn?.message).toContain('/etc/passwd')

            const unmatchedRepo = createVirtualDeps({
                files: {
                    '.worktreeinclude': '.env.local\n**/*.secret\n'
                },
                gitIgnoredPaths: [],
                gitLsFilesIgnored: []
            })
            const unmatchedRes = await runRepoDoctor(unmatchedRepo.root, unmatchedRepo.deps)
            expect(findCheck(unmatchedRes, 'setup.worktreeinclude')?.status).toBe('warn')
            expect(findCheck(unmatchedRes, 'setup.worktreeinclude')?.message).toContain('matched no existing gitignored')

            const matchedRepo = createVirtualDeps({
                files: {
                    '.worktreeinclude': '.env\n**/*.local\n',
                    '.env': 'OK=1\n'
                },
                gitIgnoredPaths: ['.env'],
                gitLsFilesIgnored: ['apps/web/dev.local']
            })
            const matchedRes = await runRepoDoctor(matchedRepo.root, matchedRepo.deps)
            expect(findCheck(matchedRes, 'setup.worktreeinclude')?.status).toBe('pass')
        })
    })

    describe('5. agent CLI sign-in probes (exit-code only + timeout)', () => {
        it('uses exit code only, skips uninstalled CLIs, and reports remediation commands', async () => {
            const { root, deps, commandCalls } = createVirtualDeps({
                installedCommands: ['git', 'claude', 'codex'],
                agentResults: {
                    // Exit 0 must pass even if output wording looks alarming.
                    claude: { code: 0, stdout: 'not logged in (stale wording)', stderr: 'error' },
                    // Non-zero exit must warn even if stdout says logged in.
                    codex: { code: 1, stdout: 'Logged in', stderr: '' }
                }
            })

            const result = await runRepoDoctor(root, deps)
            expect(result.ok).toBe(true)
            expect(findCheck(result, 'agent.claude')?.status).toBe('pass')
            expect(findCheck(result, 'agent.codex')?.status).toBe('warn')
            expect(findCheck(result, 'agent.codex')?.remediation).toBe('codex login --device-auth')

            const claudeCall = commandCalls.find((call) => call.command === 'claude')
            const codexCall = commandCalls.find((call) => call.command === 'codex')
            expect(claudeCall?.args).toEqual(['auth', 'status'])
            expect(codexCall?.args).toEqual(['login', 'status'])
        })

        it('fails when no supported agent CLI is installed and bounds hanging probes with timeout', async () => {
            const noAgent = createVirtualDeps({ installedCommands: ['git'] })
            const noAgentRes = await runRepoDoctor(noAgent.root, noAgent.deps)
            expect(noAgentRes.ok).toBe(false)
            expect(findCheck(noAgentRes, 'agent.cli')?.status).toBe('fail')

            const hanging = createVirtualDeps({
                installedCommands: ['git', 'claude'],
                hangingAgents: ['claude'],
                probeTimeoutMs: 15
            })
            const hangRes = await runRepoDoctor(hanging.root, hanging.deps)
            expect(hangRes.ok).toBe(true)
            const claudeCheck = findCheck(hangRes, 'agent.claude')
            expect(claudeCheck?.status).toBe('warn')
            expect(claudeCheck?.message).toContain('timed out')
            expect(claudeCheck?.remediation).toBe('claude auth login')
        })
    })

    describe('6. disk space threshold boundaries', () => {
        it('classifies 0.5 GiB as fail, 3 GiB as warn, and 20 GiB as pass', async () => {
            const low = createVirtualDeps({ freeBytes: 0.5 * GIB })
            const lowRes = await runRepoDoctor(low.root, low.deps)
            expect(lowRes.ok).toBe(false)
            expect(findCheck(lowRes, 'disk.free')?.status).toBe('fail')
            expect(findCheck(lowRes, 'disk.free')?.message).toContain('0.5 GiB')

            const warn = createVirtualDeps({ freeBytes: 3 * GIB })
            const warnRes = await runRepoDoctor(warn.root, warn.deps)
            expect(warnRes.ok).toBe(true)
            expect(findCheck(warnRes, 'disk.free')?.status).toBe('warn')
            expect(findCheck(warnRes, 'disk.free')?.message).toContain('3.0 GiB')

            const ok = createVirtualDeps({ freeBytes: 20 * GIB })
            const okRes = await runRepoDoctor(ok.root, ok.deps)
            expect(okRes.ok).toBe(true)
            expect(findCheck(okRes, 'disk.free')?.status).toBe('pass')
            expect(findCheck(okRes, 'disk.free')?.message).toContain('20.0 GiB')
        })
    })

    describe('real filesystem + worktreeSetup integration', () => {
        it('validates real git repo, preserves index.lock, rejects escaping symlink, and reuses loadDugongConfig', async () => {
            const repo = makeTempDir('dugong-doctor-real-')
            runGitSync(repo, ['init'])
            runGitSync(repo, ['config', 'user.name', 'Dugong Tester'])
            runGitSync(repo, ['config', 'user.email', 'tester@example.com'])
            writeFileSync(join(repo, '.gitignore'), '.cache/\n.env\n')
            writeFileSync(
                join(repo, 'dugong.yaml'),
                'setupAgentStartupPolicy: wait-for-setup\nworktree:\n  sharedDirectories:\n    - .cache\n'
            )
            writeFileSync(join(repo, '.worktreeinclude'), '.env\n')
            mkdirSync(join(repo, '.cache'), { recursive: true })
            writeFileSync(join(repo, '.env'), 'KEY=value\n')
            const lockFile = join(repo, '.git', 'index.lock')
            writeFileSync(lockFile, 'locked\n')

            // Exercise real defaultRunCommand (git), real statfs, and real loadDugongConfig from worktreeSetup.ts.
            // Inject only findCommands (with a non-probed agent CLI) so the test never invokes host auth CLIs.
            const result = await runRepoDoctor(repo, {
                findCommands: async (commands) => new Set(commands.filter((cmd) => cmd === 'git' || cmd === 'agy'))
            })

            expect(result.repoPath).toBe(realpathSync(repo))
            expect(findCheck(result, 'git.repo')?.status).toBe('pass')
            expect(findCheck(result, 'git.indexLock')?.status).toBe('warn')
            // Doctor must never auto-delete index.lock.
            expect(existsSync(lockFile)).toBe(true)
            expect(findCheck(result, 'setup.config')?.status).toBe('pass')
            expect(findCheck(result, 'setup.sharedDirectories')?.status).toBe('pass')
            expect(findCheck(result, 'setup.worktreeinclude')?.status).toBe('pass')
            expect(findCheck(result, 'disk.free')?.message).toContain('GiB')

            // Escaping symlink for dugong.yaml must fail.
            const outside = makeTempDir('dugong-doctor-outside-')
            writeFileSync(join(outside, 'ext.yaml'), 'setupAgentStartupPolicy: wait-for-setup\n')
            rmSync(join(repo, 'dugong.yaml'))
            symlinkSync(join(outside, 'ext.yaml'), join(repo, 'dugong.yaml'))
            const escapeRes = await runRepoDoctor(repo, {
                findCommands: async (commands) => new Set(commands.filter((cmd) => cmd === 'git' || cmd === 'agy'))
            })
            expect(findCheck(escapeRes, 'setup.config')?.status).toBe('fail')
        })
    })

    describe('CLI argument parsing, report formatting, and exit codes', () => {
        it('parses --repo, --repo=<dir>, --json, and preserves non-repo doctor modes', () => {
            const baseCwd = resolve(tmpdir(), 'dugong-cli-cwd')

            expect(parseRepoDoctorArgs([], baseCwd)).toBeNull()
            expect(parseRepoDoctorArgs(['clean'], baseCwd)).toBeNull()
            expect(parseRepoDoctorArgs(['inline-media'], baseCwd)).toBeNull()

            expect(parseRepoDoctorArgs(['--repo'], baseCwd)).toEqual({
                ok: true,
                repoPath: baseCwd,
                json: false
            })
            expect(parseRepoDoctorArgs(['--repo', 'sub/project'], baseCwd)).toEqual({
                ok: true,
                repoPath: resolve(baseCwd, 'sub/project'),
                json: false
            })
            expect(parseRepoDoctorArgs(['--repo=sub/project', '--json'], baseCwd)).toEqual({
                ok: true,
                repoPath: resolve(baseCwd, 'sub/project'),
                json: true
            })
            expect(parseRepoDoctorArgs(['--repo', '--json'], baseCwd)).toEqual({
                ok: true,
                repoPath: baseCwd,
                json: true
            })
            expect(parseRepoDoctorArgs(['--json', '--repo', 'sub/project'], baseCwd)).toEqual({
                ok: true,
                repoPath: resolve(baseCwd, 'sub/project'),
                json: true
            })

            expect(parseRepoDoctorArgs(['--repo='], baseCwd)).toMatchObject({ ok: false })
            expect(parseRepoDoctorArgs(['--repo', '--bogus'], baseCwd)).toMatchObject({ ok: false })
        })

        it('formats grouped [PASS]/[WARN]/[FAIL] text output with remediation lines', () => {
            const report = formatRepoDoctorReport({
                repoPath: VIRTUAL_ROOT,
                ok: false,
                summary: { pass: 1, warn: 1, fail: 1 },
                checks: [
                    { category: 'workspace', id: 'workspace.path', status: 'pass', message: 'Workspace ok' },
                    {
                        category: 'tools',
                        id: 'tool.bun',
                        status: 'fail',
                        message: 'bun missing',
                        remediation: 'curl -fsSL https://bun.sh/install | bash'
                    },
                    {
                        category: 'agents',
                        id: 'agent.codex',
                        status: 'warn',
                        message: 'codex not signed in',
                        remediation: 'codex login --device-auth'
                    }
                ]
            })

            expect(report).toContain('[PASS] Workspace ok')
            expect(report).toContain('[FAIL] bun missing')
            expect(report).toContain('fix: curl -fsSL https://bun.sh/install | bash')
            expect(report).toContain('[WARN] codex not signed in')
            expect(report).toContain('fix: codex login --device-auth')
            expect(report).toContain('Summary: 1 pass, 1 warn, 1 fail')
        })

        it('wires doctorCommand.run with exit code 0 on pass, exit code 1 on fail or bad flags, and both text/--json outputs', async () => {
            const repo = makeTempDir('dugong-doctor-cli-ok-')
            runGitSync(repo, ['init'])
            runGitSync(repo, ['config', 'user.name', 'Dugong Tester'])
            runGitSync(repo, ['config', 'user.email', 'tester@example.com'])

            // Provide an isolated PATH containing only git and a stub non-probed agent binary
            // so the test exits 0 deterministically without invoking host auth CLIs.
            const stubBin = makeTempDir('dugong-doctor-bin-')
            const stubAgent = join(stubBin, process.platform === 'win32' ? 'agy.cmd' : 'agy')
            writeFileSync(stubAgent, process.platform === 'win32' ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n')
            if (process.platform !== 'win32') {
                chmodSync(stubAgent, 0o755)
            }
            const gitPath = resolveExecutable('git')
            const prevPath = process.env.PATH
            const prevInvokedCwd = process.env.DUGONG_INVOKED_CWD

            const stdoutLines: string[] = []
            const stderrLines: string[] = []
            const logSpy = vi.spyOn(console, 'log').mockImplementation((...args) => {
                stdoutLines.push(args.map(String).join(' '))
            })
            const errSpy = vi.spyOn(console, 'error').mockImplementation((...args) => {
                stderrLines.push(args.map(String).join(' '))
            })
            const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
                throw new Error(`EXIT:${code ?? 0}`)
            }) as never)

            try {
                process.env.PATH = gitPath ? `${stubBin}${delimiter}${dirname(gitPath)}` : stubBin

                // 1. Valid repo with --repo <dir> --json exits 0 and emits pure JSON.
                const okJsonResolved = resolveCommand(['doctor', '--repo', repo, '--json'])
                expect(okJsonResolved.command.name).toBe('doctor')
                await expect(doctorCommand.run(okJsonResolved.context)).rejects.toThrow('EXIT:0')
                const okParsed = JSON.parse(stdoutLines.join('\n')) as RepoDoctorResult
                expect(okParsed.ok).toBe(true)
                expect(okParsed.repoPath).toBe(realpathSync(repo))
                expect(okParsed.summary.fail).toBe(0)

                // 2. Omitting path defaults to invoked cwd and emits formatted text report.
                stdoutLines.length = 0
                process.env.DUGONG_INVOKED_CWD = repo
                const okTextResolved = resolveCommand(['doctor', '--repo'])
                await expect(doctorCommand.run(okTextResolved.context)).rejects.toThrow('EXIT:0')
                expect(stdoutLines.join('\n')).toContain('[PASS]')
                expect(stdoutLines.join('\n')).toContain('Summary:')

                // 3. Missing repo path with --repo=<missing> --json exits 1.
                stdoutLines.length = 0
                const missingDir = join(makeTempDir('dugong-doctor-cli-missing-'), 'does-not-exist')
                const failResolved = resolveCommand(['doctor', `--repo=${missingDir}`, '--json'])
                await expect(doctorCommand.run(failResolved.context)).rejects.toThrow('EXIT:1')
                const failParsed = JSON.parse(stdoutLines.join('\n')) as RepoDoctorResult
                expect(failParsed.ok).toBe(false)
                expect(failParsed.repoPath).toBe(resolve(missingDir))
                expect(failParsed.summary.fail).toBe(1)

                // 4. Unknown option writes error to stderr and exits 1.
                stderrLines.length = 0
                const badResolved = resolveCommand(['doctor', '--repo', '--invalid'])
                await expect(doctorCommand.run(badResolved.context)).rejects.toThrow('EXIT:1')
                expect(stderrLines.join('\n')).toContain('Unknown option: --invalid')
            } finally {
                if (prevPath === undefined) {
                    delete process.env.PATH
                } else {
                    process.env.PATH = prevPath
                }
                if (prevInvokedCwd === undefined) {
                    delete process.env.DUGONG_INVOKED_CWD
                } else {
                    process.env.DUGONG_INVOKED_CWD = prevInvokedCwd
                }
                logSpy.mockRestore()
                errSpy.mockRestore()
                exitSpy.mockRestore()
            }
        })
    })
})
