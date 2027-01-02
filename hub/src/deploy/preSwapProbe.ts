import { Database } from 'bun:sqlite'
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import net from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DeployStep } from '@hapi/protocol'

export const PRE_SWAP_DRY_RUN_MAX_AGE_MS = 15 * 60_000
const DEFAULT_PRE_SWAP_PROBE_TIMEOUT_MS = 45_000
const DEFAULT_PRE_SWAP_PROBE_POLL_MS = 250
const FORBIDDEN_PROBE_PORTS = new Set([3006, 3008])

const DETERMINISTIC_SCHEMA_FAILURE_RE =
    /SQLite schema version mismatch|SQLite schema has both daemon_state and runner_state|SQLite database is missing required tables/i

export class PreSwapProbeError extends Error {
    readonly nonRetriable: boolean

    constructor(message: string, options: { nonRetriable?: boolean } = {}) {
        super(message)
        this.name = 'PreSwapProbeError'
        this.nonRetriable = options.nonRetriable === true
    }
}

export function readUserVersionFromDatabase(db: Database): number {
    const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | null
    return typeof row?.user_version === 'number' ? row.user_version : 0
}

export function readUserVersionFromFile(dbPath: string): number {
    const db = new Database(dbPath, { readonly: true })
    try {
        return readUserVersionFromDatabase(db)
    } finally {
        db.close()
    }
}

function parseSchemaVersionFromSource(source: string): number | null {
    const match = /export const SCHEMA_VERSION(?:\s*:\s*number)?\s*=\s*(\d+)/.exec(source)
    if (!match) return null
    const parsed = Number(match[1])
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null
}

export async function readCommitSchemaVersion(repoDir: string, commit: string): Promise<number | null> {
    const proc = Bun.spawn({
        cmd: ['git', '--no-optional-locks', 'show', `${commit}:hub/src/store/index.ts`],
        cwd: repoDir,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe'
    })
    const timer = setTimeout(() => proc.kill('SIGKILL'), 15_000)
    try {
        const [stdout, code] = await Promise.all([
            new Response(proc.stdout).text(),
            proc.exited
        ])
        if (proc.signalCode || code !== 0) return null
        return parseSchemaVersionFromSource(stdout)
    } finally {
        clearTimeout(timer)
    }
}

function parseRecordedCheckLiveSchema(steps: readonly DeployStep[]): number | null {
    const schemaStep = [...steps].reverse().find((step) => step.key === 'schema' && step.status === 'ok')
    if (!schemaStep?.detail) return null
    const match = /\bschema\s+(\d+)\b|v(\d+)\s*→/i.exec(schemaStep.detail)
    const raw = match?.[1] ?? match?.[2]
    if (!raw) return null
    const parsed = Number(raw)
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null
}

export function evaluatePreSwapProbeNeed(input: {
    steps: readonly DeployStep[]
    baseCommit: string | null
    liveCommit: string | null
    liveDbVersion: number
    targetSchemaVersion: number | null
    nowMs?: number
    maxDryRunAgeMs?: number
}): { run: boolean; reasons: string[] } {
    const nowMs = input.nowMs ?? Date.now()
    const maxAgeMs = input.maxDryRunAgeMs ?? PRE_SWAP_DRY_RUN_MAX_AGE_MS
    const reasons: string[] = []

    const dryRunStep = [...input.steps]
        .reverse()
        .find((step) => step.key === 'dry-run' && step.status === 'ok' && typeof step.endedAt === 'number')
    if (!dryRunStep || dryRunStep.endedAt === null) {
        reasons.push('缺少有效的 check 阶段 dry-run 记录')
    } else {
        const ageMs = nowMs - dryRunStep.endedAt
        if (ageMs > maxAgeMs) {
            reasons.push(`距 check 阶段 dry-run 已过 ${Math.floor(ageMs / 60_000)} 分钟`)
        }
    }

    const checkedLiveSchema = parseRecordedCheckLiveSchema(input.steps)
    if (checkedLiveSchema !== null && checkedLiveSchema !== input.liveDbVersion) {
        reasons.push(`线上数据库版本已由 check 时的 v${checkedLiveSchema} 变为 v${input.liveDbVersion}`)
    }

    if (input.targetSchemaVersion === null) {
        reasons.push('无法解析目标提交的 SCHEMA_VERSION')
    } else if (input.targetSchemaVersion !== input.liveDbVersion) {
        reasons.push(`目标结构版本 v${input.targetSchemaVersion} 与当前线上库 v${input.liveDbVersion} 不一致`)
    }

    if (!input.liveCommit) {
        reasons.push('线上 hub 未报告提交号')
    } else if (input.baseCommit && input.liveCommit !== input.baseCommit) {
        reasons.push(`线上提交已由 ${input.baseCommit.slice(0, 8)} 变为 ${input.liveCommit.slice(0, 8)}`)
    }

    return { run: reasons.length > 0, reasons }
}

async function allocateFreeLoopbackPort(): Promise<number> {
    const tryBind = (): Promise<number> => new Promise((resolvePort, rejectPort) => {
        const server = net.createServer()
        server.unref()
        server.once('error', rejectPort)
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address()
            const port = addr && typeof addr === 'object' ? addr.port : 0
            server.close((err) => {
                if (err) rejectPort(err)
                else if (port <= 0) rejectPort(new Error('无法分配临时回环端口'))
                else resolvePort(port)
            })
        })
    })
    for (let attempt = 0; attempt < 10; attempt += 1) {
        const port = await tryBind()
        if (!FORBIDDEN_PROBE_PORTS.has(port)) return port
    }
    throw new PreSwapProbeError('无法分配可用的隔离回环端口')
}

function redactLogTail(text: string, maxLines: number = 12): string {
    return text
        .trim()
        .split('\n')
        .slice(-maxLines)
        .map((line) =>
            line
                .replace(/([?&](?:token|access_token|api_key)=)[^&\s]+/gi, '$1[REDACTED]')
                .replace(/(Bearer\s+)\S+/gi, '$1[REDACTED]')
        )
        .join('\n')
        .slice(-2000)
}

async function readTextBestEffort(path: string): Promise<string> {
    try {
        return await readFile(path, 'utf8')
    } catch {
        return ''
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

async function probeHealth(url: string): Promise<{ ok: boolean; commit: string | null }> {
    try {
        const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2_000) })
        if (!response.ok) return { ok: false, commit: null }
        const body = await response.json() as { status?: string; commit?: string | null }
        return { ok: body.status === 'ok', commit: body.commit ?? null }
    } catch {
        return { ok: false, commit: null }
    }
}

export async function runPreSwapStartupProbe(input: {
    artifactPath: string
    dbBackupPath: string
    expectedCommit: string
    token: string
    buildRoot?: string
    sanitizeDb: (db: Database) => string[]
    timeoutMs?: number
    pollIntervalMs?: number
}): Promise<{ port: number; commit: string | null; schemaBeforeProbe: number; schemaAfterProbe: number }> {
    const parentDir = input.buildRoot?.trim() || tmpdir()
    const probeHome = await mkdtemp(join(parentDir, 'dg-preswap-'))
    const probeDbPath = join(probeHome, 'dugong.db')
    const logPath = join(probeHome, 'hub.log')
    const errPath = join(probeHome, 'hub.err.log')

    let proc: Bun.Subprocess | null = null
    try {
        await copyFile(input.dbBackupPath, probeDbPath)
        for (const suffix of ['-wal', '-shm']) {
            await copyFile(`${input.dbBackupPath}${suffix}`, `${probeDbPath}${suffix}`).catch(() => {})
        }
        const schemaBeforeProbe = readUserVersionFromFile(probeDbPath)
        const dbCopy = new Database(probeDbPath)
        try {
            input.sanitizeDb(dbCopy)
        } finally {
            dbCopy.close()
        }

        const port = await allocateFreeLoopbackPort()
        proc = Bun.spawn({
            cmd: [input.artifactPath, 'hub'],
            cwd: probeHome,
            env: {
                HOME: process.env.HOME ?? homedir(),
                PATH: process.env.PATH ?? '/usr/bin:/bin',
                DUGONG_HOME: probeHome,
                DB_PATH: probeDbPath,
                DUGONG_LISTEN_HOST: '127.0.0.1',
                DUGONG_LISTEN_PORT: String(port),
                CLI_API_TOKEN: input.token,
                DUGONG_BUGFIX_DISABLED: '1',
                DUGONG_DRY_RUN: '1',
                TELEGRAM_NOTIFICATION: 'false',
                SERVERCHAN_NOTIFICATION: 'false',
                DUGONG_IOS_PUSH: 'off'
            },
            stdin: 'ignore',
            stdout: Bun.file(logPath),
            stderr: Bun.file(errPath)
        })

        const url = `http://127.0.0.1:${port}`
        const timeoutMs = input.timeoutMs ?? DEFAULT_PRE_SWAP_PROBE_TIMEOUT_MS
        const pollIntervalMs = input.pollIntervalMs ?? DEFAULT_PRE_SWAP_PROBE_POLL_MS
        const deadline = Date.now() + timeoutMs

        let health: { ok: boolean; commit: string | null } = { ok: false, commit: null }
        while (Date.now() < deadline) {
            if (proc.exitCode !== null) {
                const combined = `${await readTextBestEffort(errPath)}\n${await readTextBestEffort(logPath)}`
                const excerpt = redactLogTail(combined)
                throw new PreSwapProbeError(
                    `切换前实景启动探针进程提前退出（退出码 ${proc.exitCode}）${excerpt ? `\n${excerpt}` : ''}`,
                    { nonRetriable: DETERMINISTIC_SCHEMA_FAILURE_RE.test(combined) }
                )
            }
            health = await probeHealth(url)
            if (health.ok) break
            await sleep(pollIntervalMs)
        }

        if (!health.ok) {
            const combined = `${await readTextBestEffort(errPath)}\n${await readTextBestEffort(logPath)}`
            const excerpt = redactLogTail(combined)
            throw new PreSwapProbeError(
                `切换前实景启动探针在 ${Math.round(timeoutMs / 1000)} 秒内未通过 /health${excerpt ? `\n${excerpt}` : ''}`,
                { nonRetriable: DETERMINISTIC_SCHEMA_FAILURE_RE.test(combined) }
            )
        }

        if (health.commit !== input.expectedCommit) {
            throw new PreSwapProbeError(
                `切换前实景启动探针 /health 报告提交 ${health.commit ?? '无'}，应为 ${input.expectedCommit.slice(0, 8)}`,
                { nonRetriable: true }
            )
        }

        const schemaAfterProbe = readUserVersionFromFile(probeDbPath)
        return { port, commit: health.commit, schemaBeforeProbe, schemaAfterProbe }
    } finally {
        if (proc && proc.exitCode === null) {
            proc.kill('SIGTERM')
            const exited = await Promise.race([proc.exited.then(() => true), sleep(5_000).then(() => false)])
            if (!exited) proc.kill('SIGKILL')
        }
        await rm(probeHome, { recursive: true, force: true }).catch(() => {})
    }
}
