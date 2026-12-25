/**
 * Inline media bridge diagnostics (display_image / display_video / display_media + helper script).
 */

import chalk from 'chalk'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { configuration } from '@/configuration'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'
import { readSettings } from '@/persistence'
import { projectPath } from '@/projectPath'
import { cursorHapiMcpServerId } from '@/cursor/utils/cursorMcpOverlay'
import { CLI_CALLER_SESSION_HEADER } from '@/modules/pingPeer/pingPeer'

export type InlineMediaDoctorCheck = {
    ok: boolean
    label: string
    detail: string
}

export type InlineMediaSessionBridge = {
    id: string
    prefix: string
    flavor: string | null
    hapiMcpUrl: string | null
    listShowsMcpUrl: boolean
    path: string | null
    name: string | null
}

function repoRootFromCli(): string {
    return resolve(projectPath(), '..')
}

export function inlineMediaHelperScriptPath(): string {
    return join(repoRootFromCli(), 'scripts/tooling/dugong-display-image.mjs')
}

function mcpSdkResolvable(): boolean {
    const candidates = [
        join(projectPath(), 'node_modules/@modelcontextprotocol/sdk/package.json'),
        join(repoRootFromCli(), 'node_modules/@modelcontextprotocol/sdk/package.json'),
    ]
    return candidates.some((p) => existsSync(p))
}

/** POSIX-safe single-quote wrapping (handles embedded quotes). */
export function shellSingleQuote(value: string): string {
    return `'${value.replaceAll("'", "'\"'\"'")}'`
}

async function resolveCliApiToken(): Promise<string | null> {
    const settings = await readSettings()
    const token = (process.env.CLI_API_TOKEN ?? settings.cliApiToken ?? '').trim()
    return token || null
}

function cliPeerHeaders(accessToken: string, callerSessionId?: string): Record<string, string> {
    const trimmedCaller = callerSessionId?.trim()
    return buildHubRequestHeaders({
        Authorization: `Bearer ${accessToken}`,
        ...(trimmedCaller ? { [CLI_CALLER_SESSION_HEADER]: trimmedCaller } : {})
    })
}

class HubAuthProbeError extends Error {
    readonly status: number | null

    constructor(message: string, status: number | null = null) {
        super(message)
        this.name = 'HubAuthProbeError'
        this.status = status
    }
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' ? value as Record<string, unknown> : null
}

function sessionDisplayName(metadata: Record<string, unknown> | null): string | null {
    if (!metadata) return null
    const name = metadata.name
    return typeof name === 'string' ? name : null
}

export function formatInlineMediaCommand(
    scriptPath: string,
    sessionPrefix: string,
    samplePath = '/absolute/path/to/image.png'
): string {
    const scriptDir = resolve(scriptPath, '..', '..', '..')
    const q = shellSingleQuote
    return `cd ${q(scriptDir)} && bun scripts/tooling/dugong-display-image.mjs ${q(sessionPrefix)} ${q(samplePath)} "title"`
}

export async function collectInlineMediaSessionBridges(
    accessToken: string,
    options?: {
        callerSessionId?: string
        apiUrl?: string
        fetchImpl?: typeof fetch
    }
): Promise<InlineMediaSessionBridge[]> {
    const apiUrl = (options?.apiUrl ?? configuration.apiUrl).trim().replace(/\/+$/, '')
    const fetchImpl = options?.fetchImpl ?? fetch
    const headers = cliPeerHeaders(accessToken, options?.callerSessionId)

    let listRes: Response
    try {
        listRes = await fetchImpl(`${apiUrl}/cli/peers/sessions?limit=200`, { headers })
    } catch (error) {
        throw new HubAuthProbeError(
            error instanceof Error ? error.message : 'hub unreachable',
            null
        )
    }
    if (listRes.status === 401 || listRes.status === 403) {
        throw new HubAuthProbeError(`hub auth rejected (${listRes.status})`, listRes.status)
    }
    if (!listRes.ok) {
        throw new Error(`sessions list failed: ${listRes.status}`)
    }
    const listBody = (await listRes.json()) as { sessions?: unknown[] }
    const sessions = Array.isArray(listBody.sessions) ? listBody.sessions : []
    const active = sessions.filter((s) => asRecord(s)?.active === true)

    const bridges: InlineMediaSessionBridge[] = []
    for (const row of active) {
        const summary = asRecord(row)
        if (!summary || typeof summary.id !== 'string') continue
        const listMeta = asRecord(summary.metadata)
        const listMcp = listMeta && typeof listMeta.hapiMcpUrl === 'string' ? listMeta.hapiMcpUrl : null

        const detailRes = await fetchImpl(
            `${apiUrl}/cli/peers/sessions/${encodeURIComponent(summary.id)}`,
            { headers }
        )
        if (!detailRes.ok) continue
        const detailBody = (await detailRes.json()) as { session?: unknown }
        const detailRow = asRecord(detailBody.session) ?? asRecord(detailBody)
        const detailMeta = asRecord(detailRow?.metadata)
        const detailMcp = detailMeta && typeof detailMeta.hapiMcpUrl === 'string' ? detailMeta.hapiMcpUrl : null
        const flavor = detailMeta && typeof detailMeta.flavor === 'string' ? detailMeta.flavor : null
        const path = detailMeta && typeof detailMeta.path === 'string' ? detailMeta.path : null

        bridges.push({
            id: summary.id,
            prefix: summary.id.slice(0, 8),
            flavor,
            hapiMcpUrl: detailMcp,
            listShowsMcpUrl: listMcp !== null,
            path,
            name: sessionDisplayName(detailMeta),
        })
    }
    return bridges
}

export async function runDoctorInlineMedia(options?: {
    fetchImpl?: typeof fetch
    accessToken?: string | null
    apiUrl?: string
}): Promise<number> {
    console.log(chalk.bold.cyan('\n🖼️  dugong inline media doctor\n'))

    const checks: InlineMediaDoctorCheck[] = []
    const scriptPath = inlineMediaHelperScriptPath()
    const scriptExists = existsSync(scriptPath)
    checks.push({
        ok: scriptExists,
        label: 'Helper script (repo shell fallback)',
        detail: scriptExists ? scriptPath : `missing: ${scriptPath} (optional outside source checkout)`,
    })

    const sdkOk = mcpSdkResolvable()
    checks.push({
        ok: sdkOk,
        label: '@modelcontextprotocol/sdk (repo shell fallback)',
        detail: sdkOk ? 'resolvable from cli or repo root' : 'not found — optional outside source checkout',
    })

    const envSessionId = process.env.DUGONG_SESSION_ID?.trim() || undefined
    if (envSessionId) {
        checks.push({
            ok: true,
            label: 'DUGONG_SESSION_ID',
            detail: envSessionId,
        })
    }

    const apiUrl = options?.apiUrl ?? configuration.apiUrl
    let token: string | null = null
    if (options && 'accessToken' in options) {
        token = options.accessToken?.trim() || null
    } else {
        try {
            token = await resolveCliApiToken()
        } catch {
            token = null
        }
    }

    let authOk = false
    let authDetail = 'CLI_API_TOKEN missing or auth failed'
    let bridges: InlineMediaSessionBridge[] = []
    let probeError: string | null = null

    if (token) {
        try {
            bridges = await collectInlineMediaSessionBridges(token, {
                callerSessionId: envSessionId,
                apiUrl,
                fetchImpl: options?.fetchImpl,
            })
            authOk = true
            authDetail = apiUrl
        } catch (error) {
            if (error instanceof HubAuthProbeError) {
                authOk = false
                authDetail = error.message
            } else {
                authOk = true
                authDetail = apiUrl
                probeError = error instanceof Error ? error.message : String(error)
            }
        }
    }

    checks.push({
        ok: authOk,
        label: 'Hub auth',
        detail: authDetail,
    })

    for (const check of checks) {
        const mark = check.ok
            ? chalk.green('✓')
            : (check.label === 'Hub auth' ? chalk.red('✗') : chalk.yellow('○'))
        console.log(`${mark} ${check.label}: ${chalk.gray(check.detail)}`)
    }

    if (!authOk) {
        console.log(chalk.red('\nCannot probe sessions without hub auth.\n'))
        return 1
    }

    if (probeError) {
        console.log(chalk.red(`\n✗ Session probe failed: ${probeError}\n`))
        return 1
    }

    const withBridge = bridges.filter((b) => b.hapiMcpUrl)
    const listOmitsMcp = bridges.some((b) => b.hapiMcpUrl && !b.listShowsMcpUrl)
    const shellFallbackAvailable = scriptExists && sdkOk

    console.log(chalk.bold('\nActive sessions'))
    if (bridges.length === 0) {
        console.log(chalk.yellow('  No active sessions on hub.'))
    } else {
        for (const b of bridges) {
            const bridgeMark = b.hapiMcpUrl ? chalk.green('bridge') : chalk.yellow('no bridge')
            const title = b.name ?? b.path ?? b.id
            console.log(
                `  ${chalk.blue(b.prefix)} ${bridgeMark} ${chalk.gray(title)}`
                + (b.flavor ? chalk.gray(` (${b.flavor})`) : '')
            )
            if (b.hapiMcpUrl) {
                console.log(chalk.gray(`    mcp: ${b.hapiMcpUrl}`))
                if (shellFallbackAvailable) {
                    console.log(chalk.gray(`    ${formatInlineMediaCommand(scriptPath, b.prefix)}`))
                }
            }
        }
    }

    if (listOmitsMcp) {
        console.log(chalk.yellow(
            '\n⚠ Some active sessions have hapiMcpUrl on detail GET but not on list — upgrade hub or use per-session GET.'
        ))
    }

    const cursorSessions = withBridge.filter((b) => b.flavor === 'cursor')
    if (cursorSessions.length > 0) {
        console.log(chalk.bold('\nCursor ACP'))
        console.log(chalk.gray('  Cursor ignores session/new mcpServers. Remote sessions use ~/.cursor/mcp.json + `agent mcp enable dugong-<sessionId>`.'))
        console.log(chalk.gray('  Tool names are bare: display_image, display_video, display_media, change_title (not dugong_display_image).'))
        for (const session of cursorSessions) {
            const serverId = cursorHapiMcpServerId(session.id)
            console.log(chalk.gray(`  Verify (${session.prefix}): agent mcp list-tools ${serverId}`))
        }
    }

    console.log(chalk.bold('\nAgent inline path'))
    console.log(chalk.gray('  1. MCP tool display_image / display_video / display_media in the running session (ACP flavors via dugong bridge)'))
    if (shellFallbackAvailable) {
        console.log(chalk.gray('  2. Shell fallback (dugong session id prefix, not cursorSessionId):'))
        if (withBridge.length > 0) {
            console.log(chalk.green(`    ${formatInlineMediaCommand(scriptPath, withBridge[0].prefix)}`))
        } else if (envSessionId) {
            console.log(chalk.green(`    ${formatInlineMediaCommand(scriptPath, envSessionId.slice(0, 8))}`))
        } else {
            console.log(chalk.gray(`    ${formatInlineMediaCommand(scriptPath, '<session-prefix>')}`))
        }
    } else {
        console.log(chalk.gray('  2. Shell fallback unavailable (packaged install / no repo checkout) — use MCP tools only'))
    }

    // Core health: hub auth + live bridge or session id. Repo shell helper is optional.
    const ok = authOk && (withBridge.length > 0 || Boolean(envSessionId))

    if (ok) {
        console.log(chalk.green('\n✓ Inline media path available\n'))
        return 0
    }

    if (withBridge.length === 0 && !envSessionId) {
        console.log(chalk.yellow('\n⚠ No active session with hapiMcpUrl — start or resume a remote session first.\n'))
    } else {
        console.log(chalk.red('\n✗ Inline media checks failed — fix items marked ✗ above.\n'))
    }
    return 1
}
