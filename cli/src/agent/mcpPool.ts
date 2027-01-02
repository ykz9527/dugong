import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { resolveExecutable } from '@/agent/agentLaunchCommand'
import { resolveHapiHomeDir } from '@/configuration'
import { writeFileIfChanged } from '@/modules/common/hooks/hookEndpointFile'

export const MANAGED_MCP_AGENTS = ['claude', 'codex', 'cursor'] as const

export type ManagedMcpAgent = (typeof MANAGED_MCP_AGENTS)[number]
type ManagedMcpTransport = 'stdio' | 'http'

export interface ManagedMcpWorkspaceFilter {
    readonly mode: 'all-except' | 'only'
    readonly paths: readonly string[]
}

interface ManagedMcpServer {
    readonly id: string
    readonly name: string
    readonly transport: ManagedMcpTransport
    readonly command?: string
    readonly args?: readonly string[]
    readonly env?: Readonly<Record<string, string>>
    readonly url?: string
    readonly headers?: Readonly<Record<string, string>>
    readonly enabled: boolean
    readonly excludedAgents?: readonly ManagedMcpAgent[]
    readonly workspaceFilter?: ManagedMcpWorkspaceFilter
    readonly createdAt: string
    readonly updatedAt: string
}

interface ManagedMcpRegistry {
    version: 1
    servers: ManagedMcpServer[]
    syncManifest: Record<string, string[]>
}

export interface RedactedManagedMcpServer {
    readonly id: string
    readonly name: string
    readonly transport: ManagedMcpTransport
    readonly command?: string
    readonly args?: readonly string[]
    readonly envKeys: readonly string[]
    readonly envCount: number
    readonly url?: string
    readonly headerKeys: readonly string[]
    readonly headerCount: number
    readonly enabled: boolean
    readonly excludedAgents: readonly ManagedMcpAgent[]
    readonly workspaceFilter?: ManagedMcpWorkspaceFilter
    readonly matchesWorkspace?: boolean
    readonly createdAt: string
    readonly updatedAt: string
}

export interface AddManagedMcpServerInput {
    readonly id?: string
    readonly name: string
    readonly transport: ManagedMcpTransport
    readonly command?: string
    readonly args?: readonly string[]
    readonly env?: Readonly<Record<string, string>>
    readonly url?: string
    readonly headers?: Readonly<Record<string, string>>
    readonly enabled?: boolean
    readonly excludedAgents?: readonly ManagedMcpAgent[]
    readonly workspaceFilter?: ManagedMcpWorkspaceFilter
}

interface McpPoolOptions {
    readonly baseDir?: string
    readonly hostHomeDir?: string
    readonly env?: NodeJS.ProcessEnv
    readonly now?: () => Date
}

interface ListMcpOptions extends McpPoolOptions {
    readonly repoPath?: string
}

interface AddMcpOptions extends McpPoolOptions {
    readonly overwrite?: boolean
}

interface ImportMcpOptions extends AddMcpOptions {
    readonly fallbackName?: string
    readonly excludedAgents?: readonly ManagedMcpAgent[]
    readonly workspaceFilter?: ManagedMcpWorkspaceFilter
    readonly enabled?: boolean
}

interface AgentTargetPaths {
    readonly claude?: string
    readonly codex?: string
    readonly cursor?: string
}

interface SyncMcpOptions extends McpPoolOptions {
    readonly agents?: readonly ManagedMcpAgent[]
    readonly dryRun?: boolean
    readonly repoPath?: string
    readonly targetPaths?: AgentTargetPaths
}

export interface AgentSyncResult {
    readonly agent: ManagedMcpAgent
    readonly targetPath: string
    readonly backupPath: string | null
    readonly dryRun: boolean
    readonly written: boolean
    readonly added: readonly string[]
    readonly updated: readonly string[]
    readonly removed: readonly string[]
    readonly unchanged: readonly string[]
    readonly skippedConflicts: readonly string[]
    readonly warnings: readonly string[]
}

export interface McpSyncReport {
    readonly dryRun: boolean
    readonly agents: readonly AgentSyncResult[]
}

type RepoMcpSource = 'repo-mcp-json' | 'cursor-mcp-json'

export interface DiscoveredRepoMcpServer {
    readonly name: string
    readonly transport: ManagedMcpTransport | 'unknown'
    readonly source: RepoMcpSource
    readonly sourceFile: string
    readonly command?: string
    readonly args?: readonly string[]
    readonly url?: string
    readonly envKeys: readonly string[]
    readonly headerKeys: readonly string[]
}

export interface RepoMcpDiscoveryResult {
    readonly repoPath: string
    readonly files: readonly string[]
    readonly servers: readonly DiscoveredRepoMcpServer[]
    readonly warnings: readonly string[]
}

type McpProbeStatus =
    | 'ok'
    | 'command_not_found'
    | 'reachable'
    | 'auth_required'
    | 'unreachable'
    | 'disabled'
    | 'skipped'

export interface McpServerProbeResult {
    readonly id: string
    readonly name: string
    readonly transport: ManagedMcpTransport
    readonly enabled: boolean
    readonly status: McpProbeStatus
    readonly healthy: boolean
    readonly detail: string
    readonly remediation?: string
    readonly resolvedCommand?: string
    readonly url?: string
    readonly httpStatus?: number
    readonly latencyMs?: number
    readonly envKeys: readonly string[]
    readonly headerKeys: readonly string[]
}

export interface McpPoolStatusReport {
    readonly ok: boolean
    readonly summary: {
        readonly total: number
        readonly healthy: number
        readonly unhealthy: number
        readonly disabled: number
    }
    readonly servers: readonly McpServerProbeResult[]
}

interface ProbeMcpOptions extends McpPoolOptions {
    readonly timeoutMs?: number
    readonly fetchImpl?: typeof fetch
    readonly pathValue?: string
    readonly pathExt?: string
    readonly platform?: NodeJS.Platform
    readonly probeHttp?: boolean
    readonly cwd?: string
}

const REGISTRY_FILE_NAME = 'registry.json'
const PRIVATE_DIR_MODE = 0o700
const PRIVATE_FILE_MODE = 0o600
const SAFE_SERVER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const SAFE_DERIVABLE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/
const RESERVED_SERVER_IDS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf'])
const VALID_AGENT_SET = new Set<string>(MANAGED_MCP_AGENTS)
const TOML_BARE_KEY_RE = /^[A-Za-z0-9_-]+$/
const DEFAULT_HTTP_PROBE_TIMEOUT_MS = 3_000
const MAX_REPO_MCP_FILE_BYTES = 512 * 1024

const CODEX_BLOCK_START = '# >>> dugong managed mcp servers (do not edit between markers) >>>'
const CODEX_BLOCK_END = '# <<< dugong managed mcp servers <<<'

const REPO_MCP_CANDIDATES: ReadonlyArray<{ readonly relPath: string; readonly source: RepoMcpSource }> = [
    { relPath: '.mcp.json', source: 'repo-mcp-json' },
    { relPath: join('.cursor', 'mcp.json'), source: 'cursor-mcp-json' }
]

const STDIO_REMEDIATION_HINTS: Readonly<Record<string, string>> = {
    npx: 'Install Node.js LTS (provides npx) or set an absolute path to npx.',
    node: 'Install Node.js LTS or verify node is on PATH.',
    uvx: 'Install uv (https://docs.astral.sh/uv/) so uvx is available on PATH.',
    uv: 'Install uv (https://docs.astral.sh/uv/) or verify uv is on PATH.',
    python3: 'Install Python 3 or verify python3 is on PATH.',
    python: 'Install Python 3 or verify python is on PATH.',
    docker: 'Install Docker or verify the docker binary is on PATH.'
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false
    }
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
}

function resolveHostHomeDir(options?: McpPoolOptions): string {
    if (options?.hostHomeDir?.trim()) {
        return resolve(options.hostHomeDir.trim())
    }
    const envHome = options?.env?.HOME?.trim() || options?.env?.USERPROFILE?.trim()
    if (envHome) {
        return resolve(envHome)
    }
    return homedir()
}

function expandTilde(rawPath: string, hostHomeDir: string): string {
    if (rawPath === '~') {
        return hostHomeDir
    }
    if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
        return join(hostHomeDir, rawPath.slice(2))
    }
    return rawPath
}

function resolveMcpPoolDir(options?: McpPoolOptions): string {
    if (options?.baseDir?.trim()) {
        return resolve(options.baseDir.trim())
    }
    return join(resolveHapiHomeDir(options?.env), 'mcp')
}

function resolveRegistryPath(options?: McpPoolOptions): string {
    return join(resolveMcpPoolDir(options), REGISTRY_FILE_NAME)
}

function ensurePrivateDir(dirPath: string): void {
    if (!existsSync(dirPath)) {
        mkdirSync(dirPath, { recursive: true, mode: PRIVATE_DIR_MODE })
    }
    if (process.platform !== 'win32') {
        try {
            chmodSync(dirPath, PRIVATE_DIR_MODE)
        } catch {
            // Best-effort tightening on existing directories.
        }
    }
}

function validateNoControlChars(value: string, label: string, allowNewlines = false): void {
    const pattern = allowNewlines ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/ : /[\u0000-\u001F\u007F]/
    if (pattern.test(value)) {
        throw new Error(`Invalid ${label}: control characters are not allowed.`)
    }
}

function normalizeServerId(rawName: string, explicitId?: string): string {
    if (explicitId !== undefined) {
        const trimmedId = explicitId.trim()
        if (!SAFE_SERVER_ID_RE.test(trimmedId) || RESERVED_SERVER_IDS.has(trimmedId)) {
            throw new Error(
                `Invalid MCP server id "${explicitId}". Expected lowercase letters, digits, "-" or "_", starting with a letter or digit.`
            )
        }
        return trimmedId
    }

    const trimmedName = rawName.trim()
    if (!SAFE_DERIVABLE_NAME_RE.test(trimmedName)) {
        throw new Error(
            `Invalid MCP server name "${rawName}". Use alphanumeric characters, spaces, "-" or "_", or supply a safe --id slug.`
        )
    }

    const slug = trimmedName
        .toLowerCase()
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '')

    if (!SAFE_SERVER_ID_RE.test(slug) || RESERVED_SERVER_IDS.has(slug)) {
        throw new Error(`Invalid MCP server name "${rawName}": could not derive a safe server id.`)
    }
    return slug
}

function validateHttpUrl(rawUrl: string): string {
    const trimmed = rawUrl.trim()
    validateNoControlChars(trimmed, 'MCP server url')
    let parsed: URL
    try {
        parsed = new URL(trimmed)
    } catch {
        throw new Error(`Invalid MCP server url "${trimmed}": must be a valid http(s) URL.`)
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
        throw new Error(`Invalid MCP server url "${trimmed}": only http:// and https:// URLs are supported.`)
    }
    return trimmed
}

function normalizeStringRecord(
    raw: Readonly<Record<string, string>> | undefined,
    label: string,
    forbidNewlinesInValue: boolean
): Record<string, string> | undefined {
    if (!raw) {
        return undefined
    }
    const entries = Object.entries(raw)
    if (entries.length === 0) {
        return undefined
    }
    const normalized: Record<string, string> = {}
    for (const [key, value] of entries) {
        const trimmedKey = key.trim()
        if (!trimmedKey || RESERVED_SERVER_IDS.has(trimmedKey)) {
            throw new Error(`Invalid ${label} key "${key}".`)
        }
        validateNoControlChars(trimmedKey, `${label} key`)
        if (typeof value !== 'string') {
            throw new Error(`Invalid ${label} value for "${trimmedKey}": must be a string.`)
        }
        validateNoControlChars(value, `${label} value for "${trimmedKey}"`, !forbidNewlinesInValue)
        normalized[trimmedKey] = value
    }
    return normalized
}

function normalizeExcludedAgents(agents: readonly ManagedMcpAgent[] | undefined): ManagedMcpAgent[] {
    if (!agents || agents.length === 0) {
        return []
    }
    const seen = new Set<ManagedMcpAgent>()
    for (const agent of agents) {
        if (!VALID_AGENT_SET.has(agent)) {
            throw new Error(`Invalid agent "${String(agent)}". Expected one of: ${MANAGED_MCP_AGENTS.join(', ')}.`)
        }
        seen.add(agent)
    }
    return MANAGED_MCP_AGENTS.filter((agent) => seen.has(agent))
}

function normalizeWorkspacePath(rawPath: string, hostHomeDir: string): string {
    const trimmed = rawPath.trim()
    if (!trimmed) {
        throw new Error('Workspace filter path cannot be empty.')
    }
    validateNoControlChars(trimmed, 'workspace filter path')
    return resolve(expandTilde(trimmed, hostHomeDir))
}

function normalizeWorkspaceFilter(
    filter: ManagedMcpWorkspaceFilter | undefined,
    hostHomeDir: string
): ManagedMcpWorkspaceFilter | undefined {
    if (!filter) {
        return undefined
    }
    if (filter.mode !== 'all-except' && filter.mode !== 'only') {
        throw new Error(`Invalid workspaceFilter mode "${String(filter.mode)}". Expected "all-except" or "only".`)
    }
    const unique = new Set<string>()
    for (const entry of filter.paths) {
        unique.add(normalizeWorkspacePath(entry, hostHomeDir))
    }
    return {
        mode: filter.mode,
        paths: [...unique].sort()
    }
}

function normalizeArgs(args: readonly string[] | undefined): string[] | undefined {
    if (!args || args.length === 0) {
        return undefined
    }
    const cleaned: string[] = []
    for (const arg of args) {
        if (typeof arg !== 'string') {
            throw new Error('MCP server args must be strings.')
        }
        validateNoControlChars(arg, 'MCP server argument', true)
        cleaned.push(arg)
    }
    return cleaned
}

function normalizeServerInput(
    input: AddManagedMcpServerInput,
    nowIso: string,
    existingCreatedAt: string | undefined,
    hostHomeDir: string
): ManagedMcpServer {
    const trimmedName = input.name.trim()
    if (!trimmedName) {
        throw new Error('MCP server name is required.')
    }
    validateNoControlChars(trimmedName, 'MCP server name')
    const id = normalizeServerId(trimmedName, input.id)
    const excludedAgents = normalizeExcludedAgents(input.excludedAgents)
    const workspaceFilter = normalizeWorkspaceFilter(input.workspaceFilter, hostHomeDir)
    const enabled = input.enabled ?? true

    if (input.transport === 'stdio') {
        if (input.url !== undefined) {
            throw new Error('stdio MCP server cannot specify url.')
        }
        const command = input.command?.trim() ?? ''
        if (!command) {
            throw new Error('stdio MCP server requires a non-empty command.')
        }
        validateNoControlChars(command, 'MCP server command')
        const args = normalizeArgs(input.args)
        const env = normalizeStringRecord(input.env, 'env', false)
        return {
            id,
            name: trimmedName,
            transport: 'stdio',
            command,
            ...(args ? { args } : {}),
            ...(env ? { env } : {}),
            enabled,
            ...(excludedAgents.length > 0 ? { excludedAgents } : {}),
            ...(workspaceFilter ? { workspaceFilter } : {}),
            createdAt: existingCreatedAt ?? nowIso,
            updatedAt: nowIso
        }
    }

    if (input.transport === 'http') {
        if (input.command !== undefined) {
            throw new Error('http MCP server cannot specify command.')
        }
        const url = validateHttpUrl(input.url ?? '')
        const headers = normalizeStringRecord(input.headers, 'header', true)
        return {
            id,
            name: trimmedName,
            transport: 'http',
            url,
            ...(headers ? { headers } : {}),
            enabled,
            ...(excludedAgents.length > 0 ? { excludedAgents } : {}),
            ...(workspaceFilter ? { workspaceFilter } : {}),
            createdAt: existingCreatedAt ?? nowIso,
            updatedAt: nowIso
        }
    }

    throw new Error(`Invalid MCP transport "${String(input.transport)}". Expected "stdio" or "http".`)
}

function redactUrlForDisplay(rawUrl: string): string {
    try {
        const parsed = new URL(rawUrl)
        const hasCreds = parsed.username !== '' || parsed.password !== ''
        const hasQuery = parsed.searchParams.size > 0
        if (!hasCreds && !hasQuery) {
            return rawUrl
        }
        parsed.username = ''
        parsed.password = ''
        if (hasQuery) {
            const keys: string[] = []
            for (const [key] of parsed.searchParams) {
                keys.push(`${encodeURIComponent(key)}=[redacted]`)
            }
            parsed.search = ''
            return `${parsed.toString()}?${keys.join('&')}`
        }
        return parsed.toString()
    } catch {
        return '[invalid-url]'
    }
}

function redactManagedMcpServer(server: ManagedMcpServer, matchesWorkspace?: boolean): RedactedManagedMcpServer {
    const envKeys = server.env ? Object.keys(server.env).sort() : []
    const headerKeys = server.headers ? Object.keys(server.headers).sort() : []
    return {
        id: server.id,
        name: server.name,
        transport: server.transport,
        ...(server.command !== undefined ? { command: server.command } : {}),
        ...(server.args ? { args: [...server.args] } : {}),
        envKeys,
        envCount: envKeys.length,
        ...(server.url !== undefined ? { url: redactUrlForDisplay(server.url) } : {}),
        headerKeys,
        headerCount: headerKeys.length,
        enabled: server.enabled,
        excludedAgents: server.excludedAgents ? [...server.excludedAgents] : [],
        ...(server.workspaceFilter
            ? { workspaceFilter: { mode: server.workspaceFilter.mode, paths: [...server.workspaceFilter.paths] } }
            : {}),
        ...(matchesWorkspace !== undefined ? { matchesWorkspace } : {}),
        createdAt: server.createdAt,
        updatedAt: server.updatedAt
    }
}

function parseOptionalStringMap(raw: unknown, label: string): Record<string, string> | undefined {
    if (raw === undefined) {
        return undefined
    }
    if (!isPlainRecord(raw)) {
        throw new Error(`Expected object for ${label}.`)
    }
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(raw)) {
        if (typeof value !== 'string') {
            throw new Error(`Expected string value for ${label}.${key}.`)
        }
        out[key] = value
    }
    return Object.keys(out).length > 0 ? out : undefined
}

function parseStoredServer(raw: unknown, index: number, hostHomeDir: string): ManagedMcpServer {
    if (!isPlainRecord(raw)) {
        throw new Error(`Registry server entry at index ${index} must be an object.`)
    }
    const id = typeof raw.id === 'string' ? raw.id : ''
    const name = typeof raw.name === 'string' ? raw.name : ''
    const transport = raw.transport === 'stdio' || raw.transport === 'http' ? raw.transport : null
    if (!transport) {
        throw new Error(`Registry server "${id || index}" has unsupported transport.`)
    }
    const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : new Date(0).toISOString()
    const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : createdAt
    const args = Array.isArray(raw.args) ? raw.args.filter((item): item is string => typeof item === 'string') : undefined
    const excludedAgents = Array.isArray(raw.excludedAgents)
        ? (raw.excludedAgents.filter((item): item is ManagedMcpAgent => typeof item === 'string' && VALID_AGENT_SET.has(item)))
        : undefined
    const workspaceFilter: ManagedMcpWorkspaceFilter | undefined = isPlainRecord(raw.workspaceFilter)
        && (raw.workspaceFilter.mode === 'all-except' || raw.workspaceFilter.mode === 'only')
        && Array.isArray(raw.workspaceFilter.paths)
        ? {
            mode: raw.workspaceFilter.mode,
            paths: raw.workspaceFilter.paths.filter((item): item is string => typeof item === 'string')
        }
        : undefined

    const normalized = normalizeServerInput(
        {
            id,
            name,
            transport,
            command: typeof raw.command === 'string' ? raw.command : undefined,
            args,
            env: parseOptionalStringMap(raw.env, 'env'),
            url: typeof raw.url === 'string' ? raw.url : undefined,
            headers: parseOptionalStringMap(raw.headers, 'headers'),
            enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
            excludedAgents,
            workspaceFilter
        },
        updatedAt,
        createdAt,
        hostHomeDir
    )
    return normalized
}

function parseSyncManifest(raw: unknown): Record<string, string[]> {
    if (!isPlainRecord(raw)) {
        return {}
    }
    const out: Record<string, string[]> = {}
    for (const [key, value] of Object.entries(raw)) {
        if (!Array.isArray(value)) {
            continue
        }
        const ids = value.filter((item): item is string => typeof item === 'string' && SAFE_SERVER_ID_RE.test(item))
        if (ids.length > 0) {
            out[key] = [...new Set(ids)].sort()
        }
    }
    return out
}

function readRegistry(options?: McpPoolOptions): ManagedMcpRegistry {
    const registryPath = resolveRegistryPath(options)
    if (!existsSync(registryPath)) {
        return { version: 1, servers: [], syncManifest: {} }
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(readFileSync(registryPath, 'utf8'))
    } catch (error) {
        throw new Error(
            `Invalid MCP registry JSON at ${registryPath}: ${error instanceof Error ? error.message : String(error)}`
        )
    }
    if (!isPlainRecord(parsed) || !Array.isArray(parsed.servers)) {
        throw new Error(`Invalid MCP registry structure at ${registryPath}: expected an object with "servers" array.`)
    }
    const hostHomeDir = resolveHostHomeDir(options)
    const servers = parsed.servers.map((entry, idx) => parseStoredServer(entry, idx, hostHomeDir))
    return {
        version: 1,
        servers,
        syncManifest: parseSyncManifest(parsed.syncManifest)
    }
}

function writeRegistry(registry: ManagedMcpRegistry, options?: McpPoolOptions): boolean {
    const poolDir = resolveMcpPoolDir(options)
    ensurePrivateDir(poolDir)
    const registryPath = join(poolDir, REGISTRY_FILE_NAME)
    const sortedServers = [...registry.servers].sort((a, b) => a.id.localeCompare(b.id))
    const sortedManifest: Record<string, string[]> = {}
    for (const key of Object.keys(registry.syncManifest).sort()) {
        const ids = [...new Set(registry.syncManifest[key] ?? [])].sort()
        if (ids.length > 0) {
            sortedManifest[key] = ids
        }
    }
    const serialized = `${JSON.stringify({ version: 1, servers: sortedServers, syncManifest: sortedManifest }, null, 2)}\n`
    return writeFileIfChanged(registryPath, serialized, { mode: PRIVATE_FILE_MODE })
}

function isPathInsideOrEqual(targetPath: string, candidatePath: string): boolean {
    if (targetPath === candidatePath) {
        return true
    }
    const prefix = candidatePath.endsWith(sep) ? candidatePath : `${candidatePath}${sep}`
    return targetPath.startsWith(prefix)
}

function matchesWorkspaceFilter(
    server: ManagedMcpServer,
    repoPath: string | undefined,
    hostHomeDir: string
): boolean {
    if (!server.workspaceFilter) {
        return true
    }
    if (!repoPath) {
        return server.workspaceFilter.mode === 'all-except'
    }
    const resolvedRepo = resolve(expandTilde(repoPath, hostHomeDir))
    const matched = server.workspaceFilter.paths.some((filterPath) => isPathInsideOrEqual(resolvedRepo, filterPath))
    return server.workspaceFilter.mode === 'only' ? matched : !matched
}

export function listManagedMcpServers(options?: ListMcpOptions): RedactedManagedMcpServer[] {
    const registry = readRegistry(options)
    const hostHomeDir = resolveHostHomeDir(options)
    return [...registry.servers]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((server) =>
            redactManagedMcpServer(
                server,
                options?.repoPath ? matchesWorkspaceFilter(server, options.repoPath, hostHomeDir) : undefined
            )
        )
}

export function addManagedMcpServer(
    input: AddManagedMcpServerInput,
    options?: AddMcpOptions
): { readonly server: RedactedManagedMcpServer; readonly action: 'added' | 'updated' } {
    const registry = readRegistry(options)
    const hostHomeDir = resolveHostHomeDir(options)
    const nowIso = (options?.now?.() ?? new Date()).toISOString()
    const targetId = normalizeServerId(input.name, input.id)
    const existingIdx = registry.servers.findIndex((item) => item.id === targetId)

    if (existingIdx !== -1 && !options?.overwrite) {
        throw new Error(`MCP server "${targetId}" already exists. Pass --overwrite (or overwrite: true) to update it.`)
    }

    const existing = existingIdx !== -1 ? registry.servers[existingIdx] : undefined
    const nextServer = normalizeServerInput(input, nowIso, existing?.createdAt, hostHomeDir)
    if (existingIdx !== -1) {
        registry.servers[existingIdx] = nextServer
    } else {
        registry.servers.push(nextServer)
    }
    writeRegistry(registry, options)
    return {
        server: redactManagedMcpServer(nextServer),
        action: existingIdx !== -1 ? 'updated' : 'added'
    }
}

function buildInputFromRawConfigEntry(
    name: string,
    rawDef: Record<string, unknown>,
    defaults?: Pick<ImportMcpOptions, 'excludedAgents' | 'workspaceFilter' | 'enabled'>
): AddManagedMcpServerInput {
    const hasUrl = typeof rawDef.url === 'string' && rawDef.url.trim().length > 0
    const hasCommand = typeof rawDef.command === 'string' && rawDef.command.trim().length > 0
    if (hasUrl && hasCommand) {
        throw new Error(`Imported MCP server "${name}" cannot specify both "command" and "url".`)
    }
    if (!hasUrl && !hasCommand) {
        throw new Error(`Imported MCP server "${name}" must specify either "command" or "url".`)
    }

    const common = {
        name,
        enabled: typeof rawDef.enabled === 'boolean' ? rawDef.enabled : defaults?.enabled,
        excludedAgents: defaults?.excludedAgents,
        workspaceFilter: defaults?.workspaceFilter
    }

    if (hasUrl) {
        return {
            ...common,
            transport: 'http',
            url: rawDef.url as string,
            headers: parseOptionalStringMap(rawDef.headers, `${name}.headers`)
        }
    }

    const args = rawDef.args === undefined
        ? undefined
        : Array.isArray(rawDef.args) && rawDef.args.every((item) => typeof item === 'string')
            ? (rawDef.args as string[])
            : (() => {
                throw new Error(`Imported MCP server "${name}" has non-string "args".`)
            })()

    return {
        ...common,
        transport: 'stdio',
        command: rawDef.command as string,
        args,
        env: parseOptionalStringMap(rawDef.env, `${name}.env`)
    }
}

function parseJsonImportEntries(parsed: unknown, options?: ImportMcpOptions): AddManagedMcpServerInput[] {
    if (!isPlainRecord(parsed)) {
        throw new Error('JSON MCP import must be a JSON object.')
    }

    if (isPlainRecord(parsed.mcpServers)) {
        const entries = Object.entries(parsed.mcpServers)
        if (entries.length === 0) {
            throw new Error('JSON MCP import "mcpServers" object is empty.')
        }
        return entries.map(([name, def]) => {
            if (!isPlainRecord(def)) {
                throw new Error(`Imported MCP server "${name}" must be an object.`)
            }
            return buildInputFromRawConfigEntry(name, def, options)
        })
    }

    if (typeof parsed.command === 'string' || typeof parsed.url === 'string') {
        const fallbackName = options?.fallbackName?.trim()
        if (!fallbackName) {
            throw new Error('Single-server JSON import requires a server name.')
        }
        return [buildInputFromRawConfigEntry(fallbackName, parsed, options)]
    }

    const topEntries = Object.entries(parsed)
    if (topEntries.length > 0 && topEntries.every(([, def]) => isPlainRecord(def))) {
        return topEntries.map(([name, def]) =>
            buildInputFromRawConfigEntry(name, def as Record<string, unknown>, options)
        )
    }

    throw new Error('Unrecognized JSON MCP config shape. Expected {"mcpServers": {...}} or a server definition object.')
}

export function importManagedMcpServersFromJson(
    rawJson: string,
    options?: ImportMcpOptions
): {
    readonly servers: readonly RedactedManagedMcpServer[]
    readonly added: readonly string[]
    readonly updated: readonly string[]
} {
    let parsed: unknown
    try {
        parsed = JSON.parse(rawJson)
    } catch (error) {
        throw new Error(`Invalid JSON config block: ${error instanceof Error ? error.message : String(error)}`)
    }

    const inputs = parseJsonImportEntries(parsed, options)
    const registry = readRegistry(options)
    const hostHomeDir = resolveHostHomeDir(options)
    const nowIso = (options?.now?.() ?? new Date()).toISOString()

    // Validate every entry before mutating the registry so imports stay atomic.
    const staged: Array<{ server: ManagedMcpServer; existingIdx: number }> = []
    const seenIds = new Set<string>()
    for (const input of inputs) {
        const id = normalizeServerId(input.name, input.id)
        if (seenIds.has(id)) {
            throw new Error(`Duplicate MCP server id "${id}" in imported JSON block.`)
        }
        seenIds.add(id)
        const existingIdx = registry.servers.findIndex((item) => item.id === id)
        if (existingIdx !== -1 && !options?.overwrite) {
            throw new Error(`MCP server "${id}" already exists. Pass --overwrite (or overwrite: true) to update it.`)
        }
        const existing = existingIdx !== -1 ? registry.servers[existingIdx] : undefined
        staged.push({
            server: normalizeServerInput(input, nowIso, existing?.createdAt, hostHomeDir),
            existingIdx
        })
    }

    const added: string[] = []
    const updated: string[] = []
    const results: RedactedManagedMcpServer[] = []
    for (const item of staged) {
        if (item.existingIdx !== -1) {
            registry.servers[item.existingIdx] = item.server
            updated.push(item.server.id)
        } else {
            registry.servers.push(item.server)
            added.push(item.server.id)
        }
        results.push(redactManagedMcpServer(item.server))
    }

    writeRegistry(registry, options)
    return { servers: results, added, updated }
}

export function removeManagedMcpServer(
    idOrName: string,
    options?: McpPoolOptions
): { readonly removed: RedactedManagedMcpServer } {
    const query = idOrName.trim()
    if (!query) {
        throw new Error('MCP server id or name is required.')
    }
    const registry = readRegistry(options)
    const idx = registry.servers.findIndex((item) => item.id === query || item.name === query)
    if (idx === -1) {
        throw new Error(`MCP server "${query}" not found.`)
    }
    const [removed] = registry.servers.splice(idx, 1)
    // Intentionally keep `syncManifest` intact until `syncManagedMcpServers` withdraws the synced entry.
    writeRegistry(registry, options)
    return { removed: redactManagedMcpServer(removed) }
}

function resolveAgentConfigPath(agent: ManagedMcpAgent, options?: SyncMcpOptions): string {
    const explicit = options?.targetPaths?.[agent]
    if (explicit?.trim()) {
        return resolve(explicit.trim())
    }
    const hostHomeDir = resolveHostHomeDir(options)
    const env = options?.env ?? process.env
    if (agent === 'claude') {
        const claudeConfigDir = env.CLAUDE_CONFIG_DIR?.trim()
        if (claudeConfigDir) {
            return join(resolve(expandTilde(claudeConfigDir, hostHomeDir)), '.claude.json')
        }
        return join(hostHomeDir, '.claude.json')
    }
    if (agent === 'codex') {
        const codexHome = env.CODEX_HOME?.trim()
        if (codexHome) {
            return join(resolve(expandTilde(codexHome, hostHomeDir)), 'config.toml')
        }
        return join(hostHomeDir, '.codex', 'config.toml')
    }
    return join(hostHomeDir, '.cursor', 'mcp.json')
}

function manifestKey(agent: ManagedMcpAgent, targetPath: string): string {
    return `${agent}:${resolve(targetPath)}`
}

function writePrivateBackup(backupPath: string, existingBytes: Buffer): void {
    const wrote = writeFileIfChanged(backupPath, existingBytes, { mode: PRIVATE_FILE_MODE })
    if (!wrote && process.platform !== 'win32') {
        try {
            chmodSync(backupPath, PRIVATE_FILE_MODE)
        } catch {
            // Best-effort mode enforcement on existing identical backup.
        }
    }
}

function selectServersForAgent(
    servers: readonly ManagedMcpServer[],
    agent: ManagedMcpAgent,
    repoPath: string | undefined,
    hostHomeDir: string
): ManagedMcpServer[] {
    return servers
        .filter((server) => {
            if (!server.enabled) {
                return false
            }
            if (server.excludedAgents?.includes(agent)) {
                return false
            }
            return matchesWorkspaceFilter(server, repoPath, hostHomeDir)
        })
        .sort((a, b) => a.id.localeCompare(b.id))
}

function formatJsonAgentEntry(agent: 'claude' | 'cursor', server: ManagedMcpServer): Record<string, unknown> {
    if (server.transport === 'stdio') {
        return {
            ...(agent === 'claude' ? { type: 'stdio' } : {}),
            command: server.command,
            ...(server.args && server.args.length > 0 ? { args: [...server.args] } : {}),
            ...(server.env && Object.keys(server.env).length > 0 ? { env: { ...server.env } } : {})
        }
    }
    return {
        ...(agent === 'claude' ? { type: 'http' } : {}),
        url: server.url,
        ...(server.headers && Object.keys(server.headers).length > 0 ? { headers: { ...server.headers } } : {})
    }
}

function canonicalizeForCompare(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(canonicalizeForCompare)
    }
    if (isPlainRecord(value)) {
        const sortedEntries = Object.keys(value)
            .sort()
            .map((key) => [key, canonicalizeForCompare(value[key])])
        return Object.fromEntries(sortedEntries)
    }
    return value
}

function canonicalJsonEqual(left: unknown, right: unknown): boolean {
    return JSON.stringify(canonicalizeForCompare(left)) === JSON.stringify(canonicalizeForCompare(right))
}

function readJsonAgentDocument(
    agent: 'claude' | 'cursor',
    targetPath: string
): {
    readonly existingRaw: Buffer | null
    readonly doc: Record<string, unknown>
    readonly existingServers: Record<string, unknown>
} {
    if (!existsSync(targetPath)) {
        return { existingRaw: null, doc: {}, existingServers: {} }
    }
    const existingRaw = readFileSync(targetPath)
    const rawText = existingRaw.toString('utf8').trim()
    if (!rawText) {
        return { existingRaw, doc: {}, existingServers: {} }
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(rawText)
    } catch (error) {
        throw new Error(
            `Cannot sync ${agent} MCP config: ${targetPath} is invalid JSON (${error instanceof Error ? error.message : String(error)}).`
        )
    }
    if (!isPlainRecord(parsed)) {
        throw new Error(`Cannot sync ${agent} MCP config: ${targetPath} root must be a JSON object.`)
    }
    if (parsed.mcpServers !== undefined && !isPlainRecord(parsed.mcpServers)) {
        throw new Error(`Cannot sync ${agent} MCP config: "mcpServers" in ${targetPath} must be an object.`)
    }
    const existingServers = isPlainRecord(parsed.mcpServers) ? { ...parsed.mcpServers } : {}
    return { existingRaw, doc: parsed, existingServers }
}

interface SyncAgentTargetParams<TAgent extends ManagedMcpAgent> {
    readonly agent: TAgent
    readonly targetPath: string
    readonly desiredServers: readonly ManagedMcpServer[]
    readonly previouslyOwnedIds: ReadonlySet<string>
    readonly dryRun: boolean
}

function syncJsonAgentTarget(
    params: SyncAgentTargetParams<'claude' | 'cursor'>
): { readonly result: AgentSyncResult; readonly nextOwned: string[] } {
    const { agent, targetPath, desiredServers, previouslyOwnedIds, dryRun } = params
    const { existingRaw, doc, existingServers } = readJsonAgentDocument(agent, targetPath)

    const desiredMap = new Map<string, Record<string, unknown>>()
    for (const server of desiredServers) {
        desiredMap.set(server.id, formatJsonAgentEntry(agent, server))
    }

    const nextServers: Record<string, unknown> = { ...existingServers }
    const nextOwned = new Set<string>()
    const added: string[] = []
    const updated: string[] = []
    const removed: string[] = []
    const unchanged: string[] = []
    const skippedConflicts: string[] = []
    const warnings: string[] = []

    for (const prevId of [...previouslyOwnedIds].sort()) {
        if (!desiredMap.has(prevId) && Object.hasOwn(nextServers, prevId)) {
            delete nextServers[prevId]
            removed.push(prevId)
        }
    }

    for (const [id, desiredEntry] of desiredMap.entries()) {
        const existsInTarget = Object.hasOwn(existingServers, id)
        if (existsInTarget && !previouslyOwnedIds.has(id)) {
            skippedConflicts.push(id)
            warnings.push(
                `[${agent}] Skipped "${id}": an unmanaged entry with the same name already exists in ${targetPath}.`
            )
            continue
        }
        if (existsInTarget) {
            if (canonicalJsonEqual(existingServers[id], desiredEntry)) {
                unchanged.push(id)
            } else {
                nextServers[id] = desiredEntry
                updated.push(id)
            }
            nextOwned.add(id)
            continue
        }
        nextServers[id] = desiredEntry
        added.push(id)
        nextOwned.add(id)
    }

    const hasSemanticChanges = added.length > 0 || updated.length > 0 || removed.length > 0
    let written = false
    let backupPath: string | null = null

    if (hasSemanticChanges && !dryRun) {
        const nextDoc: Record<string, unknown> = { ...doc, mcpServers: nextServers }
        const nextContent = `${JSON.stringify(nextDoc, null, 2)}\n`
        const nextBytes = Buffer.from(nextContent, 'utf8')
        if (!existingRaw || !existingRaw.equals(nextBytes)) {
            if (existingRaw !== null) {
                backupPath = `${targetPath}.bak`
                writePrivateBackup(backupPath, existingRaw)
            }
            written = writeFileIfChanged(targetPath, nextBytes, { mode: PRIVATE_FILE_MODE })
        }
    }

    return {
        result: {
            agent,
            targetPath,
            backupPath,
            dryRun,
            written,
            added,
            updated,
            removed,
            unchanged,
            skippedConflicts,
            warnings
        },
        nextOwned: [...nextOwned].sort()
    }
}

function escapeTomlString(value: string): string {
    let out = ''
    for (let i = 0; i < value.length; i += 1) {
        const ch = value[i]
        const code = value.charCodeAt(i)
        if (ch === '\\') out += '\\\\'
        else if (ch === '"') out += '\\"'
        else if (ch === '\b') out += '\\b'
        else if (ch === '\f') out += '\\f'
        else if (ch === '\n') out += '\\n'
        else if (ch === '\r') out += '\\r'
        else if (ch === '\t') out += '\\t'
        else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0')}`
        else out += ch
    }
    return out
}

function formatTomlKey(key: string): string {
    return TOML_BARE_KEY_RE.test(key) ? key : `"${escapeTomlString(key)}"`
}

function renderCodexMcpServerToml(server: ManagedMcpServer): string {
    const lines: string[] = [`[mcp_servers.${server.id}]`]
    if (server.transport === 'stdio') {
        lines.push(`command = "${escapeTomlString(server.command ?? '')}"`)
        if (server.args && server.args.length > 0) {
            const renderedArgs = server.args.map((arg) => `"${escapeTomlString(arg)}"`).join(', ')
            lines.push(`args = [${renderedArgs}]`)
        }
        if (server.env && Object.keys(server.env).length > 0) {
            lines.push('')
            lines.push(`[mcp_servers.${server.id}.env]`)
            for (const key of Object.keys(server.env).sort()) {
                lines.push(`${formatTomlKey(key)} = "${escapeTomlString(server.env[key])}"`)
            }
        }
    } else {
        lines.push(`url = "${escapeTomlString(server.url ?? '')}"`)
        if (server.headers && Object.keys(server.headers).length > 0) {
            lines.push('')
            lines.push(`[mcp_servers.${server.id}.http_headers]`)
            for (const key of Object.keys(server.headers).sort()) {
                lines.push(`${formatTomlKey(key)} = "${escapeTomlString(server.headers[key])}"`)
            }
        }
    }
    return lines.join('\n')
}

interface CodexSplitResult {
    readonly hasBlock: boolean
    readonly eol: '\n' | '\r\n'
    readonly prefix: string
    readonly managedBody: string | null
    readonly suffix: string
}

function splitCodexManagedBlock(rawText: string, targetPath: string): CodexSplitResult {
    const eol: '\n' | '\r\n' = rawText.includes('\r\n') ? '\r\n' : '\n'
    const lines = rawText.split(/\r?\n/)
    const startIndices: number[] = []
    const endIndices: number[] = []

    for (let i = 0; i < lines.length; i += 1) {
        const trimmed = lines[i].trim()
        if (trimmed === CODEX_BLOCK_START) startIndices.push(i)
        else if (trimmed === CODEX_BLOCK_END) endIndices.push(i)
    }

    if (startIndices.length === 0 && endIndices.length === 0) {
        return { hasBlock: false, eol, prefix: rawText, managedBody: null, suffix: '' }
    }
    if (startIndices.length !== 1 || endIndices.length !== 1 || startIndices[0] > endIndices[0]) {
        throw new Error(`Malformed dugong managed MCP block in ${targetPath}: mismatched start/end markers.`)
    }

    const startIdx = startIndices[0]
    const endIdx = endIndices[0]
    return {
        hasBlock: true,
        eol,
        prefix: lines.slice(0, startIdx).join(eol),
        managedBody: lines.slice(startIdx + 1, endIdx).join('\n'),
        suffix: lines.slice(endIdx + 1).join(eol)
    }
}

function stripTomlInlineComment(line: string): string {
    let quote: '"' | '\'' | null = null
    let escaped = false
    for (let i = 0; i < line.length; i += 1) {
        const ch = line[i]
        if (quote === '"') {
            if (escaped) {
                escaped = false
            } else if (ch === '\\') {
                escaped = true
            } else if (ch === '"') {
                quote = null
            }
            continue
        }
        if (quote === '\'') {
            if (ch === '\'') {
                quote = null
            }
            continue
        }
        if (ch === '"' || ch === '\'') {
            quote = ch
        } else if (ch === '#') {
            return line.slice(0, i)
        }
    }
    return line
}

function parseTomlDottedPath(raw: string): string[] | null {
    const tokens: string[] = []
    let i = 0
    const len = raw.length
    while (i < len) {
        while (i < len && /\s/.test(raw[i])) i += 1
        if (i >= len) break
        const ch = raw[i]
        if (ch === '"') {
            let value = ''
            i += 1
            let closed = false
            while (i < len) {
                if (raw[i] === '\\' && i + 1 < len) {
                    value += raw[i + 1]
                    i += 2
                    continue
                }
                if (raw[i] === '"') {
                    i += 1
                    closed = true
                    break
                }
                value += raw[i]
                i += 1
            }
            if (!closed) return null
            tokens.push(value)
        } else if (ch === '\'') {
            const end = raw.indexOf('\'', i + 1)
            if (end === -1) return null
            tokens.push(raw.slice(i + 1, end))
            i = end + 1
        } else {
            let start = i
            while (i < len && /[A-Za-z0-9_-]/.test(raw[i])) i += 1
            if (i === start) return null
            tokens.push(raw.slice(start, i))
        }
        while (i < len && /\s/.test(raw[i])) i += 1
        if (i < len) {
            if (raw[i] !== '.') return null
            i += 1
        }
    }
    return tokens.length > 0 ? tokens : null
}

function findTopLevelEquals(line: string): number {
    let quote: '"' | '\'' | null = null
    let escaped = false
    for (let i = 0; i < line.length; i += 1) {
        const ch = line[i]
        if (quote === '"') {
            if (escaped) escaped = false
            else if (ch === '\\') escaped = true
            else if (ch === '"') quote = null
            continue
        }
        if (quote === '\'') {
            if (ch === '\'') quote = null
            continue
        }
        if (ch === '"' || ch === '\'') quote = ch
        else if (ch === '=') return i
    }
    return -1
}

function nextMultilineState(line: string, current: '"""' | '\'\'\'' | null): '"""' | '\'\'\'' | null {
    let state = current
    let i = 0
    while (i < line.length) {
        if (state === '"""') {
            if (line[i] === '\\') {
                i += 2
                continue
            }
            if (line.startsWith('"""', i)) {
                state = null
                i += 3
                continue
            }
            i += 1
            continue
        }
        if (state === '\'\'\'') {
            if (line.startsWith('\'\'\'', i)) {
                state = null
                i += 3
                continue
            }
            i += 1
            continue
        }
        if (line[i] === '#') {
            break
        }
        if (line.startsWith('"""', i)) {
            state = '"""'
            i += 3
            continue
        }
        if (line.startsWith('\'\'\'', i)) {
            state = '\'\'\''
            i += 3
            continue
        }
        i += 1
    }
    return state
}

function extractTomlMcpServerKeys(tomlText: string): Set<string> {
    const keys = new Set<string>()
    let multiline: '"""' | '\'\'\'' | null = null
    let inAnySection = false
    let inMcpServersSection = false

    for (const rawLine of tomlText.split(/\r?\n/)) {
        const wasMultiline = multiline !== null
        multiline = nextMultilineState(rawLine, multiline)
        if (wasMultiline) {
            continue
        }
        const cleaned = stripTomlInlineComment(rawLine).trim()
        if (!cleaned) {
            continue
        }
        if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
            const inner = cleaned.startsWith('[[') && cleaned.endsWith(']]')
                ? cleaned.slice(2, -2)
                : cleaned.slice(1, -1)
            const tokens = parseTomlDottedPath(inner)
            inAnySection = true
            inMcpServersSection = Boolean(tokens && tokens.length === 1 && tokens[0] === 'mcp_servers')
            if (tokens && tokens.length >= 2 && tokens[0] === 'mcp_servers') {
                keys.add(tokens[1])
            }
            continue
        }
        const eqIdx = findTopLevelEquals(cleaned)
        if (eqIdx <= 0) {
            continue
        }
        const lhsTokens = parseTomlDottedPath(cleaned.slice(0, eqIdx))
        if (!lhsTokens) {
            continue
        }
        if (inMcpServersSection) {
            keys.add(lhsTokens[0])
        } else if (!inAnySection && lhsTokens.length >= 2 && lhsTokens[0] === 'mcp_servers') {
            keys.add(lhsTokens[1])
        }
    }

    return keys
}

function parseManagedCodexSections(blockBody: string | null): Map<string, string> {
    const sections = new Map<string, string[]>()
    if (!blockBody) {
        return new Map()
    }
    let currentId: string | null = null
    for (const line of blockBody.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
            const tokens = parseTomlDottedPath(trimmed.slice(1, -1))
            if (tokens && tokens.length >= 2 && tokens[0] === 'mcp_servers') {
                currentId = tokens[1]
            }
        }
        if (currentId !== null) {
            const bucket = sections.get(currentId)
            if (bucket) {
                bucket.push(line)
            } else {
                sections.set(currentId, [line])
            }
        }
    }
    const result = new Map<string, string>()
    for (const [id, lines] of sections.entries()) {
        result.set(id, lines.join('\n').trim())
    }
    return result
}

function reassembleCodexToml(split: CodexSplitResult, snippets: readonly string[]): string {
    const { eol } = split
    const cleanPrefix = split.prefix.replace(/(?:\r?\n)+$/, '')
    const cleanSuffix = split.suffix.replace(/^(?:\r?\n)+/, '')
    const suffixTail = cleanSuffix.endsWith('\n') ? '' : eol

    if (snippets.length === 0) {
        if (!split.hasBlock) {
            return split.prefix
        }
        if (!cleanPrefix && !cleanSuffix) {
            return ''
        }
        if (!cleanPrefix) {
            return `${cleanSuffix}${suffixTail}`
        }
        if (!cleanSuffix) {
            return `${cleanPrefix}${eol}`
        }
        return `${cleanPrefix}${eol}${eol}${cleanSuffix}${suffixTail}`
    }

    const block = [CODEX_BLOCK_START, snippets.join('\n\n'), CODEX_BLOCK_END]
        .join('\n')
        .replace(/\n/g, eol)

    if (!cleanPrefix && !cleanSuffix) {
        return `${block}${eol}`
    }
    if (!cleanPrefix) {
        return `${block}${eol}${eol}${cleanSuffix}${suffixTail}`
    }
    if (!cleanSuffix) {
        return `${cleanPrefix}${eol}${eol}${block}${eol}`
    }
    return `${cleanPrefix}${eol}${eol}${block}${eol}${eol}${cleanSuffix}${suffixTail}`
}

function syncCodexAgentTarget(
    params: SyncAgentTargetParams<'codex'>
): { readonly result: AgentSyncResult; readonly nextOwned: string[] } {
    const { targetPath, desiredServers, previouslyOwnedIds, dryRun } = params
    const existingRaw = existsSync(targetPath) ? readFileSync(targetPath) : null
    const rawText = existingRaw ? existingRaw.toString('utf8') : ''
    const split = splitCodexManagedBlock(rawText, targetPath)
    const unmanagedText = `${split.prefix}\n${split.suffix}`
    const unmanagedKeys = extractTomlMcpServerKeys(unmanagedText)
    const existingManagedSections = parseManagedCodexSections(split.managedBody)

    const ownedIds = new Set<string>(previouslyOwnedIds)
    for (const id of existingManagedSections.keys()) {
        ownedIds.add(id)
    }

    const nextOwned = new Set<string>()
    const nextSnippets: string[] = []
    const added: string[] = []
    const updated: string[] = []
    const removed: string[] = []
    const unchanged: string[] = []
    const skippedConflicts: string[] = []
    const warnings: string[] = []

    for (const server of desiredServers) {
        if (unmanagedKeys.has(server.id)) {
            skippedConflicts.push(server.id)
            warnings.push(
                `[codex] Skipped "${server.id}": an unmanaged [mcp_servers.${server.id}] entry already exists in ${targetPath}.`
            )
            continue
        }
        const rendered = renderCodexMcpServerToml(server)
        const existingSection = existingManagedSections.get(server.id)
        if (existingSection !== undefined) {
            if (existingSection === rendered.trim()) {
                unchanged.push(server.id)
            } else {
                updated.push(server.id)
            }
        } else {
            added.push(server.id)
        }
        nextSnippets.push(rendered)
        nextOwned.add(server.id)
    }

    for (const prevId of [...ownedIds].sort()) {
        if (!nextOwned.has(prevId) && existingManagedSections.has(prevId)) {
            removed.push(prevId)
        }
    }

    const nextContent = reassembleCodexToml(split, nextSnippets)
    const hasChanges = added.length > 0 || updated.length > 0 || removed.length > 0
    let written = false
    let backupPath: string | null = null

    if (hasChanges && !dryRun) {
        const nextBytes = Buffer.from(nextContent, 'utf8')
        if (!existingRaw || !existingRaw.equals(nextBytes)) {
            if (existingRaw !== null) {
                backupPath = `${targetPath}.bak`
                writePrivateBackup(backupPath, existingRaw)
            }
            written = writeFileIfChanged(targetPath, nextBytes, { mode: PRIVATE_FILE_MODE })
        }
    }

    return {
        result: {
            agent: 'codex',
            targetPath,
            backupPath,
            dryRun,
            written,
            added,
            updated,
            removed,
            unchanged,
            skippedConflicts,
            warnings
        },
        nextOwned: [...nextOwned].sort()
    }
}

export function syncManagedMcpServers(options?: SyncMcpOptions): McpSyncReport {
    const registry = readRegistry(options)
    const hostHomeDir = resolveHostHomeDir(options)
    const dryRun = options?.dryRun ?? false
    const requestedAgents = options?.agents && options.agents.length > 0
        ? normalizeExcludedAgents(options.agents)
        : [...MANAGED_MCP_AGENTS]

    const results: AgentSyncResult[] = []
    let manifestChanged = false

    for (const agent of requestedAgents) {
        const targetPath = resolveAgentConfigPath(agent, options)
        const key = manifestKey(agent, targetPath)
        const previouslyOwnedIds = new Set(registry.syncManifest[key] ?? [])
        const desiredServers = selectServersForAgent(registry.servers, agent, options?.repoPath, hostHomeDir)

        const outcome = agent === 'codex'
            ? syncCodexAgentTarget({ agent, targetPath, desiredServers, previouslyOwnedIds, dryRun })
            : syncJsonAgentTarget({ agent, targetPath, desiredServers, previouslyOwnedIds, dryRun })

        results.push(outcome.result)

        if (!dryRun) {
            const prevSorted = [...previouslyOwnedIds].sort()
            if (JSON.stringify(prevSorted) !== JSON.stringify(outcome.nextOwned)) {
                if (outcome.nextOwned.length > 0) {
                    registry.syncManifest[key] = outcome.nextOwned
                } else {
                    delete registry.syncManifest[key]
                }
                manifestChanged = true
            }
        }
    }

    if (!dryRun && manifestChanged) {
        writeRegistry(registry, options)
    }

    return { dryRun, agents: results }
}

function parseRepoServerEntry(
    name: string,
    rawDef: unknown,
    source: RepoMcpSource,
    relPath: string,
    warnings: string[]
): DiscoveredRepoMcpServer | null {
    if (RESERVED_SERVER_IDS.has(name)) {
        warnings.push(`${relPath}: skipped unsafe server key "${name}".`)
        return null
    }
    if (!isPlainRecord(rawDef)) {
        warnings.push(`${relPath}: server "${name}" must be a JSON object.`)
        return null
    }

    const envKeys = isPlainRecord(rawDef.env) ? Object.keys(rawDef.env).sort() : []
    const headerKeys = isPlainRecord(rawDef.headers) ? Object.keys(rawDef.headers).sort() : []

    if (typeof rawDef.url === 'string' && rawDef.url.trim().length > 0) {
        return {
            name,
            transport: 'http',
            source,
            sourceFile: relPath,
            url: redactUrlForDisplay(rawDef.url.trim()),
            envKeys,
            headerKeys
        }
    }

    if (typeof rawDef.command === 'string' && rawDef.command.trim().length > 0) {
        const args = Array.isArray(rawDef.args)
            ? rawDef.args.filter((item): item is string => typeof item === 'string')
            : undefined
        return {
            name,
            transport: 'stdio',
            source,
            sourceFile: relPath,
            command: rawDef.command.trim(),
            ...(args && args.length > 0 ? { args } : {}),
            envKeys,
            headerKeys
        }
    }

    warnings.push(`${relPath}: server "${name}" has neither "command" nor "url".`)
    return {
        name,
        transport: 'unknown',
        source,
        sourceFile: relPath,
        envKeys,
        headerKeys
    }
}

function parseRepoMcpFile(
    repoRoot: string,
    relPath: string,
    source: RepoMcpSource
): {
    readonly fileFound: boolean
    readonly servers: DiscoveredRepoMcpServer[]
    readonly warnings: string[]
} {
    const absPath = join(repoRoot, relPath)
    if (!existsSync(absPath)) {
        return { fileFound: false, servers: [], warnings: [] }
    }
    let stats
    try {
        stats = statSync(absPath)
    } catch {
        return { fileFound: false, servers: [], warnings: [`${relPath}: unable to read file metadata.`] }
    }
    if (!stats.isFile()) {
        return { fileFound: false, servers: [], warnings: [`${relPath}: expected a regular file.`] }
    }
    if (stats.size > MAX_REPO_MCP_FILE_BYTES) {
        return {
            fileFound: true,
            servers: [],
            warnings: [`${relPath}: file exceeds ${MAX_REPO_MCP_FILE_BYTES} bytes limit; skipped.`]
        }
    }

    let parsed: unknown
    try {
        parsed = JSON.parse(readFileSync(absPath, 'utf8'))
    } catch (error) {
        return {
            fileFound: true,
            servers: [],
            warnings: [`${relPath}: invalid JSON (${error instanceof Error ? error.message : String(error)}).`]
        }
    }

    if (!isPlainRecord(parsed) || !isPlainRecord(parsed.mcpServers)) {
        return {
            fileFound: true,
            servers: [],
            warnings: [`${relPath}: missing or invalid "mcpServers" object.`]
        }
    }

    const warnings: string[] = []
    const servers: DiscoveredRepoMcpServer[] = []
    for (const [name, rawDef] of Object.entries(parsed.mcpServers)) {
        const entry = parseRepoServerEntry(name, rawDef, source, relPath, warnings)
        if (entry) {
            servers.push(entry)
        }
    }
    servers.sort((a, b) => a.name.localeCompare(b.name))
    return { fileFound: true, servers, warnings }
}

export function discoverRepoMcpServers(repoPath: string): RepoMcpDiscoveryResult {
    const resolvedRepo = resolve(repoPath)
    if (!existsSync(resolvedRepo)) {
        return {
            repoPath: resolvedRepo,
            files: [],
            servers: [],
            warnings: [`Repository path does not exist: ${resolvedRepo}`]
        }
    }
    let isDir = false
    try {
        isDir = lstatSync(resolvedRepo).isDirectory() || statSync(resolvedRepo).isDirectory()
    } catch {
        isDir = false
    }
    if (!isDir) {
        return {
            repoPath: resolvedRepo,
            files: [],
            servers: [],
            warnings: [`Repository path is not a directory: ${resolvedRepo}`]
        }
    }

    const files: string[] = []
    const servers: DiscoveredRepoMcpServer[] = []
    const warnings: string[] = []
    for (const candidate of REPO_MCP_CANDIDATES) {
        const parsed = parseRepoMcpFile(resolvedRepo, candidate.relPath, candidate.source)
        if (parsed.fileFound) {
            files.push(candidate.relPath)
        }
        servers.push(...parsed.servers)
        warnings.push(...parsed.warnings)
    }

    return { repoPath: resolvedRepo, files, servers, warnings }
}

function buildStdioRemediation(command: string): string {
    const baseName = command.split(/[\\/]/).pop() ?? command
    if (STDIO_REMEDIATION_HINTS[baseName]) {
        return STDIO_REMEDIATION_HINTS[baseName]
    }
    if (isAbsolute(command)) {
        return `Verify "${command}" exists and has executable permissions (chmod +x).`
    }
    return `Install "${command}" so it is available on PATH, or configure an absolute executable path.`
}

function probeStdioServer(server: ManagedMcpServer, options: ProbeMcpOptions): McpServerProbeResult {
    const envKeys = server.env ? Object.keys(server.env).sort() : []
    const command = server.command ?? ''
    const resolvedCommand = resolveExecutable(command, {
        pathValue: options.pathValue ?? options.env?.PATH,
        pathExt: options.pathExt ?? options.env?.PATHEXT,
        platform: options.platform,
        cwd: options.cwd
    })
    if (resolvedCommand) {
        return {
            id: server.id,
            name: server.name,
            transport: 'stdio',
            enabled: server.enabled,
            status: 'ok',
            healthy: true,
            detail: `Command resolved at ${resolvedCommand}`,
            resolvedCommand,
            envKeys,
            headerKeys: []
        }
    }
    return {
        id: server.id,
        name: server.name,
        transport: 'stdio',
        enabled: server.enabled,
        status: 'command_not_found',
        healthy: false,
        detail: `Command "${command}" not found or not executable`,
        remediation: buildStdioRemediation(command),
        envKeys,
        headerKeys: []
    }
}

function sanitizeProbeErrorMessage(
    error: unknown,
    timeoutMs: number,
    secretValues: readonly string[]
): string {
    let rawMessage = 'Network request failed'
    if (error instanceof Error) {
        if (error.name === 'AbortError') {
            return `Request timed out after ${timeoutMs}ms`
        }
        rawMessage = error.message.split(/\r?\n/, 1)[0]
    }
    let sanitized = rawMessage.replace(/https?:\/\/[^\s]+/gi, (match) => redactUrlForDisplay(match))
    for (const secret of secretValues) {
        if (secret.length > 0 && sanitized.includes(secret)) {
            sanitized = sanitized.split(secret).join('[redacted]')
        }
    }
    return sanitized.slice(0, 200)
}

async function probeHttpServer(server: ManagedMcpServer, options: ProbeMcpOptions): Promise<McpServerProbeResult> {
    const headerKeys = server.headers ? Object.keys(server.headers).sort() : []
    const safeUrl = redactUrlForDisplay(server.url ?? '')

    if (options.probeHttp === false) {
        return {
            id: server.id,
            name: server.name,
            transport: 'http',
            enabled: server.enabled,
            status: 'skipped',
            healthy: true,
            detail: 'HTTP probe skipped',
            url: safeUrl,
            envKeys: [],
            headerKeys
        }
    }

    const fetchImpl = options.fetchImpl ?? globalThis.fetch
    const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_PROBE_TIMEOUT_MS
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const startedAt = Date.now()

    try {
        const response = await fetchImpl(server.url ?? '', {
            method: 'HEAD',
            headers: server.headers ? { ...server.headers } : undefined,
            signal: controller.signal
        })
        const latencyMs = Math.max(0, Date.now() - startedAt)
        const httpStatus = response.status

        if (httpStatus === 401 || httpStatus === 403) {
            return {
                id: server.id,
                name: server.name,
                transport: 'http',
                enabled: server.enabled,
                status: 'auth_required',
                healthy: false,
                detail: `HTTP ${httpStatus} (authentication required)`,
                remediation: 'Verify MCP server auth headers (--header) or refresh credentials.',
                url: safeUrl,
                httpStatus,
                latencyMs,
                envKeys: [],
                headerKeys
            }
        }

        if ((httpStatus >= 200 && httpStatus < 400) || httpStatus === 405 || httpStatus === 406 || httpStatus === 415) {
            return {
                id: server.id,
                name: server.name,
                transport: 'http',
                enabled: server.enabled,
                status: 'reachable',
                healthy: true,
                detail: `HTTP ${httpStatus} reachable`,
                url: safeUrl,
                httpStatus,
                latencyMs,
                envKeys: [],
                headerKeys
            }
        }

        return {
            id: server.id,
            name: server.name,
            transport: 'http',
            enabled: server.enabled,
            status: 'unreachable',
            healthy: false,
            detail: `HTTP ${httpStatus} unexpected response`,
            remediation: `Verify the MCP endpoint URL (${safeUrl}) is running and accepting requests.`,
            url: safeUrl,
            httpStatus,
            latencyMs,
            envKeys: [],
            headerKeys
        }
    } catch (error) {
        const latencyMs = Math.max(0, Date.now() - startedAt)
        const secretValues = server.headers ? Object.values(server.headers) : []
        const reason = sanitizeProbeErrorMessage(error, timeoutMs, secretValues)
        return {
            id: server.id,
            name: server.name,
            transport: 'http',
            enabled: server.enabled,
            status: 'unreachable',
            healthy: false,
            detail: `Unreachable: ${reason}`,
            remediation: `Check network connectivity and confirm ${safeUrl} is reachable.`,
            url: safeUrl,
            latencyMs,
            envKeys: [],
            headerKeys
        }
    } finally {
        clearTimeout(timer)
    }
}

async function probeSingleServer(server: ManagedMcpServer, options: ProbeMcpOptions): Promise<McpServerProbeResult> {
    if (!server.enabled) {
        const envKeys = server.env ? Object.keys(server.env).sort() : []
        const headerKeys = server.headers ? Object.keys(server.headers).sort() : []
        return {
            id: server.id,
            name: server.name,
            transport: server.transport,
            enabled: false,
            status: 'disabled',
            healthy: true,
            detail: 'Server is disabled',
            ...(server.url !== undefined ? { url: redactUrlForDisplay(server.url) } : {}),
            envKeys,
            headerKeys
        }
    }
    if (server.transport === 'stdio') {
        return probeStdioServer(server, options)
    }
    return probeHttpServer(server, options)
}

export async function probeManagedMcpStatus(options: ProbeMcpOptions = {}): Promise<McpPoolStatusReport> {
    const registry = readRegistry(options)
    const sorted = [...registry.servers].sort((a, b) => a.id.localeCompare(b.id))
    const servers = await Promise.all(sorted.map((server) => probeSingleServer(server, options)))

    let healthy = 0
    let unhealthy = 0
    let disabled = 0
    for (const item of servers) {
        if (item.status === 'disabled') {
            disabled += 1
        } else if (item.healthy) {
            healthy += 1
        } else {
            unhealthy += 1
        }
    }

    return {
        ok: unhealthy === 0,
        summary: {
            total: servers.length,
            healthy,
            unhealthy,
            disabled
        },
        servers
    }
}
