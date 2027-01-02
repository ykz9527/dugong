import { readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sanitizeAgentChildEnv } from '@/utils/sanitizeChildEnv'

// This file runs at the top level of each vitest worker, before any test file
// is imported. It strips ambient host hub/session/pilot env vars, reads the hub
// config written by globalSetup.ts, and injects the temp hub env vars so the
// CLI configuration singleton never sees host production settings.
const sanitized = sanitizeAgentChildEnv(process.env)
for (const key of Object.keys(process.env)) {
    if (!(key in sanitized)) {
        delete process.env[key]
    }
}
delete process.env.DUGONG_SESSION_ID

const CONFIG_FILE = join(tmpdir(), 'hapi-test-config.json')

if (!existsSync(CONFIG_FILE)) {
    throw new Error(
        `[test setup] Missing isolated hub config: ${CONFIG_FILE}\n` +
        'Run the full test suite via "pnpm test" so globalSetup can spin up a temp hub first.'
    )
}

let config: { port: number; token: string; tmpHome: string; bunExec: string }
try {
    config = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
} catch (err) {
    throw new Error(`[test setup] Failed to parse hub config at ${CONFIG_FILE}: ${err}`)
}

process.env.DUGONG_API_URL = `http://127.0.0.1:${config.port}`
process.env.CLI_API_TOKEN = config.token
process.env.DUGONG_HOME = config.tmpHome
process.env.DUGONG_BUN_EXEC = config.bunExec
// The stress test starts 20 real CLI children. On slower/loaded machines their
// session webhooks can take longer than the production control-client default.
process.env.DUGONG_RUNNER_HTTP_TIMEOUT ??= '60000'
// Keep heartbeat short so the version-mismatch test doesn't need to wait 60s
process.env.DUGONG_RUNNER_HEARTBEAT_INTERVAL ??= '30000'
