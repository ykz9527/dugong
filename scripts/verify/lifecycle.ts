import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { resolveBrowserExecutable } from './browser'
import {
    allocateFreePort,
    buildIsolatedDriverEnv,
    buildIsolatedHubEnv,
    buildIsolatedWebEnv,
    checkBuildFreshness,
    checkOnlineIsolation,
    FORBIDDEN_ONLINE_PORTS,
    isPathInside
} from './isolation'
import { isPidAlive, spawnDetachedLogged, stopProcessByPid, waitForHttpReady } from './processControl'
import { runSeedDatabase, validateSeedOptions, type SeedResult } from './seed'
import {
    appendJsonl,
    evidencePaths,
    readVerifyState,
    removeVerifyStateFile,
    resolveRepoRoot,
    resolveStateDir,
    writeVerifyState
} from './state'
import type { DoctorCheck, DoctorReport, VerifyMode, VerifyState, Viewport } from './types'

export const DEFAULT_PILOT_USERS = ['verify-pilot'] as const
export const DEFAULT_VIEWPORT: Viewport = { width: 1440, height: 900 }

function readGitCommit(repoRoot: string): string | null {
    try {
        return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
            cwd: repoRoot,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore']
        }).trim() || null
    } catch {
        return null
    }
}

function findBunBinary(): string {
    return process.execPath || 'bun'
}

async function spawnIsolatedHub(options: {
    repoRoot: string
    homeDir: string
    dbPath: string
    hubPort: number
    publicUrl: string
    corsOrigins: string[]
    token: string
    pilotUsers: string[]
    logPath: string
    timeoutMs: number
}): Promise<{ pid: number; startedAt: number }> {
    const hubEntry = join(options.repoRoot, 'hub', 'src', 'index.ts')
    const env = buildIsolatedHubEnv({
        homeDir: options.homeDir,
        dbPath: options.dbPath,
        hubPort: options.hubPort,
        publicUrl: options.publicUrl,
        corsOrigins: options.corsOrigins,
        token: options.token,
        pilotUsers: options.pilotUsers
    })
    const startedAt = Date.now()
    const pid = spawnDetachedLogged({
        command: findBunBinary(),
        args: ['run', hubEntry],
        cwd: options.repoRoot,
        env,
        logPath: options.logPath
    })
    await waitForHttpReady(`http://127.0.0.1:${options.hubPort}/health`, {
        timeoutMs: options.timeoutMs,
        pidToWatch: pid,
        logPath: options.logPath
    })
    return { pid, startedAt }
}

function isPortBindConflict(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error)
    return /EADDRINUSE|address already in use|Is port \d+ in use/i.test(message)
}

export async function startVerifyEnvironment(options?: {
    repoRoot?: string
    instance?: string
    stateDir?: string
    evidenceDir?: string
    mode?: VerifyMode
    pilotUsers?: string[]
    seedPreset?: string
    seedFile?: string
    viewport?: Viewport
    withBrowser?: boolean
    allowServiceWorkers?: boolean
    timeoutMs?: number
}): Promise<{ state: VerifyState; seedResult: SeedResult | null }> {
    const repoRoot = resolve(options?.repoRoot ?? resolveRepoRoot())
    const mode: VerifyMode = options?.mode ?? 'dev'
    const timeoutMs = options?.timeoutMs ?? 45_000
    const viewport = options?.viewport ?? DEFAULT_VIEWPORT
    const withBrowser = options?.withBrowser !== false
    const pilotUsers = options?.pilotUsers ?? [...DEFAULT_PILOT_USERS]

    const { instance, stateDir } = resolveStateDir({
        repoRoot,
        instance: options?.instance,
        explicitStateDir: options?.stateDir
    })

    const existing = readVerifyState(stateDir)
    if (existing) {
        const anyAlive = isPidAlive(existing.hub.pid)
            || (existing.web.pid ? isPidAlive(existing.web.pid) : false)
            || (existing.driver ? isPidAlive(existing.driver.pid) : false)
        if (anyAlive) {
            throw new Error(
                `Verify instance ${instance} is already running (hub pid=${existing.hub.pid}, web=${existing.web.url}). Run \`down\` first or pass --instance <name>.`
            )
        }
        removeVerifyStateFile(stateDir)
    }

    if (mode === 'built') {
        const builtIndex = join(repoRoot, 'web', 'dist', 'index.html')
        if (!existsSync(builtIndex)) {
            throw new Error(`--mode built requires ${builtIndex}. Run \`bun run build:web\` first or use default --mode dev.`)
        }
    }

    mkdirSync(stateDir, { recursive: true })
    const homeDir = join(stateDir, 'hub-home')
    const logsDir = join(stateDir, 'logs')
    const evidenceDir = options?.evidenceDir ? resolve(options.evidenceDir) : join(stateDir, 'evidence')
    rmSync(homeDir, { recursive: true, force: true })
    rmSync(logsDir, { recursive: true, force: true })
    // Always start a fresh run with clean evidence files so prior runs cannot taint assertions/logs.
    if (isPathInside(evidenceDir, stateDir)) {
        rmSync(evidenceDir, { recursive: true, force: true })
    } else {
        const ep = evidencePaths(evidenceDir)
        rmSync(ep.steps, { force: true })
        rmSync(ep.screenshotsIndex, { force: true })
        rmSync(ep.assertions, { force: true })
        rmSync(ep.network, { force: true })
        rmSync(ep.console, { force: true })
        rmSync(ep.doctor, { force: true })
        rmSync(ep.manifest, { force: true })
    }
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(logsDir, { recursive: true })
    mkdirSync(evidenceDir, { recursive: true })

    const dbPath = join(homeDir, 'dugong.db')
    const token = randomBytes(24).toString('base64url')
    let hubPort = await allocateFreePort()
    let webPort = mode === 'dev'
        ? await allocateFreePort(new Set([...FORBIDDEN_ONLINE_PORTS, hubPort]))
        : hubPort
    let hubUrl = `http://127.0.0.1:${hubPort}`
    let webUrl = `http://127.0.0.1:${webPort}`
    const hubLogPath = join(logsDir, 'hub.log')
    const webLogPath = mode === 'dev' ? join(logsDir, 'web.log') : null
    const driverLogPath = join(logsDir, 'driver.log')

    let hubPid: number | null = null
    let webPid: number | null = null
    let driverPid: number | null = null

    try {
        let seedResult: SeedResult | null = null
        if (options?.seedPreset || options?.seedFile) {
            seedResult = runSeedDatabase({
                dbPath,
                allowedStateDir: stateDir,
                preset: options.seedPreset,
                filePath: options.seedFile,
                reset: true
            })
        }

        const triedHubPorts = new Set<number>([...FORBIDDEN_ONLINE_PORTS, ...(mode === 'dev' ? [webPort] : [])])
        let hubSpawn: { pid: number; startedAt: number } | null = null
        for (let attempt = 0; attempt < 3; attempt += 1) {
            triedHubPorts.add(hubPort)
            try {
                hubSpawn = await spawnIsolatedHub({
                    repoRoot,
                    homeDir,
                    dbPath,
                    hubPort,
                    publicUrl: webUrl,
                    corsOrigins: Array.from(new Set([webUrl, hubUrl])),
                    token,
                    pilotUsers,
                    logPath: hubLogPath,
                    timeoutMs
                })
                break
            } catch (error) {
                if (!isPortBindConflict(error) || attempt === 2) throw error
                hubPort = await allocateFreePort(triedHubPorts)
                hubUrl = `http://127.0.0.1:${hubPort}`
                if (mode !== 'dev') {
                    webPort = hubPort
                    webUrl = hubUrl
                }
                rmSync(hubLogPath, { force: true })
            }
        }
        if (!hubSpawn) {
            throw new Error('Failed to start isolated hub')
        }
        hubPid = hubSpawn.pid

        if (mode === 'dev') {
            const webEntry = join(repoRoot, 'scripts', 'verify', 'webServer.ts')
            webPid = spawnDetachedLogged({
                command: findBunBinary(),
                args: ['run', webEntry, '--port', String(webPort), '--hub-url', hubUrl, '--web-root', join(repoRoot, 'web')],
                cwd: join(repoRoot, 'web'),
                env: buildIsolatedWebEnv({ hubUrl }),
                logPath: webLogPath!
            })
            await waitForHttpReady(`${webUrl}/`, {
                timeoutMs,
                pidToWatch: webPid,
                logPath: webLogPath ?? undefined
            })
        }

        let driverState: VerifyState['driver'] = null
        if (withBrowser) {
            const resolvedBrowser = await resolveBrowserExecutable()
            if (!resolvedBrowser.path) {
                throw new Error(resolvedBrowser.reason ?? 'Chromium binary not found; pass --no-browser or set PLAYWRIGHT_CHROME_PATH')
            }
            const driverPort = await allocateFreePort(new Set([...FORBIDDEN_ONLINE_PORTS, hubPort, webPort]))
            const driverSecret = randomBytes(24).toString('base64url')
            const driverConfigPath = join(stateDir, 'driver-config.json')
            writeFileSync(driverConfigPath, JSON.stringify({
                port: driverPort,
                secret: driverSecret,
                webUrl,
                hubUrl,
                token,
                evidenceDir,
                browserPath: resolvedBrowser.path,
                viewport,
                allowServiceWorkers: options?.allowServiceWorkers !== false
            }, null, 2), 'utf8')

            const driverEntry = join(repoRoot, 'scripts', 'verify', 'driverServer.ts')
            driverPid = spawnDetachedLogged({
                command: findBunBinary(),
                args: ['run', driverEntry, '--config', driverConfigPath],
                cwd: repoRoot,
                env: buildIsolatedDriverEnv({}),
                logPath: driverLogPath
            })

            const driverUrl = `http://127.0.0.1:${driverPort}`
            await waitForHttpReady(`${driverUrl}/health`, {
                timeoutMs,
                pidToWatch: driverPid,
                logPath: driverLogPath,
                check: async () => {
                    const res = await fetch(`${driverUrl}/health`, {
                        headers: { 'x-verify-secret': driverSecret },
                        signal: AbortSignal.timeout(1_500)
                    })
                    return res.ok
                }
            })

            driverState = {
                pid: driverPid,
                port: driverPort,
                url: driverUrl,
                secret: driverSecret,
                browserPath: resolvedBrowser.path,
                browserSource: resolvedBrowser.source,
                logPath: driverLogPath,
                viewport
            }
        }

        const state: VerifyState = {
            version: 1,
            id: randomBytes(6).toString('hex'),
            instance,
            repoRoot,
            stateDir,
            evidenceDir,
            mode,
            startedAt: Date.now(),
            gitCommit: readGitCommit(repoRoot),
            hub: {
                pid: hubSpawn.pid,
                host: '127.0.0.1',
                port: hubPort,
                url: hubUrl,
                homeDir,
                dbPath,
                logPath: hubLogPath,
                token,
                pilotUsers,
                startedAt: hubSpawn.startedAt
            },
            web: {
                pid: webPid,
                host: '127.0.0.1',
                port: webPort,
                url: webUrl,
                logPath: webLogPath
            },
            driver: driverState,
            seeds: seedResult
                ? [{
                    preset: seedResult.preset,
                    at: new Date().toISOString(),
                    summary: {
                        workspaceUsers: seedResult.workspaceUsers.length,
                        sessions: seedResult.sessions.length,
                        tasks: seedResult.tasks.length,
                        bugReports: seedResult.bugReports.length,
                        routes: seedResult.routes
                    }
                }]
                : []
        }

        writeVerifyState(state)
        return { state, seedResult }
    } catch (error) {
        // Roll back every started child process on partial startup failure.
        await stopProcessByPid(driverPid)
        await stopProcessByPid(webPid)
        await stopProcessByPid(hubPid)
        throw error
    }
}

export async function stopVerifyEnvironment(options?: {
    repoRoot?: string
    instance?: string
    stateDir?: string
    keepEvidence?: boolean
    keepState?: boolean
}): Promise<{
    stopped: boolean
    hadState: boolean
    instance: string
    stateDir: string
    evidenceDir: string | null
    processes: Array<{ name: string; pid: number | null; wasAlive: boolean; stopped: boolean }>
}> {
    const repoRoot = resolve(options?.repoRoot ?? resolveRepoRoot())
    const { instance, stateDir } = resolveStateDir({
        repoRoot,
        instance: options?.instance,
        explicitStateDir: options?.stateDir
    })
    const state = readVerifyState(stateDir)
    if (!state) {
        return {
            stopped: true,
            hadState: false,
            instance,
            stateDir,
            evidenceDir: null,
            processes: []
        }
    }

    const processes: Array<{ name: string; pid: number | null; wasAlive: boolean; stopped: boolean }> = []

    if (state.driver) {
        if (isPidAlive(state.driver.pid)) {
            await fetch(`${state.driver.url}/shutdown`, {
                method: 'POST',
                headers: { 'x-verify-secret': state.driver.secret },
                signal: AbortSignal.timeout(4_000)
            }).catch(() => {})
            const waitDeadline = Date.now() + 1_000
            while (Date.now() < waitDeadline && isPidAlive(state.driver.pid)) {
                await new Promise((r) => setTimeout(r, 50))
            }
        }
        const res = await stopProcessByPid(state.driver.pid, { graceMs: 3_000, forceMs: 2_000 })
        processes.push({ name: 'driver', ...res })
    }

    if (state.web.pid) {
        const res = await stopProcessByPid(state.web.pid, { graceMs: 3_000, forceMs: 2_000 })
        processes.push({ name: 'web', ...res })
    }

    const hubRes = await stopProcessByPid(state.hub.pid, { graceMs: 4_000, forceMs: 2_000 })
    processes.push({ name: 'hub', ...hubRes })

    const allStopped = processes.every((item) => item.stopped)
    removeVerifyStateFile(stateDir)

    if (!options?.keepState) {
        const evidenceInsideState = isPathInside(state.evidenceDir, stateDir)
        if (options?.keepEvidence && evidenceInsideState) {
            rmSync(state.hub.homeDir, { recursive: true, force: true })
            rmSync(join(stateDir, 'logs'), { recursive: true, force: true })
            rmSync(join(stateDir, 'driver-config.json'), { force: true })
        } else {
            rmSync(stateDir, { recursive: true, force: true })
        }
    }

    return {
        stopped: allStopped,
        hadState: true,
        instance,
        stateDir,
        evidenceDir: state.evidenceDir,
        processes
    }
}

export function loadRequiredState(options?: {
    repoRoot?: string
    instance?: string
    stateDir?: string
}): VerifyState {
    const repoRoot = resolve(options?.repoRoot ?? resolveRepoRoot())
    const { instance, stateDir } = resolveStateDir({
        repoRoot,
        instance: options?.instance,
        explicitStateDir: options?.stateDir
    })
    const state = readVerifyState(stateDir)
    if (!state) {
        throw new Error(`No running verify instance found for ${instance} (${stateDir}). Run \`dugong-verify up\` first.`)
    }
    return state
}

export async function seedRunningEnvironment(options: {
    state: VerifyState
    preset?: string
    filePath?: string
    reset?: boolean
    namespace?: string
}): Promise<{ state: VerifyState; seedResult: SeedResult }> {
    const { state } = options

    // Validate preset / fixture file before stopping the running hub.
    validateSeedOptions({ preset: options.preset, filePath: options.filePath })

    // Park the browser on about:blank before restarting hub so background SSE/polling
    // requests do not trigger spurious Vite proxy 500s during the restart window.
    if (state.driver && isPidAlive(state.driver.pid)) {
        await callDriver(state, 'POST', '/park').catch(() => {})
    }

    const hubWasAlive = isPidAlive(state.hub.pid)
    if (hubWasAlive) {
        const stopped = await stopProcessByPid(state.hub.pid, { graceMs: 4_000, forceMs: 2_000 })
        if (!stopped.stopped) {
            throw new Error(`Failed to stop hub pid=${state.hub.pid} before seeding`)
        }
    }

    const seedResult = runSeedDatabase({
        dbPath: state.hub.dbPath,
        allowedStateDir: state.stateDir,
        preset: options.preset,
        filePath: options.filePath,
        reset: options.reset,
        namespace: options.namespace
    })

    // Restart hub on the exact same isolated port/token so SessionCache reloads seeded rows.
    const hubSpawn = await spawnIsolatedHub({
        repoRoot: state.repoRoot,
        homeDir: state.hub.homeDir,
        dbPath: state.hub.dbPath,
        hubPort: state.hub.port,
        publicUrl: state.web.url,
        corsOrigins: Array.from(new Set([state.web.url, state.hub.url])),
        token: state.hub.token,
        pilotUsers: state.hub.pilotUsers,
        logPath: state.hub.logPath,
        timeoutMs: 25_000
    })

    const nextState: VerifyState = {
        ...state,
        hub: {
            ...state.hub,
            pid: hubSpawn.pid,
            startedAt: hubSpawn.startedAt
        },
        seeds: [
            ...(options.reset ? [] : state.seeds),
            {
                preset: seedResult.preset,
                at: new Date().toISOString(),
                summary: {
                    workspaceUsers: seedResult.workspaceUsers.length,
                    sessions: seedResult.sessions.length,
                    tasks: seedResult.tasks.length,
                    bugReports: seedResult.bugReports.length,
                    routes: seedResult.routes
                }
            }
        ]
    }
    writeVerifyState(nextState)

    appendJsonl(evidencePaths(nextState.evidenceDir).steps, {
        at: new Date().toISOString(),
        action: 'seed',
        ok: true,
        durationMs: 0,
        url: null,
        details: {
            preset: seedResult.preset,
            reset: seedResult.reset,
            sessions: seedResult.sessions.length,
            tasks: seedResult.tasks.length
        }
    })

    return { state: nextState, seedResult }
}

export async function callDriver<T = Record<string, unknown>>(
    state: VerifyState,
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>
): Promise<T> {
    if (!state.driver) {
        throw new Error('Browser driver is not enabled on this verify instance (started with --no-browser).')
    }
    if (!isPidAlive(state.driver.pid)) {
        throw new Error(`Browser driver pid=${state.driver.pid} is not running. See ${state.driver.logPath}`)
    }
    const res = await fetch(`${state.driver.url}${path}`, {
        method,
        headers: {
            'x-verify-secret': state.driver.secret,
            ...(body ? { 'content-type': 'application/json' } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(60_000)
    })
    const payload = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` })) as T & { ok?: boolean; error?: string }
    if (!res.ok) {
        throw new Error(payload.error || `Driver request ${method} ${path} failed with HTTP ${res.status}`)
    }
    return payload
}

export async function runDoctor(options?: {
    repoRoot?: string
    instance?: string
    stateDir?: string
    strictBuild?: boolean
    shellEnv?: NodeJS.ProcessEnv
}): Promise<DoctorReport> {
    const repoRoot = resolve(options?.repoRoot ?? resolveRepoRoot())
    const shellEnv = options?.shellEnv ?? process.env
    const { instance, stateDir } = resolveStateDir({
        repoRoot,
        instance: options?.instance,
        explicitStateDir: options?.stateDir,
        env: shellEnv
    })

    const state = readVerifyState(stateDir)
    const checks: DoctorCheck[] = []

    const browser = await resolveBrowserExecutable({ env: shellEnv })
    checks.push(browser.path
        ? {
            id: 'browser-binary',
            status: 'pass',
            message: `Chromium available (${browser.source}): ${browser.path}`,
            details: { path: browser.path, source: browser.source }
        }
        : {
            id: 'browser-binary',
            status: 'fail',
            message: browser.reason ?? 'Chromium binary not found',
            details: { expectedDefault: browser.expectedDefault }
        })

    if (!state) {
        checks.push({
            id: 'instance-running',
            status: 'fail',
            message: `No running verify instance for ${instance}; run \`dugong-verify up\``,
            details: { stateDir }
        })
        return {
            ok: false,
            checkedAt: new Date().toISOString(),
            instance,
            mode: null,
            checks
        }
    }

    let currentBrowserUrl: string | null = null
    if (state.driver) {
        if (!isPidAlive(state.driver.pid)) {
            checks.push({
                id: 'driver-health',
                status: 'fail',
                message: `Browser driver pid=${state.driver.pid} is not alive`,
                details: { pid: state.driver.pid, logPath: state.driver.logPath }
            })
        } else {
            try {
                const health = await callDriver<{
                    ok: boolean
                    browserConnected: boolean
                    url: string
                    counts: Record<string, number>
                }>(state, 'GET', '/health')
                currentBrowserUrl = health.url
                checks.push(health.ok && health.browserConnected
                    ? {
                        id: 'driver-health',
                        status: 'pass',
                        message: `Browser driver connected (pid=${state.driver.pid}, url=${health.url})`,
                        details: { pid: state.driver.pid, counts: health.counts }
                    }
                    : {
                        id: 'driver-health',
                        status: 'fail',
                        message: 'Browser driver responded but browser is disconnected'
                    })
            } catch (error) {
                checks.push({
                    id: 'driver-health',
                    status: 'fail',
                    message: `Browser driver unreachable: ${error instanceof Error ? error.message : String(error)}`
                })
            }
        }
    }

    checks.push(...checkOnlineIsolation({
        state,
        shellEnv,
        currentBrowserUrl
    }))

    checks.push(...checkBuildFreshness({
        repoRoot,
        state,
        strictBuild: options?.strictBuild
    }))

    const hubAlive = isPidAlive(state.hub.pid)
    if (!hubAlive) {
        checks.push({
            id: 'hub-health',
            status: 'fail',
            message: `Hub pid=${state.hub.pid} is not running`,
            details: { pid: state.hub.pid, logPath: state.hub.logPath }
        })
    } else {
        try {
            const res = await fetch(`${state.hub.url}/health`, { signal: AbortSignal.timeout(3_000) })
            const json = await res.json().catch(() => null) as { status?: string; protocolVersion?: number; commit?: string } | null
            if (!res.ok || json?.status !== 'ok') {
                checks.push({
                    id: 'hub-health',
                    status: 'fail',
                    message: `Hub /health returned HTTP ${res.status}`
                })
            } else {
                const authRes = await fetch(`${state.hub.url}/api/auth`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ accessToken: state.hub.token }),
                    signal: AbortSignal.timeout(3_000)
                })
                let authVerified = authRes.ok
                let failDetail = `Hub /api/auth failed with HTTP ${authRes.status} (token mismatch or wrong hub)`
                if (!authVerified && authRes.status === 403) {
                    const authBody = await authRes.json().catch(() => null) as { code?: string } | null
                    if (authBody?.code === 'password_auth_required') {
                        const cliRes = await fetch(`${state.hub.url}/cli/peers/sessions?limit=1`, {
                            headers: { authorization: `Bearer ${state.hub.token}` },
                            signal: AbortSignal.timeout(3_000)
                        })
                        authVerified = cliRes.ok
                        if (!authVerified) {
                            failDetail = `Hub /cli/peers/sessions failed with HTTP ${cliRes.status} (token mismatch or wrong hub)`
                        }
                    }
                }
                checks.push(authVerified
                    ? {
                        id: 'hub-health',
                        status: 'pass',
                        message: `Hub healthy & auth verified on ${state.hub.url} (pid=${state.hub.pid})`,
                        details: { protocolVersion: json.protocolVersion ?? null, commit: json.commit ?? null }
                    }
                    : {
                        id: 'hub-health',
                        status: 'fail',
                        message: failDetail
                    })
            }
        } catch (error) {
            checks.push({
                id: 'hub-health',
                status: 'fail',
                message: `Hub unreachable on ${state.hub.url}: ${error instanceof Error ? error.message : String(error)}`
            })
        }
    }

    if (state.mode === 'dev' && state.web.pid && !isPidAlive(state.web.pid)) {
        checks.push({
            id: 'web-health',
            status: 'fail',
            message: `Web dev server pid=${state.web.pid} is not running`,
            details: { pid: state.web.pid, logPath: state.web.logPath }
        })
    } else {
        try {
            const webRes = await fetch(`${state.web.url}/`, { signal: AbortSignal.timeout(3_000) })
            const body = await webRes.text()
            const looksBuilt = webRes.ok && !body.includes('Mini App is not built')
            checks.push(looksBuilt
                ? {
                    id: 'web-health',
                    status: 'pass',
                    message: `Web app serving HTML on ${state.web.url} (${state.mode} mode)`
                }
                : {
                    id: 'web-health',
                    status: 'fail',
                    message: `Web app at ${state.web.url} returned HTTP ${webRes.status}`
                })
        } catch (error) {
            checks.push({
                id: 'web-health',
                status: 'fail',
                message: `Web app unreachable on ${state.web.url}: ${error instanceof Error ? error.message : String(error)}`
            })
        }
    }

    const report: DoctorReport = {
        ok: checks.every((check) => check.status !== 'fail'),
        checkedAt: new Date().toISOString(),
        instance,
        mode: state.mode,
        checks
    }

    try {
        const paths = evidencePaths(state.evidenceDir)
        mkdirSync(state.evidenceDir, { recursive: true })
        writeFileSync(paths.doctor, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    } catch {
        // Non-fatal if evidenceDir cannot be written
    }

    return report
}
