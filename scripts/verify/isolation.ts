import { existsSync, readdirSync, statSync } from 'node:fs'
import net from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { DoctorCheck, NetworkLogEntry, VerifyState } from './types'

export function isExpectedSseAbort(entry: Pick<NetworkLogEntry, 'url' | 'failure'>): boolean {
    if (!entry.failure) return false
    if (!/ERR_ABORTED/i.test(entry.failure)) return false
    try {
        const parsed = new URL(entry.url)
        return parsed.pathname === '/api/events'
    } catch {
        return entry.url.includes('/api/events')
    }
}

export function isActionableNetworkFailure(entry: Pick<NetworkLogEntry, 'url' | 'failure'>): boolean {
    if (entry.failure !== null) {
        return !isExpectedSseAbort(entry)
    }
    return false
}

/** Production/online hub ports that dugong-verify must never bind or target. */
export const FORBIDDEN_ONLINE_PORTS: ReadonlySet<number> = new Set([3006, 3008])

/** Minimal base env keys safe to pass into isolated child processes. */
const SAFE_BASE_ENV_KEYS = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'TMPDIR',
    'BUN_INSTALL',
    'LANG',
    'LC_ALL',
    'TZ',
    'NO_COLOR',
    'PLAYWRIGHT_BROWSERS_PATH',
    'PLAYWRIGHT_CHROME_PATH'
] as const

/** Environment keys that indicate an online hub in the caller's shell. */
export const ONLINE_SHELL_ENV_KEYS = [
    'DUGONG_API_URL',
    'DUGONG_HOME',
    'DB_PATH',
    'CLI_API_TOKEN',
    'DUGONG_LISTEN_PORT',
    'DUGONG_PUBLIC_URL'
] as const

const PREFERRED_PORT_MIN = 18_000
const PREFERRED_PORT_MAX = 29_999

function tryBindLoopbackPort(port: number): Promise<number | null> {
    return new Promise<number | null>((resolvePort, rejectPort) => {
        const server = net.createServer()
        server.unref()
        server.once('error', (error: NodeJS.ErrnoException) => {
            if (port !== 0 && (error.code === 'EADDRINUSE' || error.code === 'EACCES')) {
                resolvePort(null)
                return
            }
            rejectPort(error)
        })
        server.listen(port, '127.0.0.1', () => {
            const address = server.address()
            if (!address || typeof address === 'string') {
                server.close(() => rejectPort(new Error('Failed to allocate loopback port')))
                return
            }
            const picked = address.port
            server.close((closeErr) => {
                if (closeErr) rejectPort(closeErr)
                else resolvePort(picked)
            })
        })
    })
}

export async function allocateFreePort(
    forbiddenPorts: ReadonlySet<number> = FORBIDDEN_ONLINE_PORTS
): Promise<number> {
    // Prefer unprivileged ports below Linux's default ephemeral range (32768-60999)
    // so outbound client sockets (including health-check probes) cannot steal a
    // freshly allocated port before the child server finishes booting and binds it.
    const span = PREFERRED_PORT_MAX - PREFERRED_PORT_MIN + 1
    for (let attempt = 0; attempt < 24; attempt += 1) {
        const candidate = PREFERRED_PORT_MIN + Math.floor(Math.random() * span)
        if (forbiddenPorts.has(candidate)) continue
        const bound = await tryBindLoopbackPort(candidate)
        if (bound !== null) return bound
    }
    for (let attempt = 0; attempt < 20; attempt += 1) {
        const port = await tryBindLoopbackPort(0)
        if (port !== null && !forbiddenPorts.has(port)) {
            return port
        }
    }
    throw new Error('Could not allocate an isolated port outside forbidden online ports')
}

function pickSafeBaseEnv(baseEnv: NodeJS.ProcessEnv): Record<string, string> {
    const out: Record<string, string> = {}
    for (const key of SAFE_BASE_ENV_KEYS) {
        const value = baseEnv[key]
        if (typeof value === 'string' && value.length > 0) {
            out[key] = value
        }
    }
    return out
}

export function buildIsolatedHubEnv(options: {
    baseEnv?: NodeJS.ProcessEnv
    homeDir: string
    dbPath: string
    hubPort: number
    publicUrl: string
    corsOrigins: string[]
    token: string
    pilotUsers: string[]
}): Record<string, string> {
    if (FORBIDDEN_ONLINE_PORTS.has(options.hubPort)) {
        throw new Error(`Refusing to bind hub to forbidden online port ${options.hubPort}`)
    }
    const base = pickSafeBaseEnv(options.baseEnv ?? process.env)
    return {
        ...base,
        DUGONG_HOME: options.homeDir,
        DB_PATH: options.dbPath,
        DUGONG_LISTEN_HOST: '127.0.0.1',
        DUGONG_LISTEN_PORT: String(options.hubPort),
        DUGONG_PUBLIC_URL: options.publicUrl,
        CORS_ORIGINS: options.corsOrigins.join(','),
        CLI_API_TOKEN: options.token,
        DUGONG_IOS_PUSH: 'off',
        TELEGRAM_NOTIFICATION: 'false',
        SERVERCHAN_NOTIFICATION: 'false',
        DUGONG_BUGFIX_DISABLED: '1',
        ...(options.pilotUsers.length > 0
            ? { DUGONG_PILOT_USERS: options.pilotUsers.join(',') }
            : {})
    }
}

export function buildIsolatedWebEnv(options: {
    baseEnv?: NodeJS.ProcessEnv
    hubUrl: string
}): Record<string, string> {
    const base = pickSafeBaseEnv(options.baseEnv ?? process.env)
    return {
        ...base,
        VITE_HUB_PROXY: options.hubUrl
    }
}

export function buildIsolatedDriverEnv(options: {
    baseEnv?: NodeJS.ProcessEnv
}): Record<string, string> {
    return pickSafeBaseEnv(options.baseEnv ?? process.env)
}

export function redactUrlToken(rawUrl: string): string {
    return rawUrl.replace(/([?&]token=)[^&]+/gi, '$1<redacted>')
}

export function redactSecrets(input: string, secrets: readonly string[]): string {
    let output = redactUrlToken(input)
    for (const secret of secrets) {
        if (secret && secret.length >= 8) {
            output = output.split(secret).join('<redacted>')
        }
    }
    return output
}

export function isPathInside(candidatePath: string, parentDir: string): boolean {
    const resolvedCandidate = resolve(candidatePath)
    const resolvedParent = resolve(parentDir)
    const rel = relative(resolvedParent, resolvedCandidate)
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function parseUrlPort(rawUrl: string | undefined): { host: string; port: number } | null {
    if (!rawUrl?.trim()) return null
    try {
        const parsed = new URL(rawUrl.trim())
        const port = parsed.port
            ? Number(parsed.port)
            : parsed.protocol === 'https:'
                ? 443
                : 80
        return { host: parsed.hostname.toLowerCase(), port }
    } catch {
        return null
    }
}

function isProtectedUserDataPath(targetPath: string, userHome: string): boolean {
    const resolvedTarget = resolve(targetPath)
    const protectedDirs = [
        join(userHome, '.dugong'),
        join(userHome, '.pitwall'),
        join(userHome, '.pitwall-local'),
        join(userHome, '.pitwall-37-1')
    ]
    return protectedDirs.some((dir) => isPathInside(resolvedTarget, dir))
}

export function isForbiddenTargetUrl(
    targetUrl: string,
    allowedOrigin: string,
    shellEnv: NodeJS.ProcessEnv = process.env
): { forbidden: boolean; reason?: string } {
    let parsedTarget: URL
    let parsedAllowed: URL
    try {
        parsedTarget = new URL(targetUrl)
        parsedAllowed = new URL(allowedOrigin)
    } catch {
        return { forbidden: true, reason: `Invalid URL: ${targetUrl}` }
    }

    const targetPort = parsedTarget.port
        ? Number(parsedTarget.port)
        : parsedTarget.protocol === 'https:'
            ? 443
            : 80
    if (FORBIDDEN_ONLINE_PORTS.has(targetPort)) {
        return { forbidden: true, reason: `Target port ${targetPort} is reserved for online hub` }
    }

    const envApi = parseUrlPort(shellEnv.DUGONG_API_URL)
    if (envApi && envApi.port === targetPort && envApi.host === parsedTarget.hostname.toLowerCase()) {
        return { forbidden: true, reason: `Target matches shell DUGONG_API_URL (${shellEnv.DUGONG_API_URL})` }
    }

    if (parsedTarget.origin !== parsedAllowed.origin) {
        return {
            forbidden: true,
            reason: `Target origin ${parsedTarget.origin} differs from isolated web origin ${parsedAllowed.origin}`
        }
    }

    return { forbidden: false }
}

/**
 * Verify that the running instance is strictly isolated from online hubs
 * (ports 3006/3008, shell DUGONG_API_URL, and ~/.dugong / ~/.pitwall*).
 */
export function checkOnlineIsolation(options: {
    state: VerifyState
    shellEnv?: NodeJS.ProcessEnv
    userHome?: string
    currentBrowserUrl?: string | null
}): DoctorCheck[] {
    const shellEnv = options.shellEnv ?? process.env
    const userHome = options.userHome ?? homedir()
    const { state } = options
    const checks: DoctorCheck[] = []

    const portViolations: string[] = []
    if (FORBIDDEN_ONLINE_PORTS.has(state.hub.port)) {
        portViolations.push(`hub port is ${state.hub.port}`)
    }
    if (FORBIDDEN_ONLINE_PORTS.has(state.web.port)) {
        portViolations.push(`web port is ${state.web.port}`)
    }
    const onlineApi = parseUrlPort(shellEnv.DUGONG_API_URL)
    if (onlineApi) {
        if (onlineApi.port === state.hub.port) {
            portViolations.push(`hub port ${state.hub.port} matches shell DUGONG_API_URL`)
        }
        if (onlineApi.port === state.web.port) {
            portViolations.push(`web port ${state.web.port} matches shell DUGONG_API_URL`)
        }
    }

    checks.push(portViolations.length > 0
        ? {
            id: 'isolation-ports',
            status: 'fail',
            message: `Connected to or colliding with online port: ${portViolations.join('; ')}`,
            details: { hubPort: state.hub.port, webPort: state.web.port, shellApiUrl: shellEnv.DUGONG_API_URL ?? null }
        }
        : {
            id: 'isolation-ports',
            status: 'pass',
            message: `Isolated loopback ports (hub:${state.hub.port}, web:${state.web.port})`,
            details: { hubPort: state.hub.port, webPort: state.web.port }
        })

    const pathViolations: string[] = []
    if (!isPathInside(state.hub.homeDir, state.stateDir)) {
        pathViolations.push(`hub homeDir ${state.hub.homeDir} is outside stateDir ${state.stateDir}`)
    }
    if (!isPathInside(state.hub.dbPath, state.stateDir)) {
        pathViolations.push(`dbPath ${state.hub.dbPath} is outside stateDir ${state.stateDir}`)
    }
    if (isProtectedUserDataPath(state.hub.homeDir, userHome)) {
        pathViolations.push(`hub homeDir points inside protected user data dir (${state.hub.homeDir})`)
    }
    if (isProtectedUserDataPath(state.hub.dbPath, userHome)) {
        pathViolations.push(`dbPath points inside protected user data dir (${state.hub.dbPath})`)
    }
    if (shellEnv.DUGONG_HOME && resolve(state.hub.homeDir) === resolve(shellEnv.DUGONG_HOME)) {
        pathViolations.push(`hub homeDir equals shell DUGONG_HOME (${shellEnv.DUGONG_HOME})`)
    }
    if (shellEnv.DB_PATH && resolve(state.hub.dbPath) === resolve(shellEnv.DB_PATH)) {
        pathViolations.push(`dbPath equals shell DB_PATH (${shellEnv.DB_PATH})`)
    }

    checks.push(pathViolations.length > 0
        ? {
            id: 'isolation-data-dir',
            status: 'fail',
            message: `Isolated data directory check failed: ${pathViolations.join('; ')}`,
            details: { homeDir: state.hub.homeDir, dbPath: state.hub.dbPath, stateDir: state.stateDir }
        }
        : {
            id: 'isolation-data-dir',
            status: 'pass',
            message: `Hub data isolated under ${state.hub.homeDir}`,
            details: { homeDir: state.hub.homeDir, dbPath: state.hub.dbPath }
        })

    if (options.currentBrowserUrl && options.currentBrowserUrl !== 'about:blank') {
        const verdict = isForbiddenTargetUrl(options.currentBrowserUrl, state.web.url, shellEnv)
        checks.push(verdict.forbidden
            ? {
                id: 'isolation-browser-origin',
                status: 'fail',
                message: `Browser is pointing outside isolated web app: ${verdict.reason}`,
                details: { currentBrowserUrl: redactUrlToken(options.currentBrowserUrl), expectedOrigin: state.web.url }
            }
            : {
                id: 'isolation-browser-origin',
                status: 'pass',
                message: `Browser origin matches isolated web (${state.web.url})`,
                details: { currentBrowserUrl: redactUrlToken(options.currentBrowserUrl) }
            })
    }

    const presentShellVars = ONLINE_SHELL_ENV_KEYS.filter((key) => Boolean(shellEnv[key]?.trim()))
    if (presentShellVars.length > 0) {
        checks.push({
            id: 'shell-env-hygiene',
            status: 'pass',
            message: `Shell defines ${presentShellVars.join(', ')}; stripped from verify subprocesses`,
            details: { stripped: presentShellVars }
        })
    }

    return checks
}

export type NewestFileInfo = {
    path: string
    mtimeMs: number
}

const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage', 'test-results', 'playwright-report'])

export function findNewestFile(roots: readonly string[]): NewestFileInfo | null {
    let newest: NewestFileInfo | null = null

    const visit = (dirPath: string): void => {
        if (!existsSync(dirPath)) return
        let entries
        try {
            entries = readdirSync(dirPath, { withFileTypes: true })
        } catch {
            return
        }
        for (const entry of entries) {
            if (IGNORED_DIRS.has(entry.name)) continue
            const fullPath = join(dirPath, entry.name)
            if (entry.isDirectory()) {
                visit(fullPath)
            } else if (entry.isFile()) {
                try {
                    const st = statSync(fullPath)
                    if (!newest || st.mtimeMs > newest.mtimeMs) {
                        newest = { path: fullPath, mtimeMs: st.mtimeMs }
                    }
                } catch {
                    // Ignore transient files removed during scan
                }
            }
        }
    }

    for (const root of roots) {
        if (!existsSync(root)) continue
        try {
            const st = statSync(root)
            if (st.isFile()) {
                if (!newest || st.mtimeMs > newest.mtimeMs) {
                    newest = { path: root, mtimeMs: st.mtimeMs }
                }
            } else if (st.isDirectory()) {
                visit(root)
            }
        } catch {
            // Ignore unreadable path
        }
    }

    return newest
}

/**
 * Detect whether the running hub or built web assets lag behind repository source files.
 */
export function checkBuildFreshness(options: {
    repoRoot: string
    state: VerifyState
    strictBuild?: boolean
}): DoctorCheck[] {
    const { repoRoot, state, strictBuild = false } = options
    const checks: DoctorCheck[] = []

    const newestHubSrc = findNewestFile([
        join(repoRoot, 'hub', 'src'),
        join(repoRoot, 'shared', 'src')
    ])
    if (newestHubSrc && newestHubSrc.mtimeMs > state.hub.startedAt) {
        checks.push({
            id: 'freshness-hub-source',
            status: 'fail',
            message: `Hub process is older than source file ${relative(repoRoot, newestHubSrc.path)}; restart with down && up`,
            details: {
                hubStartedAt: state.hub.startedAt,
                newestSourcePath: relative(repoRoot, newestHubSrc.path),
                newestSourceMtimeMs: newestHubSrc.mtimeMs
            }
        })
    } else {
        checks.push({
            id: 'freshness-hub-source',
            status: 'pass',
            message: 'Running hub matches current hub/shared source'
        })
    }

    const webDistIndex = join(repoRoot, 'web', 'dist', 'index.html')
    const newestWebSrc = findNewestFile([
        join(repoRoot, 'web', 'src'),
        join(repoRoot, 'shared', 'src'),
        join(repoRoot, 'web', 'index.html'),
        join(repoRoot, 'web', 'vite.config.ts')
    ])

    const distExists = existsSync(webDistIndex)
    const distMtimeMs = distExists ? statSync(webDistIndex).mtimeMs : null

    if (state.mode === 'built' || strictBuild) {
        if (!distExists || distMtimeMs === null) {
            checks.push({
                id: 'freshness-web-build',
                status: 'fail',
                message: 'web/dist/index.html is missing; run `bun run build:web`',
                details: { distPath: relative(repoRoot, webDistIndex) }
            })
        } else if (newestWebSrc && newestWebSrc.mtimeMs > distMtimeMs) {
            checks.push({
                id: 'freshness-web-build',
                status: 'fail',
                message: `web/dist is older than source file ${relative(repoRoot, newestWebSrc.path)}; run \`bun run build:web\``,
                details: {
                    distMtimeMs,
                    newestSourcePath: relative(repoRoot, newestWebSrc.path),
                    newestSourceMtimeMs: newestWebSrc.mtimeMs
                }
            })
        } else {
            checks.push({
                id: 'freshness-web-build',
                status: 'pass',
                message: 'web/dist is up to date with web/shared source'
            })
        }
    } else if (distExists && distMtimeMs !== null && newestWebSrc && newestWebSrc.mtimeMs > distMtimeMs) {
        checks.push({
            id: 'freshness-web-build',
            status: 'warn',
            message: `web/dist is older than ${relative(repoRoot, newestWebSrc.path)} (Vite dev mode serves live source; rebuild before --mode built)`,
            details: {
                distMtimeMs,
                newestSourcePath: relative(repoRoot, newestWebSrc.path),
                newestSourceMtimeMs: newestWebSrc.mtimeMs
            }
        })
    } else {
        checks.push({
            id: 'freshness-web-build',
            status: 'pass',
            message: 'Vite dev server serves live web source'
        })
    }

    return checks
}
