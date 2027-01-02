import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PRELOAD_GUARD_KEY = Symbol.for('dugong.hubTestSandboxPreload')

const STRIPPED_PRODUCTION_ENV_KEYS = [
    'DB_PATH',
    'HAPI_HOME',
    'PITWALL_HOME',
    'DUGONG_DEPLOY_CONFIG',
    'DUGONG_BUG_INTAKE_TOKEN',
    'DUGONG_BUG_ADMINS',
    'DUGONG_BUGFIX_REPO',
    'DUGONG_LISTEN_PORT',
    'DUGONG_LISTEN_HOST',
    'DUGONG_PUBLIC_URL',
    'TELEGRAM_BOT_TOKEN',
    'SERVERCHAN_SENDKEY',
] as const

const globalState = globalThis as Record<symbol, string | undefined>

if (!globalState[PRELOAD_GUARD_KEY]) {
    const sandboxHome = mkdtempSync(join(tmpdir(), 'dugong-hub-test-home-'))
    globalState[PRELOAD_GUARD_KEY] = sandboxHome

    for (const key of STRIPPED_PRODUCTION_ENV_KEYS) {
        delete process.env[key]
    }
    process.env.DUGONG_HOME = sandboxHome
    process.env.DUGONG_TEST_DB_GUARD = '1'
    process.env.DUGONG_TEST_SANDBOX_HOME = sandboxHome

    process.once('exit', () => {
        try {
            rmSync(sandboxHome, { recursive: true, force: true })
        } catch {
            // Best-effort temp cleanup on process exit.
        }
    })
}
