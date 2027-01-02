import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    addManagedMcpServer,
    discoverRepoMcpServers,
    importManagedMcpServersFromJson,
    listManagedMcpServers,
    probeManagedMcpStatus,
    removeManagedMcpServer,
    syncManagedMcpServers
} from './mcpPool'

interface Sandbox {
    root: string
    baseDir: string
    hostHomeDir: string
    claudePath: string
    codexPath: string
    cursorPath: string
    repoPath: string
}

function createSandbox(): Sandbox {
    const root = mkdtempSync(join(tmpdir(), 'dugong-mcp-pool-'))
    const baseDir = join(root, 'mcp-pool')
    const hostHomeDir = join(root, 'host-home')
    const repoPath = join(root, 'sample-repo')
    mkdirSync(hostHomeDir, { recursive: true })
    mkdirSync(repoPath, { recursive: true })
    return {
        root,
        baseDir,
        hostHomeDir,
        claudePath: join(hostHomeDir, '.claude.json'),
        codexPath: join(hostHomeDir, '.codex', 'config.toml'),
        cursorPath: join(hostHomeDir, '.cursor', 'mcp.json'),
        repoPath
    }
}

function createExecutableStub(binDir: string, name: string): string {
    const fileName = process.platform === 'win32' ? `${name}.cmd` : name
    const filePath = join(binDir, fileName)
    writeFileSync(
        filePath,
        process.platform === 'win32' ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n',
        'utf8'
    )
    if (process.platform !== 'win32') {
        chmodSync(filePath, 0o755)
    }
    return filePath
}

describe('mcpPool', () => {
    let sandbox: Sandbox

    beforeEach(() => {
        sandbox = createSandbox()
    })

    afterEach(() => {
        rmSync(sandbox.root, { recursive: true, force: true })
    })

    describe('registry CRUD, permissions, validation, and JSON import', () => {
        it('stores servers in registry.json with 0o600 permissions, redacts secrets on read, supports overwrite, and removes cleanly', () => {
            const fixedT1 = new Date('2027-01-02T10:00:00.000Z')
            const fixedT2 = new Date('2027-01-02T11:00:00.000Z')

            const addedStdio = addManagedMcpServer(
                {
                    name: 'GitHub Tools',
                    transport: 'stdio',
                    command: 'npx',
                    args: ['-y', '@modelcontextprotocol/server-github'],
                    env: { GITHUB_TOKEN: 'test_token_super_secret_123' }
                },
                { baseDir: sandbox.baseDir, hostHomeDir: sandbox.hostHomeDir, now: () => fixedT1 }
            )
            expect(addedStdio.action).toBe('added')
            expect(addedStdio.server.id).toBe('github-tools')
            expect(addedStdio.server.envKeys).toEqual(['GITHUB_TOKEN'])
            expect(addedStdio.server.envCount).toBe(1)
            expect(JSON.stringify(addedStdio)).not.toContain('test_token_super_secret_123')

            const addedHttp = addManagedMcpServer(
                {
                    id: 'docs-api',
                    name: 'Docs API',
                    transport: 'http',
                    url: 'https://user:pass@mcp.example.com/v1?api_key=sk_query_secret',
                    headers: { Authorization: 'Bearer tok_secret_header_456', 'X-Org': 'eng' },
                    excludedAgents: ['cursor']
                },
                { baseDir: sandbox.baseDir, hostHomeDir: sandbox.hostHomeDir, now: () => fixedT1 }
            )
            expect(addedHttp.action).toBe('added')
            expect(addedHttp.server.headerKeys).toEqual(['Authorization', 'X-Org'])
            expect(addedHttp.server.url).toBe('https://mcp.example.com/v1?api_key=[redacted]')
            expect(JSON.stringify(addedHttp)).not.toContain('tok_secret_header_456')
            expect(JSON.stringify(addedHttp)).not.toContain('sk_query_secret')
            expect(JSON.stringify(addedHttp)).not.toContain('user:pass')

            const registryPath = join(sandbox.baseDir, 'registry.json')
            expect(existsSync(registryPath)).toBe(true)
            if (process.platform !== 'win32') {
                expect(statSync(registryPath).mode & 0o777).toBe(0o600)
                expect(statSync(sandbox.baseDir).mode & 0o777).toBe(0o700)
            }

            // Duplicate id without overwrite rejects conflict.
            expect(() =>
                addManagedMcpServer(
                    {
                        id: 'github-tools',
                        name: 'GitHub Tools',
                        transport: 'stdio',
                        command: 'node'
                    },
                    { baseDir: sandbox.baseDir, hostHomeDir: sandbox.hostHomeDir, now: () => fixedT2 }
                )
            ).toThrow(/already exists/i)

            // Updating with overwrite preserves createdAt and refreshes updatedAt.
            const updated = addManagedMcpServer(
                {
                    id: 'github-tools',
                    name: 'GitHub Tools',
                    transport: 'stdio',
                    command: 'node',
                    args: ['server.js'],
                    env: { GITHUB_TOKEN: 'test_token_updated_secret_999' }
                },
                { baseDir: sandbox.baseDir, hostHomeDir: sandbox.hostHomeDir, now: () => fixedT2, overwrite: true }
            )
            expect(updated.action).toBe('updated')
            expect(updated.server.createdAt).toBe(fixedT1.toISOString())
            expect(updated.server.updatedAt).toBe(fixedT2.toISOString())

            const listed = listManagedMcpServers({ baseDir: sandbox.baseDir, hostHomeDir: sandbox.hostHomeDir })
            expect(listed.map((s) => s.id)).toEqual(['docs-api', 'github-tools'])
            expect(JSON.stringify(listed)).not.toContain('test_token_updated_secret_999')
            expect(JSON.stringify(listed)).not.toContain('tok_secret_header_456')

            const removed = removeManagedMcpServer('GitHub Tools', {
                baseDir: sandbox.baseDir,
                hostHomeDir: sandbox.hostHomeDir
            })
            expect(removed.removed.id).toBe('github-tools')
            expect(listManagedMcpServers({ baseDir: sandbox.baseDir, hostHomeDir: sandbox.hostHomeDir }).map((s) => s.id)).toEqual(['docs-api'])
        })

        it('rejects unsafe server ids, invalid URLs, control characters, and supports atomic JSON block import', () => {
            const opts = { baseDir: sandbox.baseDir, hostHomeDir: sandbox.hostHomeDir }

            expect(() =>
                addManagedMcpServer({ id: '../escape', name: 'Bad', transport: 'stdio', command: 'node' }, opts)
            ).toThrow(/Invalid MCP server id/i)
            expect(() =>
                addManagedMcpServer({ id: 'constructor', name: 'Bad', transport: 'stdio', command: 'node' }, opts)
            ).toThrow(/Invalid MCP server id/i)
            expect(() =>
                addManagedMcpServer({ name: 'bad/name', transport: 'stdio', command: 'node' }, opts)
            ).toThrow(/Invalid MCP server name/i)
            expect(() =>
                addManagedMcpServer({ name: 'bad-url', transport: 'http', url: 'file:///etc/passwd' }, opts)
            ).toThrow(/http:\/\/ and https:\/\//i)
            expect(() =>
                addManagedMcpServer(
                    { name: 'bad-header', transport: 'http', url: 'https://mcp.example.com', headers: { Auth: 'a\r\nb' } },
                    opts
                )
            ).toThrow(/control characters/i)

            const blockJson = JSON.stringify({
                mcpServers: {
                    postgres: { command: 'npx', args: ['-y', 'pg-mcp'], env: { PGPASSWORD: 'secret_pg_password' } },
                    sentry: { url: 'https://mcp.sentry.dev/mcp', headers: { Authorization: 'Bearer snt_secret' } }
                }
            })
            const imported = importManagedMcpServersFromJson(blockJson, opts)
            expect(imported.added).toEqual(['postgres', 'sentry'])
            expect(imported.updated).toEqual([])
            expect(JSON.stringify(imported)).not.toContain('secret_pg_password')
            expect(JSON.stringify(imported)).not.toContain('snt_secret')

            // Single-server JSON object import with fallbackName.
            const singleImport = importManagedMcpServersFromJson(
                JSON.stringify({ url: 'https://mcp.linear.app/sse' }),
                { ...opts, fallbackName: 'linear' }
            )
            expect(singleImport.added).toEqual(['linear'])

            // Atomic failure: if second entry conflicts without overwrite, first entry must NOT be written.
            expect(() =>
                importManagedMcpServersFromJson(
                    JSON.stringify({
                        mcpServers: {
                            fresh_one: { command: 'node', args: ['fresh.js'] },
                            postgres: { command: 'node', args: ['dup.js'] }
                        }
                    }),
                    opts
                )
            ).toThrow(/already exists/i)
            expect(listManagedMcpServers(opts).map((s) => s.id)).toEqual(['linear', 'postgres', 'sentry'])
        })
    })

    describe('cross-agent safe idempotent sync (Claude, Codex, Cursor)', () => {
        it('syncs to Claude, Codex, and Cursor while preserving unmanaged entries, skipping conflicts, writing 0o600 backups, and keeping mtime unchanged on idempotent re-sync', () => {
            const poolOpts = { baseDir: sandbox.baseDir, hostHomeDir: sandbox.hostHomeDir }

            // Seed pre-existing user agent configs with custom entries AND a same-name conflict ("conflict_srv").
            const initialClaude = `${JSON.stringify({
                oauthAccount: { accountUuid: 'acct-1' },
                mcpServers: {
                    user_claude: { command: 'python3', args: ['custom.py'] },
                    conflict_srv: { command: 'user-owned-bin', args: ['--keep-me'] }
                }
            }, null, 2)}\n`
            writeFileSync(sandbox.claudePath, initialClaude, 'utf8')

            mkdirSync(join(sandbox.hostHomeDir, '.codex'), { recursive: true })
            const initialCodex = [
                '# User top comment',
                'model = "gpt-5.4"',
                'developer_instructions = """',
                '[mcp_servers.not_a_real_conflict]',
                '"""',
                '# [mcp_servers.github]',
                '',
                '[mcp_servers.user_codex]',
                'command = "node"',
                'args = ["mine.js"]',
                '',
                '[mcp_servers."conflict_srv"]',
                'command = "user-codex-bin"',
                '',
                '[profiles.fast]',
                'model = "gpt-5-mini"',
                ''
            ].join('\n')
            writeFileSync(sandbox.codexPath, initialCodex, 'utf8')

            mkdirSync(join(sandbox.hostHomeDir, '.cursor'), { recursive: true })
            const initialCursor = `${JSON.stringify({
                mcpServers: {
                    user_cursor: { url: 'https://user.cursor.local/mcp' },
                    conflict_srv: { url: 'https://keep.cursor.local/mcp' }
                }
            }, null, 2)}\n`
            writeFileSync(sandbox.cursorPath, initialCursor, 'utf8')

            // Register managed servers: github (stdio), docs (http), conflict_srv (conflicts with user), not_a_real_conflict (tests multiline string non-conflict).
            addManagedMcpServer(
                {
                    id: 'github',
                    name: 'GitHub',
                    transport: 'stdio',
                    command: 'npx',
                    args: ['-y', '@modelcontextprotocol/server-github'],
                    env: { GITHUB_TOKEN: 'test_token_sync_secret' }
                },
                poolOpts
            )
            addManagedMcpServer(
                {
                    id: 'docs',
                    name: 'Docs',
                    transport: 'http',
                    url: 'https://mcp.example.com/mcp',
                    headers: { Authorization: 'Bearer docs_sync_secret' }
                },
                poolOpts
            )
            addManagedMcpServer(
                {
                    id: 'conflict_srv',
                    name: 'Conflict Server',
                    transport: 'stdio',
                    command: 'dugong-would-override'
                },
                poolOpts
            )
            addManagedMcpServer(
                {
                    id: 'not_a_real_conflict',
                    name: 'Multiline Safe',
                    transport: 'stdio',
                    command: 'echo',
                    excludedAgents: ['claude', 'cursor']
                },
                poolOpts
            )

            const targetPaths = {
                claude: sandbox.claudePath,
                codex: sandbox.codexPath,
                cursor: sandbox.cursorPath
            }

            // 1. Dry-run previews diff without writing files or backups.
            const dryReport = syncManagedMcpServers({ ...poolOpts, targetPaths, dryRun: true })
            expect(dryReport.dryRun).toBe(true)
            for (const agentRes of dryReport.agents) {
                expect(agentRes.written).toBe(false)
                expect(agentRes.backupPath).toBeNull()
                expect(agentRes.skippedConflicts).toEqual(['conflict_srv'])
                expect(agentRes.added).toContain('github')
                expect(agentRes.added).toContain('docs')
            }
            expect(readFileSync(sandbox.claudePath, 'utf8')).toBe(initialClaude)
            expect(readFileSync(sandbox.codexPath, 'utf8')).toBe(initialCodex)
            expect(readFileSync(sandbox.cursorPath, 'utf8')).toBe(initialCursor)
            expect(existsSync(`${sandbox.claudePath}.bak`)).toBe(false)

            // 2. Real sync writes managed entries, preserves user entries & conflicts, and creates 0o600 backups.
            const report = syncManagedMcpServers({ ...poolOpts, targetPaths })
            const byAgent = Object.fromEntries(report.agents.map((a) => [a.agent, a]))

            expect(byAgent.claude.written).toBe(true)
            expect(byAgent.claude.added).toEqual(['docs', 'github'])
            expect(byAgent.claude.skippedConflicts).toEqual(['conflict_srv'])
            expect(byAgent.claude.backupPath).toBe(`${sandbox.claudePath}.bak`)
            expect(readFileSync(`${sandbox.claudePath}.bak`, 'utf8')).toBe(initialClaude)

            expect(byAgent.codex.written).toBe(true)
            expect(byAgent.codex.added).toEqual(['docs', 'github', 'not_a_real_conflict'])
            expect(byAgent.codex.skippedConflicts).toEqual(['conflict_srv'])
            expect(byAgent.codex.backupPath).toBe(`${sandbox.codexPath}.bak`)
            expect(readFileSync(`${sandbox.codexPath}.bak`, 'utf8')).toBe(initialCodex)

            expect(byAgent.cursor.written).toBe(true)
            expect(byAgent.cursor.added).toEqual(['docs', 'github'])
            expect(byAgent.cursor.skippedConflicts).toEqual(['conflict_srv'])
            expect(byAgent.cursor.backupPath).toBe(`${sandbox.cursorPath}.bak`)
            expect(readFileSync(`${sandbox.cursorPath}.bak`, 'utf8')).toBe(initialCursor)

            if (process.platform !== 'win32') {
                expect(statSync(`${sandbox.claudePath}.bak`).mode & 0o777).toBe(0o600)
                expect(statSync(`${sandbox.codexPath}.bak`).mode & 0o777).toBe(0o600)
                expect(statSync(`${sandbox.cursorPath}.bak`).mode & 0o777).toBe(0o600)
            }

            // Verify Claude JSON content preserves oauthAccount, user_claude, and user-owned conflict_srv.
            const claudeDoc = JSON.parse(readFileSync(sandbox.claudePath, 'utf8')) as {
                oauthAccount: { accountUuid: string }
                mcpServers: Record<string, Record<string, unknown>>
            }
            expect(claudeDoc.oauthAccount.accountUuid).toBe('acct-1')
            expect(claudeDoc.mcpServers.user_claude).toEqual({ command: 'python3', args: ['custom.py'] })
            expect(claudeDoc.mcpServers.conflict_srv).toEqual({ command: 'user-owned-bin', args: ['--keep-me'] })
            expect(claudeDoc.mcpServers.github).toMatchObject({
                type: 'stdio',
                command: 'npx',
                args: ['-y', '@modelcontextprotocol/server-github'],
                env: { GITHUB_TOKEN: 'test_token_sync_secret' }
            })
            expect(claudeDoc.mcpServers.docs).toMatchObject({
                type: 'http',
                url: 'https://mcp.example.com/mcp',
                headers: { Authorization: 'Bearer docs_sync_secret' }
            })

            // Verify Codex TOML preserves user comments, [profiles.fast], user_codex, and conflict_srv.
            const codexText = readFileSync(sandbox.codexPath, 'utf8')
            expect(codexText).toContain('# User top comment')
            expect(codexText).toContain('[profiles.fast]')
            expect(codexText).toContain('[mcp_servers.user_codex]')
            expect(codexText).toContain('[mcp_servers."conflict_srv"]')
            expect(codexText).not.toContain('[mcp_servers.conflict_srv]')
            expect(codexText).toContain('[mcp_servers.github]')
            expect(codexText).toContain('GITHUB_TOKEN = "test_token_sync_secret"')
            expect(codexText).toContain('[mcp_servers.docs.http_headers]')
            expect(codexText).toContain('Authorization = "Bearer docs_sync_secret"')
            expect(codexText).toContain('[mcp_servers.not_a_real_conflict]')

            // Verify Cursor JSON preserves user_cursor & conflict_srv.
            const cursorDoc = JSON.parse(readFileSync(sandbox.cursorPath, 'utf8')) as {
                mcpServers: Record<string, Record<string, unknown>>
            }
            expect(cursorDoc.mcpServers.user_cursor).toEqual({ url: 'https://user.cursor.local/mcp' })
            expect(cursorDoc.mcpServers.conflict_srv).toEqual({ url: 'https://keep.cursor.local/mcp' })
            expect(cursorDoc.mcpServers.github).toMatchObject({ command: 'npx' })

            // 3. Idempotent re-sync MUST NOT write disk or refresh mtime/inode!
            const pastDate = new Date(1_700_000_000_000)
            for (const filePath of [sandbox.claudePath, sandbox.codexPath, sandbox.cursorPath]) {
                utimesSync(filePath, pastDate, pastDate)
            }
            const beforeStats = {
                claude: statSync(sandbox.claudePath),
                codex: statSync(sandbox.codexPath),
                cursor: statSync(sandbox.cursorPath)
            }

            const secondReport = syncManagedMcpServers({ ...poolOpts, targetPaths })
            for (const agentRes of secondReport.agents) {
                expect(agentRes.written).toBe(false)
                expect(agentRes.backupPath).toBeNull()
                expect(agentRes.added).toEqual([])
                expect(agentRes.updated).toEqual([])
                expect(agentRes.removed).toEqual([])
                expect(agentRes.unchanged).toContain('github')
                expect(agentRes.unchanged).toContain('docs')
                expect(agentRes.skippedConflicts).toEqual(['conflict_srv'])
            }

            expect(statSync(sandbox.claudePath).mtimeMs).toBe(beforeStats.claude.mtimeMs)
            expect(statSync(sandbox.claudePath).ino).toBe(beforeStats.claude.ino)
            expect(statSync(sandbox.codexPath).mtimeMs).toBe(beforeStats.codex.mtimeMs)
            expect(statSync(sandbox.codexPath).ino).toBe(beforeStats.codex.ino)
            expect(statSync(sandbox.cursorPath).mtimeMs).toBe(beforeStats.cursor.mtimeMs)
            expect(statSync(sandbox.cursorPath).ino).toBe(beforeStats.cursor.ino)

            // 4. Excluding Codex on `docs` & removing `github` and `conflict_srv` withdraws ONLY dugong-owned entries!
            addManagedMcpServer(
                {
                    id: 'docs',
                    name: 'Docs',
                    transport: 'http',
                    url: 'https://mcp.example.com/mcp',
                    excludedAgents: ['codex']
                },
                { ...poolOpts, overwrite: true }
            )
            removeManagedMcpServer('github', poolOpts)
            removeManagedMcpServer('conflict_srv', poolOpts)
            removeManagedMcpServer('not_a_real_conflict', poolOpts)

            const withdrawReport = syncManagedMcpServers({ ...poolOpts, targetPaths })
            const withdrawByAgent = Object.fromEntries(withdrawReport.agents.map((a) => [a.agent, a]))

            expect(withdrawByAgent.claude.removed).toEqual(['github'])
            expect(withdrawByAgent.claude.updated).toEqual(['docs'])
            expect(withdrawByAgent.codex.removed).toEqual(['docs', 'github', 'not_a_real_conflict'])
            expect(withdrawByAgent.cursor.removed).toEqual(['github'])
            expect(withdrawByAgent.cursor.updated).toEqual(['docs'])

            // User's conflict_srv & user_* entries MUST STILL BE INTACT in every agent!
            const finalClaude = JSON.parse(readFileSync(sandbox.claudePath, 'utf8')) as {
                mcpServers: Record<string, unknown>
            }
            expect(finalClaude.mcpServers.github).toBeUndefined()
            expect(finalClaude.mcpServers.user_claude).toBeDefined()
            expect(finalClaude.mcpServers.conflict_srv).toEqual({ command: 'user-owned-bin', args: ['--keep-me'] })

            // Codex managed block is cleanly removed, restoring original user TOML verbatim!
            expect(readFileSync(sandbox.codexPath, 'utf8')).toBe(initialCodex)

            const finalCursor = JSON.parse(readFileSync(sandbox.cursorPath, 'utf8')) as {
                mcpServers: Record<string, unknown>
            }
            expect(finalCursor.mcpServers.github).toBeUndefined()
            expect(finalCursor.mcpServers.user_cursor).toBeDefined()
            expect(finalCursor.mcpServers.conflict_srv).toEqual({ url: 'https://keep.cursor.local/mcp' })
        })

        it('respects workspaceFilter (only / all-except) and env-based CLAUDE_CONFIG_DIR / CODEX_HOME resolution', () => {
            const repoA = join(sandbox.root, 'repo-a')
            const repoB = join(sandbox.root, 'repo-b')
            const claudeDir = join(sandbox.root, 'custom-claude')
            const codexDir = join(sandbox.root, 'custom-codex')
            mkdirSync(repoA, { recursive: true })
            mkdirSync(repoB, { recursive: true })

            const env = {
                CLAUDE_CONFIG_DIR: claudeDir,
                CODEX_HOME: codexDir
            }
            const poolOpts = { baseDir: sandbox.baseDir, hostHomeDir: sandbox.hostHomeDir, env }

            addManagedMcpServer(
                {
                    id: 'only-a',
                    name: 'Only Repo A',
                    transport: 'stdio',
                    command: 'node',
                    workspaceFilter: { mode: 'only', paths: [repoA] }
                },
                poolOpts
            )
            addManagedMcpServer(
                {
                    id: 'except-b',
                    name: 'Except Repo B',
                    transport: 'stdio',
                    command: 'node',
                    workspaceFilter: { mode: 'all-except', paths: [repoB] }
                },
                poolOpts
            )

            // List with repoPath annotates matchesWorkspace accurately.
            const listForA = listManagedMcpServers({ ...poolOpts, repoPath: repoA })
            expect(listForA.find((s) => s.id === 'only-a')?.matchesWorkspace).toBe(true)
            expect(listForA.find((s) => s.id === 'except-b')?.matchesWorkspace).toBe(true)

            const listForB = listManagedMcpServers({ ...poolOpts, repoPath: repoB })
            expect(listForB.find((s) => s.id === 'only-a')?.matchesWorkspace).toBe(false)
            expect(listForB.find((s) => s.id === 'except-b')?.matchesWorkspace).toBe(false)

            // Sync scoped to repoA writes both servers into CLAUDE_CONFIG_DIR and CODEX_HOME.
            const syncA = syncManagedMcpServers({ ...poolOpts, agents: ['claude', 'codex'], repoPath: repoA })
            expect(syncA.agents.find((a) => a.agent === 'claude')?.targetPath).toBe(join(claudeDir, '.claude.json'))
            expect(syncA.agents.find((a) => a.agent === 'codex')?.targetPath).toBe(join(codexDir, 'config.toml'))
            expect(syncA.agents.find((a) => a.agent === 'claude')?.added).toEqual(['except-b', 'only-a'])

            // Sync scoped to repoB withdraws both servers cleanly.
            const syncB = syncManagedMcpServers({ ...poolOpts, agents: ['claude', 'codex'], repoPath: repoB })
            expect(syncB.agents.find((a) => a.agent === 'claude')?.removed).toEqual(['except-b', 'only-a'])
            expect(syncB.agents.find((a) => a.agent === 'codex')?.removed).toEqual(['except-b', 'only-a'])
        })

        it('detects inline [mcp_servers] table and top-level dotted mcp_servers conflicts in Codex and refuses to corrupt malformed configs', () => {
            const poolOpts = { baseDir: sandbox.baseDir, hostHomeDir: sandbox.hostHomeDir }
            mkdirSync(join(sandbox.hostHomeDir, '.codex'), { recursive: true })
            writeFileSync(
                sandbox.codexPath,
                [
                    'mcp_servers.dotted_srv.command = "user-dotted"',
                    '',
                    '[mcp_servers]',
                    'inline_srv = { command = "user-inline" }',
                    ''
                ].join('\n'),
                'utf8'
            )

            addManagedMcpServer({ id: 'dotted_srv', name: 'Dotted', transport: 'stdio', command: 'npx' }, poolOpts)
            addManagedMcpServer({ id: 'inline_srv', name: 'Inline', transport: 'stdio', command: 'npx' }, poolOpts)
            addManagedMcpServer({ id: 'clean_srv', name: 'Clean', transport: 'stdio', command: 'npx' }, poolOpts)

            const res = syncManagedMcpServers({
                ...poolOpts,
                agents: ['codex'],
                targetPaths: { codex: sandbox.codexPath }
            })
            expect(res.agents[0].skippedConflicts).toEqual(['dotted_srv', 'inline_srv'])
            expect(res.agents[0].added).toEqual(['clean_srv'])

            // Malformed JSON in Claude config throws without corrupting file.
            const badJson = '{ not valid json'
            writeFileSync(sandbox.claudePath, badJson, 'utf8')
            expect(() =>
                syncManagedMcpServers({
                    ...poolOpts,
                    agents: ['claude'],
                    targetPaths: { claude: sandbox.claudePath }
                })
            ).toThrow(/invalid JSON/i)
            expect(readFileSync(sandbox.claudePath, 'utf8')).toBe(badJson)

            // Unclosed dugong marker in Codex TOML throws without corrupting file.
            const badToml = 'model = "gpt-5.4"\n# >>> dugong managed mcp servers (do not edit between markers) >>>\n'
            writeFileSync(sandbox.codexPath, badToml, 'utf8')
            expect(() =>
                syncManagedMcpServers({
                    ...poolOpts,
                    agents: ['codex'],
                    targetPaths: { codex: sandbox.codexPath }
                })
            ).toThrow(/Malformed dugong managed MCP block/i)
            expect(readFileSync(sandbox.codexPath, 'utf8')).toBe(badToml)
        })
    })

    describe('read-only repository discovery', () => {
        it('discovers .mcp.json and .cursor/mcp.json read-only, redacts secrets, and degrades gracefully on invalid/missing files', () => {
            const mcpJsonPath = join(sandbox.repoPath, '.mcp.json')
            const cursorDir = join(sandbox.repoPath, '.cursor')
            const cursorMcpPath = join(cursorDir, 'mcp.json')
            mkdirSync(cursorDir, { recursive: true })

            writeFileSync(
                mcpJsonPath,
                JSON.stringify({
                    mcpServers: {
                        postgres: {
                            command: 'npx',
                            args: ['-y', '@modelcontextprotocol/server-postgres'],
                            env: { DATABASE_URL: 'postgres://user:super_secret@localhost/db' }
                        },
                        broken: { description: 'no command or url' }
                    }
                }),
                'utf8'
            )
            writeFileSync(
                cursorMcpPath,
                JSON.stringify({
                    mcpServers: {
                        remote_docs: {
                            url: 'https://user:pw@docs.example.com/mcp?token=secret_tok',
                            headers: { 'X-Api-Key': 'raw_api_key_value' }
                        }
                    }
                }),
                'utf8'
            )

            const beforeEntries = readdirSync(sandbox.repoPath).sort()
            const beforeMtime = statSync(mcpJsonPath).mtimeMs

            const discovery = discoverRepoMcpServers(sandbox.repoPath)
            expect(discovery.repoPath).toBe(resolve(sandbox.repoPath))
            expect(discovery.files).toHaveLength(2)
            expect(discovery.servers.map((s) => `${s.source}:${s.name}:${s.transport}`)).toEqual([
                'repo-mcp-json:broken:unknown',
                'repo-mcp-json:postgres:stdio',
                'cursor-mcp-json:remote_docs:http'
            ])

            const postgres = discovery.servers.find((s) => s.name === 'postgres')
            expect(postgres?.envKeys).toEqual(['DATABASE_URL'])
            const remoteDocs = discovery.servers.find((s) => s.name === 'remote_docs')
            expect(remoteDocs?.headerKeys).toEqual(['X-Api-Key'])
            expect(remoteDocs?.url).toBe('https://docs.example.com/mcp?token=[redacted]')
            expect(discovery.warnings.some((w) => w.includes('broken'))).toBe(true)

            // Verify zero secret leakage & strictly read-only.
            const serialized = JSON.stringify(discovery)
            expect(serialized).not.toContain('super_secret')
            expect(serialized).not.toContain('raw_api_key_value')
            expect(serialized).not.toContain('secret_tok')
            expect(readdirSync(sandbox.repoPath).sort()).toEqual(beforeEntries)
            expect(statSync(mcpJsonPath).mtimeMs).toBe(beforeMtime)

            // Invalid JSON degrades gracefully with warning.
            writeFileSync(mcpJsonPath, '{ broken json', 'utf8')
            const degraded = discoverRepoMcpServers(sandbox.repoPath)
            expect(degraded.warnings.some((w) => w.includes('invalid JSON'))).toBe(true)
            expect(degraded.servers.map((s) => s.name)).toEqual(['remote_docs'])

            // Missing repo path degrades gracefully with warning.
            const missing = discoverRepoMcpServers(join(sandbox.root, 'does-not-exist'))
            expect(missing.servers).toEqual([])
            expect(missing.warnings.some((w) => w.includes('does not exist'))).toBe(true)
        })
    })

    describe('health probing and secret redaction', () => {
        it('probes stdio (PATH & absolute) and http (reachable/405/auth_required/unreachable/timeout) concurrently without leaking secrets', async () => {
            const binDir = join(sandbox.root, 'bin')
            mkdirSync(binDir, { recursive: true })
            const stubPath = createExecutableStub(binDir, 'mock-mcp-bin')
            const absStubPath = createExecutableStub(binDir, 'abs-mcp-bin')

            const poolOpts = { baseDir: sandbox.baseDir, hostHomeDir: sandbox.hostHomeDir }
            addManagedMcpServer(
                {
                    id: 'stdio-ok',
                    name: 'Stdio OK',
                    transport: 'stdio',
                    command: 'mock-mcp-bin',
                    env: { API_SECRET: 'env_secret_should_never_leak' }
                },
                poolOpts
            )
            addManagedMcpServer(
                {
                    id: 'stdio-abs',
                    name: 'Stdio Abs',
                    transport: 'stdio',
                    command: absStubPath
                },
                poolOpts
            )
            addManagedMcpServer(
                {
                    id: 'stdio-missing',
                    name: 'Stdio Missing',
                    transport: 'stdio',
                    command: 'definitely-nonexistent-mcp-cmd-xyz'
                },
                poolOpts
            )
            addManagedMcpServer(
                {
                    id: 'http-ok',
                    name: 'HTTP OK',
                    transport: 'http',
                    url: 'https://ok.example.com/mcp',
                    headers: { Authorization: 'Bearer ok_header_secret_111' }
                },
                poolOpts
            )
            addManagedMcpServer(
                {
                    id: 'http-405',
                    name: 'HTTP Method Not Allowed',
                    transport: 'http',
                    url: 'https://post-only.example.com/mcp'
                },
                poolOpts
            )
            addManagedMcpServer(
                {
                    id: 'http-auth',
                    name: 'HTTP Auth Required',
                    transport: 'http',
                    url: 'https://auth.example.com/mcp',
                    headers: { 'X-Token': 'auth_header_secret_222' }
                },
                poolOpts
            )
            addManagedMcpServer(
                {
                    id: 'http-down',
                    name: 'HTTP Down',
                    transport: 'http',
                    url: 'https://down.example.com/mcp?token=url_secret_333',
                    headers: { Authorization: 'Bearer down_header_secret_444' }
                },
                poolOpts
            )
            addManagedMcpServer(
                {
                    id: 'http-timeout',
                    name: 'HTTP Timeout',
                    transport: 'http',
                    url: 'https://slow.example.com/mcp'
                },
                poolOpts
            )
            addManagedMcpServer(
                {
                    id: 'disabled-srv',
                    name: 'Disabled Server',
                    transport: 'http',
                    url: 'https://disabled.example.com/mcp',
                    enabled: false
                },
                poolOpts
            )

            const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
                if (url.startsWith('https://ok.example.com')) {
                    return new Response(null, { status: 200 })
                }
                if (url.startsWith('https://post-only.example.com')) {
                    return new Response(null, { status: 405 })
                }
                if (url.startsWith('https://auth.example.com')) {
                    return new Response(null, { status: 401 })
                }
                if (url.startsWith('https://down.example.com')) {
                    throw new Error(`connect ECONNREFUSED ${url} header=Bearer down_header_secret_444`)
                }
                if (url.startsWith('https://slow.example.com')) {
                    return await new Promise<Response>((_resolve, reject) => {
                        init?.signal?.addEventListener('abort', () => {
                            const err = new Error('The operation was aborted')
                            err.name = 'AbortError'
                            reject(err)
                        })
                    })
                }
                throw new Error(`Unexpected fetch URL: ${url}`)
            }) as unknown as typeof fetch

            const report = await probeManagedMcpStatus({
                ...poolOpts,
                pathValue: binDir,
                fetchImpl: fetchMock,
                timeoutMs: 25
            })

            expect(report.ok).toBe(false)
            expect(report.summary).toEqual({
                total: 9,
                healthy: 4,
                unhealthy: 4,
                disabled: 1
            })

            const byId = Object.fromEntries(report.servers.map((s) => [s.id, s]))
            expect(byId['stdio-ok']).toMatchObject({
                status: 'ok',
                healthy: true,
                resolvedCommand: stubPath,
                envKeys: ['API_SECRET']
            })
            expect(byId['stdio-abs']).toMatchObject({ status: 'ok', healthy: true, resolvedCommand: absStubPath })
            expect(byId['stdio-missing']).toMatchObject({ status: 'command_not_found', healthy: false })
            expect(byId['stdio-missing'].remediation).toContain('definitely-nonexistent-mcp-cmd-xyz')

            expect(byId['http-ok']).toMatchObject({
                status: 'reachable',
                healthy: true,
                httpStatus: 200,
                headerKeys: ['Authorization']
            })
            expect(byId['http-405']).toMatchObject({ status: 'reachable', healthy: true, httpStatus: 405 })
            expect(byId['http-auth']).toMatchObject({
                status: 'auth_required',
                healthy: false,
                httpStatus: 401,
                headerKeys: ['X-Token']
            })
            expect(byId['http-down']).toMatchObject({ status: 'unreachable', healthy: false })
            expect(byId['http-timeout']).toMatchObject({ status: 'unreachable', healthy: false })
            expect(byId['http-timeout'].detail).toContain('timed out')
            expect(byId['disabled-srv']).toMatchObject({ status: 'disabled', healthy: true })

            // Disabled server was never fetched.
            expect(fetchMock).toHaveBeenCalledTimes(5)

            // Strict secret redaction across entire status payload (including scrubbed error details!).
            const serialized = JSON.stringify(report)
            expect(serialized).not.toContain('env_secret_should_never_leak')
            expect(serialized).not.toContain('ok_header_secret_111')
            expect(serialized).not.toContain('auth_header_secret_222')
            expect(serialized).not.toContain('url_secret_333')
            expect(serialized).not.toContain('down_header_secret_444')
        })
    })
})
