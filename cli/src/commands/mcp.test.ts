import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { runHappyMcpStdioBridgeMock } = vi.hoisted(() => ({
    runHappyMcpStdioBridgeMock: vi.fn(async (_args: string[]) => {})
}))

vi.mock('@/codex/happyMcpStdioBridge', () => ({
    runHappyMcpStdioBridge: runHappyMcpStdioBridgeMock
}))

import { mcpCommand } from './mcp'
import { resolveCommand } from './registry'

function stripAnsi(value: string): string {
    return value.replace(/\u001B\[[0-9;]*m/g, '')
}

describe('dugong mcp CLI command', () => {
    let root: string
    let dugongHome: string
    let fakeHome: string
    let claudeDir: string
    let codexDir: string
    let repoDir: string
    let binDir: string

    let savedEnv: Record<string, string | undefined>
    let stdoutLines: string[]
    let stderrLines: string[]
    let logSpy: ReturnType<typeof vi.spyOn>
    let errSpy: ReturnType<typeof vi.spyOn>
    let exitSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
        runHappyMcpStdioBridgeMock.mockClear()

        root = mkdtempSync(join(tmpdir(), 'dugong-mcp-cli-'))
        dugongHome = join(root, 'dugong-home')
        fakeHome = join(root, 'home')
        claudeDir = join(root, 'claude-cfg')
        codexDir = join(root, 'codex-cfg')
        repoDir = join(root, 'repo')
        binDir = join(root, 'bin')
        mkdirSync(dugongHome, { recursive: true })
        mkdirSync(fakeHome, { recursive: true })
        mkdirSync(claudeDir, { recursive: true })
        mkdirSync(codexDir, { recursive: true })
        mkdirSync(repoDir, { recursive: true })
        mkdirSync(binDir, { recursive: true })

        const stubName = process.platform === 'win32' ? 'stub-mcp.cmd' : 'stub-mcp'
        const stubPath = join(binDir, stubName)
        writeFileSync(
            stubPath,
            process.platform === 'win32' ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n',
            'utf8'
        )
        if (process.platform !== 'win32') {
            chmodSync(stubPath, 0o755)
        }

        const envKeys = ['DUGONG_HOME', 'HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PATH', 'DUGONG_INVOKED_CWD']
        savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
        process.env.DUGONG_HOME = dugongHome
        process.env.HOME = fakeHome
        process.env.USERPROFILE = fakeHome
        process.env.CLAUDE_CONFIG_DIR = claudeDir
        process.env.CODEX_HOME = codexDir
        process.env.PATH = binDir
        process.env.DUGONG_INVOKED_CWD = repoDir

        stdoutLines = []
        stderrLines = []
        logSpy = vi.spyOn(console, 'log').mockImplementation((...args) => {
            stdoutLines.push(args.map(String).join(' '))
        })
        errSpy = vi.spyOn(console, 'error').mockImplementation((...args) => {
            stderrLines.push(args.map(String).join(' '))
        })
        exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`EXIT:${code ?? 0}`)
        }) as never)
    })

    afterEach(() => {
        logSpy.mockRestore()
        errSpy.mockRestore()
        exitSpy.mockRestore()
        vi.unstubAllGlobals()

        for (const [key, value] of Object.entries(savedEnv)) {
            if (value === undefined) {
                delete process.env[key]
            } else {
                process.env[key] = value
            }
        }
        rmSync(root, { recursive: true, force: true })
    })

    async function runMcp(commandArgs: string[]): Promise<string> {
        stdoutLines.length = 0
        stderrLines.length = 0
        const resolved = resolveCommand(['mcp', ...commandArgs])
        expect(resolved.command.name).toBe('mcp')
        await mcpCommand.run(resolved.context)
        return stripAnsi(stdoutLines.join('\n'))
    }

    it('preserves stdio bridge pass-through verbatim when no management subcommand is given', async () => {
        await runMcp([])
        expect(runHappyMcpStdioBridgeMock).toHaveBeenLastCalledWith([])

        await runMcp(['--url', 'http://127.0.0.1:4321'])
        expect(runHappyMcpStdioBridgeMock).toHaveBeenLastCalledWith(['--url', 'http://127.0.0.1:4321'])

        await runMcp(['--tools', 'change_title,list_peers', '--url', 'http://127.0.0.1:9999'])
        expect(runHappyMcpStdioBridgeMock).toHaveBeenLastCalledWith([
            '--tools',
            'change_title,list_peers',
            '--url',
            'http://127.0.0.1:9999'
        ])

        await runMcp(['--help'])
        expect(runHappyMcpStdioBridgeMock).toHaveBeenLastCalledWith(['--help'])
        expect(runHappyMcpStdioBridgeMock).toHaveBeenCalledTimes(4)
    })

    it('supports add, list (--repo), sync (--dry-run / --agent), status, discover, and remove in text and --json modes without leaking secrets', async () => {
        // Seed a repository .mcp.json file.
        writeFileSync(
            join(repoDir, '.mcp.json'),
            JSON.stringify({
                mcpServers: {
                    repo_db: {
                        command: 'sqlite-mcp',
                        env: { DB_PASS: 'repo_secret_pw' }
                    }
                }
            }),
            'utf8'
        )

        // 1. Add stdio server and http server via CLI flags (redacted JSON output).
        const addStdioRaw = await runMcp([
            'add',
            'github',
            '--command',
            'stub-mcp',
            '--arg',
            '--stdio',
            '--env',
            'GITHUB_TOKEN=test_token_cli_secret_value',
            '--exclude-agent',
            'cursor',
            '--json'
        ])
        const addStdio = JSON.parse(addStdioRaw) as {
            action: string
            server: { id: string; transport: string; envKeys: string[]; excludedAgents: string[] }
        }
        expect(addStdio.action).toBe('added')
        expect(addStdio.server).toMatchObject({
            id: 'github',
            transport: 'stdio',
            envKeys: ['GITHUB_TOKEN'],
            excludedAgents: ['cursor']
        })
        expect(addStdioRaw).not.toContain('test_token_cli_secret_value')

        const addHttpRaw = await runMcp([
            'add',
            'docs',
            '--url',
            'https://docs.example.com/mcp',
            '--header',
            'Authorization: Bearer docs_cli_secret_value',
            '--json'
        ])
        expect(addHttpRaw).not.toContain('docs_cli_secret_value')
        expect(JSON.parse(addHttpRaw).server).toMatchObject({
            id: 'docs',
            transport: 'http',
            headerKeys: ['Authorization']
        })

        // 2. Import additional server via --from-json.
        const importOut = await runMcp([
            'add',
            '--from-json',
            JSON.stringify({ mcpServers: { missing_cli: { command: 'no-such-binary-xyz' } } }),
            '--json'
        ])
        expect(JSON.parse(importOut).added).toEqual(['missing_cli'])

        // 3. `list --repo <repoDir> --json` combines host pool + repo discovery, zero secret leaks.
        const listJsonRaw = await runMcp(['list', '--repo', repoDir, '--json'])
        const listJson = JSON.parse(listJsonRaw) as {
            servers: Array<{ id: string }>
            repo: { servers: Array<{ name: string; envKeys: string[] }> }
        }
        expect(listJson.servers.map((s) => s.id)).toEqual(['docs', 'github', 'missing_cli'])
        expect(listJson.repo.servers).toEqual([
            expect.objectContaining({ name: 'repo_db', envKeys: ['DB_PASS'] })
        ])
        expect(listJsonRaw).not.toContain('test_token_cli_secret_value')
        expect(listJsonRaw).not.toContain('docs_cli_secret_value')
        expect(listJsonRaw).not.toContain('repo_secret_pw')

        const listText = await runMcp(['list', '--repo', repoDir])
        expect(listText).toContain('Managed MCP servers (3):')
        expect(listText).toContain('Repository MCP servers')
        expect(listText).toContain('repo_db')
        expect(listText).not.toContain('test_token_cli_secret_value')

        // 4. `discover` defaults to DUGONG_INVOKED_CWD and also accepts explicit path.
        const discoverJson = JSON.parse(await runMcp(['discover', '--json'])) as {
            servers: Array<{ name: string; transport: string }>
        }
        expect(discoverJson.servers).toEqual([
            expect.objectContaining({ name: 'repo_db', transport: 'stdio' })
        ])

        // 5. `sync --dry-run --json` followed by real `sync --agent claude,codex --json`.
        const drySync = JSON.parse(await runMcp(['sync', '--dry-run', '--json'])) as {
            dryRun: boolean
            agents: Array<{ agent: string; written: boolean; added: string[] }>
        }
        expect(drySync.dryRun).toBe(true)
        expect(drySync.agents.find((a) => a.agent === 'cursor')?.added).toEqual(['docs', 'missing_cli'])
        expect(drySync.agents.every((a) => a.written === false)).toBe(true)

        const realSync = JSON.parse(await runMcp(['sync', '--agent', 'claude,codex', '--json'])) as {
            dryRun: boolean
            agents: Array<{ agent: string; written: boolean; added: string[]; targetPath: string }>
        }
        expect(realSync.agents.map((a) => a.agent)).toEqual(['claude', 'codex'])
        expect(realSync.agents[0].written).toBe(true)
        expect(readFileSync(join(claudeDir, '.claude.json'), 'utf8')).toContain('github')
        expect(readFileSync(join(codexDir, 'config.toml'), 'utf8')).toContain('[mcp_servers.github]')

        // 6. `status --json` & text probe with mocked fetch.
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(null, { status: 401 })) as unknown as typeof fetch
        )
        const statusRaw = await runMcp(['status', '--timeout', '1000', '--json'])
        const status = JSON.parse(statusRaw) as {
            ok: boolean
            summary: { total: number; healthy: number; unhealthy: number }
            servers: Array<{ id: string; status: string }>
        }
        expect(status.ok).toBe(false)
        expect(status.summary).toMatchObject({ total: 3, healthy: 1, unhealthy: 2 })
        expect(Object.fromEntries(status.servers.map((s) => [s.id, s.status]))).toEqual({
            docs: 'auth_required',
            github: 'ok',
            missing_cli: 'command_not_found'
        })
        expect(statusRaw).not.toContain('test_token_cli_secret_value')
        expect(statusRaw).not.toContain('docs_cli_secret_value')

        const statusText = await runMcp(['status'])
        expect(statusText).toContain('[ok] github')
        expect(statusText).toContain('[auth_required] docs')
        expect(statusText).toContain('[command_not_found] missing_cli')

        // 7. `remove` + follow-up `sync` withdraws removed server from agent configs.
        const removeJson = JSON.parse(await runMcp(['remove', 'github', '--json'])) as {
            removed: { id: string }
        }
        expect(removeJson.removed.id).toBe('github')

        const syncAfterRemove = JSON.parse(await runMcp(['sync', '--agent', 'claude,codex', '--json'])) as {
            agents: Array<{ agent: string; removed: string[] }>
        }
        expect(syncAfterRemove.agents[0].removed).toEqual(['github'])
        expect(syncAfterRemove.agents[1].removed).toEqual(['github'])
        expect(runHappyMcpStdioBridgeMock).not.toHaveBeenCalled()
    })

    it('exits 1 with an error message on invalid management flags without falling back to stdio bridge', async () => {
        await expect(runMcp(['add', 'bad-srv', '--command', 'node', '--url', 'https://a.example.com'])).rejects.toThrow(
            'EXIT:1'
        )
        expect(stripAnsi(stderrLines.join('\n'))).toContain('not both')

        await expect(
            runMcp(['add', 'bad-header-stdio', '--command', 'node', '--header', 'Authorization: Bearer tok'])
        ).rejects.toThrow('EXIT:1')
        expect(stripAnsi(stderrLines.join('\n'))).toContain('--header is only valid with --url')

        await expect(
            runMcp(['add', 'bad-arg-http', '--url', 'https://a.example.com', '--arg', '-y'])
        ).rejects.toThrow('EXIT:1')
        expect(stripAnsi(stderrLines.join('\n'))).toContain('--arg and --env are only valid with --command')

        await expect(runMcp(['sync', '--agent', 'unknown-agent'])).rejects.toThrow('EXIT:1')
        expect(stripAnsi(stderrLines.join('\n'))).toContain('Invalid agent')

        await expect(runMcp(['remove', 'nonexistent'])).rejects.toThrow('EXIT:1')
        expect(stripAnsi(stderrLines.join('\n'))).toContain('not found')

        expect(runHappyMcpStdioBridgeMock).not.toHaveBeenCalled()
    })
})
