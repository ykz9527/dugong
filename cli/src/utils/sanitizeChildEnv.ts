/**
 * Two-tier environment isolation for dugong runner sessions and child agents.
 *
 * - Tier 1 (`stripHubProductionEnv`): applied when the runner spawns a session
 *   CLI wrapper (`dugong <flavor> --started-by runner`). Removes hub server,
 *   database, notification, deploy, bug-intake, runner-daemon, and legacy home
 *   variables while keeping `DUGONG_HOME` and hub connection credentials that
 *   the CLI wrapper itself needs (`runner.state.json`, `settings.json`, logs,
 *   and locks).
 * - Tier 2 (`sanitizeAgentChildEnv`): applied when a CLI wrapper spawns an
 *   underlying coding agent or interactive web terminal. Removes everything in
 *   tier 1 plus `DUGONG_HOME`, runner/bugfix wrapper variables, and
 *   wrapper-only session directives (`DUGONG_GOAL_LEAD`,
 *   `DUGONG_PILOT_HANDOFF`, `DUGONG_TASK_MEMORY_INDEX`) so agent shells and
 *   tests run inside them never inherit the host hub's data directory or DB.
 */

const HUB_PRODUCTION_EXACT_KEYS = new Set([
    'DB_PATH',
    'DUGONG_LISTEN_PORT',
    'DUGONG_LISTEN_HOST',
    'DUGONG_PUBLIC_URL',
    'CORS_ORIGINS',
    'DUGONG_DRY_RUN',
    'DUGONG_OFFICIAL_WEB_URL',
    'DUGONG_RELAY_API',
    'DUGONG_RELAY_AUTH',
    'DUGONG_RELAY_FORCE_TCP',
    'DUGONG_IOS_PUSH',
    'DUGONG_PUSH_RELAY_URL',
    'DUGONG_PILOT_USERS',
    'TELEGRAM_BOT_TOKEN',
    'TELEGRAM_NOTIFICATION',
    'SERVERCHAN_SENDKEY',
    'SERVERCHAN_NOTIFICATION',
    'SERVERCHAN_BACKGROUND_ONLY',
    'VAPID_SUBJECT',
    'FCM_SERVICE_ACCOUNT_PATH',
    'APNS_KEY_P8_PATH',
    'APNS_KEY_ID',
    'APNS_TEAM_ID',
    'APNS_BUNDLE_ID',
    'APNS_ENV',
    'DUGONG_RUNNER_HANDOFF_FROM_PID',
    'DUGONG_RUNNER_SUPERVISED',
    'DUGONG_DISABLE_VERSION_HANDOFF',
    'DUGONG_RUNNER_HEARTBEAT_INTERVAL',
    'DUGONG_RUNNER_WEBHOOK_TIMEOUT_MS',
])

const HUB_PRODUCTION_PREFIXES = [
    'DUGONG_DEPLOY_',
    'DUGONG_BUG_',
    'DUGONG_HUB_',
    'DUGONG_GUI_QA_',
    'HAPI_',
    'PITWALL_',
] as const

/** Bugfix sandbox setup overrides read only by the outer CLI wrapper in `sandbox: 'bugfix'` mode. */
const BUGFIX_SANDBOX_WRAPPER_KEYS = new Set([
    'DUGONG_BUGFIX_GIT_NAME',
    'DUGONG_BUGFIX_GIT_EMAIL',
    'DUGONG_BUGFIX_SANDBOX_RO',
    'DUGONG_BUGFIX_ALLOWED_DOMAINS',
])

/** Additional wrapper-internal keys stripped before spawning coding agents or terminals. */
const AGENT_STRIPPED_EXACT_KEYS = new Set([
    'DUGONG_HOME',
    'DUGONG_GOAL_LEAD',
    'DUGONG_PILOT_HANDOFF',
    'DUGONG_TASK_MEMORY_INDEX',
    'DUGONG_MANAGED_ACCOUNT_ID',
])

const AGENT_STRIPPED_PREFIXES = [
    'DUGONG_RUNNER_',
    'DUGONG_BUGFIX_',
] as const

function isHubProductionKey(key: string, allowBugfixSandboxConfig: boolean): boolean {
    if (HUB_PRODUCTION_EXACT_KEYS.has(key)) {
        return true
    }
    if (key.startsWith('DUGONG_BUGFIX_')) {
        return !(allowBugfixSandboxConfig && BUGFIX_SANDBOX_WRAPPER_KEYS.has(key))
    }
    return HUB_PRODUCTION_PREFIXES.some((prefix) => key.startsWith(prefix))
}

function isAgentOnlyStrippedKey(key: string): boolean {
    if (AGENT_STRIPPED_EXACT_KEYS.has(key)) {
        return true
    }
    return AGENT_STRIPPED_PREFIXES.some((prefix) => key.startsWith(prefix))
}

export function stripHubProductionEnv(
    baseEnv: NodeJS.ProcessEnv = process.env,
    options: { allowBugfixSandboxConfig?: boolean } = {}
): NodeJS.ProcessEnv {
    const allowBugfixSandboxConfig = options.allowBugfixSandboxConfig === true
    const env: NodeJS.ProcessEnv = {}
    for (const [key, value] of Object.entries(baseEnv)) {
        if (value === undefined) continue
        if (isHubProductionKey(key, allowBugfixSandboxConfig)) continue
        env[key] = value
    }
    return env
}

export function sanitizeAgentChildEnv(
    sourceEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(sourceEnv)) {
        if (value === undefined) continue
        if (isHubProductionKey(key, false)) continue
        if (isAgentOnlyStrippedKey(key)) continue
        env[key] = value
    }
    return env
}
