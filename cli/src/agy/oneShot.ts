import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { getAgentLaunchCommand } from '@/agent/agentLaunchCommand'
import { AGY_FORCE_FILE_TOKEN_STORAGE_ENV, buildAgyAcpEnv } from '@/agy/utils/agyAcpBackend'
import { killProcessByChildProcess } from '@/utils/process'

// Under the hub's RPC timeout, so the hub gets our error rather than a bare timeout.
const ONE_SHOT_TIMEOUT_MS = 150_000
const PRINT_TIMEOUT_SECONDS = 140
const SECRET_ENV = /TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL/i
const DROPPED_ENV = new Set(['DUGONG_API_URL', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'GPG_AGENT_INFO'])

/** Defense-in-depth deny rules on top of the tool-less custom agent definition. */
export const AGY_ONE_SHOT_SETTINGS = {
    permissions: {
        deny: [
            'command(*)',
            'read_file(*)',
            'write_file(*)',
            'read_url(*)',
            'execute_url(*)',
            'search_web(*)',
            'mcp(*)'
        ]
    }
} as const

/** Custom agent definition with `tools: []` and the caller's system instructions as body. */
export function buildAgyOneShotAgentFile(system: string): string {
    return [
        '---',
        'name: oneshot',
        'description: Single-turn tool-less text response',
        'tools: []',
        'mainAgent: true',
        '---',
        system
    ].join('\n')
}

export function buildAgyOneShotArgs(opts: { model?: string; timeoutSec?: number } = {}): string[] {
    return [
        '--agent', 'oneshot',
        ...(opts.model ? ['--model', opts.model] : []),
        '--output-format', 'json',
        '--disable-slash-commands',
        '--print-timeout', `${opts.timeoutSec ?? PRINT_TIMEOUT_SECONDS}s`,
        '--settings', JSON.stringify(AGY_ONE_SHOT_SETTINGS)
    ]
}

export function buildAgyOneShotEnv(
    home: string,
    tmpDir: string,
    source: NodeJS.ProcessEnv = process.env
): Record<string, string> {
    const base = buildAgyAcpEnv(source, { tokenStorage: 'file' })
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(base)) {
        if (key.startsWith('SSH_') || key.startsWith('DUGONG_BUG') || SECRET_ENV.test(key) || DROPPED_ENV.has(key)) {
            continue
        }
        env[key] = value
    }
    env.HOME = home
    env.TMPDIR = tmpDir
    env[AGY_FORCE_FILE_TOKEN_STORAGE_ENV] = 'true'
    return env
}

/** Extract the final text response from `agy --output-format json` stdout. */
export function parseAgyOneShotOutput(stdout: string, stderr: string, exitCode: number | null): string {
    const parsePayload = (raw: string): string | null => {
        let payload: unknown
        try {
            payload = JSON.parse(raw)
        } catch {
            return null
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
        const { status, response, error } = payload as { status?: unknown; response?: unknown; error?: unknown }
        if (typeof error === 'string' && error.trim()) {
            throw new Error(`agy one-shot failed: ${error.trim()}`)
        }
        if (status === 'SUCCESS') {
            if (typeof response === 'string' && response.trim()) {
                return response
            }
            throw new Error('agy returned no text (SUCCESS)')
        }
        if (typeof status === 'string') {
            throw new Error(`agy returned status ${status}`)
        }
        return null
    }

    const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i]
        if (!line.startsWith('{')) continue
        const result = parsePayload(line)
        if (result !== null) return result
    }
    const trimmed = stdout.trim()
    if (trimmed.startsWith('{')) {
        const result = parsePayload(trimmed)
        if (result !== null) return result
    }
    const detail = stderr.trim() || trimmed
    throw new Error(detail ? `agy exited (${exitCode ?? 'unknown'}): ${detail.slice(0, 400)}` : `agy exited without a result (${exitCode ?? 'unknown'})`)
}

/**
 * One prompt, one answer: agy in an isolated temp HOME + empty working dir,
 * with a custom `tools: []` agent carrying `opts.system`, every tool category
 * denied in `--settings`, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`, and the untrusted
 * prompt fed via stdin so leading dashes and long payloads never touch argv.
 */
export async function runAgyOneShot(opts: {
    system: string
    prompt: string
    model?: string
    homeDir?: string
    timeoutMs?: number
}): Promise<string> {
    const hostHome = opts.homeDir ?? homedir()
    const tokenSource = join(hostHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
    let tokenData: Buffer
    try {
        tokenData = await readFile(tokenSource)
    } catch {
        throw new Error(`Antigravity OAuth token not found at ${tokenSource}. Run \`agy\` in a terminal to sign in.`)
    }

    const root = await mkdtemp(join(tmpdir(), 'dugong-agy-oneshot-'))
    const home = join(root, 'home')
    const work = join(root, 'work')
    const agyDir = join(home, '.gemini', 'antigravity-cli')
    const agentsDir = join(home, '.gemini', 'config', 'agents')
    const timeoutMs = opts.timeoutMs ?? ONE_SHOT_TIMEOUT_MS
    const printTimeoutSec = Math.max(10, Math.floor((timeoutMs - 10_000) / 1000))

    try {
        await mkdir(agyDir, { recursive: true, mode: 0o700 })
        await mkdir(agentsDir, { recursive: true, mode: 0o700 })
        await mkdir(work, { recursive: true, mode: 0o700 })

        const tokenCopy = join(agyDir, 'antigravity-oauth-token')
        await writeFile(tokenCopy, tokenData, { mode: 0o600 })
        await chmod(tokenCopy, 0o600)
        await writeFile(join(agentsDir, 'oneshot.md'), buildAgyOneShotAgentFile(opts.system), { mode: 0o600 })

        const args = buildAgyOneShotArgs({ model: opts.model, timeoutSec: printTimeoutSec })
        const env = buildAgyOneShotEnv(home, root)
        const command = getAgentLaunchCommand('agy')

        return await new Promise<string>((resolve, reject) => {
            const child = spawn(command, args, {
                cwd: work,
                env,
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: process.platform === 'win32'
            })
            let stdout = ''
            let stderr = ''
            let settled = false
            let timedOut = false

            const finish = (fn: () => void) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                fn()
            }

            const timer = setTimeout(() => {
                timedOut = true
                void killProcessByChildProcess(child)
                finish(() => reject(new Error('One-shot prompt timed out')))
            }, timeoutMs)

            child.stdout.setEncoding('utf8')
            child.stdout.on('data', (chunk: string) => {
                stdout += chunk
            })
            child.stderr.setEncoding('utf8')
            child.stderr.on('data', (chunk: string) => {
                stderr += chunk
            })
            child.stdin.on('error', () => {
                // Child may exit before reading stdin (e.g. invalid flag/model);
                // handle the real failure on 'close' or 'error'.
            })
            child.on('error', (error) => {
                finish(() => reject(new Error(`Failed to spawn ${command}: ${error.message}`)))
            })
            child.on('close', (code) => {
                if (timedOut) return
                finish(() => {
                    try {
                        resolve(parseAgyOneShotOutput(stdout, stderr, code))
                    } catch (error) {
                        reject(error)
                    }
                })
            })

            child.stdin.end(opts.prompt)
        })
    } finally {
        await rm(root, { recursive: true, force: true }).catch(() => {})
    }
}
