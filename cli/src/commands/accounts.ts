import { spawnSync } from 'node:child_process'
import chalk from 'chalk'
import { getAgentLaunchCommand } from '@/agent/agentLaunchCommand'
import {
    addManagedAccount,
    getAccountPoolStatus,
    listProviderAccounts,
    removeManagedAccount,
    setActiveAccount,
    setAutoHotSwap,
    SYSTEM_DEFAULT_ACCOUNT_ID,
    type AccountListEntry,
    type AccountPoolOptions,
    type AccountPoolProvider,
    type AccountPoolStatusSummary,
    type ProviderAccountList,
    type ProviderPoolStatusSummary
} from '@/agent/accountPool'
import { sanitizeAgentChildEnv } from '@/utils/sanitizeChildEnv'
import type { CommandDefinition } from './types'

interface AccountsCommandDeps {
    baseDir?: string
    hostHomeDir?: string
    env?: NodeJS.ProcessEnv
    nowMs?: number
    writeOut?: (line: string) => void
    writeErr?: (line: string) => void
    runLogin?: (provider: AccountPoolProvider, homeDir: string) => number
}

function parseProvider(raw: string | undefined): AccountPoolProvider {
    if (raw === 'codex' || raw === 'claude') {
        return raw
    }
    throw new Error(`Invalid provider "${raw ?? ''}". Expected "codex" or "claude".`)
}

function formatDurationMs(ms: number): string {
    const totalSeconds = Math.max(0, Math.ceil(ms / 1000))
    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const seconds = totalSeconds % 60
    if (hours > 0) return `${hours}h ${minutes}m`
    if (minutes > 0) return `${minutes}m ${seconds}s`
    return `${seconds}s`
}

function defaultRunLogin(provider: AccountPoolProvider, homeDir: string): number {
    const command = getAgentLaunchCommand(provider)
    const args = provider === 'codex' ? ['login'] : ['auth', 'login']
    const env = {
        ...sanitizeAgentChildEnv(process.env),
        ...(provider === 'codex' ? { CODEX_HOME: homeDir } : { CLAUDE_CONFIG_DIR: homeDir })
    }
    const result = spawnSync(command, args, {
        env,
        stdio: 'inherit',
        shell: process.platform === 'win32'
    })
    if (result.error) {
        throw new Error(`Failed to launch ${command} ${args.join(' ')}: ${result.error.message}`)
    }
    return result.status ?? 1
}

function poolOptionsFromDeps(deps: AccountsCommandDeps, warnings: string[]): AccountPoolOptions {
    return {
        baseDir: deps.baseDir,
        hostHomeDir: deps.hostHomeDir,
        env: deps.env,
        nowMs: deps.nowMs,
        warn: (message) => warnings.push(message)
    }
}

function printHelp(writeOut: (line: string) => void): void {
    writeOut(`
${chalk.bold('dugong accounts')} - Manage isolated Codex / Claude accounts and quota hot-swap

${chalk.bold('Usage:')}
  dugong accounts list [--provider codex|claude] [--json]
  dugong accounts add <codex|claude> <label> [--id <id>] [--priority <n>] [--login] [--json]
  dugong accounts use <codex|claude> <id|default> [--json]
  dugong accounts remove <codex|claude> <id> [--json]
  dugong accounts status [--json]
  dugong accounts hotswap <on|off> [--json]
`)
}

function formatAccountRow(entry: AccountListEntry): string {
    const marker = entry.active ? chalk.green('*') : ' '
    const idCol = entry.isSystemDefault ? `${entry.id} (host)` : entry.id
    const authText = entry.authReady
        ? chalk.green('auth:ready')
        : entry.isSystemDefault
            ? chalk.yellow('auth:fallback')
            : chalk.yellow('auth:missing')
    const healthText = entry.cooldownRemainingMs > 0
        ? chalk.red(`cooldown:${formatDurationMs(entry.cooldownRemainingMs)}`)
        : entry.enabled
            ? chalk.green('healthy')
            : chalk.gray('disabled')
    const prio = entry.priority !== null ? ` p=${entry.priority}` : ''
    return `  ${marker} ${idCol}  "${entry.label}"  [${authText}, ${healthText}${prio}]`
}

function renderListText(
    data: { autoHotSwap: boolean; providers: ProviderAccountList[] },
    writeOut: (line: string) => void
): void {
    writeOut(`Auto hot-swap: ${data.autoHotSwap ? chalk.green('on') : chalk.yellow('off')}`)
    for (const providerList of data.providers) {
        writeOut('')
        writeOut(chalk.bold(`${providerList.provider} (active: ${providerList.activeAccountId})`))
        for (const entry of providerList.accounts) {
            writeOut(formatAccountRow(entry))
        }
    }
}

function renderStatusRow(summary: ProviderPoolStatusSummary, nowMs: number): string {
    const resetText = summary.earliestResetAtMs
        ? `, earliestReset=${formatDurationMs(Math.max(0, summary.earliestResetAtMs - nowMs))}`
        : ''
    const hotSwapText = summary.hotSwapReady ? chalk.green('hot-swap:ready') : chalk.gray('hot-swap:standby')
    return `  ${summary.provider}: active=${summary.activeAccountId}, healthyManaged=${summary.healthyManaged}/${summary.totalManaged}, cooling=${summary.coolingDownCount}, ${hotSwapText}${resetText}`
}

function renderStatusText(
    status: AccountPoolStatusSummary,
    nowMs: number,
    writeOut: (line: string) => void
): void {
    writeOut(`Auto hot-swap: ${status.autoHotSwap ? chalk.green('on') : chalk.yellow('off')}`)
    writeOut(renderStatusRow(status.providers.codex, nowMs))
    writeOut(renderStatusRow(status.providers.claude, nowMs))
}

function handleList(rest: string[], deps: AccountsCommandDeps, writeOut: (line: string) => void): void {
    let provider: AccountPoolProvider | undefined
    let json = false
    for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]
        if (arg === '--json') {
            json = true
        } else if (arg === '--provider') {
            provider = parseProvider(rest[++i])
        } else if (arg.startsWith('--provider=')) {
            provider = parseProvider(arg.slice('--provider='.length))
        } else {
            throw new Error(`Unknown option for "accounts list": ${arg}`)
        }
    }
    const warnings: string[] = []
    const data = listProviderAccounts({ ...poolOptionsFromDeps(deps, warnings), provider })
    if (json) {
        writeOut(JSON.stringify(data, null, 2))
        return
    }
    renderListText(data, writeOut)
}

function parseAddArgs(rest: string[]): {
    provider: AccountPoolProvider
    label: string
    id?: string
    priority?: number
    login: boolean
    json: boolean
} {
    const positionals: string[] = []
    let id: string | undefined
    let priority: number | undefined
    let login = false
    let json = false
    for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]
        if (arg === '--json') {
            json = true
        } else if (arg === '--login') {
            login = true
        } else if (arg === '--id') {
            id = rest[++i]
            if (!id) throw new Error('Missing value for --id')
        } else if (arg.startsWith('--id=')) {
            id = arg.slice('--id='.length)
            if (!id) throw new Error('Missing value for --id')
        } else if (arg === '--priority') {
            priority = Number(rest[++i])
            if (!Number.isFinite(priority)) throw new Error('Invalid numeric value for --priority')
        } else if (arg.startsWith('--priority=')) {
            priority = Number(arg.slice('--priority='.length))
            if (!Number.isFinite(priority)) throw new Error('Invalid numeric value for --priority')
        } else if (arg.startsWith('-')) {
            throw new Error(`Unknown option for "accounts add": ${arg}`)
        } else {
            positionals.push(arg)
        }
    }
    if (positionals.length < 2) {
        throw new Error('Usage: dugong accounts add <codex|claude> <label> [--id <id>] [--login]')
    }
    const provider = parseProvider(positionals[0])
    const label = positionals.slice(1).join(' ').trim()
    return { provider, label, id, priority, login, json }
}

function handleAdd(rest: string[], deps: AccountsCommandDeps, writeOut: (line: string) => void): void {
    const parsed = parseAddArgs(rest)
    const warnings: string[] = []
    const added = addManagedAccount({
        ...poolOptionsFromDeps(deps, warnings),
        provider: parsed.provider,
        label: parsed.label,
        id: parsed.id,
        priority: parsed.priority
    })

    let loginExitCode: number | null = null
    if (parsed.login) {
        const runner = deps.runLogin ?? defaultRunLogin
        loginExitCode = runner(parsed.provider, added.account.homeDir)
        if (loginExitCode !== 0) {
            throw new Error(`Login exited with code ${loginExitCode} for ${parsed.provider} account "${added.account.id}".`)
        }
    }

    if (parsed.json) {
        writeOut(JSON.stringify({
            account: added.account,
            mirror: {
                mirrored: added.mirror.mirrored,
                preservedPrevious: added.mirror.preservedPrevious,
                warning: added.mirror.warning
            },
            loginCommand: added.loginCommand,
            loginExecuted: parsed.login,
            loginExitCode
        }, null, 2))
        return
    }

    writeOut(chalk.green(`Added ${parsed.provider} account "${added.account.id}" (${added.account.label})`))
    writeOut(chalk.gray(`  Home: ${added.account.homeDir}`))
    if (added.mirror.warning) {
        writeOut(chalk.yellow(`  Note: ${added.mirror.warning}`))
    }
    if (!parsed.login) {
        writeOut(`  Sign in: ${added.loginCommand}`)
    }
}

function handleUse(rest: string[], deps: AccountsCommandDeps, writeOut: (line: string) => void): void {
    const json = rest.includes('--json')
    const positionals = rest.filter((arg) => arg !== '--json')
    if (positionals.length !== 2) {
        throw new Error('Usage: dugong accounts use <codex|claude> <id|default> [--json]')
    }
    const provider = parseProvider(positionals[0])
    const warnings: string[] = []
    const result = setActiveAccount(provider, positionals[1], poolOptionsFromDeps(deps, warnings))
    if (json) {
        writeOut(JSON.stringify(result, null, 2))
        return
    }
    const targetLabel = result.activeAccountId === SYSTEM_DEFAULT_ACCOUNT_ID
        ? `${SYSTEM_DEFAULT_ACCOUNT_ID} (host default)`
        : result.activeAccountId
    writeOut(chalk.green(`Active ${provider} account set to ${targetLabel}`))
}

function handleRemove(rest: string[], deps: AccountsCommandDeps, writeOut: (line: string) => void): void {
    const json = rest.includes('--json')
    const positionals = rest.filter((arg) => arg !== '--json')
    if (positionals.length !== 2) {
        throw new Error('Usage: dugong accounts remove <codex|claude> <id> [--json]')
    }
    const provider = parseProvider(positionals[0])
    const warnings: string[] = []
    const result = removeManagedAccount(provider, positionals[1], poolOptionsFromDeps(deps, warnings))
    if (json) {
        writeOut(JSON.stringify({
            provider,
            removedId: result.removed.id,
            removedDir: result.removedDir,
            activeAccountId: result.activeAccountId
        }, null, 2))
        return
    }
    writeOut(chalk.green(`Removed ${provider} account "${result.removed.id}"`))
    writeOut(chalk.gray(`  Active ${provider} account: ${result.activeAccountId}`))
}

function handleStatus(rest: string[], deps: AccountsCommandDeps, writeOut: (line: string) => void): void {
    const json = rest.includes('--json')
    const unexpected = rest.filter((arg) => arg !== '--json')
    if (unexpected.length > 0) {
        throw new Error(`Unknown option for "accounts status": ${unexpected[0]}`)
    }
    const warnings: string[] = []
    const status = getAccountPoolStatus(poolOptionsFromDeps(deps, warnings))
    if (json) {
        writeOut(JSON.stringify(status, null, 2))
        return
    }
    renderStatusText(status, deps.nowMs ?? Date.now(), writeOut)
}

function handleHotSwap(rest: string[], deps: AccountsCommandDeps, writeOut: (line: string) => void): void {
    const json = rest.includes('--json')
    const positionals = rest.filter((arg) => arg !== '--json')
    if (positionals.length !== 1 || (positionals[0] !== 'on' && positionals[0] !== 'off')) {
        throw new Error('Usage: dugong accounts hotswap <on|off> [--json]')
    }
    const warnings: string[] = []
    const result = setAutoHotSwap(positionals[0] === 'on', poolOptionsFromDeps(deps, warnings))
    if (json) {
        writeOut(JSON.stringify(result, null, 2))
        return
    }
    writeOut(`Auto hot-swap is now ${result.autoHotSwap ? chalk.green('on') : chalk.yellow('off')}`)
}

async function executeAccountsCommand(args: string[], deps: AccountsCommandDeps = {}): Promise<void> {
    const writeOut = deps.writeOut ?? ((line: string) => console.log(line))
    const subcommand = args[0]
    const rest = args.slice(1)

    if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
        printHelp(writeOut)
        return
    }

    switch (subcommand) {
        case 'list':
            handleList(rest, deps, writeOut)
            return
        case 'add':
            handleAdd(rest, deps, writeOut)
            return
        case 'use':
            handleUse(rest, deps, writeOut)
            return
        case 'remove':
            handleRemove(rest, deps, writeOut)
            return
        case 'status':
            handleStatus(rest, deps, writeOut)
            return
        case 'hotswap':
            handleHotSwap(rest, deps, writeOut)
            return
        default:
            throw new Error(`Unknown accounts subcommand: ${subcommand}`)
    }
}

export async function runAccountsCommandForTests(args: string[], deps: AccountsCommandDeps = {}): Promise<void> {
    await executeAccountsCommand(args, deps)
}

export const accountsCommand: CommandDefinition = {
    name: 'accounts',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        try {
            await executeAccountsCommand(commandArgs)
        } catch (error) {
            console.error(chalk.red('dugong accounts:'), error instanceof Error ? error.message : String(error))
            if (process.env.DEBUG) {
                console.error(error)
            }
            process.exit(1)
        }
    }
}
