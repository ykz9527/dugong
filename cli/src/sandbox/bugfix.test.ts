import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isAllowedHost, parseConnectTarget } from './bridge'
import {
    addDirArgs,
    buildBwrapArgs,
    DEFAULT_AGY_ALLOWED_DOMAINS,
    DEFAULT_ALLOWED_DOMAINS,
    fileArgs,
    prepareBugfixSandbox,
    sandboxEnv,
    type BwrapPlan
} from './bugfix'

const dirs: string[] = []
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** The mount pairs `flag src dst` in order, for asserting on. */
function mounts(args: string[]): string[] {
    const out: string[] = []
    for (let i = 0; i < args.length; i += 1) {
        const flag = args[i] as string
        if (flag === '--bind' || flag === '--ro-bind') {
            out.push(`${flag} ${args[i + 2]}`)
            i += 2
        } else if (flag === '--tmpfs' || flag === '--dir') {
            out.push(`${flag} ${args[i + 1]}`)
            i += 1
        }
    }
    return out
}

describe('bugfix sandbox network', () => {
    it('tunnels only to allowed names on 443', () => {
        expect(isAllowedHost('api.anthropic.com', DEFAULT_ALLOWED_DOMAINS)).toBe(true)
        expect(isAllowedHost('registry.npmjs.org.', DEFAULT_ALLOWED_DOMAINS)).toBe(true)
        expect(isAllowedHost('github.com', DEFAULT_ALLOWED_DOMAINS)).toBe(false)
        expect(isAllowedHost('evil-anthropic.com', DEFAULT_ALLOWED_DOMAINS)).toBe(false)
        expect(isAllowedHost('anthropic.com', ['*.anthropic.com'])).toBe(false)
        expect(isAllowedHost('10.176.37.1', ['*'])).toBe(false)
        expect(isAllowedHost('localhost', ['localhost'])).toBe(false)

        expect(parseConnectTarget('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: x\r\n\r\n')).toEqual({ host: 'api.anthropic.com', port: 443 })
        expect(parseConnectTarget('CONNECT api.anthropic.com:22 HTTP/1.1\r\n\r\n')).toBeNull()
        expect(parseConnectTarget('GET http://api.anthropic.com/ HTTP/1.1\r\n\r\n')).toBeNull()
    })

    it('uses a narrow Google/npm allowlist for agy without GCS or telemetry hosts', () => {
        expect(isAllowedHost('daily-cloudcode-pa.googleapis.com', DEFAULT_AGY_ALLOWED_DOMAINS)).toBe(true)
        expect(isAllowedHost('aicode.googleapis.com', DEFAULT_AGY_ALLOWED_DOMAINS)).toBe(true)
        expect(isAllowedHost('oauth2.googleapis.com', DEFAULT_AGY_ALLOWED_DOMAINS)).toBe(true)
        expect(isAllowedHost('www.googleapis.com', DEFAULT_AGY_ALLOWED_DOMAINS)).toBe(true)
        expect(isAllowedHost('registry.npmjs.org', DEFAULT_AGY_ALLOWED_DOMAINS)).toBe(true)
        expect(isAllowedHost('storage.googleapis.com', DEFAULT_AGY_ALLOWED_DOMAINS)).toBe(false)
        expect(isAllowedHost('play.googleapis.com', DEFAULT_AGY_ALLOWED_DOMAINS)).toBe(false)
        expect(isAllowedHost('api.anthropic.com', DEFAULT_AGY_ALLOWED_DOMAINS)).toBe(false)
        expect(isAllowedHost('github.com', DEFAULT_AGY_ALLOWED_DOMAINS)).toBe(false)
        expect(isAllowedHost('10.176.37.1', DEFAULT_AGY_ALLOWED_DOMAINS)).toBe(false)
    })
})

describe('bugfix sandbox environment', () => {
    it('drops the hub token and other secrets and routes through the proxy', () => {
        const env = sandboxEnv({
            PATH: '/usr/bin',
            CLI_API_TOKEN: 'secret',
            GH_TOKEN: 'x',
            ANTHROPIC_API_KEY: 'y',
            SSH_AUTH_SOCK: '/run/ssh',
            DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
            DUGONG_API_URL: 'http://127.0.0.1:3008',
            DUGONG_BUG_INTAKE_TOKEN: 'z',
            DB_PATH: '/home/user/.dugong-prod/dugong.db',
            DUGONG_DEPLOY_CONFIG: '/home/user/deploy.json',
            DUGONG_LISTEN_PORT: '3008',
            HAPI_HOME: '/home/user/.hapi',
            HTTPS_PROXY: 'http://corp:8080',
            DUGONG_SESSION_ID: 'kept'
        }, '/home/u')
        expect(env).toMatchObject({ PATH: '/usr/bin', HOME: '/home/u', DUGONG_HOME: '/tmp/dugong-home', DUGONG_SESSION_ID: 'kept', HTTPS_PROXY: 'http://127.0.0.1:3128', NO_PROXY: 'localhost,127.0.0.1' })
        for (const key of ['CLI_API_TOKEN', 'GH_TOKEN', 'ANTHROPIC_API_KEY', 'SSH_AUTH_SOCK', 'DBUS_SESSION_BUS_ADDRESS', 'DUGONG_API_URL', 'DUGONG_BUG_INTAKE_TOKEN', 'DB_PATH', 'DUGONG_DEPLOY_CONFIG', 'DUGONG_LISTEN_PORT', 'HAPI_HOME']) {
            expect(env).not.toHaveProperty(key)
        }
    })

    it('finds the files and extra directories Claude Code is pointed at', () => {
        const args = ['--settings', '/tmp/hook.json', '--add-dir', '/tmp/hapi-blobs', '/srv/x', '--mcp-config', '/tmp/mcp.json', '--model', 'opus']
        expect(fileArgs(args)).toEqual(['/tmp/hook.json', '/tmp/mcp.json'])
        expect(addDirArgs(args)).toEqual(['/tmp/hapi-blobs', '/srv/x'])
    })
})

describe('bugfix sandbox mounts', () => {
    it('hides home, keeps the worktree writable and the repo config, hooks and pointers read-only', () => {
        const root = mkdtempSync(join(tmpdir(), 'sbx-test-'))
        dirs.push(root)
        const home = join(root, 'home')
        const repo = join(root, 'repo')
        const worktree = join(root, 'repo-worktrees', 'bugfix-1')
        const gitDir = join(repo, '.git', 'worktrees', 'bugfix-1')
        for (const dir of [join(home, '.claude', 'projects'), join(home, '.claude', 'sessions'), join(home, '.bun', 'install', 'cache'), join(repo, '.git', 'hooks'), gitDir, worktree]) {
            mkdirSync(dir, { recursive: true })
        }
        writeFileSync(join(home, '.claude', 'history.jsonl'), 'secret')
        writeFileSync(join(repo, '.git', 'config'), '')
        writeFileSync(join(gitDir, 'commondir'), '../..')
        writeFileSync(join(worktree, '.git'), `gitdir: ${gitDir}`)
        const plan: BwrapPlan = {
            home, scratchHome: join(root, 'scratch'), bridgeDir: join(root, 'net'), cwd: worktree,
            gitCommonDir: join(repo, '.git'), gitDir, readOnly: [join(home, '.bun')], claudeDir: join(home, '.claude'),
            blankFile: join(root, 'blank'), loopbackPorts: [4000], files: [], emptyDirs: ['/tmp/hapi-blobs']
        }
        const args = buildBwrapArgs(plan)
        expect(args.slice(0, 3)).toEqual(['--unshare-all', '--die-with-parent', '--new-session'])
        const list = mounts(args)
        const at = (entry: string) => {
            const index = list.indexOf(entry)
            expect(index, entry).toBeGreaterThanOrEqual(0)
            return index
        }
        // Later mounts win: the scratch home covers the real one, then the
        // allowed pieces come back.
        expect(at('--tmpfs /home')).toBeLessThan(at(`--bind ${home}`))
        expect(at(`--bind ${home}`)).toBeLessThan(at(`--ro-bind ${join(home, '.bun')}`))
        expect(at(`--ro-bind ${join(home, '.bun')}`)).toBeLessThan(at(`--bind ${join(home, '.bun', 'install', 'cache')}`))
        expect(at(`--bind ${join(home, '.claude')}`)).toBeLessThan(at(`--tmpfs ${join(home, '.claude', 'sessions')}`))
        at(`--tmpfs ${join(home, '.claude', 'projects')}`)
        at(`--bind ${join(home, '.claude', 'history.jsonl')}`)
        expect(at(`--bind ${join(repo, '.git')}`)).toBeLessThan(at(`--ro-bind ${join(repo, '.git', 'config')}`))
        at(`--ro-bind ${join(repo, '.git', 'hooks')}`)
        at(`--ro-bind ${join(worktree, '.git')}`)
        at(`--ro-bind ${join(gitDir, 'commondir')}`)
        at(`--bind ${worktree}`)
        at('--tmpfs /run')
        at('--dir /tmp/hapi-blobs')
        expect(args.at(-2)).toBe('--chdir')
    })

    it('isolates agy state per worktree, keeps settings read-only, and hides ~/.claude', () => {
        const root = mkdtempSync(join(tmpdir(), 'sbx-agy-test-'))
        dirs.push(root)
        const home = join(root, 'home')
        const worktree = join(root, 'worktree')
        const agyStateDir = join(root, 'agy-state')
        const agySettingsFile = join(root, 'agy-settings.json')
        mkdirSync(worktree, { recursive: true })
        mkdirSync(agyStateDir, { recursive: true })
        writeFileSync(agySettingsFile, JSON.stringify({ trustedWorkspaces: [worktree] }))

        const plan: BwrapPlan = {
            home,
            scratchHome: join(root, 'scratch'),
            bridgeDir: join(root, 'net'),
            cwd: worktree,
            gitCommonDir: null,
            gitDir: null,
            readOnly: [],
            claudeDir: null,
            agyStateDir,
            agySettingsFile,
            blankFile: join(root, 'blank'),
            loopbackPorts: [4000],
            files: [],
            emptyDirs: []
        }
        const args = buildBwrapArgs(plan)
        const list = mounts(args)
        const agyHomeDir = join(home, '.gemini', 'antigravity-cli')
        expect(list.indexOf('--tmpfs /home')).toBeLessThan(list.indexOf(`--bind ${home}`))
        expect(list.indexOf(`--bind ${home}`)).toBeLessThan(list.indexOf(`--bind ${agyHomeDir}`))
        expect(list.indexOf(`--bind ${agyHomeDir}`)).toBeLessThan(list.indexOf(`--ro-bind ${join(agyHomeDir, 'settings.json')}`))
        expect(list.some((entry) => entry.includes('.claude'))).toBe(false)
    })

    it('fails closed for agy when OAuth token is missing and isolates state when present', async () => {
        const hasBwrap = ['/usr/bin/bwrap', '/usr/local/bin/bwrap', '/bin/bwrap'].some((p) => existsSync(p))
        if (!hasBwrap) return

        const root = mkdtempSync(join(tmpdir(), 'sbx-agy-prep-'))
        dirs.push(root)
        const fakeHome = join(root, 'home')
        const worktree = join(root, 'worktree')
        const agyStateDir = join(root, 'agy-state')
        mkdirSync(fakeHome, { recursive: true })
        mkdirSync(worktree, { recursive: true })

        await expect(prepareBugfixSandbox({
            cwd: worktree,
            loopbackPorts: [43001],
            flavor: 'agy',
            homeDir: fakeHome,
            agyStateDir
        })).rejects.toThrow(/Antigravity OAuth token/)

        const hostAgyDir = join(fakeHome, '.gemini', 'antigravity-cli')
        mkdirSync(hostAgyDir, { recursive: true })
        writeFileSync(join(hostAgyDir, 'antigravity-oauth-token'), 'dummy-token', { mode: 0o600 })
        writeFileSync(join(hostAgyDir, 'history.jsonl'), 'other-user-secret')

        const sandbox = await prepareBugfixSandbox({
            cwd: worktree,
            loopbackPorts: [43001],
            flavor: 'agy',
            homeDir: fakeHome,
            agyStateDir
        })
        try {
            expect(sandbox.agyBrainDir).toBe(join(agyStateDir, 'brain'))
            expect(readFileSync(join(agyStateDir, 'antigravity-oauth-token'), 'utf8')).toBe('dummy-token')
            expect(statSync(join(agyStateDir, 'antigravity-oauth-token')).mode & 0o777).toBe(0o600)
            expect(existsSync(join(agyStateDir, 'history.jsonl'))).toBe(false)
            expect(JSON.parse(readFileSync(join(agyStateDir, 'settings.json'), 'utf8'))).toEqual({
                trustedWorkspaces: [worktree]
            })

            const wrapped = sandbox.wrap({
                command: 'agy',
                args: ['acp', '--disable-telemetry'],
                env: {
                    PATH: '/usr/bin',
                    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true',
                    CLI_API_TOKEN: 'secret',
                    DUGONG_API_URL: 'http://127.0.0.1:3008',
                    SSH_CLIENT: '1.2.3.4'
                }
            })
            expect(wrapped.command).toMatch(/bwrap$/)
            expect(wrapped.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('true')
            expect(wrapped.env.CLI_API_TOKEN).toBeUndefined()
            expect(wrapped.env.DUGONG_API_URL).toBeUndefined()
            expect(wrapped.env.SSH_CLIENT).toBeUndefined()
            expect(wrapped.args).toContain('--run')
            expect(wrapped.args.slice(-3)).toEqual(['agy', 'acp', '--disable-telemetry'])
        } finally {
            sandbox.close()
        }
    })
})
