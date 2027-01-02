import chalk from 'chalk'
import { execFileSync } from 'node:child_process'
import { z } from 'zod'
import { PROTOCOL_VERSION } from '@hapi/protocol'
import type { StartOptions } from '@/claude/runClaude'
import { CLAUDE_PERMISSION_MODES } from '@hapi/protocol/modes'
import { configuration } from '@/configuration'
import { isRunnerRunningCurrentlyInstalledHappyVersion } from '@/runner/controlClient'
import { runnerRestartArgs } from '@/runner/restartArgs'
import { readRunnerState } from '@/persistence'
import { authAndSetupMachineIfNeeded } from '@/ui/auth'
import { logger } from '@/ui/logger'
import { initializeToken } from '@/ui/tokenInit'
import { spawnHappyCLI } from '@/utils/spawnHappyCLI'
import { maybeAutoStartServer } from '@/utils/autoStartServer'
import { withBunRuntimeEnv } from '@/utils/bunRuntime'
import { extractErrorInfo } from '@/utils/errorUtils'
import { createAssistantArgParser } from './agentCommandOptions'
import type { CommandDefinition } from './types'

export const claudeCommand: CommandDefinition = {
    name: 'default',
    requiresRuntimeAssets: true,
    run: async ({ commandArgs }) => {
        const args = [...commandArgs]

        if (args.length > 0 && args[0] === 'claude') {
            args.shift()
        }

        const options: StartOptions = {}
        let showHelp = false
        const unknownArgs: string[] = []
        let hasExplicitPermissionMode = false
        // Task assistant flags, set by the runner.
        const assistantArgs = createAssistantArgParser()

        for (let i = 0; i < args.length; i++) {
            const arg = args[i]
            const assistantArgEnd = assistantArgs.consume(args, i)

            if (assistantArgEnd !== null) {
                i = assistantArgEnd
            } else if (arg === '-h' || arg === '--help') {
                showHelp = true
                unknownArgs.push(arg)
            } else if (arg === '--hapi-starting-mode') {
                options.startingMode = z.enum(['local', 'remote']).parse(args[++i])
            } else if (arg === '--permission-mode') {
                const mode = args[++i]
                if (!mode || !(CLAUDE_PERMISSION_MODES as readonly string[]).includes(mode)) {
                    throw new Error(`Invalid --permission-mode value: ${mode ?? '(missing)'}`)
                }
                options.permissionMode = mode as StartOptions['permissionMode']
                hasExplicitPermissionMode = true
            } else if (arg === '--yolo' || arg === '--dangerously-skip-permissions') {
                // Not forwarded: Claude lets this flag override --permission-mode,
                // so a later switch away from Yolo could never reach the TUI.
                if (!hasExplicitPermissionMode) {
                    options.permissionMode = 'bypassPermissions'
                }
            } else if (arg === '--model') {
                const model = args[++i]
                if (!model) {
                    throw new Error('Missing --model value')
                }
                options.model = model
            } else if (arg.startsWith('--model=')) {
                const model = arg.slice('--model='.length)
                if (!model) {
                    throw new Error('Missing --model value')
                }
                options.model = model
            } else if (arg === '--effort') {
                const effort = args[++i]
                if (!effort) {
                    throw new Error('Missing --effort value')
                }
                options.effort = effort
                unknownArgs.push('--effort', effort)
            } else if (arg === '--dugong-sandbox') {
                // Set by the runner for bug fix cards: the agent runs in the bugfix sandbox.
                options.sandbox = z.literal('bugfix').parse(args[++i])
            } else if (arg === '--started-by') {
                options.startedBy = args[++i] as 'runner' | 'terminal'
            } else if (arg === '--existing-session-id') {
                const sessionId = args[++i]
                if (!sessionId) {
                    throw new Error('Missing --existing-session-id value')
                }
                options.existingSessionId = sessionId
            } else {
                unknownArgs.push(arg)
                if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
                    unknownArgs.push(args[++i])
                }
            }
        }

        if (unknownArgs.length > 0) {
            options.claudeArgs = [...(options.claudeArgs || []), ...unknownArgs]
        }

        const assistant = assistantArgs.result()
        if (assistant) {
            options.assistant = assistant
        }

        if (showHelp) {
            console.log(`
${chalk.bold('dugong')} - Claude Code On the Go

${chalk.bold('Usage:')}
  dugong [options]          Start Claude, controllable from the web (direct-connect)
  dugong auth               Manage authentication
  dugong accounts           Manage isolated Codex/Claude accounts
  dugong codex              Start Codex mode
  dugong cursor             Start Cursor Agent mode
  dugong opencode           Start OpenCode ACP mode
  dugong dsh                Start DeepSeek Harness ACP mode
  dugong resume [id]        Resume an existing dugong session locally
  dugong mcp                Start MCP stdio bridge
  dugong connect            (not available in direct-connect mode)
  dugong notify             (not available in direct-connect mode)
  dugong hub                Start the API + web hub
  dugong hub --relay        Start with public relay
  dugong server             Alias for dugong hub
  dugong runner             Manage background service that allows
                             to spawn new sessions away from your computer
  dugong doctor             System diagnostics & troubleshooting

${chalk.bold('Examples:')}
  dugong                    Start session (will prompt for token if not set)
  dugong auth login         Configure CLI_API_TOKEN interactively
  dugong --yolo             Start with bypassing permissions
                             (shorthand for --dangerously-skip-permissions)
  dugong auth status        Show direct-connect status
  dugong doctor             Run diagnostics

${chalk.bold('dugong supports ALL Claude options!')}
  Use any claude flag with dugong as you would with claude. Our favorite:

  dugong --resume

${chalk.gray('─'.repeat(60))}
${chalk.bold.cyan('Claude Code Options (from `claude --help`):')}
`)

            try {
                const claudeHelp = execFileSync(
                    'claude',
                    ['--help'],
                    {
                        encoding: 'utf8',
                        env: withBunRuntimeEnv(),
                        shell: process.platform === 'win32',
                        windowsHide: process.platform === 'win32'
                    }
                )
                console.log(claudeHelp)
            } catch {
                console.log(chalk.yellow('Could not retrieve claude help. Make sure claude is installed.'))
            }

            process.exit(0)
        }

        await initializeToken()
        await maybeAutoStartServer()
        await authAndSetupMachineIfNeeded()

        logger.debug('Ensuring dugong background service is running & matches our version...')

        if (!(await isRunnerRunningCurrentlyInstalledHappyVersion())) {
            logger.debug('Starting dugong background service...')

            // Keep the running runner's --workspace-root limits: the new one
            // replaces it, and a bare start would lift them.
            const previousArgv = (await readRunnerState())?.startedWithArgv
            const runnerProcess = spawnHappyCLI(runnerRestartArgs(previousArgv), {
                detached: true,
                stdio: 'ignore',
                env: process.env
            })
            runnerProcess.unref()

            await new Promise(resolve => setTimeout(resolve, 200))
        }

        try {
            const { runClaude } = await import('@/claude/runClaude')
            await runClaude(options)
        } catch (error) {
            const { message, messageLower, axiosCode, httpStatus, responseErrorText, serverProtocolVersion } = extractErrorInfo(error)

            if (
                axiosCode === 'ECONNREFUSED' ||
                axiosCode === 'ETIMEDOUT' ||
                axiosCode === 'ENOTFOUND' ||
                messageLower.includes('econnrefused') ||
                messageLower.includes('etimedout') ||
                messageLower.includes('enotfound') ||
                messageLower.includes('network error')
            ) {
                console.error(chalk.yellow('Unable to connect to dugong hub'))
                console.error(chalk.gray(`  Hub URL: ${configuration.apiUrl}`))
                console.error(chalk.gray('  Please check your network connection or hub status'))
            } else if (httpStatus === 403 && responseErrorText === 'Machine access denied') {
                console.error(chalk.red('Machine access denied.'))
                console.error(chalk.gray('  This machineId is already registered under a different namespace.'))
                console.error(chalk.gray('  Fix: run `dugong auth logout`, or set a separate DUGONG_HOME per namespace.'))
            } else if (httpStatus === 403 && responseErrorText === 'Session access denied') {
                console.error(chalk.red('Session access denied.'))
                console.error(chalk.gray('  This session belongs to a different namespace.'))
                console.error(chalk.gray('  Use the matching CLI_API_TOKEN or switch namespaces.'))
            } else if (
                httpStatus === 401 ||
                httpStatus === 403 ||
                messageLower.includes('unauthorized') ||
                messageLower.includes('forbidden')
            ) {
                console.error(chalk.red('Authentication error:'), message)
                console.error(chalk.gray('  Run: dugong auth login'))
            } else {
                console.error(chalk.red('Error:'), message)
            }

            if (serverProtocolVersion !== undefined && serverProtocolVersion !== PROTOCOL_VERSION) {
                if (serverProtocolVersion < PROTOCOL_VERSION) {
                    console.error(chalk.yellow(`  Hint: hub protocol version (${serverProtocolVersion}) is behind CLI (${PROTOCOL_VERSION}). Please update the hub.`))
                } else {
                    console.error(chalk.yellow(`  Hint: CLI protocol version (${PROTOCOL_VERSION}) is behind hub (${serverProtocolVersion}). Please update the CLI.`))
                }
            }

            if (process.env.DEBUG) {
                console.error(error)
            }
            process.exit(1)
        }
    }
}
