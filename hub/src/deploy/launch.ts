import { homedir } from 'node:os'
import { sendPushToBugAdmins, type BugReportPushSender } from '../bugReports/notify'
import type { PushPayload } from '../push/pushService'
import type { Store } from '../store'
import type { DeployConfig } from './config'
import type { DeployPhase, LaunchResult } from './service'

/**
 * The deploy process runs in a transient systemd unit of its own (design
 * §4.3): restarting the hub would kill anything in the hub's cgroup,
 * including a deploy halfway through.
 */

export function deployUnitName(runId: string, phase: DeployPhase): string {
    return `dugong-deploy-${runId.slice(0, 8)}-${phase}`
}

async function run(cmd: string[]): Promise<{ code: number; output: string }> {
    const proc = Bun.spawn({ cmd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited
    ])
    return { code, output: `${stdout}${stderr}`.trim() }
}

export async function launchDeployRun(input: {
    runId: string
    phase: DeployPhase
    autoDeploy?: boolean
    force?: boolean
    config: DeployConfig
    configPath: string
    dbPath: string
    dataDir: string
    token: string
}): Promise<LaunchResult> {
    const command = input.config.command ?? [process.execPath]
    const home = process.env.HOME ?? homedir()
    const result = await run([
        'systemd-run', '--user', '--collect', '--quiet',
        `--unit=${deployUnitName(input.runId, input.phase)}`,
        `--setenv=HOME=${home}`,
        `--setenv=PATH=${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`,
        `--setenv=DUGONG_HOME=${input.dataDir}`,
        `--setenv=CLI_API_TOKEN=${input.token}`,
        ...command,
        'deploy-run',
        '--id', input.runId,
        '--phase', input.phase,
        '--db', input.dbPath,
        '--config', input.configPath,
        ...(input.autoDeploy ? ['--auto-deploy'] : []),
        ...(input.force ? ['--force'] : [])
    ]).catch((error: unknown) => ({ code: -1, output: error instanceof Error ? error.message : String(error) }))
    return result.code === 0 ? { ok: true } : { ok: false, message: result.output || `systemd-run exited ${result.code}` }
}

export async function isDeployRunActive(runId: string, phase: DeployPhase): Promise<boolean> {
    const result = await run(['systemctl', '--user', 'is-active', deployUnitName(runId, phase)]).catch(() => ({ code: -1, output: '' }))
    return result.output === 'active' || result.output === 'activating'
}

/**
 * Admins' devices (design §5.2). Fails closed when `DUGONG_BUG_ADMINS` is
 * unset so deploy prompts are never broadcast to ordinary non-admin users.
 */
export async function notifyBugAdmins(
    store: Store,
    push: BugReportPushSender,
    admins: string[] | null,
    payload: PushPayload,
    dbAdminIds?: readonly string[] | null
): Promise<void> {
    await sendPushToBugAdmins(push, { workspaceUsers: store.workspaceUsers, admins, dbAdminIds }, payload)
}
