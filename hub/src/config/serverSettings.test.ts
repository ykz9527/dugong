import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createConfiguration, resetConfigurationForTests } from '../configuration'
import { SCHEMA_VERSION, Store } from '../store'
import { loadServerSettings } from './serverSettings'

function makeTempDir(): string {
    return mkdtempSync(join(tmpdir(), 'hapi-server-settings-test-'))
}

describe('loadServerSettings', () => {
    let dir: string | null = null
    const originalBackgroundOnly = process.env.SERVERCHAN_BACKGROUND_ONLY

    beforeEach(() => {
        delete process.env.SERVERCHAN_BACKGROUND_ONLY
    })

    afterEach(() => {
        if (dir) {
            rmSync(dir, { recursive: true, force: true })
            dir = null
        }
        if (originalBackgroundOnly === undefined) {
            delete process.env.SERVERCHAN_BACKGROUND_ONLY
        } else {
            process.env.SERVERCHAN_BACKGROUND_ONLY = originalBackgroundOnly
        }
    })

    it('rejects old webapp settings fields instead of migrating them', async () => {
        dir = makeTempDir()
        writeFileSync(join(dir, 'settings.json'), JSON.stringify({
            webappHost: '0.0.0.0',
            webappPort: 3007,
            webappUrl: 'http://localhost:3007',
        }))

        await expect(loadServerSettings(dir)).rejects.toThrow('Unsupported old settings field')
    })

    it('defaults ServerChan background-only mode to disabled', async () => {
        dir = makeTempDir()

        const result = await loadServerSettings(dir)

        expect(result.settings.serverChanBackgroundOnly).toBe(false)
        expect(result.sources.serverChanBackgroundOnly).toBe('default')
    })

    it('loads ServerChan background-only mode from settings.json', async () => {
        dir = makeTempDir()
        writeFileSync(join(dir, 'settings.json'), JSON.stringify({
            serverChanBackgroundOnly: true
        }))

        const result = await loadServerSettings(dir)

        expect(result.settings.serverChanBackgroundOnly).toBe(true)
        expect(result.sources.serverChanBackgroundOnly).toBe('file')
    })

    it('loads ServerChan background-only mode with environment precedence', async () => {
        dir = makeTempDir()
        writeFileSync(join(dir, 'settings.json'), JSON.stringify({
            serverChanBackgroundOnly: false
        }))
        process.env.SERVERCHAN_BACKGROUND_ONLY = 'true'

        const result = await loadServerSettings(dir)

        expect(result.settings.serverChanBackgroundOnly).toBe(true)
        expect(result.sources.serverChanBackgroundOnly).toBe('env')
    })

    it('rejects a non-boolean ServerChan background-only setting', async () => {
        dir = makeTempDir()
        writeFileSync(join(dir, 'settings.json'), JSON.stringify({
            serverChanBackgroundOnly: 'false'
        }))

        await expect(loadServerSettings(dir)).rejects.toThrow('serverChanBackgroundOnly must be a boolean')
    })

    it('defaults push settings to null', async () => {
        dir = makeTempDir()

        const result = await loadServerSettings(dir)

        expect(result.settings.fcmServiceAccountPath).toBeNull()
        expect(result.settings.iosPushMode).toBeNull()
        expect(result.sources.fcmServiceAccountPath).toBe('default')
    })

    it('persists a push env value to settings.json on first sight', async () => {
        dir = makeTempDir()
        process.env.FCM_SERVICE_ACCOUNT_PATH = '/tmp/sa.json'
        try {
            const result = await loadServerSettings(dir)

            expect(result.settings.fcmServiceAccountPath).toBe('/tmp/sa.json')
            expect(result.sources.fcmServiceAccountPath).toBe('env')
            expect(result.savedToFile).toBe(true)

            const written = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
            expect(written.fcmServiceAccountPath).toBe('/tmp/sa.json')
        } finally {
            delete process.env.FCM_SERVICE_ACCOUNT_PATH
        }
    })

    it('loads push settings from settings.json when the env is unset', async () => {
        dir = makeTempDir()
        writeFileSync(join(dir, 'settings.json'), JSON.stringify({
            fcmServiceAccountPath: '~/.hapi/sa.json',
            iosPushMode: 'off'
        }))

        const result = await loadServerSettings(dir)

        expect(result.settings.fcmServiceAccountPath).toBe('~/.hapi/sa.json')
        expect(result.sources.fcmServiceAccountPath).toBe('file')
        expect(result.settings.iosPushMode).toBe('off')
        expect(result.sources.iosPushMode).toBe('file')
    })
})

describe('hub test sandbox preload and createConfiguration isolation', () => {
    const tempDirs: string[] = []
    const savedHome = process.env.DUGONG_HOME
    const savedDbPath = process.env.DB_PATH
    const savedToken = process.env.CLI_API_TOKEN

    afterEach(() => {
        if (savedHome === undefined) delete process.env.DUGONG_HOME
        else process.env.DUGONG_HOME = savedHome
        if (savedDbPath === undefined) delete process.env.DB_PATH
        else process.env.DB_PATH = savedDbPath
        if (savedToken === undefined) delete process.env.CLI_API_TOKEN
        else process.env.CLI_API_TOKEN = savedToken
        resetConfigurationForTests()
        while (tempDirs.length > 0) {
            rmSync(tempDirs.pop()!, { recursive: true, force: true })
        }
    })

    it('preloads an isolated temporary DUGONG_HOME and clears inherited DB_PATH', () => {
        expect(process.env.DUGONG_TEST_DB_GUARD).toBe('1')
        expect(process.env.DUGONG_TEST_SANDBOX_HOME).toBeTruthy()
        expect(resolve(process.env.DUGONG_HOME ?? '')).toBe(resolve(process.env.DUGONG_TEST_SANDBOX_HOME ?? ''))
        expect(process.env.DB_PATH).toBeUndefined()
    })

    it('refreshes the configuration singleton when DUGONG_HOME or DB_PATH changes across tests', async () => {
        const dirA = makeTempDir()
        const dirB = makeTempDir()
        const explicitDb = join(makeTempDir(), 'custom.db')
        tempDirs.push(dirA, dirB, join(explicitDb, '..'))

        process.env.DUGONG_HOME = dirA
        delete process.env.DB_PATH
        process.env.CLI_API_TOKEN = 'token-a'
        const configA = await createConfiguration()
        expect(configA.dataDir).toBe(dirA)
        expect(configA.dbPath).toBe(join(dirA, 'dugong.db'))

        // Simulate a later test file switching DUGONG_HOME and opening config.dbPath.
        process.env.DUGONG_HOME = dirB
        const configB = await createConfiguration()
        expect(configB.dataDir).toBe(dirB)
        expect(configB.dbPath).toBe(join(dirB, 'dugong.db'))

        const storeB = new Store(configB.dbPath)
        storeB.close()
        expect(existsSync(join(dirB, 'dugong.db'))).toBe(true)
        expect(existsSync(join(dirA, 'dugong.db'))).toBe(false)

        // Switching DB_PATH also refreshes without reusing configB.
        process.env.DB_PATH = explicitDb
        const configC = await createConfiguration()
        expect(configC.dbPath).toBe(explicitDb)
    })

    it('keeps an external inherited DUGONG_HOME/dugong.db untouched when cli.test.ts and authAndIsolation.test.ts run in one process', async () => {
        const externalHome = makeTempDir()
        tempDirs.push(externalHome)
        const externalDbPath = join(externalHome, 'dugong.db')
        const priorVersion = SCHEMA_VERSION - 1

        // Seed an external DB at v(SCHEMA_VERSION - 1) representing a live host hub.
        const seedDb = new Database(externalDbPath)
        seedDb.exec(`CREATE TABLE sentinel (id INTEGER PRIMARY KEY); INSERT INTO sentinel VALUES (1); PRAGMA user_version = ${priorVersion};`)
        seedDb.close()

        const hubRoot = resolve(import.meta.dir, '../..')
        const proc = Bun.spawn({
            cmd: ['bun', 'test', 'src/web/routes/cli.test.ts', 'src/web/routes/authAndIsolation.test.ts'],
            cwd: hubRoot,
            env: {
                ...process.env,
                DUGONG_HOME: externalHome,
                DB_PATH: externalDbPath
            },
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe'
        })
        const [stdout, stderr, exitCode] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited
        ])
        expect(exitCode, `stdout:\n${stdout}\nstderr:\n${stderr}`).toBe(0)

        // The inherited external DB must stay at priorVersion and untouched.
        const verifyDb = new Database(externalDbPath, { readonly: true })
        try {
            const row = verifyDb.prepare('PRAGMA user_version').get() as { user_version: number }
            expect(row.user_version).toBe(priorVersion)
        } finally {
            verifyDb.close()
        }
    })
})
