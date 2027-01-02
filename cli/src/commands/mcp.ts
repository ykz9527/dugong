import { resolve } from 'node:path'
import chalk from 'chalk'
import {
    addManagedMcpServer,
    discoverRepoMcpServers,
    importManagedMcpServersFromJson,
    listManagedMcpServers,
    MANAGED_MCP_AGENTS,
    probeManagedMcpStatus,
    removeManagedMcpServer,
    syncManagedMcpServers,
    type AddManagedMcpServerInput,
    type AgentSyncResult,
    type DiscoveredRepoMcpServer,
    type ManagedMcpAgent,
    type ManagedMcpWorkspaceFilter,
    type McpPoolStatusReport,
    type McpServerProbeResult,
    type McpSyncReport,
    type RedactedManagedMcpServer,
    type RepoMcpDiscoveryResult
} from '@/agent/mcpPool'
import { runHappyMcpStdioBridge } from '@/codex/happyMcpStdioBridge'
import { getInvokedCwd } from '@/utils/invokedCwd'
import type { CommandDefinition } from './types'

const MANAGEMENT_SUBCOMMANDS = new Set([
    'list',
    'add',
    'remove',
    'sync',
    'status',
    'discover'
])

const VALID_AGENT_SET = new Set<string>(MANAGED_MCP_AGENTS)

function parseFlagValue(args: readonly string[], index: number, flagName: string): { value: string; nextIndex: number } {
    const arg = args[index]
    const eqIdx = arg.indexOf('=')
    if (eqIdx !== -1) {
        const value = arg.slice(eqIdx + 1)
        if (!value) {
            throw new Error(`Missing value for ${flagName}`)
        }
        return { value, nextIndex: index }
    }
    const next = args[index + 1]
    if (next === undefined) {
        throw new Error(`Missing value for ${flagName}`)
    }
    return { value: next, nextIndex: index + 1 }
}

function parseAgentList(raw: string): ManagedMcpAgent[] {
    const parts = raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    if (parts.length === 0) {
        throw new Error(`Expected agent name (${MANAGED_MCP_AGENTS.join('|')})`)
    }
    const agents: ManagedMcpAgent[] = []
    for (const part of parts) {
        if (!VALID_AGENT_SET.has(part)) {
            throw new Error(`Invalid agent "${part}". Expected one of: ${MANAGED_MCP_AGENTS.join(', ')}.`)
        }
        agents.push(part as ManagedMcpAgent)
    }
    return agents
}

function parseKeyValuePair(raw: string, separator: '=' | ':', flagName: string): [string, string] {
    const idx = raw.indexOf(separator)
    if (idx <= 0) {
        throw new Error(`Invalid ${flagName} value "${raw}". Expected KEY${separator}VALUE.`)
    }
    const key = raw.slice(0, idx).trim()
    const rawValue = raw.slice(idx + 1)
    const value = separator === ':' ? rawValue.trimStart() : rawValue
    if (!key) {
        throw new Error(`Invalid ${flagName} value "${raw}": key cannot be empty.`)
    }
    return [key, value]
}

function resolveUserPath(rawPath: string): string {
    return resolve(getInvokedCwd(), rawPath)
}

function formatManagedServerLine(server: RedactedManagedMcpServer): string {
    const statusBadge = server.enabled ? chalk.green('enabled') : chalk.gray('disabled')
    const endpoint = server.transport === 'stdio'
        ? `${server.command ?? ''}${server.args && server.args.length > 0 ? ` ${server.args.join(' ')}` : ''}`
        : (server.url ?? '')
    const details: string[] = [server.transport, statusBadge]
    if (server.envKeys.length > 0) {
        details.push(`env:[${server.envKeys.join(',')}]`)
    }
    if (server.headerKeys.length > 0) {
        details.push(`headers:[${server.headerKeys.join(',')}]`)
    }
    if (server.excludedAgents.length > 0) {
        details.push(`excluded:${server.excludedAgents.join(',')}`)
    }
    if (server.workspaceFilter) {
        details.push(`workspaces:${server.workspaceFilter.mode}(${server.workspaceFilter.paths.length})`)
    }
    if (server.matchesWorkspace === false) {
        details.push(chalk.yellow('excluded-for-repo'))
    }
    return `  ${chalk.bold(server.id)} (${server.name}) [${details.join(', ')}] -> ${endpoint}`
}

function formatRepoServerLine(server: DiscoveredRepoMcpServer): string {
    const endpoint = server.transport === 'stdio'
        ? `${server.command ?? ''}${server.args && server.args.length > 0 ? ` ${server.args.join(' ')}` : ''}`
        : server.transport === 'http'
            ? (server.url ?? '')
            : '(missing command/url)'
    const secrets: string[] = []
    if (server.envKeys.length > 0) secrets.push(`env:[${server.envKeys.join(',')}]`)
    if (server.headerKeys.length > 0) secrets.push(`headers:[${server.headerKeys.join(',')}]`)
    const suffix = secrets.length > 0 ? ` {${secrets.join(', ')}}` : ''
    return `  ${chalk.bold(server.name)} [${server.transport}, ${server.sourceFile}] -> ${endpoint}${suffix}`
}

function renderRepoDiscoveryText(repo: RepoMcpDiscoveryResult): void {
    console.log(chalk.bold(`Repository MCP servers (${repo.repoPath}):`))
    if (repo.servers.length === 0) {
        console.log('  (none discovered)')
    } else {
        for (const server of repo.servers) {
            console.log(formatRepoServerLine(server))
        }
    }
    for (const warning of repo.warnings) {
        console.log(chalk.yellow(`  warning: ${warning}`))
    }
}

function handleList(rest: readonly string[]): void {
    let repoPath: string | undefined
    let json = false

    for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]
        if (arg === '--json') {
            json = true
        } else if (arg === '--repo' || arg.startsWith('--repo=')) {
            const parsed = parseFlagValue(rest, i, '--repo')
            repoPath = resolveUserPath(parsed.value)
            i = parsed.nextIndex
        } else {
            throw new Error(`Unknown option for "mcp list": ${arg}`)
        }
    }

    const servers = listManagedMcpServers({ repoPath })
    const repo = repoPath ? discoverRepoMcpServers(repoPath) : undefined

    if (json) {
        console.log(JSON.stringify(repo ? { servers, repo } : { servers }, null, 2))
        return
    }

    console.log(chalk.bold(`Managed MCP servers (${servers.length}):`))
    if (servers.length === 0) {
        console.log('  (none configured)')
    } else {
        for (const server of servers) {
            console.log(formatManagedServerLine(server))
        }
    }
    if (repo) {
        console.log('')
        renderRepoDiscoveryText(repo)
    }
}

interface ParsedAddCommandArgs {
    readonly name?: string
    readonly id?: string
    readonly command?: string
    readonly args: string[]
    readonly url?: string
    readonly env: Record<string, string>
    readonly headers: Record<string, string>
    readonly excludedAgents: ManagedMcpAgent[]
    readonly onlyWorkspaces: string[]
    readonly excludeWorkspaces: string[]
    readonly disabled: boolean
    readonly overwrite: boolean
    readonly fromJson?: string
    readonly json: boolean
}

function parseAddCommandArgs(rest: readonly string[]): ParsedAddCommandArgs {
    const positionals: string[] = []
    let id: string | undefined
    let command: string | undefined
    const args: string[] = []
    let url: string | undefined
    const env: Record<string, string> = {}
    const headers: Record<string, string> = {}
    const excludedAgents: ManagedMcpAgent[] = []
    const onlyWorkspaces: string[] = []
    const excludeWorkspaces: string[] = []
    let disabled = false
    let overwrite = false
    let fromJson: string | undefined
    let json = false

    for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]
        if (arg === '--json') {
            json = true
        } else if (arg === '--overwrite' || arg === '--replace') {
            overwrite = true
        } else if (arg === '--disabled') {
            disabled = true
        } else if (arg === '--id' || arg.startsWith('--id=')) {
            const parsed = parseFlagValue(rest, i, '--id')
            id = parsed.value
            i = parsed.nextIndex
        } else if (arg === '--command' || arg.startsWith('--command=')) {
            const parsed = parseFlagValue(rest, i, '--command')
            command = parsed.value
            i = parsed.nextIndex
        } else if (arg === '--arg' || arg.startsWith('--arg=')) {
            const parsed = parseFlagValue(rest, i, '--arg')
            args.push(parsed.value)
            i = parsed.nextIndex
        } else if (arg === '--url' || arg.startsWith('--url=')) {
            const parsed = parseFlagValue(rest, i, '--url')
            url = parsed.value
            i = parsed.nextIndex
        } else if (arg === '--env' || arg.startsWith('--env=')) {
            const parsed = parseFlagValue(rest, i, '--env')
            const [key, value] = parseKeyValuePair(parsed.value, '=', '--env')
            env[key] = value
            i = parsed.nextIndex
        } else if (arg === '--header' || arg.startsWith('--header=')) {
            const parsed = parseFlagValue(rest, i, '--header')
            const [key, value] = parseKeyValuePair(parsed.value, ':', '--header')
            headers[key] = value
            i = parsed.nextIndex
        } else if (arg === '--exclude-agent' || arg.startsWith('--exclude-agent=')) {
            const parsed = parseFlagValue(rest, i, '--exclude-agent')
            excludedAgents.push(...parseAgentList(parsed.value))
            i = parsed.nextIndex
        } else if (arg === '--only-workspace' || arg.startsWith('--only-workspace=')) {
            const parsed = parseFlagValue(rest, i, '--only-workspace')
            onlyWorkspaces.push(resolveUserPath(parsed.value))
            i = parsed.nextIndex
        } else if (arg === '--exclude-workspace' || arg.startsWith('--exclude-workspace=')) {
            const parsed = parseFlagValue(rest, i, '--exclude-workspace')
            excludeWorkspaces.push(resolveUserPath(parsed.value))
            i = parsed.nextIndex
        } else if (arg === '--from-json' || arg.startsWith('--from-json=')) {
            const parsed = parseFlagValue(rest, i, '--from-json')
            fromJson = parsed.value
            i = parsed.nextIndex
        } else if (arg.startsWith('-')) {
            throw new Error(`Unknown option for "mcp add": ${arg}`)
        } else {
            positionals.push(arg)
        }
    }

    if (positionals.length > 1) {
        throw new Error('Usage: dugong mcp add <name> (--command <cmd> [--arg <val> ...] | --url <http(s)://...>)')
    }
    if (onlyWorkspaces.length > 0 && excludeWorkspaces.length > 0) {
        throw new Error('Cannot combine --only-workspace and --exclude-workspace.')
    }

    return {
        name: positionals[0],
        id,
        command,
        args,
        url,
        env,
        headers,
        excludedAgents,
        onlyWorkspaces,
        excludeWorkspaces,
        disabled,
        overwrite,
        fromJson,
        json
    }
}

function buildWorkspaceFilter(parsed: ParsedAddCommandArgs): ManagedMcpWorkspaceFilter | undefined {
    if (parsed.onlyWorkspaces.length > 0) {
        return { mode: 'only', paths: parsed.onlyWorkspaces }
    }
    if (parsed.excludeWorkspaces.length > 0) {
        return { mode: 'all-except', paths: parsed.excludeWorkspaces }
    }
    return undefined
}

function handleAdd(rest: readonly string[]): void {
    const parsed = parseAddCommandArgs(rest)
    const workspaceFilter = buildWorkspaceFilter(parsed)

    if (parsed.fromJson !== undefined) {
        if (parsed.command || parsed.url) {
            throw new Error('Cannot combine --from-json with --command or --url.')
        }
        const imported = importManagedMcpServersFromJson(parsed.fromJson, {
            fallbackName: parsed.name,
            overwrite: parsed.overwrite,
            excludedAgents: parsed.excludedAgents.length > 0 ? parsed.excludedAgents : undefined,
            workspaceFilter,
            enabled: parsed.disabled ? false : undefined
        })
        if (parsed.json) {
            console.log(JSON.stringify(imported, null, 2))
            return
        }
        console.log(
            chalk.green(
                `Imported ${imported.servers.length} MCP server(s) (added: ${imported.added.length}, updated: ${imported.updated.length})`
            )
        )
        for (const server of imported.servers) {
            console.log(formatManagedServerLine(server))
        }
        return
    }

    if (!parsed.name) {
        throw new Error('Usage: dugong mcp add <name> (--command <cmd> [--arg <val> ...] | --url <http(s)://...>)')
    }
    if (parsed.command && parsed.url) {
        throw new Error('Specify either --command or --url, not both.')
    }
    if (!parsed.command && !parsed.url) {
        throw new Error('Either --command <cmd> or --url <http(s)://...> is required.')
    }
    if (parsed.command && Object.keys(parsed.headers).length > 0) {
        throw new Error('--header is only valid with --url (http transport).')
    }
    if (parsed.url && (parsed.args.length > 0 || Object.keys(parsed.env).length > 0)) {
        throw new Error('--arg and --env are only valid with --command (stdio transport).')
    }

    const input: AddManagedMcpServerInput = parsed.command
        ? {
            id: parsed.id,
            name: parsed.name,
            transport: 'stdio',
            command: parsed.command,
            args: parsed.args.length > 0 ? parsed.args : undefined,
            env: Object.keys(parsed.env).length > 0 ? parsed.env : undefined,
            enabled: !parsed.disabled,
            excludedAgents: parsed.excludedAgents.length > 0 ? parsed.excludedAgents : undefined,
            workspaceFilter
        }
        : {
            id: parsed.id,
            name: parsed.name,
            transport: 'http',
            url: parsed.url,
            headers: Object.keys(parsed.headers).length > 0 ? parsed.headers : undefined,
            enabled: !parsed.disabled,
            excludedAgents: parsed.excludedAgents.length > 0 ? parsed.excludedAgents : undefined,
            workspaceFilter
        }

    const result = addManagedMcpServer(input, { overwrite: parsed.overwrite })
    if (parsed.json) {
        console.log(JSON.stringify(result, null, 2))
        return
    }
    const verb = result.action === 'updated' ? 'Updated' : 'Added'
    console.log(chalk.green(`${verb} MCP server "${result.server.id}" (${result.server.transport})`))
    console.log(formatManagedServerLine(result.server))
}

function handleRemove(rest: readonly string[]): void {
    let json = false
    const positionals: string[] = []
    for (const arg of rest) {
        if (arg === '--json') {
            json = true
        } else if (arg.startsWith('-')) {
            throw new Error(`Unknown option for "mcp remove": ${arg}`)
        } else {
            positionals.push(arg)
        }
    }
    if (positionals.length !== 1) {
        throw new Error('Usage: dugong mcp remove <name> [--json]')
    }

    const result = removeManagedMcpServer(positionals[0])
    if (json) {
        console.log(JSON.stringify(result, null, 2))
        return
    }
    console.log(chalk.green(`Removed MCP server "${result.removed.id}" from host registry.`))
    console.log(chalk.gray('  Run "dugong mcp sync" to withdraw synced entries from agent configs.'))
}

function formatAgentSyncLine(agentResult: AgentSyncResult): string {
    const modeTag = agentResult.dryRun ? '[dry-run] ' : ''
    const parts = [
        `added=${agentResult.added.length}`,
        `updated=${agentResult.updated.length}`,
        `removed=${agentResult.removed.length}`,
        `unchanged=${agentResult.unchanged.length}`,
        `conflicts=${agentResult.skippedConflicts.length}`
    ]
    const writeTag = agentResult.written ? chalk.green('written') : chalk.gray('skipped')
    return `  ${modeTag}${chalk.bold(agentResult.agent)} (${writeTag}): ${parts.join(', ')} -> ${agentResult.targetPath}`
}

function renderSyncText(report: McpSyncReport): void {
    console.log(chalk.bold(report.dryRun ? 'MCP sync preview (dry-run):' : 'MCP sync summary:'))
    for (const agentResult of report.agents) {
        console.log(formatAgentSyncLine(agentResult))
        if (agentResult.backupPath) {
            console.log(chalk.gray(`    backup: ${agentResult.backupPath}`))
        }
        for (const warning of agentResult.warnings) {
            console.log(chalk.yellow(`    warning: ${warning}`))
        }
    }
}

function handleSync(rest: readonly string[]): void {
    const agents: ManagedMcpAgent[] = []
    let dryRun = false
    let json = false
    let repoPath: string | undefined

    for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]
        if (arg === '--dry-run') {
            dryRun = true
        } else if (arg === '--json') {
            json = true
        } else if (arg === '--agent' || arg.startsWith('--agent=')) {
            const parsed = parseFlagValue(rest, i, '--agent')
            agents.push(...parseAgentList(parsed.value))
            i = parsed.nextIndex
        } else if (arg === '--repo' || arg.startsWith('--repo=')) {
            const parsed = parseFlagValue(rest, i, '--repo')
            repoPath = resolveUserPath(parsed.value)
            i = parsed.nextIndex
        } else {
            throw new Error(`Unknown option for "mcp sync": ${arg}`)
        }
    }

    const report = syncManagedMcpServers({
        agents: agents.length > 0 ? agents : undefined,
        dryRun,
        repoPath
    })

    if (json) {
        console.log(JSON.stringify(report, null, 2))
        return
    }
    renderSyncText(report)
}

function formatProbeStatusBadge(status: McpServerProbeResult['status']): string {
    if (status === 'ok' || status === 'reachable') {
        return chalk.green(status)
    }
    if (status === 'disabled' || status === 'skipped') {
        return chalk.gray(status)
    }
    if (status === 'auth_required') {
        return chalk.yellow(status)
    }
    return chalk.red(status)
}

function renderStatusText(report: McpPoolStatusReport): void {
    const { total, healthy, unhealthy, disabled } = report.summary
    console.log(chalk.bold(`MCP status (${healthy} healthy, ${unhealthy} unhealthy, ${disabled} disabled, ${total} total):`))
    if (report.servers.length === 0) {
        console.log('  (no managed MCP servers)')
        return
    }
    for (const item of report.servers) {
        const latency = item.latencyMs !== undefined ? ` (${item.latencyMs}ms)` : ''
        const secretMeta: string[] = []
        if (item.envKeys.length > 0) secretMeta.push(`env:[${item.envKeys.join(',')}]`)
        if (item.headerKeys.length > 0) secretMeta.push(`headers:[${item.headerKeys.join(',')}]`)
        const secretSuffix = secretMeta.length > 0 ? ` {${secretMeta.join(', ')}}` : ''
        console.log(
            `  [${formatProbeStatusBadge(item.status)}] ${chalk.bold(item.id)} (${item.transport})${latency}: ${item.detail}${secretSuffix}`
        )
        if (item.remediation) {
            console.log(chalk.yellow(`    fix: ${item.remediation}`))
        }
    }
}

async function handleStatus(rest: readonly string[]): Promise<void> {
    let json = false
    let timeoutMs: number | undefined

    for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]
        if (arg === '--json') {
            json = true
        } else if (arg === '--timeout' || arg.startsWith('--timeout=')) {
            const parsed = parseFlagValue(rest, i, '--timeout')
            const ms = Number(parsed.value)
            if (!Number.isFinite(ms) || ms <= 0) {
                throw new Error(`Invalid numeric value for --timeout: "${parsed.value}"`)
            }
            timeoutMs = Math.floor(ms)
            i = parsed.nextIndex
        } else {
            throw new Error(`Unknown option for "mcp status": ${arg}`)
        }
    }

    const report = await probeManagedMcpStatus({ timeoutMs })
    if (json) {
        console.log(JSON.stringify(report, null, 2))
        return
    }
    renderStatusText(report)
}

function handleDiscover(rest: readonly string[]): void {
    let json = false
    const positionals: string[] = []

    for (const arg of rest) {
        if (arg === '--json') {
            json = true
        } else if (arg.startsWith('-')) {
            throw new Error(`Unknown option for "mcp discover": ${arg}`)
        } else {
            positionals.push(arg)
        }
    }

    if (positionals.length > 1) {
        throw new Error('Usage: dugong mcp discover [repoPath] [--json]')
    }

    const targetRepo = positionals[0] ? resolveUserPath(positionals[0]) : getInvokedCwd()
    const discovery = discoverRepoMcpServers(targetRepo)
    if (json) {
        console.log(JSON.stringify(discovery, null, 2))
        return
    }
    renderRepoDiscoveryText(discovery)
}

async function runManagementSubcommand(subcommand: string, rest: readonly string[]): Promise<void> {
    switch (subcommand) {
        case 'list':
            handleList(rest)
            return
        case 'add':
            handleAdd(rest)
            return
        case 'remove':
            handleRemove(rest)
            return
        case 'sync':
            handleSync(rest)
            return
        case 'status':
            await handleStatus(rest)
            return
        case 'discover':
            handleDiscover(rest)
            return
        default:
            throw new Error(`Unknown mcp subcommand: ${subcommand}`)
    }
}

export const mcpCommand: CommandDefinition = {
    name: 'mcp',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        const subcommand = commandArgs[0]
        if (!subcommand || !MANAGEMENT_SUBCOMMANDS.has(subcommand)) {
            await runHappyMcpStdioBridge(commandArgs)
            return
        }
        try {
            await runManagementSubcommand(subcommand, commandArgs.slice(1))
        } catch (error) {
            console.error(chalk.red('dugong mcp:'), error instanceof Error ? error.message : String(error))
            if (process.env.DEBUG) {
                console.error(error)
            }
            process.exit(1)
        }
    }
}
