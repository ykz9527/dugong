import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isAllowedHost, parseConnectTarget } from './bridge'
import { addDirArgs, buildBwrapArgs, DEFAULT_ALLOWED_DOMAINS, fileArgs, sandboxEnv, type BwrapPlan } from './bugfix'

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
            HTTPS_PROXY: 'http://corp:8080',
            DUGONG_SESSION_ID: 'kept'
        }, '/home/u')
        expect(env).toMatchObject({ PATH: '/usr/bin', HOME: '/home/u', DUGONG_SESSION_ID: 'kept', HTTPS_PROXY: 'http://127.0.0.1:3128', NO_PROXY: 'localhost,127.0.0.1' })
        for (const key of ['CLI_API_TOKEN', 'GH_TOKEN', 'ANTHROPIC_API_KEY', 'SSH_AUTH_SOCK', 'DBUS_SESSION_BUS_ADDRESS', 'DUGONG_API_URL', 'DUGONG_BUG_INTAKE_TOKEN']) {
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
})
