import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveBrowserExecutable } from './browser'
import {
    allocateFreePort,
    buildIsolatedHubEnv,
    checkBuildFreshness,
    checkOnlineIsolation,
    FORBIDDEN_ONLINE_PORTS,
    isActionableNetworkFailure,
    isForbiddenTargetUrl,
    redactSecrets
} from './isolation'
import { waitForHttpReady } from './processControl'
import { runSeedDatabase } from './seed'
import type { VerifyState } from './types'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
}

function makeFakeState(overrides?: Partial<VerifyState>): VerifyState {
    const stateDir = makeTempDir('dg-verify-state-')
    const homeDir = join(stateDir, 'hub-home')
    return {
        version: 1,
        id: 'test1234',
        instance: 'test-inst',
        repoRoot: stateDir,
        stateDir,
        evidenceDir: join(stateDir, 'evidence'),
        mode: 'dev',
        startedAt: Date.now(),
        gitCommit: 'deadbeef',
        hub: {
            pid: 999999,
            host: '127.0.0.1',
            port: 41001,
            url: 'http://127.0.0.1:41001',
            homeDir,
            dbPath: join(homeDir, 'dugong.db'),
            logPath: join(stateDir, 'logs', 'hub.log'),
            token: 'verify-secret-token-123456',
            pilotUsers: ['verify-pilot'],
            startedAt: Date.now()
        },
        web: {
            pid: 999998,
            host: '127.0.0.1',
            port: 41002,
            url: 'http://127.0.0.1:41002',
            logPath: join(stateDir, 'logs', 'web.log')
        },
        driver: null,
        seeds: [],
        ...overrides
    }
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('isolation helpers', () => {
    it('strips online env vars and blocks forbidden ports', () => {
        const env = buildIsolatedHubEnv({
            baseEnv: {
                PATH: '/usr/bin',
                HOME: '/home/tester',
                DUGONG_API_URL: 'http://127.0.0.1:3008',
                DUGONG_HOME: '/home/tester/.pitwall-local',
                DB_PATH: '/home/tester/.pitwall-local/dugong.db',
                CLI_API_TOKEN: 'prod-secret-token',
                TELEGRAM_BOT_TOKEN: 'tg-secret',
                SERVERCHAN_SENDKEY: 'sc-secret',
                DUGONG_BUGFIX_REPO: '/home/tester/prod-repo',
                DUGONG_DEPLOY_CONFIG: '/home/tester/deploy.json'
            },
            homeDir: '/tmp/isolated/hub-home',
            dbPath: '/tmp/isolated/hub-home/dugong.db',
            hubPort: 41234,
            publicUrl: 'http://127.0.0.1:41235',
            corsOrigins: ['http://127.0.0.1:41235'],
            token: 'temp-verify-token',
            pilotUsers: ['verify-pilot']
        })

        expect(env.DUGONG_API_URL).toBeUndefined()
        expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined()
        expect(env.SERVERCHAN_SENDKEY).toBeUndefined()
        expect(env.DUGONG_BUGFIX_REPO).toBeUndefined()
        expect(env.DUGONG_DEPLOY_CONFIG).toBeUndefined()
        expect(env.CLI_API_TOKEN).toBe('temp-verify-token')
        expect(env.DUGONG_HOME).toBe('/tmp/isolated/hub-home')
        expect(env.DUGONG_LISTEN_PORT).toBe('41234')
        expect(env.DUGONG_BUGFIX_DISABLED).toBe('1')
        expect(env.DUGONG_IOS_PUSH).toBe('off')

        for (const forbiddenPort of FORBIDDEN_ONLINE_PORTS) {
            expect(() => buildIsolatedHubEnv({
                homeDir: '/tmp/isolated/hub-home',
                dbPath: '/tmp/isolated/hub-home/dugong.db',
                hubPort: forbiddenPort,
                publicUrl: `http://127.0.0.1:${forbiddenPort}`,
                corsOrigins: [],
                token: 'temp-token',
                pilotUsers: []
            })).toThrow(/forbidden online port/)
        }
    })

    it('allocates a free loopback port outside forbidden online ports', async () => {
        const port = await allocateFreePort()
        expect(port).toBeGreaterThan(0)
        expect(FORBIDDEN_ONLINE_PORTS.has(port)).toBe(false)
    })

    it('includes child log output when waitForHttpReady detects premature process exit', async () => {
        const dir = makeTempDir('dg-verify-log-')
        const logPath = join(dir, 'hub.log')
        writeFileSync(logPath, 'Fatal error: Failed to start server. Is port 44991 in use?\n', 'utf8')
        let message = ''
        try {
            await waitForHttpReady('http://127.0.0.1:1/health', {
                timeoutMs: 1_000,
                pidToWatch: 999_999_999,
                logPath
            })
        } catch (error) {
            message = error instanceof Error ? error.message : String(error)
        }
        expect(message).toContain('exited before http://127.0.0.1:1/health became ready')
        expect(message).toContain('Is port 44991 in use?')
    })

    it('detects online port, data-dir, and browser-origin leaks', () => {
        const cleanState = makeFakeState()
        const cleanChecks = checkOnlineIsolation({
            state: cleanState,
            shellEnv: { DUGONG_API_URL: 'http://127.0.0.1:3008' },
            userHome: '/home/tester',
            currentBrowserUrl: 'http://127.0.0.1:41002/sessions'
        })
        expect(cleanChecks.every((c) => c.status === 'pass')).toBe(true)

        const badState = makeFakeState({
            hub: {
                ...cleanState.hub,
                port: 3008,
                url: 'http://127.0.0.1:3008',
                homeDir: '/home/tester/.pitwall-local',
                dbPath: '/home/tester/.pitwall-local/dugong.db'
            }
        })
        const badChecks = checkOnlineIsolation({
            state: badState,
            shellEnv: { DUGONG_API_URL: 'http://127.0.0.1:3008' },
            userHome: '/home/tester',
            currentBrowserUrl: 'http://127.0.0.1:3008/sessions'
        })
        expect(badChecks.find((c) => c.id === 'isolation-ports')?.status).toBe('fail')
        expect(badChecks.find((c) => c.id === 'isolation-data-dir')?.status).toBe('fail')
        expect(badChecks.find((c) => c.id === 'isolation-browser-origin')?.status).toBe('fail')
    })

    it('blocks navigation to online ports or external origins', () => {
        expect(isForbiddenTargetUrl('http://127.0.0.1:3006/sessions', 'http://127.0.0.1:41002').forbidden).toBe(true)
        expect(isForbiddenTargetUrl('http://127.0.0.1:3008/sessions', 'http://127.0.0.1:41002').forbidden).toBe(true)
        expect(isForbiddenTargetUrl('https://example.com/', 'http://127.0.0.1:41002').forbidden).toBe(true)
        expect(isForbiddenTargetUrl('http://127.0.0.1:41002/settings', 'http://127.0.0.1:41002').forbidden).toBe(false)
    })

    it('detects stale hub process and stale web/dist build relative to source', () => {
        const repoRoot = makeTempDir('dg-verify-repo-')
        mkdirSync(join(repoRoot, 'hub', 'src'), { recursive: true })
        mkdirSync(join(repoRoot, 'shared', 'src'), { recursive: true })
        mkdirSync(join(repoRoot, 'web', 'src'), { recursive: true })
        mkdirSync(join(repoRoot, 'web', 'dist'), { recursive: true })

        const hubSrc = join(repoRoot, 'hub', 'src', 'index.ts')
        const webSrc = join(repoRoot, 'web', 'src', 'App.tsx')
        const webDist = join(repoRoot, 'web', 'dist', 'index.html')
        writeFileSync(hubSrc, '// hub')
        writeFileSync(webSrc, '// web')
        writeFileSync(webDist, '<html></html>')

        const baseTime = new Date(Date.now() - 60_000)
        const newerTime = new Date(Date.now() - 5_000)
        utimesSync(hubSrc, baseTime, baseTime)
        utimesSync(webSrc, newerTime, newerTime)
        utimesSync(webDist, baseTime, baseTime)

        const stateBuilt = makeFakeState({
            repoRoot,
            mode: 'built',
            hub: { ...makeFakeState().hub, startedAt: baseTime.getTime() - 10_000 }
        })
        const staleBuilt = checkBuildFreshness({ repoRoot, state: stateBuilt })
        expect(staleBuilt.find((c) => c.id === 'freshness-hub-source')?.status).toBe('fail')
        expect(staleBuilt.find((c) => c.id === 'freshness-web-build')?.status).toBe('fail')

        const stateDev = makeFakeState({
            repoRoot,
            mode: 'dev',
            hub: { ...makeFakeState().hub, startedAt: Date.now() }
        })
        const devChecks = checkBuildFreshness({ repoRoot, state: stateDev })
        expect(devChecks.find((c) => c.id === 'freshness-hub-source')?.status).toBe('pass')
        expect(devChecks.find((c) => c.id === 'freshness-web-build')?.status).toBe('warn')

        const strictChecks = checkBuildFreshness({ repoRoot, state: stateDev, strictBuild: true })
        expect(strictChecks.find((c) => c.id === 'freshness-web-build')?.status).toBe('fail')

        const freshDistTime = new Date(Date.now() + 1_000)
        utimesSync(webDist, freshDistTime, freshDistTime)
        const freshBuilt = checkBuildFreshness({
            repoRoot,
            state: { ...stateBuilt, hub: { ...stateBuilt.hub, startedAt: Date.now() } }
        })
        expect(freshBuilt.every((c) => c.status === 'pass')).toBe(true)
    })

    it('redacts tokens and treats SSE ERR_ABORTED as non-actionable', () => {
        const redacted = redactSecrets(
            'http://127.0.0.1:41002/sessions?token=my-secret-token-xyz&foo=1 secret=my-secret-token-xyz',
            ['my-secret-token-xyz']
        )
        expect(redacted).not.toContain('my-secret-token-xyz')
        expect(redacted).toContain('token=<redacted>')

        expect(isActionableNetworkFailure({
            url: 'http://127.0.0.1:41002/api/events',
            failure: 'net::ERR_ABORTED'
        })).toBe(false)
        expect(isActionableNetworkFailure({
            url: 'http://127.0.0.1:41002/api/tasks',
            failure: 'net::ERR_CONNECTION_REFUSED'
        })).toBe(true)
    })

    it('discovers highest-revision cached Chromium without downloading', async () => {
        const fakeHome = makeTempDir('dg-verify-home-')
        const cacheDir = join(fakeHome, '.cache', 'ms-playwright')
        const olderChrome = join(cacheDir, 'chromium-1200', 'chrome-linux64', 'chrome')
        const newerChrome = join(cacheDir, 'chromium-1248', 'chrome-linux64', 'chrome')
        mkdirSync(join(cacheDir, 'chromium-1200', 'chrome-linux64'), { recursive: true })
        mkdirSync(join(cacheDir, 'chromium-1248', 'chrome-linux64'), { recursive: true })
        writeFileSync(olderChrome, '')
        writeFileSync(newerChrome, '')

        const found = await resolveBrowserExecutable({
            env: {},
            userHome: fakeHome,
            playwrightDefaultPath: join(cacheDir, 'chromium-1228', 'chrome-linux64', 'chrome')
        })
        expect(found.source).toBe('playwright-cache')
        expect(found.path).toBe(newerChrome)
    })

    it('seeds isolated SQLite presets and refuses paths outside stateDir', () => {
        const stateDir = makeTempDir('dg-verify-seed-')
        const outsideDb = join(makeTempDir('dg-verify-outside-'), 'dugong.db')
        expect(() => runSeedDatabase({
            dbPath: outsideDb,
            allowedStateDir: stateDir,
            preset: 'basic'
        })).toThrow(/outside isolated stateDir/)

        const dbPath = join(stateDir, 'hub-home', 'dugong.db')
        const pilot = runSeedDatabase({
            dbPath,
            allowedStateDir: stateDir,
            preset: 'pilot-lanes',
            reset: true
        })
        expect(pilot.workspaceUsers.map((u) => u.name)).toEqual(['verify-pilot', 'verify-user'])
        expect(pilot.tasks.length).toBe(7)
        expect(pilot.sessions.length).toBe(2)

        const reports = runSeedDatabase({
            dbPath,
            allowedStateDir: stateDir,
            preset: 'bug-reports',
            reset: true
        })
        expect(reports.bugReports.length).toBe(2)
    })
})
